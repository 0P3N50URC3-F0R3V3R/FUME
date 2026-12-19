using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

// Save backup, restore, zip export/import and the protection of saves during an install. save_paths come from the
// server and restore overwrites files, so a pattern must stay below one of the token roots and away from broad or
// sensitive user folders. The same rules apply to the pattern, to every wildcard match and to every archive entry.
public sealed class SaveException(string m, int status = 0) : Exception(m) { public int Status = status; }

public sealed class SaveOptions
{
    public Func<DateTimeOffset> Now = () => DateTimeOffset.Now;
    public int Keep = 5;
    public long MaxFiles = 20000, MaxBytes = 2L * 1024 * 1024 * 1024;
    public IDictionary<string, string?>? Env;
    public (string? documents, string? savedGames)? Folders;
}

public static class Saves
{
    const long MaxMetaBytes = 1024 * 1024;
    const string Meta = "fume-saves.json";
    static readonly Regex BackupName = new(@"^(\d{8}-\d{6})(?:-(\d+))?(-prerestore)?\.zip$");
    public static bool IsBackupName(string s) => BackupName.IsMatch(s);
    public static readonly string[] SaveTokens = ["{install}", "%USERPROFILE%", "%APPDATA%", "%LOCALAPPDATA%", "%DOCUMENTS%", "%SAVEDGAMES%"];
    static readonly Regex Tokens = new(@"^(\{install\}|%USERPROFILE%|%APPDATA%|%LOCALAPPDATA%|%DOCUMENTS%|%SAVEDGAMES%)(.*)$", RegexOptions.IgnoreCase | RegexOptions.Singleline);
    static readonly Regex Reserved = new(@"^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³]) *(\..*)?$", RegexOptions.IgnoreCase);
    static readonly string[] UserFolders = ["AppData", "AppData/Roaming", "AppData/Local", "AppData/LocalLow", "Documents", "Documents/My Games", "Desktop", "Downloads", "Pictures", "Music", "Videos", "Saved Games"];
    static readonly Regex CloudFolder = new(@"^onedrive( - .+)?$", RegexOptions.IgnoreCase);
    static readonly string[] CloudEnv = ["OneDrive", "OneDriveCommercial", "OneDriveConsumer"];
    static readonly string[] CloudSub = ["", "Documents", "Documents/My Games", "Desktop", "Pictures"];
    static readonly string[] ProtectedAppData = ["Microsoft", "Programs", "Startup"];
    static readonly string[] ProtectedDocuments = ["PowerShell", "WindowsPowerShell"];

    static SaveException Fail(string m, int status = 0) => new(m, status);
    static SaveException Refuse(string why, string pattern) => Fail($"Disallowed save path ({why}): {pattern}");
    static bool HasWildcard(string s) => s.Contains('*') || s.Contains('?');
    static bool IsBare(string s) => HasWildcard(s) && Regex.IsMatch(s, @"^[*?.]+$");

    static bool ValidName(string s) => s != "" && s != "." && s != ".." && !Regex.IsMatch(s, "[\\\\/:*?\"<>|\\x00-\\x1f]") && !Regex.IsMatch(s, "[. ]$") && !Reserved.IsMatch(s);

    // Case-insensitive glob over one segment; no regex, so a server pattern cannot make it backtrack.
    public static bool Matches(string pattern, string name)
    {
        var p = pattern.ToLowerInvariant(); var n = name.ToLowerInvariant();
        int i = 0, j = 0, star = -1, resume = 0;
        while (j < n.Length)
        {
            if (i < p.Length && p[i] == '*') { star = i++; resume = j; }
            else if (i < p.Length && (p[i] == '?' || p[i] == n[j])) { i++; j++; }
            else if (star >= 0) { i = star + 1; j = ++resume; }
            else return false;
        }
        while (i < p.Length && p[i] == '*') i++;
        return i == p.Length;
    }

    [DllImport("shell32.dll")] static extern int SHGetKnownFolderPath([MarshalAs(UnmanagedType.LPStruct)] Guid id, uint flags, IntPtr token, [MarshalAs(UnmanagedType.LPWStr)] out string path);
    static string? KnownFolder(Guid id) { try { return SHGetKnownFolderPath(id, 0, IntPtr.Zero, out var p) == 0 ? p : null; } catch { return null; } }
    static (string documents, string savedGames) DefaultFolders()
    {
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        return (KnownFolder(new Guid("FDD39AD0-238F-46AF-ADB4-6C85480369C7")) ?? Path.Combine(home, "Documents"),
                KnownFolder(new Guid("4C5C32FF-BB9D-43b0-B5B4-2D72E54EAAA4")) ?? Path.Combine(home, "Saved Games"));
    }

    static string? EnvVar(SaveOptions o, string name) => o.Env != null ? (o.Env.TryGetValue(name, out var v) ? v : null) : Environment.GetEnvironmentVariable(name);

    static string EnvDir(SaveOptions o, string name, string pattern)
    {
        var v = EnvVar(o, name);
        if (v == null || !Fs.IsAbsolute(v) || Path.GetPathRoot(Path.GetFullPath(v)) == Path.GetFullPath(v)) throw Refuse(name + " is not usable", pattern);
        return Path.GetFullPath(v);
    }

    static string[] Forms(string p) => [Path.GetFullPath(p).ToLowerInvariant(), Fs.Canonical(p)];
    static IEnumerable<string> CloudFolders(string dir) => CloudSub.Select(s => Path.Combine(dir, s));
    static bool UsableDir(string? v) => v != null && Fs.IsAbsolute(v) && Path.GetPathRoot(Path.GetFullPath(v)) != Path.GetFullPath(v) && !Fs.IsSystemPath(v);

    sealed class Guard
    {
        public Dictionary<string, string?> Roots = [];
        public string[] Homes = [], Broad = [], Guarded = [];
    }

