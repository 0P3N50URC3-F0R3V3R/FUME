using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using ZstdSharp;

namespace Fume;

public static class Chunks
{
    public sealed record Folder(List<Found> Files, List<string> Dirs, int Ignored = 0);
    public sealed class Found { public string Path = ""; public long Size; public long MtimeMs; public List<string> Hashes = []; }

    public static Folder ListFolder(string root, CancellationToken ct = default, Action<int>? onProgress = null, Func<string, bool, bool>? ignore = null)
    {
        var files = new List<Found>(); var dirs = new List<string>(); var ignored = 0;
        void Walk(string dir, string prefix)
        {
            ct.ThrowIfCancellationRequested();
            var names = Directory.GetFileSystemEntries(dir).Select(Path.GetFileName).ToList();
            // Left out before any check, so an ignored link or bad name cannot fail the folder.
            if (ignore != null) ignored += names.RemoveAll(n => ignore(prefix + n, Directory.Exists(System.IO.Path.Combine(dir, n!))));
            if (names.Count == 0 && prefix != "") dirs.Add(prefix[..^1]);
            foreach (var name in names)
            {
                var rel = prefix + name;
                var reason = Fs.UnsafeRelative(rel);
                if (reason != null) throw new IOException($"{reason}: {rel}");
                var full = System.IO.Path.Combine(dir, name!);
                var attr = File.GetAttributes(full);
                if ((attr & FileAttributes.ReparsePoint) != 0) throw new IOException($"folder contains a link: {rel}");
                if ((attr & FileAttributes.Directory) != 0) Walk(full, rel + "/");
                else { var fi = new FileInfo(full); files.Add(new Found { Path = rel, Size = fi.Length, MtimeMs = new DateTimeOffset(fi.LastWriteTimeUtc).ToUnixTimeMilliseconds() }); if (files.Count % 500 == 0) onProgress?.Invoke(files.Count); }
            }
        }
        Walk(root, "");
        files.Sort((a, b) => string.CompareOrdinal(a.Path, b.Path));
        dirs.Sort(string.CompareOrdinal);
        return new(files, dirs, ignored);
    }

    public sealed record Packed(string Hash, byte[] Data, int Zstd);

    public static Packed Pack(byte[] buf)
    {
        var hash = Builds.Sha(buf);
        using var c = new Compressor();
        var packed = c.Wrap(buf).ToArray();
        return packed.Length < buf.Length ? new(hash, packed, 1) : new(hash, buf, 0);
    }
}

// Builds a game's chunks and file list on this PC and sends them to the server (port of game/uploader.js).
public sealed class Uploader : IDisposable
{
    static readonly Regex ArchiveExt = new(@"\.(rar|zip|7z)$", RegexOptions.IgnoreCase);
    public static bool IsArchive(string path) => ArchiveExt.IsMatch(path);
    const int RequestTimeoutMs = 10 * 60_000, MaxDepth = 64, MaxHashes = 5000, Parallel = 3, Attempts = 8, RetryMs = 2000;
    const long BatchBytes = 32L * Builds.ChunkSize;
    const string Changed = "The file changed while it was uploading", BadAnswer = "Bad answer from the server";

    sealed class Job
    {
        public CancellationTokenSource Ctrl = new();
        public bool Running; public string? Work; public Dictionary<string, object?> State = [];
        public string Mode = "resume", Source = ""; public Chunks.Folder? Found; public bool Publish; public UploadRules.Rules Rules = UploadRules.None;
        public Task Finished = Task.CompletedTask;
    }

    readonly ServerAccount account; readonly Action<string, object?> push; readonly string tmpDir;
    readonly Dictionary<string, Job> jobs = [];
    readonly List<Job> waiting = [];
    readonly object gate = new();
    bool stopped;

    public Uploader(ServerAccount account, Action<string, object?> push)
    {
        this.account = account; this.push = push;
        tmpDir = Path.Combine(Paths.DataDir, "tmp", "build");
        try { foreach (var d in Directory.GetDirectories(tmpDir, "build-*")) Discard(d); } catch { }
    }

    static void Discard(string dir) { try { Fs.RemoveTree(dir); } catch (Exception e) { Log.Warn($"upload: could not delete {dir}: {e.Message}"); } }
    static long Total(IEnumerable<Chunks.Found> files) => files.Sum(f => f.Size);
    static string Gib(long b) => $"{b / Math.Pow(1024, 3):0.0} GB";

    void Report(Job job, params (string k, object? v)[] patch)
    {
        lock (job.State) { foreach (var (k, v) in patch) job.State[k] = v; }
        push("upload", Snapshot(job));
    }
    static Dictionary<string, object?> Snapshot(Job j) { lock (j.State) return new(j.State); }

