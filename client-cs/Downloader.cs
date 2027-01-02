using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

public sealed class DownloadError(int status, string message) : Exception(message)
{
    public int Status = status;
    public bool Transient;
}

// Installs, updates and repairs games: a whole archive (.part, extracted) or a chunked build written in place.
public sealed class Downloader : IDisposable
{
    static readonly int[] BackoffMs = [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000];
    const int ProgressBytes = 1024 * 1024, ProgressMs = 1000, MaxBuildRestarts = 3, CheckpointMs = 10000, StallMs = 30000;
    static readonly HashSet<string> SkipExe = ["unins000.exe", "setup.exe", "install.exe", "redist.exe"];
    static readonly string[] Pending = ["queued", "downloading", "verifying", "extracting", "paused"];
    const string PendingSql = "('queued','downloading','verifying','extracting','paused')";

    sealed class Job
    {
        public CancellationTokenSource Ctrl = new();
        public string? Intent;
        public int Retry;
        public (string name, int pct)? Phase;
        public Task Done = Task.CompletedTask;
        public int PhasePct { set { if (Phase != null) Phase = (Phase.Value.name, value); } }
    }

    sealed class Fatal(string m) : Exception(m);
    sealed class Transient(string m) : Exception(m);

    readonly Services svc;
    readonly Db db;
    readonly string tmpDir, dataDir;
    readonly Func<string, bool> isRunning;
    readonly Action<string> onInstalled;
    readonly SaveOptions saveOptions = new();
    readonly Dictionary<long, Job> running = [];
    readonly object gate = new();
    bool stopped;

    Remote Remote => svc.Remote ?? throw new DownloadError(502, "Cannot reach server (0)");

    public Downloader(Services svc, Func<string, bool> isRunning, Action<string> onInstalled)
    {
        this.svc = svc; db = svc.Db; this.isRunning = isRunning; this.onInstalled = onInstalled;
        dataDir = Paths.DataDir; tmpDir = Path.Combine(dataDir, "tmp");
    }

    // ── small helpers ──

    Row? GetRow(long id) => db.One("SELECT * FROM downloads WHERE id = ?", id);
    string PartPath(string appid) => Path.Combine(tmpDir, GameUtil.SafeFilename(appid) + ".part");
    string KeepPath(string appid) => Path.Combine(tmpDir, GameUtil.SafeFilename(appid) + ".keep.json");
    string RecordPath(string appid) => Path.Combine(dataDir, "builds", GameUtil.SafeFilename(appid) + ".json");
    static long NowS => DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    static bool IsBuild(JsonObject m) => m["build"] is JsonValue v && v.TryGetValue<string>(out var s) && s != "";
    static string Str(JsonNode? n) => GameUtil.Str(n);
    static long Int(JsonNode? n) => n is JsonValue v ? (v.TryGetValue<long>(out var l) ? l : v.TryGetValue<double>(out var d) ? (long)d : long.TryParse(Str(n), out var p) ? p : 0) : 0;
    static long FileSize(string p) { try { return new FileInfo(p).Length; } catch { return 0; } }
    static void RmQuiet(string p) { try { File.Delete(p); } catch { } }
    static string DriveOf(string p) => (Path.GetPathRoot(Path.GetFullPath(p)) ?? "").ToLowerInvariant();
    static string FolderName(string name, string appid) => GameUtil.SafeFilename(name + "_" + appid);
    static string GameName(JsonObject m, string appid) => Str(m["name"]) is { Length: > 0 } n ? n : "App " + appid;
    static string Shortage(long need, long free) => $"Not enough disk space: need {need} bytes, free {free}";
    static bool SameFolder(string a, string b) => Fs.Canonical(a).Equals(Fs.Canonical(b), StringComparison.OrdinalIgnoreCase);

    static JsonObject? ParseManifest(string? json)
    {
        try { return JsonNode.Parse(json ?? "") as JsonObject; } catch { return null; }
    }

    // Below this an extraction is stopped.
    const long LowSpace = 32 * 1024 * 1024;

    // The unpacker answers its own "disk full, retry?" and goes on, so the free space is watched while it runs.
    static async Task WatchSpace(string root, CancellationToken ct, Func<CancellationToken, Task> fn)
    {
        using var full = CancellationTokenSource.CreateLinkedTokenSource(ct);
        using var done = new CancellationTokenSource();
        var filled = false;
        async Task<bool> Low() { try { return await FreeBytes(root) < LowSpace; } catch { return false; } }
        var watch = Task.Run(async () =>
        {
            while (!done.IsCancellationRequested)
            {
                if (await Low()) { filled = true; full.Cancel(); return; }
                try { await Task.Delay(500, done.Token); } catch (OperationCanceledException) { }
            }
        });
        try { await fn(full.Token); }
        catch (Exception e)
        {
            if (!ct.IsCancellationRequested && (filled || await Low())) throw new IOException("Not enough disk space on the game drive");
            throw DiskError(e);
        }
        finally { done.Cancel(); await watch; }
    }

    static Exception DiskError(Exception e)
    {
        if (e is IOException io && (io.HResult & 0xFFFF) == 112) return new IOException("Not enough disk space on the game drive");
        if (e is IOException io2 && ((io2.HResult & 0xFFFF) is 32 or 33)) return new IOException("Close the game, then retry");
        return e;
    }

    void SetRow(long id, params (string k, object? v)[] fields)
    {
        var sql = $"UPDATE downloads SET {string.Join(", ", fields.Select(f => f.k + " = ?"))} WHERE id = ?";
        db.Run(sql, [.. fields.Select(f => f.v), id]);
    }

    bool PendingOther(string appid, long id) => db.Any($"SELECT 1 FROM downloads WHERE appid = ? AND id != ? AND status IN {PendingSql}", appid, id);

    void RemovePart(string appid, long id)
    {
        if (PendingOther(appid, id)) return;
        if (db.Any("SELECT 1 FROM downloads WHERE appid = ? AND id > ? AND status = 'error'", appid, id)) return;
        RmQuiet(PartPath(appid));
        if (ReadKeep(appid)?["ours"] == null) RmQuiet(KeepPath(appid));
    }

    bool IsIdle() { lock (gate) return running.Count == 0 && !db.Any("SELECT 1 FROM downloads WHERE status = 'queued' LIMIT 1"); }

    Row? InstalledGame(string appid) => db.One("SELECT name, install_path, install_date, build_id FROM games WHERE appid = ?", appid);

    string? InstalledPath(string appid)
    {
        var p = InstalledGame(appid)?.SN("install_path") ?? "";
        return p != "" && Fs.IsAbsolute(p) ? p : null;
    }