    static IEnumerable<string> BroadFor(Guard g, string[] locationForms)
    {
        var cloud = new List<string>();
        foreach (var home in g.Homes)
            foreach (var loc in locationForms)
            {
                var first = Path.GetRelativePath(home, loc).Split('\\')[0];
                if (CloudFolder.IsMatch(first)) cloud.AddRange(CloudFolders(Path.Combine(home, first)).SelectMany(Forms));
            }
        return cloud.Count > 0 ? g.Broad.Concat(cloud) : g.Broad;
    }

    static Guard ProfileGuard(SaveOptions o, string pattern)
    {
        var home = EnvDir(o, "USERPROFILE", pattern);
        var roaming = EnvDir(o, "APPDATA", pattern);
        var local = EnvDir(o, "LOCALAPPDATA", pattern);
        var localLow = Path.Combine(Path.GetDirectoryName(local)!, "LocalLow");
        var homes = Forms(home);
        var broad = UserFolders.Select(f => Path.Combine(home, f)).Concat([roaming, local, localLow]).ToList();
        var def = DefaultFolders();
        var documents = o.Folders?.documents ?? def.documents;
        var savedGames = o.Folders?.savedGames ?? def.savedGames;
        if (UsableDir(documents)) { broad.Add(documents); broad.Add(Path.Combine(documents, "My Games")); }
        if (UsableDir(savedGames)) broad.Add(savedGames);
        foreach (var name in CloudEnv)
        {
            var dir = EnvVar(o, name);
            if (dir == null || !Fs.IsAbsolute(dir)) continue;
            if (Forms(dir).Any(d => homes.Any(h => d != h && Fs.SameOrInside(d, h)))) broad.AddRange(CloudFolders(dir));
        }
        var appData = new[] { "AppData", "AppData/Roaming", "AppData/Local", "AppData/LocalLow" }.Select(f => Path.Combine(home, f));
        var guarded = appData.Concat([roaming, local, localLow]).SelectMany(d => ProtectedAppData.Select(n => Path.Combine(d, n))).ToList();
        if (UsableDir(documents)) guarded.AddRange(ProtectedDocuments.Select(n => Path.Combine(documents, n)));
        return new Guard
        {
            Roots = new() { ["%userprofile%"] = home, ["%appdata%"] = roaming, ["%localappdata%"] = local,
                ["%documents%"] = UsableDir(documents) ? Path.GetFullPath(documents) : null, ["%savedgames%"] = UsableDir(savedGames) ? Path.GetFullPath(savedGames) : null },
            Homes = homes, Broad = broad.SelectMany(Forms).ToArray(), Guarded = guarded.SelectMany(Forms).ToArray(),
        };
    }

    static string? LocationProblem(string root, Guard? guard, string[] segments, string[] patternSegments)
    {
        var target = Path.Combine(new[] { root }.Concat(segments).ToArray());
        var b = Fs.Canonical(root); var real = Fs.Canonical(target);
        if (real == b || !Fs.SameOrInside(real, b)) return "outside its root";
        if (guard == null) return null;
        var mine = Forms(target);
        if (BroadFor(guard, mine).Any(br => mine.Any(m => Fs.SameOrInside(br, m)))) return "too broad";
        if (guard.Guarded.Any(g => mine.Any(m => Fs.SameOrInside(m, g)))) return "protected folder";
        for (int i = 0; i < patternSegments.Length; i++)
        {
            if (!HasWildcard(patternSegments[i])) continue;
            var parent = Forms(Path.Combine(new[] { root }.Concat(segments.Take(i)).ToArray()));
            var broad = BroadFor(guard, parent).ToHashSet();
            if (parent.Any(broad.Contains)) return "wildcard directly under a user folder";
        }
        return null;
    }

    sealed record Resolved(string Root, string[] Segments, Guard? Guard);

    static Resolved ResolvePattern(string pattern, string? installPath, SaveOptions o)
    {
        var m = Tokens.Match(pattern ?? "");
        if (!m.Success) throw Refuse("must start with a known token", pattern ?? "");
        var token = m.Groups[1].Value.ToLowerInvariant();
        var rest = m.Groups[2].Value;
        if (rest != "" && !(rest[0] == '\\' || rest[0] == '/')) throw Refuse("no separator after the token", pattern!);
        rest = Regex.Replace(rest.Length > 0 ? rest[1..] : rest, @"[\\/]$", "");
        var segments = rest == "" ? [] : Regex.Split(rest, @"[\\/]");
        if (segments.Length == 0) throw Refuse("names the whole root", pattern!);
        foreach (var s in segments)
            if (Regex.IsMatch(s, "[%{}]") || s.Contains("**") || !ValidName(Regex.Replace(s, "[*?]", "x")) || Regex.IsMatch(s, "[. ]$")) throw Refuse("bad segment", pattern!);
        string root; Guard? guard = null;
        if (token == "{install}")
        {
            if (string.IsNullOrEmpty(installPath) || Fs.IsSystemPath(installPath)) throw Refuse("unusable install folder", pattern!);
            root = Path.GetFullPath(installPath);
            if (segments.All(IsBare)) throw Refuse("names the whole install folder", pattern!);
        }
        else
        {
            guard = ProfileGuard(o, pattern!);
            root = guard.Roots[token] ?? throw Refuse("this Windows folder is not usable", pattern!);
            if (IsBare(segments[0])) throw Refuse("bare wildcard below a profile folder", pattern!);
        }
        var problem = LocationProblem(root, guard, segments, segments);
        if (problem != null) throw Refuse(problem, pattern!);
        return new(root, segments, guard);
    }

    public static List<string> SavePathWarnings(Db db, string appid, SaveOptions? o = null)
    {
        o ??= new();
        var info = GameInfo(db, appid);
        if (info == null) return [];
        var res = new List<string>();
        foreach (var p in info.SavePaths) { try { ResolvePattern(p, info.InstallPath, o); } catch (SaveException e) { res.Add(e.Message); } }
        return res;
    }

