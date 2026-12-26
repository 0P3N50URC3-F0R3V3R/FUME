using System.Text.RegularExpressions;

// An admin's per-game ignore rules for folder uploads. Mirrors client-electron/game/ignorerules.js.
namespace Fume;

public static class IgnoreRules
{
    public const int MaxRules = 2000, MaxLength = 500;

    sealed record Rule(bool DirOnly, bool Anchored, Regex Pattern);

    static Rule? Parse(string rule)
    {
        var text = rule.Trim().Replace('\\', '/');
        var dirOnly = text.EndsWith('/');
        text = text.TrimEnd('/');
        // A slash anywhere ties the rule to that place under the picked folder.
        var anchored = text.Contains('/');
        text = text.TrimStart('/');
        if (text.Length == 0) return null;
        var source = Regex.Escape(text).Replace("\\*", "[^/]*").Replace("\\?", "[^/]");
        return new(dirOnly, anchored, new Regex("^" + source + "$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant));
    }

    // The rules of a page message: none when absent, null when it is not a list of rules.
    public static List<string>? Clean(System.Text.Json.JsonElement? value)
    {
        if (value is not { } list) return [];
        if (list.ValueKind != System.Text.Json.JsonValueKind.Array || list.GetArrayLength() > MaxRules) return null;
        var rules = new List<string>();
        foreach (var item in list.EnumerateArray())
        {
            if (item.ValueKind != System.Text.Json.JsonValueKind.String || item.GetString() is not { Length: <= MaxLength } rule) return null;
            if (rule.Trim().Length > 0) rules.Add(rule.Trim());
        }
        return rules;
    }

    // Whether this file or folder stays behind. rel uses '/' and is relative to the picked folder.
    public static Func<string, bool, bool> Compile(IEnumerable<string> rules)
    {
        var parsed = rules.Select(Parse).OfType<Rule>().ToList();
        return (rel, isDir) =>
        {
            var name = rel[(rel.LastIndexOf('/') + 1)..];
            return parsed.Any(r => (isDir || !r.DirOnly) && r.Pattern.IsMatch(r.Anchored ? rel : name));
        };
    }
}
