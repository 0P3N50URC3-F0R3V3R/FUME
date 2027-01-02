using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace Fume;

public sealed class StorageUnavailable() : Exception("Game storage is unavailable");

// Depot folders on other drives. The main folder, <data>/depots, is location "main" and has no row.
public sealed class Storage
{
    public const string Marker = ".fume-depot.json";
    public const string MainId = "main";
    static readonly bool Win = OperatingSystem.IsWindows();

    const RegexOptions AnyCase = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;
    static readonly Regex SystemNames = new(@"^[a-z]:\\(windows|program files|program files \(x86\)|programdata|users|\$recycle\.bin|system volume information)(\\|\z)", AnyCase);
    static readonly Regex LinuxSystem = new(@"^/(bin|boot|dev|etc|lib[^/]*|proc|root|sbin|sys|usr|var|home)(/|\z)|^/\z");

    const string Network = "Network drives cannot hold depots";
    const string System_ = "System folders cannot hold depots";
    const string NoDrive = "That drive does not exist";
    const string Same = "There is already a depot location on that drive";

    public sealed record Root(string Id, string Path);
    public sealed record Location(string id, string path, bool available, long? free, long? total, long games);
    public sealed record Entry(string name, string path, bool blocked, bool taken);

    // Base is null when not even the drive exists.
    readonly record struct Resolved(string Real, string? Base);

    readonly Db db;
    readonly string mainDir;
    readonly List<(string Dir, string Volume)> testVolumes;
    readonly List<string> systemDirs;

    // Held while locations change, so that two requests cannot take one drive.
    readonly object changing = new();
    // Requests and the periodic check share these two. Nothing else is locked while this is held.
    readonly object gate = new();
    readonly Dictionary<string, bool> seen;
    // Refused or listed as unavailable since the last check: a drive can go and return between two of them.
    readonly HashSet<string> missed = [];

    public Storage(Db db, string dataDir)
    {
        this.db = db;
        mainDir = Path.Combine(dataDir, "depots");
        testVolumes = (Environment.GetEnvironmentVariable("FUME_TEST_VOLUMES") ?? "").Split(';', StringSplitOptions.RemoveEmptyEntries).Select(pair =>
        {
            var at = pair.LastIndexOf('=');
            return (ResolveReal(Resolve(pair[..at])).Real, $"test:{pair[(at + 1)..]}");
        }).ToList();

        // Not from USERPROFILE: under a service account it is not where the users are.
        static string? Env(string name) => Environment.GetEnvironmentVariable(name) is { Length: > 0 } v ? v : null;
        systemDirs = !Win ? [] : new[] { Env("SystemRoot"), Env("ProgramFiles"), Env("ProgramFiles(x86)"), Env("ProgramData"),
            Env("SystemDrive") is { } drive ? $@"{drive}\Users" : null }.OfType<string>().Select(d => ResolveReal(Resolve(d)).Real).ToList();

        seen = Rows().ToDictionary(l => l.Id, l => IsAvailable(l.Id));
    }

    // ── paths ──

    static string Fold(string p) => Win ? p.ToLowerInvariant() : p;
    static bool IsUnc(string p) => Win && Regex.IsMatch(p, @"^[\\/]{2}");
    static bool IsRoot(string p) => p == Path.GetPathRoot(p);
    // .NET drops a trailing dot or space and would quietly use another folder; other programs make a literal "Windows.".
    static bool Dotted(string p) => Win && p.Split('\\').Any(part => part.EndsWith('.') || part.EndsWith(' '));
    // A colon past the drive letter is stream syntax: "Windows.::$INDEX_ALLOCATION" makes another such folder.
    static bool Streamed(string p) => Win && p.IndexOf(':', 2) >= 0;
    static bool Under(string p, string dir)
    {
        var (a, b) = (Fold(p), Fold(dir));
        return a == b || a.StartsWith(Path.EndsInDirectorySeparator(b) ? b : b + Path.DirectorySeparatorChar, StringComparison.Ordinal);
    }

    // Not Path.GetFullPath: it drops trailing dots and spaces, which have to be seen and refused.
    static string Resolve(string p)
    {
        var parts = new List<string>();
        foreach (var part in Win ? p[2..].Split('\\', '/') : p.Split('/'))
        {
            if (part is "" or ".") continue;
            if (part != "..") parts.Add(part);
            else if (parts.Count > 0) parts.RemoveAt(parts.Count - 1);
        }
        return (Win ? p[..2] + "\\" : "/") + string.Join(Path.DirectorySeparatorChar, parts);
    }

