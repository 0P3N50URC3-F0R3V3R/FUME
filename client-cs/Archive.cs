using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;

namespace Fume;

// Game archives: .rar through UnRAR.exe, .zip / .7z through 7za.exe. Both ship inside the exe and are unpacked
// into <data>\tools on first use.
public sealed class ArchiveException(string m, int exitCode = 0) : Exception(m) { public int ExitCode = exitCode; }

public static class Archive
{
    public sealed record Entry(string Path, long Size, bool Dir, string? Crc);
    static readonly HashSet<string> PlainTypes = ["File", "Directory"];

    static string? tools;
    static readonly object toolGate = new();
    public static string ToolsDir()
    {
        lock (toolGate)
        {
            if (tools != null) return tools;
            var dir = Path.Combine(Paths.DataDir, "tools");
            Directory.CreateDirectory(dir);
            var asm = typeof(Archive).Assembly;
            foreach (var name in new[] { "UnRAR.exe", "7za.exe" })
            {
                using var s = asm.GetManifestResourceStream("tools/" + name);
                if (s == null) continue;
                var dest = Path.Combine(dir, name);
                if (File.Exists(dest) && new FileInfo(dest).Length == s.Length) continue;
                using var f = File.Create(dest);
                s.CopyTo(f);
            }
            return tools = dir;
        }
    }
    static string Unrar => Path.Combine(ToolsDir(), "UnRAR.exe");
    static string SevenZip => Path.Combine(ToolsDir(), "7za.exe");

    public static string Kind(string file)
    {
        try
        {
            using var f = File.OpenRead(file);
            var b = new byte[6]; var n = f.Read(b, 0, 6);
            var hex = Convert.ToHexStringLower(b, 0, n);
            if (hex.StartsWith("504b0304") || hex.StartsWith("504b0506")) return "zip";
            if (hex.StartsWith("377abcaf271c")) return "7z";
        }
        catch { }
        return "rar";
    }

    public static bool UnsafeName(string name) =>
        name == "" || name[0] == '\\' || name[0] == '/' || name.Contains(':') || name.Any(ch => ch < 0x20) ||
        name.Split('\\', '/').Any(s => s.StartsWith("..") && Regex.IsMatch(s, @"^[. ]+$"));