    static string? ListProblem(List<Chunks.Found> files, List<string> dirs)
    {
        if (files.Count > Builds.MaxFiles) return $"The game has more than {Builds.MaxFiles} files";
        if (dirs.Count > Builds.MaxFiles) return $"The game has more than {Builds.MaxFiles} folders";
        foreach (var rel in files.Select(f => f.Path).Concat(dirs))
        {
            if (rel.Split('/').Length > MaxDepth) return $"path is too deep: {rel}";
            if (Regex.IsMatch(rel, "[<>\"|?*\u0080-\u009f]")) return $"path has a forbidden character: {rel}";
        }
        var bytes = Encoding.UTF8.GetByteCount(BuildList(files, dirs, (_, _) => ("".PadRight(64, '0'), Builds.ChunkSize, 1)).ToJsonString());
        return bytes > Builds.MaxListBytes ? $"The file list of this game is larger than {Builds.MaxListBytes / 1024 / 1024} MiB" : null;
    }

    static JsonObject BuildList(List<Chunks.Found> files, List<string> dirs, Func<Chunks.Found, int, (string hash, long stored, int zstd)> chunk) => new()
    {
        ["v"] = 1, ["chunk_size"] = (long)Builds.ChunkSize,
        ["dirs"] = new JsonArray(dirs.Select(d => (JsonNode)JsonValue.Create(d)!).ToArray()),
        ["files"] = new JsonArray(files.Select(f => (JsonNode)new JsonObject
        {
            ["path"] = f.Path, ["size"] = f.Size,
            ["chunks"] = new JsonArray(Enumerable.Range(0, (int)((f.Size + Builds.ChunkSize - 1) / Builds.ChunkSize)).Select(i => { var c = chunk(f, i); return (JsonNode)new JsonArray(c.hash, c.stored, c.zstd); }).ToArray()),
        }).ToArray()),
    };

    static Chunks.Folder Inventory(string root, string emptyError, UploadRules.Rules rules, Func<string, bool, bool>? ignore = null)
    {
        var found = Chunks.ListFolder(root, ignore: ignore);
        if (found.Files.Count == 0) throw new IOException(found.Ignored > 0 ? "Everything in this folder is ignored" : emptyError);
        var problem = ListProblem(found.Files, found.Dirs) ?? UploadRules.FileProblem(found.Files.Select(f => f.Path), rules);
        if (problem != null) throw new IOException(problem);
        return found;
    }

    static byte[] ReadChunk(string root, Chunks.Found file, int index)
    {
        try
        {
            using var h = new FileStream(Path.Combine(root, file.Path), FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var buf = new byte[Builds.ChunkLength(file.Size, index)];
            h.Seek((long)index * Builds.ChunkSize, SeekOrigin.Begin);
            h.ReadExactly(buf);
            var fi = new FileInfo(h.Name);
            if (fi.Length != file.Size || new DateTimeOffset(fi.LastWriteTimeUtc).ToUnixTimeMilliseconds() != file.MtimeMs) throw new IOException(Changed);
            return buf;
        }
        catch (FileNotFoundException) { throw new IOException(Changed); }
        catch (EndOfStreamException) { throw new IOException(Changed); }
    }

    static void AssertUnchanged(string root, Chunks.Found file)
    {
        FileInfo fi;
        try { fi = new FileInfo(Path.Combine(root, file.Path)); if (!fi.Exists) throw new IOException(Changed); } catch (FileNotFoundException) { throw new IOException(Changed); }
        if (fi.Length != file.Size || new DateTimeOffset(fi.LastWriteTimeUtc).ToUnixTimeMilliseconds() != file.MtimeMs) throw new IOException(Changed);
    }

    // One request with retries. Network failures, 429 and 5xx are worth retrying; a missing drive and other refusals are final.
    async Task<JsonObject> Attempt(Job job, string url, HttpMethod method, object? json = null, Func<HttpContent>? body = null, int? allow = null, CancellationToken? signal = null)
    {
        var ct = signal ?? job.Ctrl.Token;
        var error = "Server is not reachable";
        for (int i = 0; i < Attempts; i++)
        {
            ct.ThrowIfCancellationRequested();
            var r = await account.Call(url, method, json, body?.Invoke(), timeout: RequestTimeoutMs);
            ct.ThrowIfCancellationRequested();
            if (r != null && ((r.Status == 200 && GameUtil.Truthy(r.Data["success"])) || r.Status == allow)) return r.Data;
            if (r != null) error = GameUtil.Str(r.Data["error"]) is { Length: > 0 } e ? e : $"Server error {r.Status}";
            if (r != null && ((r.Status < 500 && r.Status != 429) || GameUtil.Truthy(r.Data["unavailable"])))
            {
                if (r.Status == 401) error = "Sign in to the server again, then upload the same folder or archive to continue";
                throw new IOException(error);
            }
            if (i + 1 < Attempts)
            {
                Report(job, ("status", "retrying"));
                await Task.Delay(Math.Min(RetryMs * (1 << i), 30_000), ct);
            }
        }
        throw new IOException(error);
    }

    static (long size, int zstd) StoredChunk(JsonNode? v)
    {
        if (v is JsonArray { Count: 2 } a && a[0] is JsonValue s && s.TryGetValue<long>(out var size) && a[1] is JsonValue z && z.TryGetValue<int>(out var zstd)
            && size > 0 && size <= Builds.ChunkSize && zstd is 0 or 1) return (size, zstd);
        throw new IOException(BadAnswer);
    }

    async Task UnpackArchive(Job job, string archive)
    {
        var ct = job.Ctrl.Token;
        Report(job, ("status", "unpacking"));
        var entries = await Archive.ListEntries(archive, ct);
        var total = entries.Where(e => !e.Dir).Sum(e => e.Size);
        Report(job, ("total", total));
        Directory.CreateDirectory(tmpDir);
        var free = new DriveInfo(Path.GetPathRoot(Path.GetFullPath(tmpDir))!).AvailableFreeSpace;
        if (free < total) throw new IOException($"Not enough disk space to unpack: {Gib(total)} needed, {Gib(free)} free on {Path.GetPathRoot(Path.GetFullPath(tmpDir))}");
        job.Work = Path.Combine(tmpDir, "build-" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(6)));
        Directory.CreateDirectory(job.Work);
        await Archive.Extract(archive, job.Work, pct => Report(job, ("sent", total * pct / 100)), ct);
    }

