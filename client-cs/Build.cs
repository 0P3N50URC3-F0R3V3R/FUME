using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using ZstdSharp;

namespace Fume;

// Chunked build downloads: the file list, the record of what is installed, planning and applying a build.
public sealed record Chunk(string Hash, long Stored, int Zstd);
public sealed record Shape(long Size, List<string> Hashes);

public sealed class FileEntry
{
    public string Path = "";
    public long Size;
    public List<Chunk>? Chunks;
    public List<Shape>? Writes;
    public bool Created;
}

public sealed class FileList
{
    public List<string> Dirs = [];
    public List<FileEntry> Files = [];

    public JsonObject ToJson()
    {
        var files = new JsonArray();
        foreach (var f in Files)
        {
            var o = new JsonObject { ["path"] = f.Path, ["size"] = f.Size };
            if (f.Chunks != null) o["chunks"] = new JsonArray(f.Chunks.Select(c => (JsonNode)new JsonArray(c.Hash, c.Stored, c.Zstd)).ToArray());
            else
            {
                o["chunks"] = null;
                if (f.Writes != null) o["writes"] = new JsonArray(f.Writes.Select(w => (JsonNode)new JsonObject { ["size"] = w.Size, ["hashes"] = new JsonArray(w.Hashes.Select(h => (JsonNode)JsonValue.Create(h)!).ToArray()) }).ToArray());
                if (f.Created) o["created"] = true;
            }
            files.Add(o);
        }
        return new JsonObject { ["v"] = 1, ["chunk_size"] = (long)Builds.ChunkSize, ["dirs"] = new JsonArray(Dirs.Select(d => (JsonNode)JsonValue.Create(d)!).ToArray()), ["files"] = files };
    }
}

public sealed class BuildChanged : Exception { public BuildChanged() : base("The game changed on the server") { } }

public static class Builds
{
    public const int ChunkSize = 8 * 1024 * 1024;
    public const int MaxFiles = 200000, MaxDepth = 64;
    public const long MaxListBytes = 64 * 1024 * 1024;
    public const long RecordBytes = 4 * MaxListBytes + 1024 * 1024;
    const int MaxWrites = 3;
    static readonly Regex Hash = new("^[0-9a-f]{64}$");

    public static string Sha(byte[] b) => Convert.ToHexStringLower(SHA256.HashData(b));
    static string Key(string rel) => rel.ToLowerInvariant();
    public static long ChunkLength(long size, int index) => Math.Min(ChunkSize, size - (long)index * ChunkSize);
    static Exception Bad(string why) => new IOException("Bad file list: " + why);

    public static byte[] Unpack(byte[] data, int zstd, string hash)
    {
        byte[] buf;
        if (zstd == 1)
        {
            using var d = new Decompressor();
            buf = d.Unwrap(data).ToArray();
        }
        else buf = data;
        if (buf.Length > ChunkSize) throw new IOException("chunk is larger than the chunk size");
        if (Sha(buf) != hash) throw new IOException("chunk hash mismatch");
        return buf;
    }

    // ── validation + parsing ──

    sealed class Tree : Dictionary<string, Tree?> { }

    static void CheckPaths(IEnumerable<string> dirs, IEnumerable<string> files)
    {
        var root = new Tree();
        void Add(string rel, bool isFile)
        {
            var reason = Fs.UnsafeRelative(rel);
            if (reason != null) throw Bad(reason);
            if (rel.Contains('\\')) throw Bad("path has a backslash");
            if (Regex.IsMatch(rel, "[<>\"|?*]")) throw Bad("path has a forbidden character: " + rel);
            var parts = rel.ToLowerInvariant().Split('/');
            if (parts.Length > MaxDepth) throw Bad("path is too deep: " + rel);
            var node = root;
            foreach (var part in parts[..^1])
            {
                if (!node.TryGetValue(part, out var next)) { next = new Tree(); node[part] = next; }
                if (next == null) throw Bad("path is both a file and a folder: " + rel);
                node = next;
            }
            var name = parts[^1];
            var has = node.TryGetValue(name, out var found);
            if (isFile)
            {
                if (has && found == null) throw Bad("duplicate path: " + rel);
                if (has) throw Bad("path is both a file and a folder: " + rel);
                node[name] = null;
            }
            else
            {
                if (has && found == null) throw Bad("path is both a file and a folder: " + rel);
                if (!has) node[name] = new Tree();
            }
        }
        foreach (var d in dirs) Add(d, false);
        foreach (var f in files) Add(f, true);
    }