    // rel ('/'-separated, inside the install folder) -> whether an {install} pattern names it or a folder above it.
    public static Func<string, bool> InstallSaveMatcher(IEnumerable<string> patterns)
    {
        var parsed = new List<string[]>();
        foreach (var pat in patterns)
        {
            var m = Tokens.Match(pat ?? "");
            if (!m.Success || m.Groups[1].Value.ToLowerInvariant() != "{install}" || !Regex.IsMatch(m.Groups[2].Value, @"^[\\/]")) continue;
            var segs = Regex.Split(m.Groups[2].Value, @"[\\/]").Where(s => s != "").ToArray();
            if (segs.Length > 0) parsed.Add(segs);
        }
        return rel =>
        {
            var parts = rel.Split('/');
            return parsed.Any(segs => parts.Length >= segs.Length && segs.Select((s, i) => Matches(s, parts[i])).All(x => x));
        };
    }

    // ── backup folder ──

    public static string BackupDir(string appid)
    {
        var name = GameUtil.SafeFilename(appid);
        if (Regex.IsMatch(name, @"^\.*$")) name = name.Replace('.', '_');
        if (name == "") name = "_";
        return Path.Combine(Paths.DataDir, "saves", name);
    }

    sealed record Parsed(string Name, string Stamp, int Seq, bool Pre);
    static List<Parsed> ParsedBackups(string dir)
    {
        if (!Directory.Exists(dir)) return [];
        return Directory.GetFiles(dir).Select(f => Path.GetFileName(f)).Select(n => (n, m: BackupName.Match(n))).Where(x => x.m.Success)
            .Select(x => new Parsed(x.n, x.m.Groups[1].Value, x.m.Groups[2].Success ? int.Parse(x.m.Groups[2].Value) : 1, x.m.Groups[3].Success))
            .OrderByDescending(b => b.Stamp, StringComparer.Ordinal).ThenByDescending(b => b.Seq).ThenBy(b => b.Name, StringComparer.Ordinal).ToList();
    }

    public sealed record Backup(string Name, long Size, long Mtime);
    public static List<Backup> ListBackups(string appid)
    {
        var dir = BackupDir(appid);
        return ParsedBackups(dir).Select(b => { var fi = new FileInfo(Path.Combine(dir, b.Name)); return new Backup(b.Name, fi.Length, new DateTimeOffset(fi.LastWriteTimeUtc).ToUnixTimeSeconds()); }).ToList();
    }

    static string NextName(string dir, DateTimeOffset now, bool pre)
    {
        var stamp = now.ToString("yyyyMMdd-HHmmss");
        var taken = ParsedBackups(dir).Where(b => b.Stamp == stamp && b.Pre == pre).Select(b => b.Seq).ToList();
        var seq = taken.Count > 0 ? taken.Max() + 1 : 1;
        return stamp + (seq > 1 ? "-" + seq : "") + (pre ? "-prerestore" : "") + ".zip";
    }

    static readonly Dictionary<string, SemaphoreSlim> locks = [];
    static async Task<T> WithLock<T>(string key, Func<Task<T>> fn)
    {
        SemaphoreSlim s;
        lock (locks) { if (!locks.TryGetValue(key, out s!)) locks[key] = s = new SemaphoreSlim(1, 1); }
        await s.WaitAsync();
        try { return await fn(); } finally { s.Release(); }
    }
    static Task WithLock(string key, Func<Task> fn) => WithLock<int>(key, async () => { await fn(); return 0; });

    public sealed class Info
    {
        public Row? Game; public string InstallPath = ""; public List<string> SavePaths = [];
    }

    public static Info? GameInfo(Db db, string appid)
    {
        var game = db.One("SELECT * FROM games WHERE appid = ?", appid);
        if (game == null) return null;
        var manifest = GameUtil.CachedManifest(game);
        var list = (manifest?["save_paths"] as JsonArray)?.Select(x => GameUtil.Str(x)).ToList() ?? [];
        return new Info { Game = game, InstallPath = game.SN("install_path") ?? "", SavePaths = list };
    }

    // ── backup ──

    sealed record Found(string Entry, string File);
    sealed record RootRef(int Index, string Pattern);

    static IEnumerable<FileSystemInfo> Entries(string dir)
    {
        try { return new DirectoryInfo(dir).EnumerateFileSystemInfos().ToList(); } catch (Exception e) when (e is DirectoryNotFoundException or IOException) { return []; }
    }