    async Task Send(Job job, string root, Chunks.Folder inv)
    {
        var (files, dirs) = (inv.Files, inv.Dirs);
        var baseUrl = $"/admin/api/depots/{job.State["appid"]}";
        var stored = new Dictionary<string, (long size, int zstd)>();
        var where = new Dictionary<string, (Chunks.Found file, int index, string hash, int length)>();
        var counted = new HashSet<string>();
        long sent = 0, packedBytes = 0; long missing = 0;
        Report(job, ("status", "uploading"), ("sent", 0L), ("total", Total(files)));

        async Task PutChunks(IEnumerable<(Chunks.Found file, int index, string hash, int length)> chunks, Action<string> onStored)
        {
            var queue = new Queue<(Chunks.Found file, int index, string hash, int length)>(chunks);
            using var halt = CancellationTokenSource.CreateLinkedTokenSource(job.Ctrl.Token);
            Exception? failure = null;
            var workers = Enumerable.Range(0, Math.Min(Parallel, queue.Count)).Select(_ => Task.Run(async () =>
            {
                try
                {
                    while (failure == null)
                    {
                        (Chunks.Found file, int index, string hash, int length) item;
                        lock (queue) { if (queue.Count == 0) return; item = queue.Dequeue(); }
                        var packed = Chunks.Pack(ReadChunk(root, item.file, item.index));
                        if (packed.Hash != item.hash) throw new IOException(Changed);
                        var reply = await Attempt(job, $"{baseUrl}/chunks/{item.hash}?zstd={packed.Zstd}", HttpMethod.Put,
                            body: () => { var c = new ByteArrayContent(packed.Data); c.Headers.ContentType = new("application/octet-stream"); return c; }, signal: halt.Token);
                        lock (stored) stored[item.hash] = StoredChunk(reply["stored"]);
                        onStored(item.hash);
                    }
                }
                catch (Exception e) { failure ??= e; halt.Cancel(); }
            })).ToArray();
            await Task.WhenAll(workers);
            if (failure != null) throw failure;
        }

        async Task Flush(List<(Chunks.Found file, int index, string hash, int length)> batch)
        {
            var bytes = new Dictionary<string, long>(); var unknown = new Dictionary<string, (Chunks.Found file, int index, string hash, int length)>();
            foreach (var chunk in batch)
            {
                bytes[chunk.hash] = bytes.GetValueOrDefault(chunk.hash) + chunk.length;
                if (!stored.ContainsKey(chunk.hash)) unknown[chunk.hash] = chunk;
            }
            if (unknown.Count > 0 && job.Mode != "fresh")
            {
                var reply = await Attempt(job, $"{baseUrl}/chunks/missing", HttpMethod.Post, new { hashes = unknown.Keys.ToArray() });
                if (reply["have"] is not JsonObject have) throw new IOException(BadAnswer);
                foreach (var hash in unknown.Keys.ToList())
                {
                    if (have[hash] == null) continue;
                    stored[hash] = StoredChunk(have[hash]); unknown.Remove(hash);
                }
            }
            if (job.Mode == "check")
            {
                foreach (var hash in bytes.Keys)
                {
                    sent += bytes[hash];
                    var seen = counted.Contains(hash); counted.Add(hash);
                    if (!seen && unknown.ContainsKey(hash)) missing++;
                    Report(job, ("chunks", counted.Count), ("missing", missing), ("sent", sent));
                }
                return;
            }
            void Count(string hash)
            {
                lock (job)
                {
                    sent += bytes.GetValueOrDefault(hash);
                    if (!counted.Contains(hash)) packedBytes += stored[hash].size;
                    counted.Add(hash);
                    Report(job, ("status", "uploading"), ("sent", sent), ("stored", packedBytes));
                }
            }
            foreach (var hash in bytes.Keys) if (!unknown.ContainsKey(hash)) Count(hash);
            await PutChunks(unknown.Values, Count);
        }

        var batch = new List<(Chunks.Found file, int index, string hash, int length)>(); long batchBytes = 0;
        foreach (var file in files)
        {
            file.Hashes = [];
            for (int index = 0; (long)index * Builds.ChunkSize < file.Size; index++)
            {
                job.Ctrl.Token.ThrowIfCancellationRequested();
                var buf = ReadChunk(root, file, index);
                var chunk = (file, index, hash: Builds.Sha(buf), length: buf.Length);
                file.Hashes.Add(chunk.hash); where[chunk.hash] = chunk; batch.Add(chunk); batchBytes += buf.Length;
                if (batch.Count < MaxHashes && batchBytes < BatchBytes) continue;
                await Flush(batch); batch = []; batchBytes = 0;
            }
        }
        await Flush(batch);
        if (job.Mode == "check") return;

        for (int round = 0; ; round++)
        {
            foreach (var f in files) AssertUnchanged(root, f);
            var list = BuildList(files, dirs, (f, i) => (f.Hashes[i], stored[f.Hashes[i]].size, stored[f.Hashes[i]].zstd));
            Builds.Check(list);
            Report(job, ("status", "finishing"));
            var bytes = Encoding.UTF8.GetBytes(list.ToJsonString());
            var reply = await Attempt(job, $"{baseUrl}/build", HttpMethod.Post, body: () => { var c = new ByteArrayContent(bytes); c.Headers.ContentType = new("application/octet-stream"); return c; }, allow: round == 0 ? 409 : null);
            if (GameUtil.Truthy(reply["success"])) return;
            var lost = (reply["missing"] as JsonArray ?? []).Select(GameUtil.Str).Where(where.ContainsKey).ToList();
            if (lost.Count == 0) throw new IOException(GameUtil.Str(reply["error"]) is { Length: > 0 } e ? e : "Chunks are missing");
            Report(job, ("status", "uploading"));
            await PutChunks(lost.Select(h => where[h]), _ => { });
        }
    }

