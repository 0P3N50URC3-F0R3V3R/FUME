using System.Text.RegularExpressions;

namespace Fume;

// Path rules shared by installs, saves and deletes: nothing is written outside its folder or through a link.
public static class Fs
{
    public static readonly Regex Device = new(@"^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9¹²³]) *(\.|$)", RegexOptions.IgnoreCase);
    static readonly string[] SystemEnv = ["SystemRoot", "windir", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData"];
    static readonly Regex SystemDriveDirs = new(@"^[a-z]:\\(\$recycle\.bin|system volume information|recovery|boot|windows)(\\|$)", RegexOptions.IgnoreCase);
    public static readonly StringComparison Ci = StringComparison.OrdinalIgnoreCase;

    static string StripNs(string s)
    {
        s = Regex.Replace(s, @"^\\\\[?.]\\UNC\\", @"\\", RegexOptions.IgnoreCase);
        return Regex.Replace(s, @"^\\\\[?.]\\", "");
    }

    static string MapAdminShare(string s)
    {
        var hosts = new[] { "localhost", @"127\.0\.0\.1", Regex.Escape(Environment.MachineName) };
        var m = Regex.Match(s, $@"^\\\\(?:{string.Join("|", hosts)})\\([a-z])\$(\\.*)?$", RegexOptions.IgnoreCase);
        return m.Success ? $"{m.Groups[1].Value}:{(m.Groups[2].Success ? m.Groups[2].Value : "\\")}" : s;
    }

    static string Lexical(string p) => Path.GetFullPath(MapAdminShare(StripNs(p.Replace('/', '\\'))));
    static string Key(string p) => p.ToLowerInvariant();

    // Real path of the deepest existing ancestor (links, 8.3 names resolved) plus the missing tail.
    public static string Canonical(string p)
    {
        var lex = Lexical(p);
        var cur = lex; var tail = new List<string>();
        while (true)
        {
            try
            {
                if (Directory.Exists(cur) || File.Exists(cur))
                {
                    FileSystemInfo fi = Directory.Exists(cur) ? new DirectoryInfo(cur) : new FileInfo(cur);
                    var real = fi.ResolveLinkTarget(true)?.FullName ?? fi.FullName;
                    var up = RealParents(real);
                    tail.Reverse();
                    return Key(Path.Combine(new[] { MapAdminShare(StripNs(up)) }.Concat(tail).ToArray()));
                }
            }
            catch { }
            var parent = Path.GetDirectoryName(cur);
            if (parent == null || parent == cur) return Key(lex);
            tail.Add(Path.GetFileName(cur));
            cur = parent;
        }
    }

    // Resolves links in parent directories too.
    static string RealParents(string full)
    {
        var parts = new List<string>(); var cur = full;
        while (true)
        {
            var parent = Path.GetDirectoryName(cur);
            if (parent == null) break;
            try
            {
                var di = new DirectoryInfo(parent);
                var t = di.ResolveLinkTarget(true);
                if (t != null) { var rest = Path.GetRelativePath(parent, full); return Path.Combine(RealParents(t.FullName), rest); }
            }
            catch { }
            cur = parent;
        }
        return full;
    }

    public static bool SameOrInside(string child, string parent) =>
        child == parent || child.StartsWith(parent.EndsWith('\\') ? parent : parent + "\\", StringComparison.Ordinal);

    static bool IsRoot(string c) => Path.GetPathRoot(c) is { } r && (r == c || r == c + "\\");

    public static bool IsAbsolute(string p) => Regex.IsMatch(MapAdminShare(StripNs(p.Replace('/', '\\'))), @"^([A-Za-z]:\\|\\\\[^\\])");

    public static bool IsSystemPath(string? p)
    {
        if (string.IsNullOrEmpty(p) || !IsAbsolute(p)) return true;
        var lex = Key(Lexical(p)); var canon = Canonical(p);
        foreach (var c in new[] { lex, canon }) if (IsRoot(c) || SystemDriveDirs.IsMatch(c)) return true;
        foreach (var name in SystemEnv)
        {
            var dir = Environment.GetEnvironmentVariable(name);
            if (string.IsNullOrEmpty(dir)) continue;
            var dirs = new[] { Key(Lexical(dir)), Canonical(dir) };
            if (dirs.Any(d => SameOrInside(lex, d) || SameOrInside(canon, d))) return true;
        }
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        return home != "" && (canon == Canonical(home) || lex == Key(Lexical(home)));
    }

    public static bool IsProtectedDeleteTarget(string? target, IEnumerable<string> guarded)
    {
        if (string.IsNullOrEmpty(target) || !IsAbsolute(target)) return true;
        var forms = new[] { Key(Lexical(target)), Canonical(target) };
        if (forms.Any(IsRoot)) return true;
        var list = new[] { Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) }.Concat(guarded).Where(x => x != "");
        return list.Any(g => { var gf = new[] { Key(Lexical(g)), Canonical(g) }; return forms.Any(t => gf.Any(f => SameOrInside(f, t))); });
    }