    string? PreviousRoot(string appid)
    {
        var noted = db.Get(Saves.RootKey(appid), "");
        if (noted == "") noted = db.One("SELECT install_root FROM downloads WHERE appid = ? AND status = 'complete' AND install_root IS NOT NULL ORDER BY id DESC LIMIT 1", appid)?.SN("install_root") ?? "";
        if (noted != "") return noted;
        try { var r = Str((JsonNode.Parse(File.ReadAllText(RecordPath(appid))) as JsonObject)?["root"]); return r == "" ? null : r; } catch { return null; }
    }

    // ── manifest ──

    async Task<JsonObject> FetchManifestOnce(string appid, CancellationToken ct)
    {
        using var res = await Remote.Request("/api.php?action=manifest&appid=" + Uri.EscapeDataString(appid), ct: ct, timeoutMs: 5000)
            ?? throw new DownloadError(502, "Cannot reach server (0)") { Transient = true };
        if (await GameUtil.RefusalMessage(res) is { Length: > 0 } paused) throw new DownloadError((int)res.StatusCode, paused);
        if (!res.IsSuccessStatusCode)
        {
            if (res.StatusCode == HttpStatusCode.NotFound) throw new DownloadError(404, "Depot not found on server");
            throw new DownloadError(502, $"Cannot reach server ({(int)res.StatusCode})") { Transient = (int)res.StatusCode >= 500 };
        }
        JsonObject? body;
        try { body = JsonNode.Parse(await res.Content.ReadAsStringAsync(ct)) as JsonObject; } catch (Exception) when (!ct.IsCancellationRequested) { throw new DownloadError(502, "Invalid depot manifest from server"); }
        if (body == null || !GameUtil.Truthy(body["success"])) throw new DownloadError(502, "Invalid depot manifest from server");
        if (!GameUtil.Truthy(body["appid"])) throw new DownloadError(404, "Depot not found on server");
        if (Str(body["appid"]) != appid) throw new DownloadError(502, "Server sent the manifest of another appid");
        return body;
    }

    // ── disk space ──

    static async Task<long> FreeBytes(string p)
    {
        var cur = Path.GetFullPath(p);
        while (true)
        {
            try { return await Task.Run(() => new DriveInfo(Path.GetPathRoot(cur)!).AvailableFreeSpace); }
            catch { var parent = Path.GetDirectoryName(cur); if (parent == null || parent == cur) throw; cur = parent; }
        }
    }

    async Task<(long? free, long need, bool ok)> SpaceFor(string location, string appid, JsonObject m)
    {
        long? free = null; try { free = await FreeBytes(location); } catch { }
        if (IsBuild(m)) { var n = Int(m["install_size"]); return (free, n, free != null && free >= n); }
        var size = Int(m["size"]);
        var remaining = Math.Max(0, size - FileSize(PartPath(appid)));
        var shared = DriveOf(location) == DriveOf(tmpDir);
        var need = size > 0 ? size * 2 + (shared ? remaining : 0) : 0;
        var tmpFull = false;
        if (!shared && size > 0) { long t = 0; try { t = await FreeBytes(tmpDir); } catch { } tmpFull = t < remaining; }
        return (free, need, free != null && free >= need && !tmpFull);
    }

    public async Task<List<Dictionary<string, object?>>> Locations()
    {
        var main = Locs.Default(db);
        var list = new List<Dictionary<string, object?>>();
        foreach (var p in Locs.List(db))
        {
            long? free = null; try { free = await FreeBytes(p); } catch { }
            list.Add(new() { ["path"] = p, ["default"] = p == main, ["free"] = free });
        }
        return list;
    }

    public async Task<Dictionary<string, object?>> InstallOptions(string appid)
    {
        if (!GameUtil.IsAppId(appid)) throw new DownloadError(400, "Invalid appid");
        var m = await FetchManifestOnce(appid, default);
        var before = PreviousRoot(appid);
        var options = new List<Dictionary<string, object?>>();
        foreach (var l in Locs.List(db))
        {
            var (free, need, ok) = await SpaceFor(l, appid, m);
            options.Add(new()
            {
                ["path"] = l, ["default"] = l == Locs.Default(db), ["free"] = free, ["need"] = need,
                ["ok"] = ok && !Fs.IsSystemPath(l), ["previous"] = before != null && SameFolder(Path.GetDirectoryName(before) ?? "", l),
            });
        }
        return new() { ["installed"] = InstalledPath(appid), ["locations"] = options };
    }

    // ── queue ──

    long InsertRow(string appid, string name, long totalBytes, JsonObject manifest, string? kind = null, string? installRoot = null)
    {
        if (db.Any($"SELECT id FROM downloads WHERE appid = ? AND status IN {PendingSql}", appid)) throw new DownloadError(409, "Already queued or downloading");
        return db.Run("INSERT INTO downloads (appid, game_name, total_bytes, downloaded_bytes, status, started_at, manifest_json, kind, install_root) VALUES (?,?,?,0,?,?,?,?,?)",
            appid, name, totalBytes, "queued", NowS, manifest.ToJsonString(), kind, installRoot);
    }

    public async Task<long> Enqueue(string appid, string? location = null)
    {
        if (!GameUtil.IsAppId(appid)) throw new DownloadError(400, "Invalid appid");
        var m = await FetchManifestOnce(appid, default);
        var installRoot = InstalledPath(appid);
        if (installRoot == null && location != null)
        {
            if (!Locs.List(db).Contains(location)) throw new DownloadError(400, "Unknown install location");
            if (Fs.IsSystemPath(location)) throw new DownloadError(400, $"Download path not allowed: {location}");
            var (free, need, ok) = await SpaceFor(location, appid, m);
            if (!ok) throw new DownloadError(409, Shortage(need, free ?? 0));
            var before = PreviousRoot(appid);
            var reuse = before != null && SameFolder(Path.GetDirectoryName(before) ?? "", location) && Path.GetFileName(before).EndsWith("_" + GameUtil.SafeFilename(appid)) && Directory.Exists(before);
            installRoot = reuse ? before : Path.Combine(location, FolderName(GameName(m, appid), appid));
        }
        var id = InsertRow(appid, GameName(m, appid), Int(m["size"]), m, null, installRoot);
        var prev = db.One("SELECT manifest_json FROM downloads WHERE appid = ? AND id < ? AND manifest_json IS NOT NULL ORDER BY id DESC LIMIT 1", appid, id);
        var prevSha = Str(ParseManifest(prev?.SN("manifest_json"))?["sha256"]);
        if (prevSha != "" && Str(m["sha256"]) != "" && !prevSha.Equals(Str(m["sha256"]), StringComparison.OrdinalIgnoreCase)) RmQuiet(PartPath(appid));
        Log.Info($"Download queued: appid={appid} id={id}");
        Schedule();
        return id;
    }