    async Task Run(Job job)
    {
        try
        {
            if (job.Found != null) await Send(job, job.Source, job.Found);
            else { await UnpackArchive(job, job.Source); await Send(job, job.Work!, Inventory(job.Work!, "The archive has no files", job.Rules)); }
        }
        finally { if (job.Work != null) Discard(job.Work); }
        if (job.Mode == "check")
        {
            Report(job, ("status", "checked"), ("sent", job.State.GetValueOrDefault("total")));
            Log.Info($"upload {job.State["appid"]}: check, {job.State.GetValueOrDefault("missing")} of {job.State.GetValueOrDefault("chunks")} chunks missing on the server");
            return;
        }
        Report(job, ("status", "done"), ("sent", job.State.GetValueOrDefault("total")));
        Log.Info($"upload {job.State["appid"]}: {job.State["filename"]} done");
        if (job.Publish) await PublishGame(job);
    }

    async Task PublishGame(Job job)
    {
        try
        {
            await Attempt(job, $"/admin/api/depots/{job.State["appid"]}", HttpMethod.Put, new { is_active = 1 });
            Report(job, ("published", true));
            Log.Info($"upload {job.State["appid"]}: published");
        }
        catch (Exception e)
        {
            if (job.Ctrl.IsCancellationRequested) return;
            Log.Warn($"upload {job.State["appid"]}: publishing failed: {e.Message}");
            Report(job, ("publishError", e.Message));
        }
    }

    void Launch(Job job)
    {
        job.Running = true;
        Report(job, ("status", job.Found != null ? "uploading" : "unpacking"));
        job.Finished = Task.Run(async () =>
        {
            try { await Run(job); }
            catch (Exception e)
            {
                if (job.Ctrl.IsCancellationRequested) Report(job, ("status", "cancelled"));
                else { Log.Warn($"upload {job.State["appid"]}: {e.Message}"); Report(job, ("status", "error"), ("error", e.Message)); }
            }
            finally { job.Running = false; Next(); }
        });
    }