    // An absolute path as it was written: GetFullPath would also turn short names into long ones.
    public static string FullPath(string p) => IsUnc(p) || !Path.IsPathFullyQualified(p) ? Path.GetFullPath(p) : Resolve(p);

    static string Unquote(string? input) => Regex.Replace((input ?? "").Trim(), "^\"(.*)\"$", "$1");

    // Typed text to an absolute path, or "" when it is not one.
    static string Normalize(string? input)
    {
        var p = Unquote(input);
        if (Win && Regex.IsMatch(p, @"^[a-z]:\z", AnyCase)) p += "\\";
        // Windows counts \games as absolute, on whatever drive the server runs from.
        var full = Win ? Regex.IsMatch(p, @"^[a-z]:[\\/]", AnyCase) : p.StartsWith('/');
        return full ? Resolve(p) : "";
    }

    // The real path of p, following junctions and subst through its nearest existing folder.
    static Resolved ResolveReal(string p)
    {
        var rest = new List<string>();
        for (var cur = p; ;)
        {
            if (RealPath(cur) is { } at) return new(Path.Join([at, .. rest]), at);
            if (Path.GetDirectoryName(cur) is not { Length: > 0 } parent) return new(p, null);
            rest.Insert(0, Path.GetFileName(cur));
            cur = parent;
        }
    }

    // The prefix keeps Windows from rewriting the name.
    static string Raw(string p) => p.StartsWith(@"\\") ? p : @"\\?\" + p;