    public static string? UnsafeRelative(string? rel)
    {
        if (string.IsNullOrEmpty(rel)) return "path is empty";
        if (Regex.IsMatch(rel, @"[:\x00-\x1f\x7f]")) return "path has a forbidden character";
        if (rel[0] == '\\' || rel[0] == '/') return "path is not relative";
        if (rel.Split('\\', '/').Any(s => s == "" || Regex.IsMatch(s, "[. ]$") || Device.IsMatch(s))) return "path has a forbidden segment";
        return null;
    }

    public sealed record Contained(string Target, FileSystemInfo? Stat);

    public static Contained ResolveContained(string root, string rel)
    {
        if (!Path.IsPathRooted(root)) throw new IOException("install folder is not an absolute path");
        var reason = UnsafeRelative(rel);
        if (reason != null) throw new IOException(reason);
        var parts = rel.Split('\\', '/');
        var target = Path.Combine(new[] { root }.Concat(parts).ToArray());
        var top = Canonical(root); var real = Canonical(target);
        if (real == top || !SameOrInside(real, top)) throw new IOException("path leaves the install folder");
        var current = root; FileSystemInfo? stat = null;
        foreach (var part in parts)
        {
            current = Path.Combine(current, part);
            stat = Lstat(current);
            if (stat == null) break;
            if (stat.LinkTarget != null || (stat.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException("path goes through a link");
        }
        return new(target, current == target ? stat : null);
    }

    public static FileSystemInfo? Lstat(string p)
    {
        if (Directory.Exists(p)) return new DirectoryInfo(p);
        if (File.Exists(p)) return new FileInfo(p);
        return null;
    }

    public static bool IsLink(FileSystemInfo i) => i.LinkTarget != null || (i.Attributes & FileAttributes.ReparsePoint) != 0;

    // Recursive delete that never goes through a junction or symlink.
    public static void RemoveTree(string target)
    {
        var st = Lstat(target);
        if (st == null) return;
        if (IsLink(st)) { if (st is DirectoryInfo) Directory.Delete(target); else DeleteFile(target); return; }
        if (st is DirectoryInfo d)
        {
            foreach (var e in d.EnumerateFileSystemInfos()) RemoveTree(e.FullName);
            Directory.Delete(target);
            return;
        }
        DeleteFile(target);
    }

    // RemoveTree off the calling thread: a game folder holds many files. Files of one folder go 8 at a time,
    // folders one after another.
    public static Task RemoveTreeAsync(string target) => Task.Run(() => RemoveTreeParallel(target));

    static void RemoveTreeParallel(string target)
    {
        if (Lstat(target) is not DirectoryInfo d || IsLink(d)) { RemoveTree(target); return; }
        var entries = d.GetFileSystemInfos();
        Parallel.ForEach(entries.Where(e => e is FileInfo || IsLink(e)), new ParallelOptions { MaxDegreeOfParallelism = 8 }, e => RemoveTree(e.FullName));
        foreach (var e in entries) if (e is DirectoryInfo && !IsLink(e)) RemoveTreeParallel(e.FullName);
        Directory.Delete(target);
    }

    public static void DeleteFile(string f)
    {
        try { File.Delete(f); }
        catch (UnauthorizedAccessException) { File.SetAttributes(f, FileAttributes.Normal); File.Delete(f); }
    }

    public static void WriteContained(string root, string rel, byte[] data)
    {
        var (target, stat) = ResolveContained(root, rel);
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        var ro = stat != null && (stat.Attributes & FileAttributes.ReadOnly) != 0;
        if (ro) File.SetAttributes(target, stat!.Attributes & ~FileAttributes.ReadOnly);
        File.WriteAllBytes(target, data);
        if (ro) File.SetAttributes(target, stat!.Attributes);
    }

    public static string Sha256(byte[] b) => Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(b));
}