    void Next()
    {
        Job? job;
        lock (gate)
        {
            if (stopped || jobs.Values.Any(j => j.Running) || waiting.Count == 0) return;
            job = waiting[0]; waiting.RemoveAt(0);
        }
        Launch(job);
    }

    // mode: 'resume' sends what the server lacks; 'fresh' sends every chunk again; 'check' only counts what the server lacks.
    public async Task<(bool ok, string? error)> Start(string appid, string source, string mode = "resume", bool publish = false, IReadOnlyList<string>? ignore = null)
    {
        var who = account.GetStatus();
        if (!who.SignedIn || who.Role != "admin") return (false, "Admin rights required");
        if (!Regex.IsMatch(appid, "^[A-Za-z0-9_-]+$")) return (false, "Unknown game");
        if (mode is not ("resume" or "fresh" or "check")) mode = "resume";
        string? Busy() { lock (gate) return jobs.TryGetValue(appid, out var known) && (known.Running || waiting.Contains(known)) ? known.Running ? "This game is already uploading" : "This game is already in the queue" : null; }
        if (Busy() is { } taken) return (false, taken);
        Chunks.Folder? found = null; long total = 0;
        UploadRules.Rules rules;
        try { rules = await UploadRules.Fetch(account); } catch (Exception e) { return (false, e.Message); }
        if (UploadRules.SourceProblem(source, rules) is { } barred) return (false, barred);
        if (Directory.Exists(source))
        {
            try { found = await Task.Run(() => Inventory(source, "The folder is empty", rules, IgnoreRules.Compile(ignore ?? []))); total = Total(found.Files); } catch (Exception e) { return (false, e.Message); }
        }
        else if (!File.Exists(source)) return (false, "The folder or file cannot be read");
        else if (!ArchiveExt.IsMatch(Path.GetExtension(source))) return (false, "Pick a folder or a .rar, .zip or .7z file");
        else if (new FileInfo(source).Length == 0) return (false, "The file is empty");

        // Another start of the same game may have got in while the rules and the folder were read.
        if (Busy() is { } raced) return (false, raced);

        var job = new Job { Mode = mode, Source = source, Rules = rules, Found = found, Publish = publish && mode != "check" };
        job.State = new()
        {
            ["appid"] = appid, ["filename"] = Path.GetFileName(Path.GetFullPath(source)), ["sent"] = 0L, ["total"] = total, ["stored"] = 0L, ["status"] = "queued", ["error"] = null,
        };
        if (job.Publish) job.State["publish"] = true;
        if (mode == "check") job.State["check"] = true;
        bool queued;
        lock (gate)
        {
            queued = jobs.Values.Any(j => j.Running);
            jobs[appid] = job;
            if (queued) waiting.Add(job);
        }
        if (queued) Report(job); else Launch(job);
        return (true, null);
    }

    public void Cancel(string appid)
    {
        Job? job; bool wasWaiting;
        lock (gate) { if (!jobs.TryGetValue(appid, out job)) return; wasWaiting = waiting.Remove(job); }
        job.Ctrl.Cancel();
        if (wasWaiting) Report(job, ("status", "cancelled"));
    }

    public List<Dictionary<string, object?>> List() { lock (gate) return jobs.Values.Select(Snapshot).ToList(); }

    // Uploads that quitting would stop. A check sends nothing.
    public int Active() { lock (gate) return jobs.Values.Count(j => j.Mode != "check" && !j.Ctrl.IsCancellationRequested && (j.Running || waiting.Contains(j))); }

    // publishedOnly: the job reports `published` as its last step, a moment before it stops counting as running.
    public void ClearDone(bool publishedOnly = false)
    {
        lock (gate)
            foreach (var (appid, job) in jobs.ToList())
                if (publishedOnly ? job.State.ContainsKey("published") : !job.Running && Snapshot(job)["status"] is "done" or "checked" or "error" or "cancelled") jobs.Remove(appid);
    }

    public void Dispose()
    {
        List<Job> all;
        lock (gate) { stopped = true; waiting.Clear(); all = [.. jobs.Values]; }
        foreach (var j in all) j.Ctrl.Cancel();
        try { Task.WaitAll(all.Select(j => j.Finished).ToArray(), 3000); } catch { }
    }
}

// Reads a game's archive or folder and reports what the admin needs to add it (port of game/scan.js + scanner.js).
public sealed class Scanner : IDisposable
{
    const int MaxConfigs = 200;
    static readonly HashSet<string> SettingsDirs = ["steam_settings", "nepice_settings"];
    static readonly Regex Program = new(@"\.(exe|bat|cmd|reg|crt|sh|ps1)$", RegexOptions.IgnoreCase), Config = new(@"\.(ini|bat|cmd)$", RegexOptions.IgnoreCase),
        SettingsConfig = new(@"\.(json|txt|cfg)$", RegexOptions.IgnoreCase), Example = new("example", RegexOptions.IgnoreCase),
        Forbidden = new(@"[<>:""|?*\x00-\x1f]|[. ]$");