    static (List<Found> files, List<RootRef> roots) Collect(Info info, SaveOptions o, long maxFiles, long maxBytes)
    {
        var files = new List<Found>(); var roots = new List<RootRef>(); var taken = new HashSet<string>(); long bytes = 0;
        for (int index = 0; index < info.SavePaths.Count; index++)
        {
            var pattern = info.SavePaths[index];
            Resolved r;
            try { r = ResolvePattern(pattern, info.InstallPath, o); } catch (SaveException e) { Log.Warn("saves: " + e.Message); continue; }
            var before = files.Count;
            var idx = index;
            void Add(string[] relative, FileInfo st, string baseReal)
            {
                var file = Path.Combine(new[] { r.Root }.Concat(relative).ToArray());
                if (!Fs.SameOrInside(Fs.Canonical(file), baseReal)) return;
                if (!taken.Add(file.ToLowerInvariant())) return;
                if (files.Count + 1 > maxFiles) throw Fail("Backup has too many files");
                bytes += st.Length;
                if (bytes > maxBytes) throw Fail("Backup is too large");
                files.Add(new($"p{idx}/{string.Join('/', relative)}", file));
            }
            void Walk(string[] relative, string baseReal)
            {
                foreach (var e in Entries(Path.Combine(new[] { r.Root }.Concat(relative).ToArray())))
                {
                    if (Fs.IsLink(e)) continue;
                    var child = relative.Append(e.Name).ToArray();
                    if (!ValidName(e.Name)) Log.Warn("saves: skipping unsupported file name: " + e.FullName);
                    else if (e is DirectoryInfo) Walk(child, baseReal);
                    else if (e is FileInfo fi) Add(child, fi, baseReal);
                }
            }
            var found = new List<string[]> { Array.Empty<string>() };
            foreach (var seg in r.Segments)
            {
                var next = new List<string[]>();
                foreach (var rel in found)
                {
                    var dir = Path.Combine(new[] { r.Root }.Concat(rel).ToArray());
                    if (HasWildcard(seg)) { foreach (var e in Entries(dir)) if (!Fs.IsLink(e) && ValidName(e.Name) && Matches(seg, e.Name)) next.Add(rel.Append(e.Name).ToArray()); }
                    else { var st = Fs.Lstat(Path.Combine(dir, seg)); if (st != null && !Fs.IsLink(st)) next.Add(rel.Append(seg).ToArray()); }
                }
                found = next;
            }
            foreach (var rel in found)
            {
                var b = Path.Combine(new[] { r.Root }.Concat(rel).ToArray());
                var problem = LocationProblem(r.Root, r.Guard, rel, r.Segments);
                if (problem != null) { Log.Warn($"saves: skipping {b} ({problem})"); continue; }
                var st = Fs.Lstat(b);
                if (st is DirectoryInfo) Walk(rel, Fs.Canonical(b));
                else if (st is FileInfo f) Add(rel, f, Fs.Canonical(b));
            }
            if (files.Count > before) roots.Add(new(index, pattern));
        }
        return (files, roots);
    }

    static byte[] MetaOf(string appid, SaveOptions o, List<RootRef> roots) =>
        Encoding.UTF8.GetBytes(new JsonObject { ["appid"] = appid, ["createdAt"] = o.Now().ToUnixTimeSeconds(), ["roots"] = new JsonArray(roots.Select(r => (JsonNode)new JsonObject { ["index"] = r.Index, ["pattern"] = r.Pattern }).ToArray()) }.ToJsonString());

    sealed record ZEntry(string Name, long Size, uint Crc);
    static List<ZEntry> ZipEntries(ZipArchive z) => z.Entries.Select(e => new ZEntry(e.FullName, e.Length, e.Crc32)).ToList();