    public async Task<long> Verify(string appid)
    {
        if (!GameUtil.IsAppId(appid)) throw new DownloadError(400, "Invalid appid");
        var g = InstalledGame(appid);
        if (g == null || InstalledPath(appid) == null) throw new DownloadError(404, "Game not installed");
        if (string.IsNullOrEmpty(g.SN("build_id"))) throw new DownloadError(409, "This game was installed from an archive: its files cannot be verified");
        var m = await FetchManifestOnce(appid, default);
        CheckVerifiable(appid, m);
        var id = InsertRow(appid, g.S("name"), 0, m, "verify", InstalledPath(appid));
        Log.Info($"Verify queued: appid={appid} id={id}");
        Schedule();
        return id;
    }

    void CheckVerifiable(string appid, JsonObject m)
    {
        if (Str(m["build"]) != InstalledGame(appid)?.SN("build_id")) throw new DownloadError(409, "A newer version is available: update the game first");
    }

    void Schedule()
    {
        long? next = null;
        lock (gate)
        {
            if (stopped || running.Count > 0) return;
            next = db.One("SELECT id FROM downloads WHERE status = 'queued' ORDER BY id ASC LIMIT 1")?.L("id");
            if (next == null) return;
            Start(next.Value);
        }
    }

    void Start(long id)
    {
        var job = new Job();
        running[id] = job;
        SetRow(id, ("status", "downloading"), ("error_msg", null));
        job.Done = Task.Run(async () =>
        {
            try { await Execute(id, job); }
            finally { lock (gate) running.Remove(id); Schedule(); }
        });
    }

    // ── saves protection during an install ──

    JsonObject? ReadKeep(string appid)
    {
        try { return JsonNode.Parse(File.ReadAllText(KeepPath(appid))) as JsonObject; } catch { return null; }
    }
    static string Stamp(string f) { var fi = new FileInfo(f); return fi.Exists ? $"{fi.Length}:{new DateTimeOffset(fi.LastWriteTimeUtc).ToUnixTimeMilliseconds()}" : ""; }

    sealed class Kept
    {
        public List<string> Keep = [], Exclude = [];
        public Func<Task> Failed = () => Task.CompletedTask;
        public Action Done = () => { };
    }

    async Task<Kept> KeepForExtract(string appid, string installRoot, List<string> patterns)
    {
        Task<List<string>> Files() => Saves.SaveFiles(installRoot, patterns, saveOptions);
        var note = ReadKeep(appid);
        if (note != null && Str(note["root"]) != installRoot) note = null;
        var kept = note?["keep"] is JsonArray ka ? ka.Select(x => Str(x).ToLowerInvariant()).ToHashSet() : null;
        var oursMap = note?["ours"] as JsonObject;
        bool Ours(string f) => kept != null ? !kept.Contains(f.ToLowerInvariant()) : oursMap != null && Str(oursMap[f.ToLowerInvariant()]) == Stamp(f);
        var keep = (await Files()).Where(f => !Ours(f)).ToList();
        void Write(JsonObject what)
        {
            Directory.CreateDirectory(tmpDir);
            what["root"] = installRoot;
            File.WriteAllText(KeepPath(appid), what.ToJsonString());
        }
        Write(new JsonObject { ["keep"] = new JsonArray(keep.Select(k => (JsonNode)JsonValue.Create(k)!).ToArray()) });
        return new Kept
        {
            Keep = keep,
            Exclude = keep.Where(f => Fs.SameOrInside(Fs.Canonical(f), Fs.Canonical(installRoot))).Select(f => Path.GetRelativePath(installRoot, f).Replace('\\', '/')).ToList(),
            Failed = async () =>
            {
                var theirs = keep.Select(k => k.ToLowerInvariant()).ToHashSet();
                var left = (await Files()).Where(f => !theirs.Contains(f.ToLowerInvariant())).ToList();
                var ours = new JsonObject(); foreach (var f in left) ours[f.ToLowerInvariant()] = Stamp(f);
                Write(new JsonObject { ["ours"] = ours });
            },
            Done = () => RmQuiet(KeepPath(appid)),
        };
    }

    bool KeepTrying() => db.Get("auto_resume", "1") == "1";
    string RetryText(int n) => KeepTrying() ? $"attempt {n}" : $"{n}/{BackoffMs.Length}";

    // ── executing a row ──

    async Task Execute(long id, Job job)
    {
        var appid = GetRow(id)?.S("appid") ?? "";
        try { await Run(id, job); }
        catch (Exception e)
        {
            if (job.Ctrl.IsCancellationRequested || job.Intent != null)
            {
                if (job.Intent == "pause") { SetRow(id, ("status", "paused")); Log.Info($"[dl#{id}] paused"); }
                else if (job.Intent == "cancel") { RemovePart(appid, id); SetRow(id, ("status", "canceled"), ("finished_at", NowS)); Log.Info($"[dl#{id}] canceled"); }
                return;
            }
            Log.Error($"[dl#{id}] {e.Message}");
            try
            {
                SetRow(id, ("status", "error"), ("error_msg", e.Message), ("finished_at", NowS));
                if (e.Message.StartsWith("Not enough disk space"))
                    Notify("download_failed", new Dictionary<string, object?> { ["name"] = GetRow(id)?.S("game_name"), ["appid"] = appid, ["error"] = e.Message }, NowS);
            }
            catch { }
        }
    }

    async Task CheckSpace(string downloadPath, string part, long size)
    {
        if (size <= 0) return;
        var remaining = Math.Max(0, size - FileSize(part));
        if (DriveOf(downloadPath) == DriveOf(tmpDir))
        {
            var need = size * 2 + remaining; var free = await FreeBytes(downloadPath);
            if (free < need) throw new IOException(Shortage(need, free));
            return;
        }
        var dlFree = await FreeBytes(downloadPath);
        if (dlFree < size * 2) throw new IOException(Shortage(size * 2, dlFree));
        var tmpFree = await FreeBytes(tmpDir);
        if (tmpFree < remaining) throw new IOException(Shortage(remaining, tmpFree));
    }

    Action<long, bool> ProgressWriter(long id)
    {
        long lastBytes = 0, lastT = 0;
        return (bytes, force) =>
        {
            var t = Environment.TickCount64;
            if (!force && bytes - lastBytes < ProgressBytes && t - lastT < ProgressMs) return;
            lastBytes = bytes; lastT = t;
            SetRow(id, ("downloaded_bytes", bytes));
        };
    }

    sealed class DlState { public bool Restarted, Progressed; }