    public sealed record E(string Path, long Size, bool Dir);

    static int Depth(string p) => p == "." ? 0 : p.Split('/').Length;
    static int ShallowFirst(string a, string b) { var d = Depth(a) - Depth(b); return d != 0 ? d : string.CompareOrdinal(a, b); }
    static string FolderOf(IEnumerable<string> parts) { var j = string.Join('/', parts); return j == "" ? "." : j; }
    static string InFolder(string folder, string rel) => folder == "." ? rel : $"{folder}/{rel}";

    static bool Unreadable(string p) => Regex.IsMatch(p, "^%[^%]+%") || p.Split('/').Any(s => Forbidden.IsMatch(s) || Fs.Device.IsMatch(s));

    static List<string> Candidates(List<E> entries, string folderName, Regex dll)
    {
        var parents = new HashSet<string>(); var dllFolders = new HashSet<string>();
        foreach (var e in entries)
        {
            var parts = e.Path.Split('/');
            var at = -1;
            for (int i = 0; i < parts.Length; i++) if (parts[i].ToLowerInvariant() == folderName && (e.Dir || i < parts.Length - 1)) { at = i; break; }
            if (at >= 0 && !Example.IsMatch(e.Path)) parents.Add(FolderOf(parts.Take(at)));
            if (!e.Dir && dll.IsMatch(parts[^1])) dllFolders.Add(FolderOf(parts.Take(parts.Length - 1)));
        }
        var l = (parents.Count > 0 ? parents : dllFolders).ToList();
        l.Sort(ShallowFirst);
        return l;
    }

    static string? Suggestion(string p)
    {
        var parts = p.ToLowerInvariant().Split('/').ToList(); var name = parts[^1]; parts.RemoveAt(parts.Count - 1);
        if (parts.Contains("_commonredist") || Regex.IsMatch(name, "^(vcredist|vc_redist|dxsetup)")) return "install";
        if (Regex.IsMatch(name, "^(unins|generate_interfaces|lobby_connect)")) return "ignore";
        return null;
    }

    sealed class Exe { public string Path = "", Kind = "", Suggest = ""; public long Size; }

    static JsonObject Classify(List<E> entries, out List<Exe> exes, out List<string> configPaths, out int hidden, out List<string> gbe, out List<string> nemir)
    {
        hidden = 0; exes = []; configPaths = []; Exe? launch = null;
        foreach (var e in entries)
        {
            if (e.Dir) continue;
            var parts = e.Path.ToLowerInvariant().Split('/');
            var inSettings = parts.Take(parts.Length - 1).Any(SettingsDirs.Contains);
            var program = Program.IsMatch(e.Path);
            var config = Config.IsMatch(e.Path) || (inSettings && SettingsConfig.IsMatch(e.Path));
            if (program)
            {
                var ext = e.Path[(e.Path.LastIndexOf('.') + 1)..].ToLowerInvariant();
                var kind = ext == "cmd" ? "bat" : ext;
                // Registry files, certificates and scripts run only when the admin picks them.
                var suggest = kind is "exe" or "bat" ? Suggestion(e.Path) : null;
                var exe = new Exe { Path = e.Path, Size = e.Size, Kind = kind, Suggest = suggest ?? "ignore" };
                exes.Add(exe);
                if (kind == "exe" && suggest == null && (launch == null || e.Size > launch.Size)) launch = exe;
            }
            if (config && (program || !Example.IsMatch(e.Path))) configPaths.Add(e.Path);
            else if (!program && (config || inSettings)) hidden++;
        }
        if (launch != null) launch.Suggest = "launch";
        exes.Sort((a, b) => ShallowFirst(a.Path, b.Path));
        configPaths.Sort(ShallowFirst);
        gbe = Candidates(entries, "steam_settings", new(@"^steam_api(64)?\.dll$", RegexOptions.IgnoreCase));
        nemir = Candidates(entries, "nepice_settings", new(@"^eossdk-.*\.dll$", RegexOptions.IgnoreCase));
        return [];
    }

    sealed record Read(string? Content, string? Reason);

    static Read NotRead(string? reason) => new(null, reason);

    static Read ReadText(string file)
    {
        var fi = new FileInfo(file);
        if (!fi.Exists) return NotRead("Could not be read");
        if (fi.Length > Overrides.MaxBytes) return NotRead("Larger than 256 KB");
        var bytes = File.ReadAllBytes(file);
        var encoding = Overrides.EncodingOf(bytes);
        if (encoding == null) return NotRead("Not UTF-8 text");
        if (encoding != Encoding.Unicode) return new(encoding.GetString(bytes), null);
        try
        {
            var text = new UnicodeEncoding(false, false, true).GetString(bytes);
            return text.Contains('\0') ? NotRead("Not UTF-8 text") : new(text, null);
        }
        catch { return NotRead("Not UTF-8 text"); }
    }