    static string? RealPath(string p)
    {
        if (!Win)
        {
            var found = realpath(p, 0);
            if (found == 0) return null;
            try { return Marshal.PtrToStringUTF8(found); } finally { free(found); }
        }
        // Access 0 and the backup flag open any folder.
        using var h = CreateFileW(Raw(p), 0, 7, 0, 3, 0x02000000, 0);
        if (h.IsInvalid) return null;
        var buf = new char[32768];
        var real = new string(buf, 0, (int)GetFinalPathNameByHandleW(h, buf, (uint)buf.Length, 0));
        return real.Length == 0 ? null : real.StartsWith(@"\\?\UNC\") ? @"\\" + real[8..] : real[4..];
    }

    static string VolumeAt(string real)
    {
        if (!Win) return LinuxDevice(real);
        var mount = new char[32768];
        var name = new char[64];
        if (!GetVolumePathNameW(real, mount, (uint)mount.Length)) throw new Win32Exception(Marshal.GetLastPInvokeError());
        if (!GetVolumeNameForVolumeMountPointW(Text(mount), name, (uint)name.Length)) throw new Win32Exception(Marshal.GetLastPInvokeError());
        return Text(name);
    }
    static string Text(char[] buf) => new(buf, 0, Array.IndexOf(buf, '\0'));

    // Fields of mountinfo: id, parent, device, root, mount point. Of two mounts on one folder the later one is on top.
    static string LinuxDevice(string real) => File.ReadLines("/proc/self/mountinfo").Select(l => l.Split(' '))
        .Select(f => (Device: f[2], At: Regex.Replace(f[4], @"\\([0-7]{3})", m => ((char)Convert.ToInt32(m.Groups[1].Value, 8)).ToString())))
        .Where(m => Under(real, m.At)).Aggregate((best, m) => m.At.Length >= best.At.Length ? m : best).Device;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, nint security, uint disposition, uint flags, nint template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, [Out] char[] path, uint length, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool GetVolumePathNameW(string name, [Out] char[] path, uint length);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool GetVolumeNameForVolumeMountPointW(string mount, [Out] char[] name, uint length);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern bool GetDiskFreeSpaceExW(string dir, out long free, out long total, nint totalFree);
    [DllImport("libc")] static extern nint realpath([MarshalAs(UnmanagedType.LPUTF8Str)] string path, nint resolved);
    [DllImport("libc")] static extern void free(nint p);

    static string? ReadMarker(string dir)
    {
        try
        {
            // Shared, so that reading never stands in the way of whoever removes or replaces the file.
            using var file = new FileStream(Path.Join(dir, Marker), FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var doc = JsonDocument.Parse(file);
            return J.AsString(J.Get(doc.RootElement, "id")) is { Length: > 0 } id ? id : null;
        }
        catch { return null; }
    }

    static (long? Free, long? Total) Space(string dir)
    {
        // DriveInfo would answer for the drive letter, also where another volume is mounted in the folder.
        if (Win) return GetDiskFreeSpaceExW(Raw(dir), out var free, out var total, 0) ? (free, total) : (null, null);
        try { var d = new DriveInfo(dir); return (d.AvailableFreeSpace, d.TotalSize); }
        catch { return (null, null); }
    }

    string? TestVolume(string real) => testVolumes.FirstOrDefault(v => Under(real, v.Dir)).Volume;
    string? VolumeOf(Resolved r) => TestVolume(r.Real) ?? (r.Base == null ? null : VolumeAt(r.Base));
    string? KnownVolume(Resolved r)
    {
        try { return VolumeOf(r); } catch { return null; }
    }

    string? Blocked(string p, string real)
    {
        if (IsUnc(real)) return Network;
        if (Dotted(p) || Dotted(real)) return System_;
        if (TestVolume(real) != null) return null;
        return (Win ? SystemNames.IsMatch(real) || systemDirs.Any(d => Under(real, d)) : LinuxSystem.IsMatch(real)) ? System_ : null;
    }

    // ── locations ──

    static Root ToRoot(Row r) => new(r.S("id"), r.S("path"));
    List<Root> Rows() => db.All("SELECT id, path FROM depot_locations ORDER BY rowid").Select(ToRoot).ToList();
    Root? Find(string id) => db.One("SELECT id, path FROM depot_locations WHERE id=?", id) is { } r ? ToRoot(r) : null;
    List<Root> All() => [new(MainId, mainDir), .. Rows()];

    HashSet<string> UsedVolumes(IEnumerable<Root> locations) =>
        locations.Select(l => KnownVolume(ResolveReal(l.Path))).OfType<string>().ToHashSet();

    // Where a location is, or null while its drive is away.
    string? PathOf(string id) => id == MainId ? mainDir : Find(id) is { } l && ReadMarker(l.Path) == id ? l.Path : null;

    public bool Exists(string? id) => id == MainId || id != null && Find(id) != null;
    public bool IsAvailable(string id) => PathOf(id) != null;

    Location Describe(Root l)
    {
        var available = IsAvailable(l.Id);
        var (free, total) = available ? Space(l.Path) : (null, null);
        return new(l.Id, l.Path, available, free, total, db.Count("SELECT COUNT(*) AS games FROM depots WHERE COALESCE(location_id, ?)=?", MainId, l.Id));
    }

    public List<Location> List() => All().Select(Describe).ToList();

    public string LocationOf(string appid) =>
        (db.One("SELECT location_id FROM depots WHERE appid=?", appid)
            ?? db.One("SELECT location_id FROM depots WHERE appid=? COLLATE NOCASE", appid))?.SN("location_id") ?? MainId;

    public string RootFor(string id)
    {
        if (PathOf(id) is { } root) return root;
        lock (gate) missed.Add(id);
        throw new StorageUnavailable();
    }

    public string RootOf(string appid) => RootFor(LocationOf(appid));
    public List<Root> AvailableRoots() => All().Where(l => IsAvailable(l.Id)).ToList();

    public List<string> UnavailableAppids()
    {
        var up = AvailableRoots().Select(l => l.Id).ToHashSet();
        var off = db.All("SELECT appid, location_id FROM depots WHERE location_id IS NOT NULL ORDER BY appid").Where(g => !up.Contains(g.S("location_id"))).ToList();
        lock (gate) foreach (var g in off) missed.Add(g.S("location_id"));
        return off.Select(g => g.S("appid")).ToList();
    }

    public (string? Error, Location? Location) Add(string? input)
    {
        lock (changing)
        {
            // Checked as typed: resolving turns \\server into a folder on the current drive.
            if (IsUnc(Unquote(input))) return (Network, null);
            var target = Normalize(input);
            if (target.Length == 0) return (NoDrive, null);
            if (Streamed(target)) return (System_, null);
            var resolved = ResolveReal(target);
            if (Win && (IsRoot(target) || IsRoot(resolved.Real)))
            {
                target = Path.Join(target, "FUME-depots");
                resolved = ResolveReal(target);
            }

            if (Blocked(target, resolved.Real) is { } refusal) return (refusal, null);
            if (resolved.Base == null) return (NoDrive, null);
            string? volume;
            try { volume = VolumeOf(resolved); }
            catch (Exception e) { return (e.Message, null); }

            var markerId = ReadMarker(target);
            var known = markerId == null ? null : Find(markerId);
            var moved = known != null && !IsAvailable(known.Id);
            // A replaced disk: the recorded folder has no marker to recognise it by, or one from another server.
            var lost = known != null ? null : Rows().FirstOrDefault(l => Fold(ResolveReal(l.Path).Real) == Fold(resolved.Real));
            var own = moved ? known : lost;
            // Windows may have given this disk the letter of a missing one, whose recorded path then points here.
            var others = moved ? AvailableRoots() : All().Where(l => l.Id != lost?.Id);
            if (UsedVolumes(others).Contains(volume!)) return (Same, null);
            if (known != null && !moved) return ($"This location is still available at {known.Path}", null);

            var id = own?.Id ?? Util.RandHex(6);
            if (!moved)
            {
                try
                {
                    Directory.CreateDirectory(target);
                    File.WriteAllText(Path.Join(target, Marker), J.Str(new { id }));
                }
                catch (Exception e) { return (e.Message, null); }
            }
            if (own != null) db.Run("UPDATE depot_locations SET path=? WHERE id=?", target, id);
            else
            {
                db.Run("INSERT INTO depot_locations (id, path) VALUES (?, ?)", id, target);
                lock (gate) seen[id] = true;
            }
            return (null, Describe(new(id, target)));
        }
    }

    public string? Remove(string id)
    {
        if (id == MainId) return "The main depot folder cannot be removed";
        // The database lock too: no game may be added here between the check and the removal.
        lock (changing) lock (db.Gate)
        {
            if (db.Any("SELECT 1 FROM depots WHERE location_id=?", id)) return "Games still use this location";
            if (PathOf(id) is { } root)
            {
                try { Builds.Delete(Path.Join(root, Marker)); }
                catch (Exception e) { return e.Message; }
            }
            db.Run("DELETE FROM depot_locations WHERE id=?", id);
            lock (gate) seen.Remove(id);
            return null;
        }
    }

    static IEnumerable<string> Drives() => !Win ? ["/"] : "ABCDEFGHIJKLMNOPQRSTUVWXYZ".Select(l => $@"{l}:\").Where(Directory.Exists);

    public (string? Error, string Path, List<Entry> Entries) Browse(string? input)
    {
        var dir = "";
        List<(string Name, string Path)> found;
        if (string.IsNullOrWhiteSpace(input)) found = Drives().Select(d => (d, d)).ToList();
        else
        {
            if (IsUnc(Unquote(input))) return (Network, "", []);
            dir = Normalize(input);
            if (dir.Length == 0) return (NoDrive, "", []);
            if (Streamed(dir)) return (System_, "", []);
            if (IsUnc(ResolveReal(dir).Real)) return (Network, "", []);
            try
            {
                found = new DirectoryInfo(dir).EnumerateDirectories()
                    .Select(d => (d.Name, Path: Path.Join(dir, d.Name), Link: d.Attributes.HasFlag(FileAttributes.ReparsePoint)))
                    .Where(d => !d.Link || RealPath(d.Path) != null)
                    // Code units of the upper-cased names: culture order differs between the two servers' runtimes.
                    .OrderBy(d => d.Name.ToUpperInvariant(), StringComparer.Ordinal)
                    .Select(d => (d.Name, d.Path)).ToList();
            }
            catch (Exception e) { return (e.Message, "", []); }
        }
        var used = UsedVolumes(All());
        return (null, dir, found.Select(f =>
        {
            var resolved = ResolveReal(f.Path);
            return new Entry(f.Name, f.Path, Blocked(f.Path, resolved.Real) != null, KnownVolume(resolved) is { } v && used.Contains(v));
        }).ToList());
    }

    public (List<string> Gone, List<string> Back) Check()
    {
        var gone = new List<string>();
        var back = new List<string>();
        lock (changing)
        {
            foreach (var (id, _) in Rows())
            {
                // Taken before the look: what is missed during it belongs to the next check.
                bool was;
                lock (gate) was = !missed.Remove(id) && seen.GetValueOrDefault(id, true);
                var now = IsAvailable(id);
                lock (gate)
                {
                    if (!now && seen.GetValueOrDefault(id, true)) gone.Add(id);
                    if (now && !was) back.Add(id);
                    seen[id] = now;
                }
            }
        }
        return (gone, back);
    }
}