    static Chunk ParseChunk(JsonNode? n, string rel)
    {
        if (n is not JsonArray a || a.Count != 3) throw Bad("bad chunk: " + rel);
        var hash = a[0] is JsonValue hv && hv.TryGetValue<string>(out var hs) ? hs : null;
        if (hash == null || !Hash.IsMatch(hash)) throw Bad("bad chunk hash: " + rel);
        if (!(a[1] is JsonValue sv && sv.TryGetValue<long>(out var stored)) || stored <= 0 || stored > ChunkSize) throw Bad("bad chunk stored size: " + rel);
        if (!(a[2] is JsonValue zv && zv.TryGetValue<int>(out var z)) || (z != 0 && z != 1)) throw Bad("bad chunk zstd flag: " + rel);
        return new(hash, stored, z);
    }

    static string StrOf(JsonNode? n) => n is JsonValue v && v.TryGetValue<string>(out var s) ? s : "";

    // record=true accepts the "unfinished" entries (chunks null) an interrupted download leaves.
    public static FileList Check(JsonNode? value, bool record = false)
    {
        if (value is not JsonObject o) throw Bad("not an object");
        if (!(o["v"] is JsonValue v && v.TryGetValue<int>(out var ver) && ver == 1)) throw Bad("unknown version");
        if (!(o["chunk_size"] is JsonValue cs && cs.TryGetValue<long>(out var c) && c == ChunkSize)) throw Bad("wrong chunk_size");
        if (o["dirs"] is not JsonArray dirs) throw Bad("dirs is not an array");
        if (o["files"] is not JsonArray files) throw Bad("files is not an array");
        if (dirs.Count > MaxFiles) throw Bad("too many dirs");
        if (files.Count > MaxFiles) throw Bad("too many files");
        var list = new FileList();
        foreach (var d in dirs) list.Dirs.Add(StrOf(d));
        foreach (var fn in files)
        {
            if (fn is not JsonObject fo) throw Bad("file is not an object");
            var f = new FileEntry { Path = StrOf(fo["path"]) };
            if (!(fo["size"] is JsonValue sv && sv.TryGetValue<long>(out var size)) || size < 0) throw Bad("bad size: " + f.Path);
            f.Size = size;
            if (fo["chunks"] == null)
            {
                if (!record) throw Bad("chunks is not an array: " + f.Path);
                f.Chunks = null;
                f.Created = fo["created"] is JsonValue cv && cv.TryGetValue<bool>(out var cb) && cb;
                if (fo["writes"] is JsonArray wa)
                {
                    if (wa.Count > MaxWrites) throw Bad("bad writes: " + f.Path);
                    f.Writes = [];
                    foreach (var w in wa)
                    {
                        if (w is not JsonObject wo || wo["hashes"] is not JsonArray hs || !(wo["size"] is JsonValue ws && ws.TryGetValue<long>(out var wsz)) || wsz < 0) throw Bad("bad writes: " + f.Path);
                        var hashes = hs.Select(StrOf).ToList();
                        if (hashes.Count != (wsz + ChunkSize - 1) / ChunkSize || hashes.Any(h => !Hash.IsMatch(h))) throw Bad("bad writes: " + f.Path);
                        f.Writes.Add(new(wsz, hashes));
                    }
                }
            }
            else
            {
                if (fo["chunks"] is not JsonArray ca) throw Bad("chunks is not an array: " + f.Path);
                if (ca.Count != (size + ChunkSize - 1) / ChunkSize) throw Bad("wrong chunk count: " + f.Path);
                f.Chunks = ca.Select(x => ParseChunk(x, f.Path)).ToList();
            }
            list.Files.Add(f);
        }
        CheckPaths(list.Dirs, list.Files.Select(f => f.Path));
        return list;
    }

    // The bytes action=filelist served; `build` is the manifest's id of them.
    public static FileList ParseList(byte[] buf, string build)
    {
        if (buf.Length > MaxListBytes) throw Bad("too large");
        if (Sha(buf) != build) throw new BuildChanged();
        JsonNode? v;
        try { v = JsonNode.Parse(buf); } catch { throw Bad("not JSON"); }
        return Check(v);
    }