    static Process Start(string exe, IEnumerable<string> args, string? cwd = null)
    {
        var psi = new ProcessStartInfo(exe) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8 };
        if (cwd != null) psi.WorkingDirectory = cwd;
        foreach (var a in args) psi.ArgumentList.Add(a);
        return Process.Start(psi)!;
    }

    static string ToolName(string exe) => exe.Contains("7za", StringComparison.OrdinalIgnoreCase) ? "7za" : "unrar";

    public static async Task<string> Capture(string exe, IEnumerable<string> args, CancellationToken ct, string? cwd = null)
    {
        using var p = Start(exe, args, cwd);
        using var reg = ct.Register(() => { try { p.Kill(true); } catch { } });
        var err = p.StandardError.ReadToEndAsync();
        var outp = await p.StandardOutput.ReadToEndAsync();
        await p.WaitForExitAsync();
        ct.ThrowIfCancellationRequested();
        if (p.ExitCode != 0) { var e = await err; throw new ArchiveException($"{ToolName(exe)} failed (exit {p.ExitCode}): {(e.Length > 500 ? e[^500..] : e).Trim()}", p.ExitCode); }
        return outp;
    }

    // UnRAR draws "  45%" with backspaces; the percent is the last number before a '%'.
    static async Task Unpack(string exe, IEnumerable<string> args, Action<int>? onPercent, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        using var p = Start(exe, args);
        using var reg = ct.Register(() => { try { p.Kill(true); } catch { } });
        var tail = new StringBuilder(); int last = -1; object gate = new();
        void OnData(string s)
        {
            lock (gate)
            {
                tail.Append(s); if (tail.Length > 2000) tail.Remove(0, tail.Length - 2000);
                if (onPercent == null) return;
                int pct = -1;
                foreach (Match m in Regex.Matches(s, @"\b(\d{1,3})%")) pct = Math.Min(100, int.Parse(m.Groups[1].Value));
                if (pct >= 0 && pct != last) { last = pct; onPercent(pct); }
            }
        }
        async Task Pump(StreamReader r)
        {
            var buf = new char[4096]; int n;
            while ((n = await r.ReadAsync(buf, 0, buf.Length)) > 0) OnData(new string(buf, 0, n));
        }
        await Task.WhenAll(Pump(p.StandardOutput), Pump(p.StandardError));
        await p.WaitForExitAsync();
        ct.ThrowIfCancellationRequested();
        if (p.ExitCode == 0) { if (onPercent != null && last != 100) onPercent(100); return; }
        var lines = Regex.Replace(tail.ToString(), "[\b\r]+", "\n").Split('\n').Select(l => l.Trim()).Where(l => l != "").TakeLast(5);
        throw new ArchiveException($"{ToolName(exe)} failed (exit {p.ExitCode}): {string.Join("\n", lines)}", p.ExitCode);
    }

    static void CheckListing(string listing)
    {
        int names = 0, types = 0;
        foreach (var line in listing.Split('\n'))
        {
            var m = Regex.Match(line.TrimEnd('\r'), @"^\s*(Name|Type): (.*?)$");
            if (!m.Success) continue;
            if (m.Groups[1].Value == "Name") { names++; if (UnsafeName(m.Groups[2].Value)) throw new ArchiveException($"Archive refused: unsafe entry name \"{m.Groups[2].Value}\""); }
            else { types++; if (!PlainTypes.Contains(m.Groups[2].Value)) throw new ArchiveException($"Archive refused: it contains a link ({m.Groups[2].Value})"); }
        }
        if (names == 0 || names != types) throw new ArchiveException("Archive refused: its listing could not be verified");
    }

    static Task<string> ListRar(string archive, CancellationToken ct) => Capture(Unrar, ["vt", "-cfg-", "-c-", "-p-", "-scf", archive], ct);

    static List<Entry> ParseRar(string listing)
    {
        var entries = new List<(string path, long size, bool dir)>();
        foreach (var line in listing.Split('\n'))
        {
            var m = Regex.Match(line.TrimEnd('\r'), @"^\s*(Name|Type|Size): (.*?)$");
            if (!m.Success) continue;
            if (m.Groups[1].Value == "Name") entries.Add((m.Groups[2].Value.Replace('\\', '/'), 0, false));
            else if (entries.Count == 0) continue;
            else if (m.Groups[1].Value == "Type") entries[^1] = entries[^1] with { dir = m.Groups[2].Value == "Directory" };
            else entries[^1] = entries[^1] with { size = long.Parse(m.Groups[2].Value) };
        }
        return entries.Select(e => new Entry(e.path, e.size, e.dir, null)).ToList();
    }

    static string[] Common(string kind) => ["-p-", "-sccUTF-8", $"-t{kind}"];

    static List<Entry> ParseSlt(string listing)
    {
        var lines = listing.Split('\n').Select(l => l.TrimEnd('\r')).ToList();
        var start = lines.IndexOf("----------");
        var entries = new List<(string path, long size, bool dir, string? crc)>();
        foreach (var line in start < 0 ? [] : lines.Skip(start + 1))
        {
            var m = Regex.Match(line, @"^(Path|Size|CRC|Folder|Attributes|Symbolic Link|Hard Link) = ?(.*)$");
            if (!m.Success) continue;
            string key = m.Groups[1].Value, value = m.Groups[2].Value;
            if (key == "Path")
            {
                if (UnsafeName(value)) throw new ArchiveException($"Archive refused: unsafe entry name \"{value}\"");
                entries.Add((value.Replace('\\', '/'), 0, false, null)); continue;
            }
            var parts = value.Split(' ');
            var flags = parts[0]; var modes = parts.Skip(1);
            var link = key == "Attributes" ? (Regex.IsMatch(flags, "^[A-Za-z]*L") || modes.Any(x => Regex.IsMatch(x, "^l[r-][w-]"))) : key.EndsWith("Link") && value != "";
            if (link) throw new ArchiveException("Archive refused: it contains a link");
            if (entries.Count == 0) continue;
            var last = entries[^1];
            if (key == "Size") last.size = long.Parse(value);
            else if (key == "CRC") last.crc = value;
            else if ((key == "Folder" && value == "+") || (key == "Attributes" && flags.Contains('D'))) last.dir = true;
            entries[^1] = last;
        }
        if (entries.Count == 0) throw new ArchiveException("Archive refused: its listing could not be verified");
        return entries.Select(e => new Entry(e.path, e.size, e.dir, e.crc)).ToList();
    }

    static async Task<List<Entry>> ListSeven(string archive, string kind, CancellationToken ct) =>
        ParseSlt(await Capture(SevenZip, ["l", "-slt", .. Common(kind), archive], ct));

    public static void AssertContainedTree(string root)
    {
        if (!Directory.Exists(root)) return;
        var top = Fs.Canonical(root);
        var stack = new Stack<string>(); stack.Push(root);
        while (stack.Count > 0)
        {
            var dir = stack.Pop();
            foreach (var e in new DirectoryInfo(dir).EnumerateFileSystemInfos())
            {
                if (Fs.IsLink(e) || !Fs.SameOrInside(Fs.Canonical(e.FullName), top)) throw new ArchiveException($"Install folder contains a link or escapes it: {e.FullName}");
                if (e is DirectoryInfo) stack.Push(e.FullName);
            }
        }
    }

    static async Task WithExcludes(string archive, IEnumerable<string> exclude, Func<string?, Task> run)
    {
        var ex = exclude.ToList();
        if (ex.Count == 0) { await run(null); return; }
        var list = archive + ".skip.lst";
        File.WriteAllText(list, string.Concat(ex.Select(p => p.Replace('/', '\\') + "\r\n")), new UTF8Encoding(false));
        try { await run(list); } finally { try { File.Delete(list); } catch { } }
    }

    static string AsFolder(string d) => d.EndsWith('\\') ? d : d + "\\";

    public static async Task Extract(string archive, string dest, Action<int>? onPercent, CancellationToken ct, IReadOnlyCollection<string>? exclude = null)
    {
        exclude ??= [];
        var kind = Kind(archive);
        ct.ThrowIfCancellationRequested();
        if (kind == "rar")
        {
            CheckListing(await ListRar(archive, ct));
            AssertContainedTree(dest);
            await WithExcludes(archive, exclude, async list =>
            {
                var skip = list != null ? new[] { "-scfl", $"-x@{list}" } : [];
                try { await Unpack(Unrar, ["x", "-y", "-o+", .. skip, archive, AsFolder(dest)], onPercent, ct); }
                catch (ArchiveException e) when (list != null && e.ExitCode == 10) { }
            });
            AssertContainedTree(dest);
            return;
        }
        await ListSeven(archive, kind, ct);
        AssertContainedTree(dest);
        var alone = exclude.Where(p => p != p.Trim()).Select(p => "-x!" + p.Replace('/', '\\')).ToList();
        await WithExcludes(archive, exclude.Where(p => p == p.Trim()), list =>
        {
            var skip = exclude.Count > 0 ? new[] { "-spd" }.Concat(alone).Concat(list != null ? ["-scsUTF-8", $"-x@{list}"] : []).ToArray() : [];
            return Unpack(SevenZip, ["x", "-y", "-aoa", "-bsp1", .. skip, .. Common(kind), $"-o{dest}", archive], onPercent, ct);
        });
        AssertContainedTree(dest);
    }

    public static async Task<List<Entry>> ListEntries(string archive, CancellationToken ct = default)
    {
        var kind = Kind(archive);
        if (kind != "rar") return await ListSeven(archive, kind, ct);
        var l = await ListRar(archive, ct);
        CheckListing(l);
        return ParseRar(l);
    }

    public static async Task ExtractFiles(string archive, IReadOnlyCollection<string> paths, string dest, CancellationToken ct = default)
    {
        var kind = Kind(archive);
        if (paths.Count == 0) return;
        var list = dest + ".lst";
        if (kind == "rar" && paths.Any(p => p.Contains('*') || p.Contains('?'))) throw new ArchiveException("Archive refused: unsafe entry name");
        File.WriteAllText(list, string.Concat(paths.Select(p => p.Replace('/', '\\') + "\r\n")), new UTF8Encoding(false));
        try
        {
            AssertContainedTree(dest);
            if (kind == "rar")
            {
                try { await Unpack(Unrar, ["x", "-y", "-o+", "-cfg-", "-c-", "-p-", "-scfl", archive, "@" + list, AsFolder(dest)], null, ct); }
                catch (ArchiveException e) when (e.ExitCode == 10) { }
            }
            else await Unpack(SevenZip, ["x", "-y", "-aoa", "-spd", "-scsUTF-8", .. Common(kind), $"-o{dest}", archive, "@" + list], null, ct);
            AssertContainedTree(dest);
        }
        finally { try { File.Delete(list); } catch { } }
    }

    public static Task Zip(string dest, string cwd, IEnumerable<string> names, CancellationToken ct = default) =>
        Capture(SevenZip, ["a", "-tzip", "-mcu=on", "-y", dest, .. names], ct, cwd);
}