    async Task DownloadOnce(long id, Job job, string appid, long size, DlState state)
    {
        var part = PartPath(appid);
        var report = ProgressWriter(id);
        var partSize = FileSize(part);
        if (size > 0 && partSize > size) { RmQuiet(part); partSize = 0; }
        if (size > 0 && partSize == size) { job.Retry = 0; report(partSize, true); return; }
        var headers = partSize > 0 ? new Dictionary<string, string> { ["Range"] = $"bytes={partSize}-" } : null;
        using var res = await Remote.Request("/api.php?action=download&appid=" + Uri.EscapeDataString(appid), headers: headers, ct: job.Ctrl.Token, timeoutMs: 30000)
            ?? throw new IOException("cannot reach server");
        async Task Restart(string why)
        {
            if (state.Restarted) throw new Fatal($"Download failed: {why}");
            state.Restarted = true; RmQuiet(part);
            await DownloadOnce(id, job, appid, size, state);
        }
        if ((int)res.StatusCode == 416) { await Restart("HTTP 416"); return; }
        if (await GameUtil.RefusalMessage(res) is { Length: > 0 } paused) throw new Fatal(paused);
        if ((int)res.StatusCode >= 500) throw new IOException($"HTTP {(int)res.StatusCode}");
        if (res.StatusCode != HttpStatusCode.OK && res.StatusCode != HttpStatusCode.PartialContent) throw new Fatal($"Download failed: HTTP {(int)res.StatusCode}");
        var append = false;
        if (res.StatusCode == HttpStatusCode.PartialContent)
        {
            var cr = res.Content.Headers.ContentRange;
            if (cr != null && cr.From != partSize) { await Restart("unexpected Content-Range"); return; }
            append = partSize > 0;
        }
        var baseBytes = append ? partSize : 0; long received = 0;
        Directory.CreateDirectory(tmpDir);
        try
        {
            await using var inp = await res.Content.ReadAsStreamAsync(job.Ctrl.Token);
            await using var outp = new FileStream(part, append ? FileMode.Append : FileMode.Create, FileAccess.Write, FileShare.Read);
            var buf = new byte[256 * 1024]; int n;
            while ((n = await inp.ReadAsync(buf, job.Ctrl.Token)) > 0)
            {
                await outp.WriteAsync(buf.AsMemory(0, n), job.Ctrl.Token);
                received += n; state.Progressed = true; job.Retry = 0;
                try { report(baseBytes + received, false); } catch { }
            }
        }
        catch (UnauthorizedAccessException e) { throw new Fatal(e.Message); }
        catch (IOException e) when (e.InnerException is not System.Net.Sockets.SocketException && (e.HResult & 0xFFFF) is 112 or 5 or 32 or 33 or 19) { throw new Fatal(e.Message); }
        report(baseBytes + received, true);
        if (size > 0 && FileSize(part) < size) throw new IOException("connection closed early");
    }

    async Task DownloadPhase(long id, Job job, string appid, long size)
    {
        var state = new DlState(); var failures = 0;
        while (true)
        {
            try { await DownloadOnce(id, job, appid, size, state); return; }
            catch (Exception e)
            {
                if (job.Ctrl.IsCancellationRequested) throw;
                if (e is Fatal) throw;
                if (state.Progressed) failures = 0;
                state.Progressed = false;
                if (failures >= BackoffMs.Length && !KeepTrying()) throw new IOException($"Download failed: {e.Message}");
                Log.Warn($"[dl#{id}] transient failure ({e.Message}); retry {RetryText(failures + 1)}");
                job.Retry = failures + 1;
                await Task.Delay(BackoffMs[Math.Min(failures++, BackoffMs.Length - 1)], job.Ctrl.Token);
            }
        }
    }

    async Task<JsonObject> AcquireManifest(long id, Job job, Row row)
    {
        var ct = job.Ctrl.Token; var appid = row.S("appid");
        if (!GameUtil.IsAppId(appid)) throw new IOException("Invalid appid");
        var parsed = ParseManifest(row.SN("manifest_json"));
        var stored = parsed != null && Str(parsed["appid"]) == appid ? parsed : null;
        void Persist(JsonObject m)
        {
            if (IsBuild(m)) SetRow(id, ("manifest_json", m.ToJsonString()));
            else SetRow(id, ("manifest_json", m.ToJsonString()), ("total_bytes", Int(m["size"])));
        }
        if (stored != null)
        {
            JsonObject fresh;
            try { fresh = await FetchManifestOnce(appid, ct); }
            catch (DownloadError e) when (!ct.IsCancellationRequested && e.Transient) { Log.Warn($"[dl#{id}] server unreachable; using stored manifest"); return stored; }
            if (Str(fresh["sha256"]).ToLowerInvariant() != Str(stored["sha256"]).ToLowerInvariant()) RmQuiet(PartPath(appid));
            Persist(fresh);
            if (IsBuild(fresh) && !IsBuild(stored)) SetRow(id, ("downloaded_bytes", 0));
            return fresh;
        }
        for (int failures = 0; ; failures++)
        {
            try { var m = await FetchManifestOnce(appid, ct); job.Retry = 0; Persist(m); return m; }
            catch (DownloadError e) when (!ct.IsCancellationRequested && e.Transient && (failures < BackoffMs.Length || KeepTrying()))
            {
                job.Retry = failures + 1;
                await Task.Delay(BackoffMs[Math.Min(failures, BackoffMs.Length - 1)], ct);
            }
        }
    }

    void ForgetChunks(string appid, string installRoot)
    {
        FileList? installed = null;
        try { installed = Builds.ReadInstalled(RecordPath(appid), installRoot); } catch { }
        if (installed == null) return;
        foreach (var f in installed.Files) f.Chunks = null;
        Builds.WriteInstalled(RecordPath(appid), installRoot, installed);
    }

    FileList? InstalledList(long id, string appid, string installRoot)
    {
        try { return Builds.ReadInstalled(RecordPath(appid), installRoot); }
        catch (Exception e)
        {
            var fromBuild = !string.IsNullOrEmpty(db.One("SELECT build_id FROM games WHERE appid = ?", appid)?.SN("build_id"));
            var msg = $"[dl#{id}] {e.Message}; files this build removes stay on disk";
            if (fromBuild) Log.Error(msg); else Log.Warn(msg);
            return null;
        }
    }

    // ── installed game bookkeeping ──

    public static string? FindFirstExe(string dir)
    {
        var stack = new Stack<string>(); stack.Push(dir);
        while (stack.Count > 0)
        {
            var cur = stack.Pop();
            string[] names;
            try { names = Directory.GetFileSystemEntries(cur).Select(Path.GetFileName).OrderBy(x => x, StringComparer.Ordinal).ToArray()!; } catch { continue; }
            foreach (var f in names)
            {
                var p = Path.Combine(cur, f);
                if (Directory.Exists(p)) { stack.Push(p); continue; }
                if (!File.Exists(p)) continue;
                if (Path.GetExtension(f).Equals(".exe", StringComparison.OrdinalIgnoreCase) && !SkipExe.Contains(f.ToLowerInvariant())) return p;
            }
        }
        return null;
    }