    public static FileList? ReadInstalled(string file, string root)
    {
        string text;
        try
        {
            var fi = new FileInfo(file);
            if (!fi.Exists) return null;
            if (fi.Length > RecordBytes) throw new IOException("too large");
            text = File.ReadAllText(file);
        }
        catch (Exception e) when (e is not FileNotFoundException) { throw new IOException($"installed file list {file} cannot be read: {e.Message}"); }
        try
        {
            if (JsonNode.Parse(text) is not JsonObject rec) throw new IOException("not an object");
            if (StrOf(rec["root"]) != root) return null;
            return Check(rec["list"], record: true);
        }
        catch (Exception e) { throw new IOException($"installed file list {file} cannot be used: {e.Message}"); }
    }

    public static void WriteInstalled(string file, string root, FileList list)
    {
        var data = new JsonObject { ["root"] = root, ["list"] = list.ToJson() }.ToJsonString();
        if (Encoding.UTF8.GetByteCount(data) > RecordBytes) throw new IOException("The list of installed files is too large");
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        var temp = $"{file}.{Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(6))}.tmp";
        File.WriteAllText(temp, data);
        File.Move(temp, file, true);
    }

    // ── record bookkeeping ──

    static bool Present(string root, string rel)
    {
        try { return Fs.Lstat(Path.Combine(new[] { root }.Concat(rel.Split('/')).ToArray())) != null; } catch { return true; }
    }

    static Shape ShapeOf(FileEntry f) => new(f.Size, f.Chunks!.Select(c => c.Hash).ToList());

    static FileEntry Writing(FileEntry? old, FileEntry file, bool fresh)
    {
        var before = old?.Chunks != null ? [ShapeOf(old)] : old?.Writes ?? [];
        var writes = before.Append(ShapeOf(file)).TakeLast(MaxWrites).ToList();
        var created = (old != null && old.Chunks == null && old.Created) || fresh;
        return new FileEntry { Path = file.Path, Size = file.Size, Chunks = null, Writes = writes, Created = created };
    }

    public sealed class Plan
    {
        public List<PlanChunk> Chunks = [];
        public long Bytes, WriteBytes;
        public List<string> Touched = [], Fresh = [], Remove = [], Kept = [];
    }
    public sealed record PlanChunk(string Path, int Index, string Hash, long Stored, int Zstd);

    public static FileList PendingList(FileList? installed, FileList list, Plan plan, string root)
    {
        var touched = plan.Touched.Select(Key).ToHashSet();
        var fresh = plan.Fresh.Select(Key).ToHashSet();
        var kept = plan.Kept.Select(Key).ToHashSet();
        var wanted = list.Files.ToDictionary(f => Key(f.Path));
        var files = (installed?.Files ?? [])
            .Where(f => wanted.ContainsKey(Key(f.Path)) || (!kept.Contains(Key(f.Path)) && Present(root, f.Path)))
            .Select(f => touched.Contains(Key(f.Path)) ? Writing(f, wanted[Key(f.Path)], fresh.Contains(Key(f.Path))) : f).ToList();
        var known = files.Select(f => Key(f.Path)).ToHashSet();
        foreach (var f in list.Files) if (!known.Contains(Key(f.Path))) files.Add(Writing(null, f, fresh.Contains(Key(f.Path))));
        return new FileList { Dirs = installed?.Dirs ?? [], Files = files };
    }

    public static FileList Checkpoint(FileList pending, FileList list, IEnumerable<string> done)
    {
        var finished = done.Select(Key).ToHashSet();
        var entries = list.Files.ToDictionary(f => Key(f.Path));
        return new FileList { Dirs = pending.Dirs, Files = pending.Files.Select(f => finished.Contains(Key(f.Path)) && entries.TryGetValue(Key(f.Path), out var e) ? e : f).ToList() };
    }

    static bool SameEntry(FileEntry a, FileEntry b) =>
        a.Path == b.Path && a.Size == b.Size && a.Chunks != null && b.Chunks != null && a.Chunks.Count == b.Chunks.Count && a.Chunks.Zip(b.Chunks).All(p => p.First.Hash == p.Second.Hash);

    // ── disk reads ──