    static (long? port, bool? offline) Connectivity(string? text)
    {
        string Value(string key)
        {
            if (text == null) return "";
            var ini = Overrides.ParseIni(text);
            if (!ini.TryGetValue("main::connectivity", out var sec)) return "";
            var line = sec.Keys.FirstOrDefault(k => k.key == key).line;
            return line == null ? "" : line[(line.IndexOf('=') + 1)..].Trim();
        }
        var port = Value("listen_port"); var off = Value("offline");
        return (Regex.IsMatch(port, @"^\d+$") && long.Parse(port) is > 0 and < 65536 ? long.Parse(port) : null, off == "1" ? true : off == "0" ? false : null);
    }

    static (List<E> wanted, Func<string, Func<E, Read>, JsonObject> report) Plan(List<E> entries)
    {
        Classify(entries, out var exes, out var configPaths, out var hidden, out var gbe, out var nemir);
        var files = entries.Where(e => !e.Dir).GroupBy(e => e.Path.ToLowerInvariant()).ToDictionary(g => g.Key, g => g.First());
        E? GbeFile(string name) => gbe.Count > 0 && files.TryGetValue(InFolder(gbe[0], $"steam_settings/{name}").ToLowerInvariant(), out var e) ? e : null;
        var mainIni = GbeFile("configs.main.ini"); var portFile = GbeFile("settings/listen_port.txt"); var offlineFile = GbeFile("offline.txt");
        // The emulator's own file first, then any other one, the shallowest first.
        var others = entries.Where(e => !e.Dir && Regex.IsMatch(e.Path, @"(^|/)steam_appid\.txt$", RegexOptions.IgnoreCase) && !Example.IsMatch(e.Path)).ToList();
        others.Sort((a, b) => ShallowFirst(a.Path, b.Path));
        var appidFiles = new[] { GbeFile("steam_appid.txt") }.Concat(others).Where(e => e != null).Cast<E>().Distinct().Take(20).ToList();
        var gog = entries.FirstOrDefault(e => !e.Dir && Regex.IsMatch(e.Path, @"(^|/)goggame-\d+\.(info|hashdb)$", RegexOptions.IgnoreCase));
        var gogId = gog != null ? Regex.Match(gog.Path, @"goggame-(\d+)\.", RegexOptions.IgnoreCase).Groups[1].Value : null;
        var configs = configPaths.Select(p => files[p.ToLowerInvariant()]).ToList();
        var wanted = configs.Take(MaxConfigs).Concat(new[] { mainIni, portFile }.Where(e => e != null).Cast<E>()).Concat(appidFiles).Where(e => e.Size <= Overrides.MaxBytes).ToList();

        JsonObject Report(string name, Func<E, Read> readEntry)
        {
            Read ReadE(E? e) => e != null ? readEntry(e) : NotRead(null);
            var appid = appidFiles.Select(e => (ReadE(e).Content ?? "").TrimStart('\uFEFF').Trim())
                .FirstOrDefault(id => Regex.IsMatch(id, @"^\d+$") && id != "1337" && id != "0");
            var (port, offline) = Connectivity(ReadE(mainIni).Content);
            if (port == null && long.TryParse((ReadE(portFile).Content ?? "").Trim(), out var old) && old is > 0 and < 65536) port = old;
            if (offline == null && offlineFile != null) offline = true;
            var o = new JsonObject { ["name"] = Regex.Replace(name, "[._]", " ").Trim(), ["appid"] = appid };
            if (gogId != null) o["gog_id"] = gogId;
            o["exes"] = new JsonArray(exes.Select(x => (JsonNode)new JsonObject { ["path"] = x.Path, ["size"] = x.Size, ["kind"] = x.Kind, ["suggest"] = x.Suggest }).ToArray());
            o["configs"] = new JsonArray(configs.Select((e, i) =>
            {
                var r = i < MaxConfigs ? ReadE(e) : NotRead("Too many files");
                return (JsonNode)new JsonObject { ["path"] = e.Path, ["size"] = e.Size, ["content"] = r.Content, ["reason"] = r.Reason };
            }).ToArray());
            o["hidden"] = hidden;
            o["gbe"] = new JsonObject { ["candidates"] = new JsonArray(gbe.Select(x => (JsonNode)JsonValue.Create(x)!).ToArray()), ["listen_port"] = port, ["offline"] = offline };
            o["nemir"] = new JsonObject { ["candidates"] = new JsonArray(nemir.Select(x => (JsonNode)JsonValue.Create(x)!).ToArray()) };
            return o;
        }
        return (wanted, Report);
    }