    public static string ResolveExe(string installRoot, JsonObject manifest)
    {
        var cmds = (manifest["launch_commands"] as JsonArray)?.OfType<JsonObject>().ToList() ?? [];
        var cmd = cmds.FirstOrDefault(c => GameUtil.Truthy(c["primary"])) ?? cmds.FirstOrDefault();
        if (cmd != null)
        {
            var rel = Regex.Replace(Str(cmd["exe_path"]), @"^[\\/]+|[\\/]+$", "");
            var name = Str(cmd["exe_name"]);
            if (name != "")
            {
                var p = Path.GetFullPath(Path.Combine(installRoot, rel, name));
                if (Fs.SameOrInside(Fs.Canonical(p), Fs.Canonical(installRoot)) && File.Exists(p)) return p;
            }
        }
        return FindFirstExe(installRoot) ?? "";
    }

    public static void AdoptOldIds(Db db, string appid, JsonObject manifest)
    {
        var installed = db.One("SELECT install_path FROM games WHERE appid = ?", appid);
        var old = installed != null ? Identity.NemirFile(installed.SN("install_path") ?? "", manifest["nemir_settings_path"] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null) : null;
        if (old != null) Identity.EnsureGameIdentity(db, appid, old);
    }

    public static void ApplySavedFiles(Db db, string appid, string installRoot, JsonObject manifest, string tag)
    {
        var (_, skipped) = Overrides.Apply(installRoot, manifest["file_overrides"]);
        foreach (var (path, reason) in skipped) Log.Warn($"{tag} saved file skipped: {path} ({reason})");
        if (Identity.NemirFile(installRoot, manifest["nemir_settings_path"] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null) != null) Identity.EnsureGameIdentity(db, appid);
    }

    public static void RefreshExe(Db db, string appid, string installRoot, JsonObject manifest)
    {
        var current = db.One("SELECT exe_path FROM games WHERE appid = ?", appid)?.SN("exe_path") ?? "";
        if (!(manifest["launch_commands"] is JsonArray { Count: > 0 }) && current != "" && File.Exists(current)) return;
        var exe = ResolveExe(installRoot, manifest);
        if (exe != "") db.Run("UPDATE games SET exe_path = ? WHERE appid = ?", exe, appid);
    }

    static bool IsJson(string file) { try { JsonNode.Parse(File.ReadAllText(file).TrimStart('\uFEFF')); return true; } catch { return false; } }
    static bool SameBytes(string a, string b) { try { return File.ReadAllBytes(a).AsSpan().SequenceEqual(File.ReadAllBytes(b)); } catch { return false; } }

    void Notify(string type, object data, long ts)
    {
        var id = db.Run("INSERT INTO notifications (type, data_json, timestamp, is_read) VALUES (?,?,?,0)", type, JsonSerializer.Serialize(data), ts);
        svc.Push("notification", new Dictionary<string, object?> { ["id"] = id, ["type"] = type, ["data"] = data, ["timestamp"] = ts });
    }

    void MarkIncomplete(string appid, string installRoot)
    {
        var g = db.One("SELECT install_path FROM games WHERE appid = ?", appid);
        var p = g?.SN("install_path") ?? "";
        if (p != "" && SameFolder(p, installRoot)) db.Run("UPDATE games SET incomplete = 1 WHERE appid = ?", appid);
    }

    void RefuseWhileRunning(string appid) { if (isRunning(appid)) throw new IOException("Close the game, then retry"); }

    async Task<List<string>> SavePatterns(string appid, JsonObject manifest)
    {
        var listed = (manifest["save_paths"] as JsonArray)?.Where(x => x is JsonValue v && v.TryGetValue<string>(out _)).Select(Str).ToList() ?? [];
        return Saves.RememberSavePaths(db, appid, listed.Concat(await Saves.BackupPaths(appid)));
    }

    async Task FinishInstall(long id, Job job, Row row, JsonObject manifest, string installRoot, string? build, long bytes, string? part, List<string> patterns, List<string> existing)
    {
        var appid = row.S("appid");
        var before = InstalledGame(appid);
        // A library entry that was never installed (Black Market "Add to library") is as new as no entry.
        var isNew = before == null || ((before.SN("install_path") ?? "") == "" && before["install_date"] == null);
        var release = await Saves.HoldSaves(appid, installRoot, patterns, existing, saveOptions);
        try
        {
            ApplySavedFiles(db, appid, installRoot, manifest, $"[dl#{id}]");
            var steps = manifest["install_steps"];
            job.Phase = steps is JsonArray { Count: > 0 } ? ("installing", 100) : part != null ? ("extracting", 100) : null;
            await InstallSteps.RunAll(steps, installRoot, line => Log.Info($"[dl#{id}] {line}"), job.Ctrl.Token);
            job.Ctrl.Token.ThrowIfCancellationRequested();
        }
        finally { await release(); }

        var exePath = ResolveExe(installRoot, manifest);
        var ts = NowS;
        object? version = manifest["version"] == null ? null : Str(manifest["version"]);
        db.Run(@"INSERT INTO games (appid, name, install_path, exe_path, install_date, server_appid, version, manifest_json, update_available, build_id, incomplete)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0)
                 ON CONFLICT(appid) DO UPDATE SET name = excluded.name, install_path = excluded.install_path, exe_path = excluded.exe_path,
                   install_date = excluded.install_date, server_appid = excluded.server_appid, version = excluded.version, manifest_json = excluded.manifest_json,
                   update_available = 0, build_id = excluded.build_id, incomplete = 0",
            appid, row.S("game_name"), installRoot, exePath, ts, appid, version, manifest.ToJsonString(), build);
        await GameSync.CacheGame(svc, appid);

        Notify("download_complete", new Dictionary<string, object?> { ["name"] = row.S("game_name"), ["appid"] = appid, ["path"] = installRoot }, ts);
        if (db.Get("shortcut_" + appid, "") == "1") { db.Set("shortcut_" + appid, ""); try { onInstalled(appid); } catch (Exception e) { Log.Warn("shortcut: " + e.Message); } }
        if (isNew && existing.Count > 0)
        {
            string? older = null; try { older = await Saves.OlderBackup(appid); } catch { }
            db.Set(Saves.AskKey(appid), older ?? "1");
            Notify("saves_found", new Dictionary<string, object?> { ["name"] = row.S("game_name"), ["appid"] = appid }, ts);
        }
        else if (isNew) db.Set(Saves.AskKey(appid), "");

        SetRow(id, ("status", "complete"), ("finished_at", ts), ("downloaded_bytes", Math.Max(bytes, 0)));
        if (part != null) RmQuiet(part);
        Log.Info($"[dl#{id}] complete: {row.S("game_name")} -> {installRoot}");
    }