    static string Signature(string file)
    {
        using var z = ZipFile.OpenRead(file);
        var meta = z.GetEntry(Meta) ?? throw Fail("Invalid zip: no meta");
        using var ms = new StreamReader(meta.Open());
        var roots = JsonNode.Parse(ms.ReadToEnd())!["roots"]!.ToJsonString();
        var list = z.Entries.Where(e => e.FullName != Meta).Select(e => $"{e.FullName}|{e.Crc32}|{e.Length}").OrderBy(x => x, StringComparer.Ordinal);
        return roots + "\n" + string.Join("\n", list);
    }
    public static string ContentHash(string file) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(Signature(file))));
    static bool SameContent(string a, string b) { try { return Signature(a) == Signature(b); } catch { return false; } }

    static string? CreateBackup(Info? info, string appid, SaveOptions o, bool pre)
    {
        if (info == null || info.SavePaths.Count == 0) return null;
        var (files, roots) = Collect(info, o, o.MaxFiles, o.MaxBytes);
        if (files.Count == 0) return null;
        var dir = BackupDir(appid);
        Directory.CreateDirectory(dir);
        foreach (var stale in Directory.GetFiles(dir, "*.tmp")) File.Delete(stale);
        var tmp = Path.Combine(dir, Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(8)) + ".tmp");
        try
        {
            int added = 0; long bytes = 0;
            using (var fs = new FileStream(tmp, FileMode.CreateNew))
            using (var z = new ZipArchive(fs, ZipArchiveMode.Create))
            {
                var me = z.CreateEntry(Meta, CompressionLevel.Optimal); me.LastWriteTime = o.Now();
                using (var s = me.Open()) { var b = MetaOf(appid, o, roots); s.Write(b, 0, b.Length); }
                foreach (var f in files)
                {
                    byte[] data; DateTime mtime;
                    try { mtime = File.GetLastWriteTime(f.File); data = File.ReadAllBytes(f.File); } catch (FileNotFoundException) { continue; } catch (DirectoryNotFoundException) { continue; }
                    bytes += data.Length;
                    if (bytes > o.MaxBytes) throw Fail("Backup is too large");
                    var e = z.CreateEntry(f.Entry, CompressionLevel.Optimal); e.LastWriteTime = new DateTimeOffset(mtime < new DateTime(1980, 1, 1) ? new DateTime(1980, 1, 1) : mtime);
                    using var s = e.Open(); s.Write(data, 0, data.Length);
                    added++;
                }
            }
            if (added == 0) return null;
            if (!pre)
            {
                var newest = ParsedBackups(dir).FirstOrDefault(b => !b.Pre);
                if (newest != null && SameContent(tmp, Path.Combine(dir, newest.Name))) return null;
            }
            var name = NextName(dir, o.Now(), pre);
            File.Move(tmp, Path.Combine(dir, name));
            return name;
        }
        finally { try { File.Delete(tmp); } catch { } }
    }

    static string PinPath(string dir, string name) => Path.Combine(dir, name + ".keep");

    public static void Prune(string dir, bool pre, int keep, string current)
    {
        var all = ParsedBackups(dir);
        var others = all.Where(b => b.Pre == pre && b.Name != current).ToList();
        if (pre)
        {
            var regular = all.FirstOrDefault(b => !b.Pre);
            others = others.Where(b => regular != null && string.CompareOrdinal(b.Stamp, regular.Stamp) < 0 && !File.Exists(PinPath(dir, b.Name))).ToList();
        }
        foreach (var b in others.Skip(Math.Max(0, keep - 1)))
            try { File.Delete(Path.Combine(dir, b.Name)); } catch (Exception e) { Log.Warn($"saves: could not remove old backup {b.Name}: {e.Message}"); }
    }

    public static async Task<string?> BackupSaves(Db db, string appid, SaveOptions? o = null)
    {
        o ??= new(); var dir = BackupDir(appid);
        return await WithLock<string?>(dir, () =>
        {
            try
            {
                var name = CreateBackup(GameInfo(db, appid), appid, o, false);
                if (name != null) Prune(dir, false, o.Keep, name);
                return Task.FromResult(name);
            }
            catch (Exception e) { Log.Error($"saves: backup of {appid} failed: {e.Message}"); throw; }
        });
    }

    // ── restore ──

    sealed record PlanItem(string EntryName, string Root, string[] Segments, string Base, string Target);
    interface IZip { List<ZEntry> Entries { get; } byte[] Read(string name); }
    sealed class ZipSource(ZipArchive z) : IZip, IDisposable
    {
        public List<ZEntry> Entries { get; } = ZipEntries(z);
        public byte[] Read(string name)
        {
            var e = z.GetEntry(name) ?? throw Fail("Invalid zip: missing entry");
            using var s = e.Open(); using var ms = new MemoryStream(); s.CopyTo(ms); return ms.ToArray();
        }
        public void Dispose() => z.Dispose();
    }
    sealed class StageSource(List<ZEntry> entries, string stage) : IZip
    {
        public List<ZEntry> Entries { get; } = entries;
        public byte[] Read(string name)
        {
            var data = File.ReadAllBytes(Path.Combine(new[] { stage }.Concat(name.Split('/')).ToArray()));
            if (data.Length != Entries.First(e => e.Name == name).Size) throw Fail("Invalid zip: entry size mismatch");
            return data;
        }
    }

    static List<PlanItem> PlanRestore(IZip zip, string appid, Info info, SaveOptions o)
    {
        var metas = zip.Entries.Where(e => e.Name == Meta).ToList();
        if (metas.Count != 1 || metas[0].Size > MaxMetaBytes) throw Fail("Invalid zip: missing or oversized " + Meta);
        var entries = zip.Entries.Where(e => e.Name != Meta).ToList();
        if (entries.Count > o.MaxFiles) throw Fail("Backup has too many files");
        if (entries.Sum(e => e.Size) > o.MaxBytes) throw Fail("Backup is too large");
        var meta = JsonNode.Parse(zip.Read(Meta)) as JsonObject;
        if (meta == null || GameUtil.Str(meta["appid"]) != appid || meta["roots"] is not JsonArray ra) throw Fail("Backup does not belong to this game");
        var roots = new Dictionary<int, Resolved>();
        foreach (var rn in ra)
        {
            if (rn is not JsonObject ro || !(ro["index"] is JsonValue iv && iv.TryGetValue<int>(out var idx)) || roots.ContainsKey(idx)) throw Fail("Invalid zip: bad root list");
            var pattern = GameUtil.Str(ro["pattern"]);
            if (!info.SavePaths.Contains(pattern)) throw Fail("Backup uses a save path the game no longer lists: " + pattern);
            roots[idx] = ResolvePattern(pattern, info.InstallPath, o);
        }
        var plan = new List<PlanItem>(); var targets = new Dictionary<string, (string index, uint crc, long size)>();
        foreach (var entry in entries)
        {
            var m = Regex.Match(entry.Name, @"^p(0|[1-9]\d{0,5})/(.+)$", RegexOptions.Singleline);
            SaveException Bad() => Fail("Invalid zip: refused entry name " + JsonSerializer.Serialize(entry.Name));
            if (!m.Success || !roots.TryGetValue(int.Parse(m.Groups[1].Value), out var r)) throw Bad();
            var segs = m.Groups[2].Value.Split('/'); var depth = r.Segments.Length;
            if (!segs.All(ValidName) || segs.Length < depth || !r.Segments.Select((p, i) => Matches(p, segs[i])).All(x => x)) throw Bad();
            var problem = LocationProblem(r.Root, r.Guard, segs[..depth], r.Segments);
            if (problem != null) throw Fail($"Invalid zip: {entry.Name} is {problem}");
            var target = Path.Combine(new[] { r.Root }.Concat(segs).ToArray());
            var key = target.ToLowerInvariant();
            if (targets.TryGetValue(key, out var twin))
            {
                if (twin.index != m.Groups[1].Value && twin.crc == entry.Crc && twin.size == entry.Size) continue;
                throw Fail("Invalid zip: duplicate entry " + entry.Name);
            }
            targets[key] = (m.Groups[1].Value, entry.Crc, entry.Size);
            plan.Add(new(entry.Name, r.Root, segs, Path.Combine(new[] { r.Root }.Concat(segs.Take(depth)).ToArray()), target));
        }
        foreach (var key in targets.Keys)
            for (var dir = Path.GetDirectoryName(key); dir != null && dir != Path.GetDirectoryName(dir); dir = Path.GetDirectoryName(dir))
                if (targets.ContainsKey(dir)) throw Fail("Invalid zip: an entry is both a file and a folder: " + dir);
        return plan;
    }

    static void CheckTarget(PlanItem it)
    {
        var current = it.Root;
        for (int i = 0; i < it.Segments.Length; i++)
        {
            current = Path.Combine(current, it.Segments[i]);
            var st = Fs.Lstat(current);
            if (st == null) break;
            if (Fs.IsLink(st)) throw Fail("Refusing to restore through a link: " + current);
            if (i < it.Segments.Length - 1 ? st is not DirectoryInfo : st is not FileInfo) throw Fail("A file and a folder collide at " + current);
        }
        var real = Fs.Canonical(it.Base); var rootReal = Fs.Canonical(it.Root);
        if (real == rootReal || !Fs.SameOrInside(real, rootReal) || !Fs.SameOrInside(Fs.Canonical(it.Target), real)) throw Fail("Refusing to restore outside the save folder: " + it.Target);
    }

    static void WriteAtomic(string target, byte[] data)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        var tmp = $"{target}.{Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(4))}.fume-tmp";
        try { File.WriteAllBytes(tmp, data); File.Move(tmp, target, true); }
        finally { try { File.Delete(tmp); } catch { } }
    }

    static List<string> Rollback(string safetyFile, List<PlanItem> written, Info info, SaveOptions o)
    {
        try
        {
            using var z = ZipFile.OpenRead(safetyFile);
            var src = new ZipSource(z);
            var roots = new Dictionary<int, string>();
            foreach (var r in ((JsonNode.Parse(src.Read(Meta)) as JsonObject)!["roots"] as JsonArray)!)
                roots[r!["index"]!.GetValue<int>()] = ResolvePattern(GameUtil.Str(r["pattern"]), info.InstallPath, o).Root;
            var saved = new Dictionary<string, string>();
            foreach (var e in src.Entries)
            {
                var m = Regex.Match(e.Name, @"^p(\d+)/(.+)$", RegexOptions.Singleline);
                if (m.Success) saved[Path.Combine(new[] { roots[int.Parse(m.Groups[1].Value)] }.Concat(m.Groups[2].Value.Split('/')).ToArray()).ToLowerInvariant()] = e.Name;
            }
            var failures = new List<string>();
            foreach (var item in Enumerable.Reverse(written))
            {
                if (!saved.TryGetValue(item.Target.ToLowerInvariant(), out var en)) continue;
                try { CheckTarget(item); WriteAtomic(item.Target, src.Read(en)); } catch (Exception e) { failures.Add($"{item.Target}: {e.Message}"); }
            }
            return failures;
        }
        catch (Exception e) { return [e.Message]; }
    }

    static void ApplyPlan(IZip zip, List<PlanItem> plan, string dir, string? safety, Info info, SaveOptions o)
    {
        var pin = safety != null ? PinPath(dir, safety) : null;
        if (pin != null) File.WriteAllText(pin, "");
        void Unpin() { if (pin != null) try { File.Delete(pin); } catch (Exception e) { Log.Warn("saves: " + e.Message); } }
        var written = new List<PlanItem>();
        try
        {
            foreach (var item in plan) { CheckTarget(item); WriteAtomic(item.Target, zip.Read(item.EntryName)); written.Add(item); }
        }
        catch (Exception e)
        {
            var failures = safety != null && written.Count > 0 ? Rollback(Path.Combine(dir, safety), written, info, o) : [];
            if (failures.Count > 0) throw Fail($"{e.Message}. Rollback failed ({string.Join("; ", failures)}); the files from before this restore are in {safety}");
            Unpin();
            throw;
        }
        Unpin();
    }

    public static string AskKey(string appid) => "saves_ask_" + appid;
    static string PathsKey(string appid) => "save_paths_" + appid;
    public static string RootKey(string appid) => "install_root_" + appid;

    static List<string> ListIn(string json, string? key)
    {
        try
        {
            var v = JsonNode.Parse(json);
            var n = key != null ? v?[key] : v;
            return (n as JsonArray)?.Where(x => x is JsonValue jv && jv.TryGetValue<string>(out _)).Select(x => x!.GetValue<string>()).ToList() ?? [];
        }
        catch { return []; }
    }

    static List<string> RecordedPaths(Db db, string appid) => ListIn(db.Get(PathsKey(appid), "[]"), null);

    public static List<string> RememberSavePaths(Db db, string appid, IEnumerable<string>? more = null)
    {
        var rows = db.All("SELECT manifest_json FROM games WHERE appid = ? UNION ALL SELECT manifest_json FROM downloads WHERE appid = ?", appid, appid);
        var all = RecordedPaths(db, appid).Concat(rows.SelectMany(r => ListIn(r.SN("manifest_json") ?? "", "save_paths"))).Concat(more ?? []).Distinct().ToList();
        if (all.Count > 0) db.Set(PathsKey(appid), JsonSerializer.Serialize(all));
        return all;
    }

    public static async Task<List<string>> BackupPaths(string appid)
    {
        var dir = BackupDir(appid); var found = new List<string>();
        foreach (var b in ParsedBackups(dir))
        {
            try
            {
                using var z = ZipFile.OpenRead(Path.Combine(dir, b.Name));
                var e = z.GetEntry(Meta);
                if (e == null || e.Length > MaxMetaBytes) continue;
                using var r = new StreamReader(e.Open());
                found.AddRange(((JsonNode.Parse(await r.ReadToEndAsync()) as JsonObject)?["roots"] as JsonArray ?? []).Select(x => GameUtil.Str(x?["pattern"])).Where(p => p != ""));
            }
            catch (Exception ex) { Log.Warn($"saves: cannot read backup {b.Name}: {ex.Message}"); }
        }
        return found;
    }

    public static void ForgetInstall(Db db, string appid)
    {
        RememberSavePaths(db, appid);
        var root = db.One("SELECT install_path FROM games WHERE appid = ?", appid)?.SN("install_path") ?? "";
        if (root != "") db.Set(RootKey(appid), root);
        db.Set(AskKey(appid), "");
    }

    static (int files, string? safety) ApplyArchive(IZip zip, string appid, Info info, SaveOptions o, string dir)
    {
        var plan = PlanRestore(zip, appid, info, o);
        foreach (var item in plan) { CheckTarget(item); zip.Read(item.EntryName); }
        var safety = CreateBackup(info, appid, o, true);
        ApplyPlan(zip, plan, dir, safety, info, o);
        return (plan.Count, safety);
    }

    static async Task<int> RestoreFrom(Db db, string appid, SaveOptions o, string label, Func<Info, string, IZip> open)
    {
        var dir = BackupDir(appid);
        return await WithLock(dir, async () =>
        {
            var info = GameInfo(db, appid) ?? throw Fail("Game not installed", 404);
            info.SavePaths = info.SavePaths.Concat(RecordedPaths(db, appid)).Distinct().ToList();
            try
            {
                await Recover(appid, o);
                var zip = open(info, dir);
                (int files, string? safety) done;
                try { done = ApplyArchive(zip, appid, info, o, dir); } finally { (zip as IDisposable)?.Dispose(); }
                if (done.safety != null) Prune(dir, true, 1, done.safety);
                db.Set(AskKey(appid), "");
                return done.files;
            }
            catch (Exception e) { Log.Error($"saves: {label} for {appid} failed: {e.Message}"); throw; }
        });
    }

    public static Task<int> RestoreSaves(Db db, string appid, string zipName, SaveOptions? o = null)
    {
        o ??= new();
        if (!BackupName.IsMatch(zipName ?? "")) throw Fail("Bad backup name", 400);
        return RestoreFrom(db, appid, o, "restore of " + zipName, (_, dir) =>
        {
            if (!ParsedBackups(dir).Any(b => b.Name == zipName)) throw Fail("Backup not found", 404);
            var z = ZipFile.OpenRead(Path.Combine(dir, zipName));
            if (z.Entries.Count > o.MaxFiles + 1) { z.Dispose(); throw Fail("Backup has too many files"); }
            return new ZipSource(z);
        });
    }

    // ── zip export and import ──

    static string WorkDir()
    {
        var tmp = Path.Combine(Paths.DataDir, "tmp");
        Directory.CreateDirectory(tmp);
        var d = Path.Combine(tmp, "saves-" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(4)));
        Directory.CreateDirectory(d);
        return d;
    }

    public static string ExportName(Db db, string appid)
    {
        var name = Regex.Replace(GameInfo(db, appid)?.Game?.SN("name") ?? "", "[\\\\/:*?\"<>|\\x00-\\x1f]", "_").Trim();
        if (name.Length > 100) name = name[..100];
        return $"{(name == "" ? "game" : name)}_{GameUtil.SafeFilename(appid)}.zip";
    }

    public static async Task<int> ExportSaves(Db db, string appid, string dest, SaveOptions? o = null)
    {
        o ??= new();
        return await WithLock(BackupDir(appid), async () =>
        {
            var info = GameInfo(db, appid) ?? throw Fail("Game not installed", 404);
            var (files, roots) = Collect(info, o, o.MaxFiles, o.MaxBytes);
            if (files.Count == 0) throw Fail("There are no save files to export", 404);
            var stage = WorkDir();
            var part = $"{dest}.{Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(4))}.tmp";
            try
            {
                File.WriteAllBytes(Path.Combine(stage, Meta), MetaOf(appid, o, roots));
                foreach (var f in files)
                {
                    var to = Path.Combine(new[] { stage }.Concat(f.Entry.Split('/')).ToArray());
                    Directory.CreateDirectory(Path.GetDirectoryName(to)!);
                    File.Copy(f.File, to, true);
                    File.SetLastWriteTime(to, File.GetLastWriteTime(f.File));
                }
                var names = new[] { Meta }.Concat(files.Select(f => f.Entry.Split('/')[0]).Distinct());
                await Archive.Zip(part, stage, names);
                File.Move(part, dest, true);
                return files.Count;
            }
            finally { try { File.Delete(part); } catch { } Fs.RemoveTree(stage); }
        });
    }

    static async Task<IZip> OpenForeignZip(string file, string appid, Info info, SaveOptions o, string stage)
    {
        if (Archive.Kind(file) != "zip") throw Fail("This is not a zip file");
        if (new FileInfo(file).Length > o.MaxBytes + 64 * 1024 * 1024) throw Fail("Backup is too large");
        var listed = await Archive.ListEntries(file);
        var entries = listed.Where(e => !e.Dir).Select(e => new ZEntry(e.Path, e.Size, e.Crc != null ? Convert.ToUInt32(e.Crc, 16) : 0)).ToList();
        if (listed.Count > 2 * o.MaxFiles || entries.Count > o.MaxFiles + 1) throw Fail("Backup has too many files");
        if (entries.Sum(e => e.Size) > o.MaxBytes + MaxMetaBytes) throw Fail("Backup is too large");
        var meta = entries.Where(e => e.Name == Meta).ToList();
        if (meta.Count != 1 || meta[0].Size > MaxMetaBytes) throw Fail("Invalid zip: missing or oversized " + Meta);
        await Archive.ExtractFiles(file, [Meta], stage);
        var zip = new StageSource(entries, stage);
        PlanRestore(zip, appid, info, o);
        await Archive.Extract(file, stage, null, default);
        return zip;
    }

    public static async Task<int> ImportSaves(Db db, string appid, string file, SaveOptions? o = null)
    {
        o ??= new(); var stage = WorkDir();
        try
        {
            var info0 = GameInfo(db, appid) ?? throw Fail("Game not installed", 404);
            info0.SavePaths = info0.SavePaths.Concat(RecordedPaths(db, appid)).Distinct().ToList();
            var opened = await OpenForeignZip(file, appid, info0, o, stage);
            return await RestoreFrom(db, appid, o, "import of " + file, (_, _) => opened);
        }
        finally { Fs.RemoveTree(stage); }
    }

    // ── saves during an install ──

    public static Task<List<string>> SaveFiles(string installRoot, IEnumerable<string> patterns, SaveOptions? o = null)
    {
        o ??= new();
        var (files, _) = Collect(new Info { InstallPath = installRoot, SavePaths = patterns.ToList() }, o, long.MaxValue, long.MaxValue);
        return Task.FromResult(files.Select(f => f.File).ToList());
    }

    public static async Task BackupBeforeInstall(string appid, string installRoot, IEnumerable<string> patterns, SaveOptions? o = null)
    {
        o ??= new(); var dir = BackupDir(appid);
        await WithLock(dir, () =>
        {
            try
            {
                var name = CreateBackup(new Info { InstallPath = installRoot, SavePaths = patterns.ToList() }, appid, o, false);
                if (name != null) Prune(dir, false, o.Keep, name);
            }
            catch (Exception e) { Log.Warn($"saves: backup of {appid} before installing failed: {e.Message}"); }
            return Task.CompletedTask;
        });
    }

    static void CopyKeepingTime(string from, string to)
    {
        File.Copy(from, to, true);
        File.SetAttributes(to, FileAttributes.Normal);
        File.SetLastWriteTimeUtc(to, File.GetLastWriteTimeUtc(from));
    }

    static string? FileHash(string file)
    {
        try { using var f = File.OpenRead(file); return Convert.ToHexStringLower(SHA256.HashData(f)); }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException) { return null; }
    }

    static string HeldDir(string appid) => Path.Combine(BackupDir(appid), "held");

    sealed class HeldIndex { public string InstallPath = ""; public List<string> SavePaths = [], Files = []; }
    static HeldIndex? ReadHeld(string appid)
    {
        var f = Path.Combine(HeldDir(appid), "index.json");
        if (!File.Exists(f)) return null;
        var j = JsonNode.Parse(File.ReadAllText(f)) as JsonObject;
        if (j == null) return null;
        return new HeldIndex
        {
            InstallPath = GameUtil.Str(j["installPath"]),
            SavePaths = (j["savePaths"] as JsonArray)?.Select(x => GameUtil.Str(x)).ToList() ?? [],
            Files = (j["files"] as JsonArray)?.Select(x => GameUtil.Str(x)).ToList() ?? [],
        };
    }

    static void PutBack(string appid, HeldIndex index)
    {
        var dir = HeldDir(appid);
        for (int i = 0; i < index.Files.Count; i++)
        {
            var file = index.Files[i]; var copy = Path.Combine(dir, i.ToString());
            if (FileHash(file) == FileHash(copy)) continue;
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            var tmp = $"{file}.{Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(4))}.fume-tmp";
            try
            {
                CopyKeepingTime(copy, tmp);
                try { File.SetAttributes(file, FileAttributes.Normal); } catch { }
                File.Move(tmp, file, true);
            }
            finally { try { File.Delete(tmp); } catch { } }
        }
        try { File.Delete(Path.Combine(dir, "index.json")); } catch { }
        Fs.RemoveTree(dir);
    }

    static Task Recover(string appid, SaveOptions o)
    {
        var index = ReadHeld(appid);
        if (index == null) return Task.CompletedTask;
        Log.Warn($"saves: restoring the saves of {appid} after an interrupted install");
        CreateBackup(new Info { InstallPath = index.InstallPath, SavePaths = index.SavePaths }, appid, o, true);
        PutBack(appid, index);
        return Task.CompletedTask;
    }

    public static Task RecoverSaves(string appid, SaveOptions? o = null) { o ??= new(); return WithLock(BackupDir(appid), () => Recover(appid, o)); }

    public static async Task RecoverAllSaves(SaveOptions? o = null)
    {
        var root = Path.Combine(Paths.DataDir, "saves");
        if (!Directory.Exists(root)) return;
        foreach (var d in Directory.GetDirectories(root))
            try { await RecoverSaves(Path.GetFileName(d), o); } catch (Exception e) { Log.Error($"saves: recovery of {Path.GetFileName(d)} failed: {e.Message}"); }
    }

    // Copies `files` aside while install steps and saved settings files run. Returns release(), which puts them back.
    public static async Task<Func<Task>> HoldSaves(string appid, string installRoot, IEnumerable<string> patterns, IReadOnlyCollection<string> files, SaveOptions? o = null)
    {
        o ??= new(); var key = BackupDir(appid);
        await WithLock(key, async () =>
        {
            await Recover(appid, o);
            if (files.Count == 0) return;
            var dir = HeldDir(appid);
            Fs.RemoveTree(dir);
            Directory.CreateDirectory(dir);
            var held = new List<string>();
            foreach (var f in files)
            {
                if (Fs.Lstat(f) is not FileInfo) continue;
                CopyKeepingTime(f, Path.Combine(dir, held.Count.ToString()));
                held.Add(f);
            }
            WriteAtomic(Path.Combine(dir, "index.json"), Encoding.UTF8.GetBytes(new JsonObject
            {
                ["installPath"] = installRoot,
                ["savePaths"] = new JsonArray(patterns.Select(p => (JsonNode)JsonValue.Create(p)!).ToArray()),
                ["files"] = new JsonArray(held.Select(p => (JsonNode)JsonValue.Create(p)!).ToArray()),
            }.ToJsonString()));
        });
        return () => WithLock(key, () =>
        {
            var index = ReadHeld(appid);
            if (index != null) PutBack(appid, index);
            return Task.CompletedTask;
        });
    }

    // The newest regular backup holding something else than the newest one. Name or null.
    public static Task<string?> OlderBackup(string appid)
    {
        var dir = BackupDir(appid);
        return WithLock<string?>(dir, () =>
        {
            var regular = ParsedBackups(dir).Where(b => !b.Pre).ToList();
            if (regular.Count == 0) return Task.FromResult<string?>(null);
            var current = regular[0];
            foreach (var b in regular.Skip(1))
                if (!SameContent(Path.Combine(dir, current.Name), Path.Combine(dir, b.Name))) return Task.FromResult<string?>(b.Name);
            return Task.FromResult<string?>(null);
        });
    }

    public static string? BusyReason(Db db, string appid, Func<string, bool>? isRunning)
    {
        if (isRunning?.Invoke(appid) == true) return "Game is running";
        return db.Any("SELECT 1 FROM downloads WHERE appid = ? AND status IN ('queued','downloading','verifying','extracting','paused')", appid) ? "Finish or cancel the download of this game first" : null;
    }
}