    static byte[] ReadAt(FileStream h, long offset, int length)
    {
        var buf = new byte[length]; int done = 0;
        h.Seek(offset, SeekOrigin.Begin);
        while (done < length) { var n = h.Read(buf, done, length - done); if (n == 0) break; done += n; }
        return done == length ? buf : buf[..done];
    }

    static byte[]? zeros;
    static bool AllZero(byte[] b) { zeros ??= new byte[ChunkSize]; return b.AsSpan().SequenceEqual(zeros.AsSpan(0, b.Length)); }

    static bool OnlyWritten(string target, long size, FileEntry entry, CancellationToken ct)
    {
        var shapes = entry.Chunks != null ? [ShapeOf(entry)] : entry.Writes ?? [];
        var gaps = entry.Chunks == null && entry.Created;
        var candidates = shapes.Where(s => gaps ? size <= s.Size : size == s.Size).ToList();
        if (candidates.Count == 0) return false;
        using var h = new FileStream(target, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        for (int index = 0; (long)index * ChunkSize < size; index++)
        {
            ct.ThrowIfCancellationRequested();
            var buf = ReadAt(h, (long)index * ChunkSize, (int)Math.Min(ChunkSize, size - (long)index * ChunkSize));
            var hash = Sha(buf);
            bool Fits(Shape s) => index < s.Hashes.Count && ChunkLength(s.Size, index) == buf.Length && s.Hashes[index] == hash;
            if (!candidates.Any(Fits) && !(gaps && AllZero(buf))) return false;
        }
        return true;
    }

    // Why a file the new list drops stays; null to delete it; "" when nothing is there.
    static string? KeepReason(string root, FileEntry entry, Func<string, bool>? isSave, CancellationToken ct)
    {
        Fs.Contained found;
        try { found = Fs.ResolveContained(root, entry.Path); } catch (Exception e) { return e.Message; }
        if (found.Stat is not FileInfo fi) return "";
        if (isSave?.Invoke(entry.Path) == true) return "it is in a save folder of the game";
        if (entry.Chunks == null && entry.Writes == null) return "FUME does not know what it holds";
        return OnlyWritten(found.Target, fi.Length, entry, ct) ? null : "it changed since FUME wrote it";
    }

    static (string rel, string why)? InTheWay(FileList list, List<(string rel, string why)> kept)
    {
        var files = list.Files.Select(f => Key(f.Path)).ToHashSet();
        var paths = list.Files.Select(f => Key(f.Path)).Concat(list.Dirs.Select(Key)).ToList();
        var dirs = list.Dirs.Select(Key).ToHashSet();
        foreach (var k in kept)
        {
            var key = Key(k.rel); var parts = key.Split('/');
            for (int i = 1; i < parts.Length; i++) if (files.Contains(string.Join('/', parts[..i]))) return k;
            if (dirs.Contains(key) || paths.Any(p => p.StartsWith(key + "/"))) return k;
        }
        return null;
    }

    static bool IsEmulatorDll(string target, long onDisk, FileEntry file, CancellationToken ct)
    {
        if (onDisk < 0 || !Regex.IsMatch(file.Path, @"(^|/)steam_api(64)?\.dll$", RegexOptions.IgnoreCase)) return false;
        var orig = new FileInfo(target + ".original");
        return orig.Exists && OnlyWritten(orig.FullName, orig.Length, file, ct);
    }

    public static async Task<Plan> PlanBuild(FileList list, FileList? installed, string root, CancellationToken ct, Action<int>? onProgress, Func<string, bool>? isSave, bool verify = false, Func<string, string, bool>? replaced = null)
    {
        var before = (installed?.Files ?? []).ToDictionary(f => Key(f.Path), f => f, StringComparer.Ordinal);
        var wanted = list.Files.Select(f => Key(f.Path)).ToHashSet();
        var total = list.Files.Sum(f => f.Size); long seen = 0;
        var plan = new Plan();
        void Progress(long n) { seen += n; onProgress?.Invoke(total > 0 ? (int)(seen * 100 / total) : 100); }

        for (int i = 0; i < list.Files.Count; i++)
        {
            var file = list.Files[i];
            if (i % 32 == 31) await Task.Yield();
            ct.ThrowIfCancellationRequested();
            before.TryGetValue(Key(file.Path), out var old);
            var (target, stat) = Fs.ResolveContained(root, file.Path);
            long onDisk = stat is FileInfo sf ? sf.Length : -1;
            if (!verify && old != null && onDisk >= 0 && SameEntry(old, file)) { Progress(file.Size); continue; }
            var unfinished = old != null && old.Chunks == null && old.Writes != null;
            if (onDisk >= 0 && isSave?.Invoke(file.Path) == true && !unfinished && (verify || !(old != null && OnlyWritten(target, onDisk, old, ct))))
            {
                Log.Warn($"build: keeping {file.Path}: it is in a save folder of the game"); Progress(file.Size); continue;
            }
            if (verify && onDisk >= 0 && (replaced?.Invoke(file.Path, target) == true || IsEmulatorDll(target, onDisk, file, ct))) { Progress(file.Size); continue; }
            var wanting = plan.Chunks.Count;
            FileStream? h = null;
            try
            {
                for (int index = 0; index < file.Chunks!.Count; index++)
                {
                    ct.ThrowIfCancellationRequested();
                    var c = file.Chunks[index];
                    var length = ChunkLength(file.Size, index);
                    var reaches = onDisk >= (long)index * ChunkSize + length;
                    var have = !verify && reaches && old?.Chunks != null && index < old.Chunks.Count && old.Chunks[index].Hash == c.Hash;
                    if (!have && reaches)
                    {
                        h ??= new FileStream(target, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                        have = Sha(ReadAt(h, (long)index * ChunkSize, (int)length)) == c.Hash;
                    }
                    if (!have)
                    {
                        plan.Chunks.Add(new(file.Path, index, c.Hash, c.Stored, c.Zstd));
                        plan.Bytes += c.Stored;
                        plan.WriteBytes += Math.Max(0, (long)index * ChunkSize + length - Math.Max((long)index * ChunkSize, onDisk));
                    }
                    Progress(length);
                }
            }
            finally { h?.Dispose(); }
            if (verify && plan.Chunks.Count == wanting && onDisk == file.Size) continue;
            plan.Touched.Add(file.Path);
            if (onDisk < 0) plan.Fresh.Add(file.Path);
        }
        if (list.Files.Count == 0) onProgress?.Invoke(100);

        var kept = new List<(string rel, string why)>();
        var dropped = verify ? [] : (installed?.Files ?? []).Where(f => !wanted.Contains(Key(f.Path))).ToList();
        for (int i = 0; i < dropped.Count; i++)
        {
            if (i % 32 == 31) await Task.Yield();
            ct.ThrowIfCancellationRequested();
            var why = KeepReason(root, dropped[i], isSave, ct);
            if (why == null) plan.Remove.Add(dropped[i].Path);
            else if (why != "") { Log.Warn($"build: keeping {dropped[i].Path}: {why}"); kept.Add((dropped[i].Path, why)); }
        }
        if (kept.Count > 0 && InTheWay(list, kept) is { } b)
            throw new IOException($"The new version needs the place of {Path.Combine(new[] { root }.Concat(b.rel.Split('/')).ToArray())}, which FUME keeps because {b.why}: move or delete it, then retry");
        plan.Kept = kept.Select(k => k.rel).ToList();
        return plan;
    }

    // ── applying ──

    static string? Obstacle(string root, string rel, bool isFile)
    {
        var current = root; var parts = rel.Split('/');
        for (int i = 0; i < parts.Length; i++)
        {
            current = Path.Combine(current, parts[i]);
            var st = Fs.Lstat(current);
            if (st == null) return null;
            if (i < parts.Length - 1 ? st is not DirectoryInfo : isFile == (st is DirectoryInfo)) return current;
        }
        return null;
    }

    static T Naming<T>(string root, string rel, bool isFile, Func<T> write)
    {
        try { return write(); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            string? at = null;
            try { at = Obstacle(root, rel, isFile); } catch { }
            if (at == null) throw;
            throw new IOException($"{at} is in the way of the game's {rel}: move or delete it, then retry");
        }
    }

    static FileStream OpenForWrite(string root, string rel)
    {
        var (target, stat) = Fs.ResolveContained(root, rel);
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        if (stat != null && (stat.Attributes & FileAttributes.ReadOnly) != 0) File.SetAttributes(target, stat.Attributes & ~FileAttributes.ReadOnly);
        return new FileStream(target, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.Read);
    }

    static void WriteAt(string root, string rel, long offset, byte[] buf) => Naming(root, rel, true, () =>
    {
        using var h = OpenForWrite(root, rel);
        h.Seek(offset, SeekOrigin.Begin); h.Write(buf, 0, buf.Length);
        return 0;
    });

    static void SetSize(string root, string rel, long size) => Naming(root, rel, true, () =>
    {
        using var h = OpenForWrite(root, rel);
        if (h.Length != size) h.SetLength(size);
        return 0;
    });

    static void RemoveFile(string root, string rel)
    {
        string target;
        try { target = Fs.ResolveContained(root, rel).Target; }
        catch (Exception e) { Log.Warn($"build: not deleting {rel}: {e.Message}"); return; }
        var st = Fs.Lstat(target);
        if (st is not FileInfo || Fs.IsLink(st)) return;
        Fs.DeleteFile(target);
        for (var dir = Path.GetDirectoryName(target)!; dir.Length > root.Length; dir = Path.GetDirectoryName(dir)!)
        {
            try { Directory.Delete(dir); } catch { return; }
        }
    }

    static async Task<byte[]> FetchVerified(PlanChunk chunk, long size, Func<PlanChunk, CancellationToken, Task<byte[]>> fetch, CancellationToken ct)
    {
        for (int attempt = 0; ; attempt++)
        {
            var data = await fetch(chunk, ct);
            try
            {
                if (data.Length != chunk.Stored) throw new IOException("wrong size");
                var buf = Unpack(data, chunk.Zstd, chunk.Hash);
                if (buf.Length != ChunkLength(size, chunk.Index)) throw new IOException("wrong length");
                return buf;
            }
            catch (Exception) when (attempt < 1) { }
            catch (Exception) { throw new IOException("Checksum mismatch"); }
        }
    }

    public static async Task ApplyBuild(FileList list, Plan plan, string root, Func<PlanChunk, CancellationToken, Task<byte[]>> fetchChunk, CancellationToken ct, Action<long> onBytes, Action<string> onFileDone, int parallel = 4)
    {
        root = Path.GetFullPath(root);
        for (int i = 0; i < plan.Remove.Count; i++)
        {
            if (i % 32 == 31) await Task.Yield();
            ct.ThrowIfCancellationRequested();
            RemoveFile(root, plan.Remove[i]);
        }
        var sizes = list.Files.ToDictionary(f => f.Path, f => f.Size);
        var left = plan.Touched.ToDictionary(r => r, _ => 0);
        foreach (var c in plan.Chunks) left[c.Path]++;
        object gate = new();
        void Finish(string rel) { SetSize(root, rel, sizes[rel]); onFileDone(rel); }
        foreach (var (rel, n) in left.ToList())
        {
            if (n != 0) continue;
            ct.ThrowIfCancellationRequested();
            Finish(rel);
        }
        var queue = new Queue<PlanChunk>(plan.Chunks);
        using var halt = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var stop = halt.Token;
        Exception? failure = null;
        async Task Worker()
        {
            try
            {
                while (true)
                {
                    PlanChunk chunk;
                    lock (gate) { if (queue.Count == 0 || failure != null) return; chunk = queue.Dequeue(); }
                    var buf = await FetchVerified(chunk, sizes[chunk.Path], fetchChunk, stop);
                    stop.ThrowIfCancellationRequested();
                    var done = false;
                    lock (gate)
                    {
                        WriteAt(root, chunk.Path, (long)chunk.Index * ChunkSize, buf);
                        onBytes(chunk.Stored);
                        done = --left[chunk.Path] == 0;
                        if (done) Finish(chunk.Path);
                    }
                }
            }
            catch (Exception e)
            {
                lock (gate) failure ??= e;
                halt.Cancel();
            }
        }
        await Task.WhenAll(Enumerable.Range(0, Math.Min(parallel, plan.Chunks.Count)).Select(_ => Worker()));
        if (failure != null) { if (ct.IsCancellationRequested) throw new OperationCanceledException(ct); throw failure; }
        foreach (var dir in list.Dirs)
        {
            var (target, _) = Fs.ResolveContained(root, dir);
            Naming(root, dir, false, () => { Directory.CreateDirectory(target); return 0; });
        }
    }
}
