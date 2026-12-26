using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

// What this admin client refuses to upload. Mirrors client-electron/game/uploadrules.js.
namespace Fume;

public static class UploadRules
{
    public sealed record Rules(List<string> Folders, List<string> Only, List<string> Files);
    public static readonly Rules None = new([], [], []);

    // The list is the server admin's. Drive roots and Windows are refused whatever it says.
    public static async Task<Rules> Fetch(ServerAccount account)
    {
        var r = await account.Call("/admin/api/uploadrules", timeout: 15_000);
        // Only a server too old to have a list counts as an empty one.
        if (r?.Status != 404 && (r == null || !GameUtil.Truthy(r.Data["success"]))) throw new IOException("Could not read the upload rules from the server");
        List<string> List(string key) => r?.Data[key] is JsonArray a ? [.. a.Select(x => GameUtil.Str(x)).Where(x => x.Length > 0)] : [];
        return new(List("folders"), List("only"), List("files"));
    }

    // null when the rule names a variable this machine lacks.
    static string? Expand(string rule, string drive)
    {
        var missing = false;
        var expanded = Regex.Replace(rule, "%([^%]+)%", m =>
        {
            var value = Environment.GetEnvironmentVariable(m.Groups[1].Value);
            missing |= value == null;
            return value ?? "";
        });
        return missing || expanded.Length == 0 ? null : Fs.Canonical(expanded.StartsWith("?:") ? drive + expanded[2..] : expanded);
    }

    public static string? SourceProblem(string source, Rules rules)
    {
        var at = Fs.Canonical(source);
        var root = Path.GetPathRoot(at) ?? "";
        var drive = root.Length >= 2 ? root[..2] : root;
        bool Hit(IEnumerable<string> list, Func<string, bool> test) => list.Any(rule => Expand(rule, drive) is { } dir && test(dir));
        var refused = at == root
            || Hit(rules.Folders.Prepend("%SystemRoot%"), d => Fs.SameOrInside(at, d))
            || Hit(rules.Only, d => at == d);
        return refused ? $"This folder cannot be uploaded: {source}" : null;
    }

    static Regex Pattern(string name) => new("^" + Regex.Escape(name).Replace("\\*", ".*").Replace("\\?", ".") + "$", RegexOptions.IgnoreCase);

    public static string? FileProblem(IEnumerable<string> paths, Rules rules)
    {
        var patterns = rules.Files.Select(Pattern).ToList();
        var bad = paths.FirstOrDefault(p => patterns.Any(x => x.IsMatch(p[(p.LastIndexOf('/') + 1)..])));
        return bad == null ? null : $"This file must not be uploaded: {bad}";
    }
}