    Func<string, string, bool> ReplacedByFume(string appid, JsonObject manifest)
    {
        var overrides = ((manifest["file_overrides"] as JsonArray) ?? []).Select(o => Str((o as JsonObject)?["path"]).Replace('\\', '/').ToLowerInvariant()).ToHashSet();
        var generated = Path.Combine(dataDir, "games", GameUtil.SafeFilename(appid), "steam_settings");
        var nemir = Regex.Replace(Str(manifest["nemir_settings_path"]), @"^[\\/]+|[\\/]+$", "").Replace('\\', '/').ToLowerInvariant();
        return (rel, target) =>
        {
            var key = rel.ToLowerInvariant();
            if (overrides.Contains(key)) return true;
            if (nemir != "" && key.EndsWith("nemirtingasepicemu.json") && (nemir == "." || key.StartsWith(nemir + "/"))) return IsJson(target);
            var own = Regex.Match(rel, @"(?:^|/)steam_settings/(.+)$", RegexOptions.IgnoreCase);
            return own.Success && SameBytes(Path.Combine(generated, own.Groups[1].Value), target);
        };
    }

    async Task FinishVerify(long id, Row row, JsonObject manifest, string installRoot, long bytes, long repaired, List<string> patterns, List<string> existing)
    {
        var appid = row.S("appid");
        if (!isRunning(appid))
        {
            var was = db.One("SELECT incomplete FROM games WHERE appid = ?", appid)?.L("incomplete") ?? 0;
            MarkIncomplete(appid, installRoot);
            try
            {
                var release = await Saves.HoldSaves(appid, installRoot, patterns, existing, saveOptions);
                try { ApplySavedFiles(db, appid, installRoot, manifest, $"[dl#{id}]"); } finally { await release(); }
            }
            finally { db.Run("UPDATE games SET incomplete = ? WHERE appid = ?", was, appid); }
        }
        var ts = NowS;
        db.Run("UPDATE games SET incomplete = 0, manifest_json = ? WHERE appid = ?", manifest.ToJsonString(), appid);
        RefreshExe(db, appid, installRoot, manifest);
        Notify("verify_complete", new Dictionary<string, object?> { ["name"] = row.S("game_name"), ["appid"] = appid, ["repaired"] = repaired }, ts);
        SetRow(id, ("status", "complete"), ("finished_at", ts), ("downloaded_bytes", Math.Max(bytes, 0)), ("repaired", repaired));
        Log.Info($"[dl#{id}] verified: {row.S("game_name")}, {repaired} file(s) repaired");
    }

    async Task Run(long id, Job job)
    {
        var row = GetRow(id)!; var appid = row.S("appid");
        await Saves.RecoverSaves(appid, saveOptions);
        var installed = InstalledPath(appid);
        var rootGiven = row.SN("install_root");
        var baseDir = installed ?? (!string.IsNullOrEmpty(rootGiven) ? Path.GetDirectoryName(rootGiven)! : Locs.Default(db));
        if (Fs.IsSystemPath(baseDir)) throw new IOException($"Download path not allowed: {baseDir}");
        var manifest = await AcquireManifest(id, job, row);
        var installRoot = installed ?? (!string.IsNullOrEmpty(rootGiven) ? rootGiven : Path.Combine(baseDir, FolderName(row.S("game_name"), appid)));
        SetRow(id, ("install_root", installRoot));
        if (row.SN("kind") == "verify") CheckVerifiable(appid, manifest);
        if (IsBuild(manifest)) { await RunBuild(id, job, row, manifest, installRoot); return; }
        var size = Int(manifest["size"]); var part = PartPath(appid);
        Directory.CreateDirectory(tmpDir);
        SetRow(id, ("rar_temp_path", part), ("total_bytes", size));
        await CheckSpace(installRoot, part, size);
        Log.Info($"[dl#{id}] downloading appid={appid} name={row.S("game_name")}");

        var expected = Str(manifest["sha256"]).ToLowerInvariant();
        for (int attempt = 0; ; attempt++)
        {
            await DownloadPhase(id, job, appid, size);
            if (expected == "") { Log.Warn($"[dl#{id}] manifest has no sha256; skipping verification"); break; }
            SetRow(id, ("status", "verifying"));
            job.Phase = ("verifying", 0);
            var whole = Math.Max(1, FileSize(part)); long hashed = 0;
            string actual;
            using (var h = SHA256.Create())
            await using (var fs = new FileStream(part, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                var buf = new byte[1024 * 1024]; int n;
                while ((n = await fs.ReadAsync(buf, job.Ctrl.Token)) > 0)
                {
                    h.TransformBlock(buf, 0, n, null, 0); hashed += n;
                    job.PhasePct = (int)Math.Min(100, hashed * 100 / whole);
                }
                h.TransformFinalBlock([], 0, 0);
                actual = Convert.ToHexStringLower(h.Hash!);
            }
            job.Phase = null;
            if (actual == expected) break;
            RmQuiet(part);
            SetRow(id, ("downloaded_bytes", 0));
            if (attempt >= 1) throw new IOException("Checksum mismatch");
            Log.Warn($"[dl#{id}] checksum mismatch; restarting download once");
            SetRow(id, ("status", "downloading"));
        }

        RefuseWhileRunning(appid);
        var patterns = await SavePatterns(appid, manifest);
        SetRow(id, ("status", "extracting"));
        await Saves.BackupBeforeInstall(appid, installRoot, patterns, saveOptions);
        RefuseWhileRunning(appid);
        MarkIncomplete(appid, installRoot);
        var kept = await KeepForExtract(appid, installRoot, patterns);
        AdoptOldIds(db, appid, manifest);
        ForgetChunks(appid, installRoot);
        Directory.CreateDirectory(installRoot);
        job.Phase = ("extracting", 0);
        try
        {
            await WatchSpace(installRoot, job.Ctrl.Token, ct => Archive.Extract(part, installRoot, pct => job.PhasePct = pct, ct, kept.Exclude));
            await FinishInstall(id, job, row, manifest, installRoot, null, size, part, patterns, kept.Keep);
        }
        catch (Exception)
        {
            try { await kept.Failed(); } catch (Exception err) { Log.Warn($"[dl#{id}] {err.Message}"); }
            throw;
        }
        kept.Done();
    }

    // ── chunked builds ──

    async Task<T> WithRetries<T>(long id, Job job, CancellationToken ct, Func<Task<T>> fn)
    {
        for (int failures = 0; ;)
        {
            try { var o = await fn(); job.Retry = 0; return o; }
            catch (Exception e) when (e is Transient)
            {
                if (ct.IsCancellationRequested) throw new OperationCanceledException(ct);
                if (failures >= BackoffMs.Length && !KeepTrying()) throw new IOException($"Download failed: {e.Message}");
                Log.Warn($"[dl#{id}] transient failure ({e.Message}); retry {RetryText(failures + 1)}");
                job.Retry = failures + 1;
                await Task.Delay(BackoffMs[Math.Min(failures++, BackoffMs.Length - 1)], ct);
            }
        }
    }

    async Task<byte[]> FetchBuildPart(string url, long limit, CancellationToken ct)
    {
        using var stall = new CancellationTokenSource();
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, stall.Token);
        void Arm() { try { stall.CancelAfter(StallMs); } catch { } }
        Arm();
        try
        {
            using var res = await Remote.Request(url, ct: linked.Token, timeoutMs: 30000) ?? throw new Transient("cannot reach server");
            if (res.StatusCode != HttpStatusCode.OK)
            {
                if (await GameUtil.RefusalMessage(res) is { Length: > 0 } paused) throw new Fatal(paused);
                if (res.StatusCode == HttpStatusCode.NotFound) throw new BuildChanged();
                if ((int)res.StatusCode >= 500) throw new Transient($"HTTP {(int)res.StatusCode}");
                throw new Fatal($"Download failed: HTTP {(int)res.StatusCode}");
            }
            try
            {
                await using var s = await res.Content.ReadAsStreamAsync(linked.Token);
                using var ms = new MemoryStream(); var buf = new byte[81920]; int n;
                while (ms.Length <= limit && (n = await s.ReadAsync(buf, linked.Token)) > 0) { ms.Write(buf, 0, n); Arm(); }
                return ms.ToArray();
            }
            catch (Exception e) when (e is IOException or HttpRequestException) { throw new Transient(e.Message); }
        }
        catch (OperationCanceledException) when (stall.IsCancellationRequested && !ct.IsCancellationRequested) { throw new Transient("the server stopped sending"); }
    }