    CancellationTokenSource? current;
    Task<Dictionary<string, object?>>? currentTask;
    readonly Action<string, object?> push;
    readonly ServerAccount account;
    readonly string tmpDir = Path.Combine(Paths.DataDir, "tmp", "scan");

    public Scanner(ServerAccount account, Action<string, object?> push)
    {
        this.account = account; this.push = push;
        try { foreach (var d in Directory.GetDirectories(tmpDir, "scan-*")) { try { Fs.RemoveTree(d); } catch { } } } catch { }
    }

    static Dictionary<string, object?> Refuse(string e) => new() { ["ok"] = false, ["error"] = e };

    async Task<Dictionary<string, object?>> Run(string source, bool isFolder, IReadOnlyList<string> ignore, CancellationToken ct)
    {
        void Progress(string stage) { if (!ct.IsCancellationRequested) push("scan", new Dictionary<string, object?> { ["stage"] = stage }); }
        try
        {
            if (UploadRules.SourceProblem(source, await UploadRules.Fetch(account)) is { } barred) return Refuse(barred);
            ct.ThrowIfCancellationRequested();
            JsonObject scan;
            if (isFolder)
            {
                Progress("listing");
                // Off the UI thread: the walk of a big folder takes long.
                var context = SynchronizationContext.Current;
                void Counted(int count) => context?.Post(_ => { if (!ct.IsCancellationRequested) push("scan", new Dictionary<string, object?> { ["stage"] = "listing", ["count"] = count }); }, null);
                var (_, report) = await Task.Run(() =>
                {
                    var inv = Chunks.ListFolder(source, ct, Counted, IgnoreRules.Compile(ignore));
                    return Plan([.. inv.Files.Select(f => new E(f.Path, f.Size, false)), .. inv.Dirs.Select(d => new E(d, 0, true))]);
                }, ct);
                Progress("reading");
                await Task.Yield(); ct.ThrowIfCancellationRequested();
                scan = report(Path.GetFileName(Path.GetFullPath(source)), e => { if (e.Size > Overrides.MaxBytes) return NotRead("Larger than 256 KB"); try { return ReadText(Path.Combine(source, e.Path.Replace('/', '\\'))); } catch { return NotRead("Could not be read"); } });
            }
            else
            {
                Progress("listing");
                var (wanted, report) = Plan((await Archive.ListEntries(source, ct)).Select(x => new E(x.Path, x.Size, x.Dir)).ToList());
                var extracted = wanted.Where(e => !Unreadable(e.Path)).Select(e => e.Path).ToHashSet();
                Directory.CreateDirectory(tmpDir);
                var work = Path.Combine(tmpDir, "scan-" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(6)));
                Directory.CreateDirectory(work);
                try
                {
                    Progress("reading");
                    var outDir = Path.Combine(work, "out");
                    await Archive.ExtractFiles(source, [.. extracted], outDir, ct);
                    scan = report(Path.GetFileNameWithoutExtension(source), e =>
                    {
                        if (Unreadable(e.Path)) return NotRead("Could not be read");
                        if (!extracted.Contains(e.Path)) return NotRead("Larger than 256 KB");
                        return ReadText(Path.Combine(outDir, e.Path.Replace('/', '\\')));
                    });
                }
                finally { try { Fs.RemoveTree(work); } catch { } }
            }
            return ct.IsCancellationRequested ? Refuse("Cancelled") : new() { ["ok"] = true, ["scan"] = scan };
        }
        catch (Exception e)
        {
            if (ct.IsCancellationRequested) return Refuse("Cancelled");
            Log.Warn($"scan {Path.GetFileName(source)}: {e.Message}");
            return Refuse(e.Message);
        }
    }

    public Task<Dictionary<string, object?>> Start(string source, IReadOnlyList<string>? ignore = null)
    {
        var who = account.GetStatus();
        if (!who.SignedIn || who.Role != "admin") return Task.FromResult(Refuse("Admin rights required"));
        const string wrongKind = "Pick a folder or a .rar, .zip or .7z file";
        var isFolder = Directory.Exists(source);
        if (!isFolder && !File.Exists(source)) return Task.FromResult(Refuse("The folder or file cannot be read"));
        if (!isFolder && !Uploader.IsArchive(source)) return Task.FromResult(Refuse(wrongKind));
        current?.Cancel();
        var cts = new CancellationTokenSource(); current = cts;
        return currentTask = Run(source, isFolder, ignore ?? [], cts.Token);
    }

    public void Cancel() => current?.Cancel();
    public void Dispose() { current?.Cancel(); try { currentTask?.Wait(2000); } catch { } }
}