    Task<FileList> FetchList(long id, Job job, string appid, string build)
    {
        var ct = job.Ctrl.Token;
        return WithRetries(id, job, ct, async () => Builds.ParseList(await FetchBuildPart("/api.php?action=filelist&appid=" + Uri.EscapeDataString(appid), Builds.MaxListBytes, ct), build));
    }

    Task<byte[]> FetchChunk(long id, Job job, string appid, Builds.PlanChunk chunk, CancellationToken ct) =>
        WithRetries(id, job, ct, () => FetchBuildPart($"/api.php?action=chunk&appid={Uri.EscapeDataString(appid)}&hash={chunk.Hash}", chunk.Stored, ct));

    async Task RunBuild(long id, Job job, Row row, JsonObject manifest, string installRoot)
    {
        var appid = row.S("appid"); var verifying = row.SN("kind") == "verify";
        var repaired = row.L("repaired"); var ct = job.Ctrl.Token;
        var record = RecordPath(appid); var adopted = false;
        long done = GetRow(id)?.L("downloaded_bytes") ?? 0;
        Log.Info($"[dl#{id}] downloading build appid={appid} name={row.S("game_name")}");
        for (int restarts = 0; ; restarts++)
        {
            try
            {
                var list = await FetchList(id, job, appid, Str(manifest["build"]));
                var installed = InstalledList(id, appid, installRoot);
                job.Phase = (verifying ? "verifying" : "checking", 0);
                var patterns = await SavePatterns(appid, manifest);
                var isSave = Saves.InstallSaveMatcher(patterns);
                var plan = await Builds.PlanBuild(list, installed, installRoot, ct, pct => job.PhasePct = pct, isSave, verifying, verifying ? ReplacedByFume(appid, manifest) : null);
                job.Phase = null;
                var baseDone = done;
                SetRow(id, ("total_bytes", baseDone + plan.Bytes), ("downloaded_bytes", baseDone));
                if (plan.WriteBytes > 0) { var free = await FreeBytes(installRoot); if (free < plan.WriteBytes) throw new IOException(Shortage(plan.WriteBytes, free)); }
                if (!verifying) { RefuseWhileRunning(appid); await Saves.BackupBeforeInstall(appid, installRoot, patterns, saveOptions); }
                var existing = await Saves.SaveFiles(installRoot, patterns, saveOptions);
                if (!adopted) AdoptOldIds(db, appid, manifest);
                adopted = true;
                if (!verifying || plan.Touched.Count > 0) { RefuseWhileRunning(appid); MarkIncomplete(appid, installRoot); }
                var pending = Builds.PendingList(installed, list, plan, installRoot);
                Builds.WriteInstalled(record, installRoot, pending);
                Directory.CreateDirectory(installRoot);
                var report = ProgressWriter(id);
                var written = new List<string>(); long saved = Environment.TickCount64;
                void Save()
                {
                    saved = Environment.TickCount64;
                    try { Builds.WriteInstalled(record, installRoot, Builds.Checkpoint(pending, list, written)); }
                    catch (Exception err) { Log.Warn($"[dl#{id}] could not record the files already written: {err.Message}"); }
                }
                try
                {
                    await Builds.ApplyBuild(list, plan, installRoot, (c, s) => FetchChunk(id, job, appid, c, s), ct,
                        n => { done += n; report(done, false); },
                        rel =>
                        {
                            written.Add(rel);
                            if (verifying) SetRow(id, ("repaired", ++repaired));
                            if (Environment.TickCount64 - saved >= CheckpointMs) Save();
                        });
                }
                catch (Exception)
                {
                    try { report(done, true); } catch { }
                    if (written.Count > 0) Save();
                    throw;
                }
                report(done, true);
                Builds.WriteInstalled(record, installRoot, list);
                if (verifying) { await FinishVerify(id, row, manifest, installRoot, done, repaired, patterns, existing); return; }
                if (manifest["install_steps"] is JsonArray { Count: > 0 }) SetRow(id, ("status", "extracting"));
                await FinishInstall(id, job, row, manifest, installRoot, Str(manifest["build"]), done, null, patterns, existing);
                return;
            }
            catch (Exception e)
            {
                job.Phase = null;
                if (ct.IsCancellationRequested || e is not BuildChanged) throw DiskError(e);
                if (restarts >= MaxBuildRestarts) throw new IOException("The game changed on the server too often; retry later");
                Log.Warn($"[dl#{id}] the build changed on the server; fetching the new file list");
                manifest = await AcquireManifest(id, job, GetRow(id)!);
                if (verifying) CheckVerifiable(appid, manifest);
                if (!IsBuild(manifest)) throw new IOException("The game changed on the server; retry");
            }
        }
    }

    // ── control ──

    public bool Pause(long id)
    {
        Job? job; lock (gate) running.TryGetValue(id, out job);
        if (job != null) { job.Intent = "pause"; job.Ctrl.Cancel(); return true; }
        var row = GetRow(id);
        if (row == null || row.S("status") != "queued") return false;
        SetRow(id, ("status", "paused"));
        return true;
    }

    bool Requeue(Row row)
    {
        if (PendingOther(row.S("appid"), row.L("id"))) throw new DownloadError(409, "Already queued or downloading");
        SetRow(row.L("id"), ("status", "queued"), ("error_msg", null), ("finished_at", null));
        Schedule();
        return true;
    }

    bool IsRunningId(long id) { lock (gate) return running.ContainsKey(id); }
    public bool Resume(long id) { var row = GetRow(id); return row != null && !IsRunningId(id) && row.S("status") == "paused" && Requeue(row); }
    public bool Retry(long id) { var row = GetRow(id); return row != null && !IsRunningId(id) && row.S("status") == "error" && Requeue(row); }

    public bool Cancel(long id)
    {
        Job? job; lock (gate) running.TryGetValue(id, out job);
        if (job != null) { job.Intent = "cancel"; job.Ctrl.Cancel(); return true; }
        var row = GetRow(id);
        if (row == null || row.S("status") is "complete" or "canceled") return false;
        RemovePart(row.S("appid"), id);
        SetRow(id, ("status", "canceled"), ("finished_at", NowS));
        return true;
    }

    // Cancels whatever is pending for the game and waits until nothing writes into its folder any more.
    public async Task CancelApp(string appid)
    {
        var ids = db.All($"SELECT id FROM downloads WHERE appid = ? AND status IN {PendingSql}", appid).Select(r => r.L("id")).ToList();
        List<Task> jobs; lock (gate) jobs = ids.Where(running.ContainsKey).Select(i => running[i].Done).ToList();
        foreach (var i in ids) Cancel(i);
        await Task.WhenAll(jobs);
    }

    public void ClearHistory()
    {
        var gone = db.All("SELECT DISTINCT appid FROM downloads WHERE status IN ('complete','error','canceled')");
        foreach (var g in gone)
        {
            var appid = g.S("appid");
            Saves.RememberSavePaths(db, appid);
            var root = PreviousRoot(appid);
            if (root != null) db.Set(Saves.RootKey(appid), root);
        }
        db.Run("DELETE FROM downloads WHERE status IN ('complete','error','canceled')");
        foreach (var g in gone) if (!db.Any("SELECT 1 FROM downloads WHERE appid = ?", g.S("appid"))) RmQuiet(PartPath(g.S("appid")));
    }

    // With auto resume on the retries go on for good, so there is no maximum to show.
    public (int attempt, int? max)? RetryState(long id) { lock (gate) return running.TryGetValue(id, out var j) && j.Retry > 0 ? (j.Retry, KeepTrying() ? null : BackoffMs.Length) : null; }
    public (string name, int pct)? PhaseState(long id) { lock (gate) return running.TryGetValue(id, out var j) ? j.Phase : null; }

    // How far the download in progress is, 0..1; -1 when there is none.
    public double Progress()
    {
        lock (gate)
        {
            foreach (var (id, job) in running)
            {
                var r = GetRow(id);
                if (r == null || r.S("status") is not ("downloading" or "verifying" or "extracting")) continue;
                var done = job.Phase is { } phase ? phase.pct / 100.0 : (r.LN("downloaded_bytes") ?? 0) / (double)Math.Max(1, r.LN("total_bytes") ?? 0);
                return Math.Clamp(done, 0, 1);
            }
        }
        return -1;
    }

    public bool Active() => db.Count("SELECT COUNT(*) AS n FROM downloads WHERE status IN ('queued','downloading','verifying','extracting')") > 0;

    public async Task ResumePending()
    {
        await Saves.RecoverAllSaves(saveOptions);
        foreach (var r in db.All("SELECT id, appid, status, manifest_json FROM downloads WHERE status IN ('queued','downloading','verifying','extracting') ORDER BY id"))
        {
            if (IsRunningId(r.L("id"))) continue;
            var build = IsBuild(ParseManifest(r.SN("manifest_json")) ?? []);
            if (r.S("status") == "extracting" && !build && !File.Exists(PartPath(r.S("appid"))))
            {
                SetRow(r.L("id"), ("status", "error"), ("error_msg", "Interrupted"), ("finished_at", NowS));
                continue;
            }
            SetRow(r.L("id"), ("status", "queued"));
        }
        Schedule();
    }

    public void Dispose()
    {
        List<Job> jobs;
        lock (gate) { stopped = true; jobs = [.. running.Values]; }
        foreach (var j in jobs) { j.Intent = "stop"; j.Ctrl.Cancel(); }
        try { Task.WaitAll(jobs.Select(j => j.Done).ToArray(), 5000); } catch { }
    }
}

// The folders games are installed into. download_path stays the default one; install_locations holds them all.
public static class Locs
{
    static string Trimmed(string p) => p.TrimEnd('\\', '/');
    public static string Default(Db db) => Trimmed(db.Get("download_path", "C:\\Games"));

    public static List<string> List(Db db)
    {
        List<string> stored = [];
        try { stored = (JsonNode.Parse(db.Get("install_locations", "[]")) as JsonArray)?.Select(x => GameUtil.Str(x)).Where(x => x != "").ToList() ?? []; } catch { }
        var main = Default(db);
        if (main != "" && !stored.Contains(main)) stored.Insert(0, main);
        return stored;
    }

    static void Save(Db db, List<string> list) => db.Set("install_locations", JsonSerializer.Serialize(list));

    public static string Add(Db db, string dir)
    {
        if (Fs.IsSystemPath(dir)) throw new DownloadError(400, "This folder cannot be used for games: " + dir);
        var added = Trimmed(dir);
        var list = List(db);
        var known = list.FirstOrDefault(p => Fs.Canonical(p) == Fs.Canonical(added));
        if (known != null) return known;
        Save(db, [.. list, added]);
        return added;
    }

    static List<string> Known(Db db, string dir)
    {
        var list = List(db);
        if (!list.Contains(dir)) throw new DownloadError(400, "Unknown install location");
        return list;
    }

    public static void Remove(Db db, string dir)
    {
        var list = Known(db, dir);
        if (dir == Default(db)) throw new DownloadError(409, "Make another folder the default first");
        Save(db, list.Where(p => p != dir).ToList());
    }

    public static void SetDefault(Db db, string dir) { Save(db, Known(db, dir)); db.Set("download_path", dir); }
}
