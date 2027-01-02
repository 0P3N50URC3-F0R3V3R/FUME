using System.Text.Json;
using System.Text.RegularExpressions;

// The named lists of what an admin leaves out when uploading a game. Mirrors server-node/src/ignorelists.js.
namespace Fume;

public static class IgnoreLists
{
    const string Suffix = "_ignore_filelist.json";
    public const int MaxLists = 50;
    const int MaxRules = 2000, MaxLength = 500;
    static readonly Regex Device = new(@"^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9¹²³]) *(\.|$)", RegexOptions.IgnoreCase);
    static readonly Regex Forbidden = new(@"[\\/:*?""<>|\p{Cc}]");

    public static bool NameOk(string? n)
    {
        if (n is not { Length: >= 1 and <= 64 } || Forbidden.IsMatch(n) || n[^1] is '.' or ' ' || Device.IsMatch(n)) return false;
        for (var i = 0; i < n.Length; i++)
        {
            if (char.IsHighSurrogate(n[i]) && i + 1 < n.Length && char.IsLowSurrogate(n[i + 1])) i++;
            else if (char.IsSurrogate(n[i])) return false;
        }
        return true;
    }

    // The rules of a request body, or null when they are not a list of rules.
    public static List<string>? Rules(JsonElement? value)
    {
        if (value is not { ValueKind: JsonValueKind.Array } list || list.GetArrayLength() > MaxRules) return null;
        var rules = new List<string>();
        foreach (var item in list.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String || item.GetString() is not { Length: <= MaxLength } rule) return null;
            rules.Add(rule);
        }
        return rules;
    }

    static List<string> Names(string folder) =>
        !Directory.Exists(folder) ? [] : [.. Directory.GetFiles(folder).Select(f => Path.GetFileName(f)!).Where(f => f.EndsWith(Suffix, StringComparison.Ordinal)).Select(f => f[..^Suffix.Length])];

    public static List<Dictionary<string, object?>> Read(string folder)
    {
        var lists = new List<Dictionary<string, object?>>();
        foreach (var name in Names(folder).OrderBy(n => n.ToLowerInvariant(), StringComparer.Ordinal))
        {
            // A damaged file is left out, so it can be saved again over.
            try
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(folder, name + Suffix)));
                if (Rules(J.Get(doc.RootElement, "rules")) is { } rules) lists.Add(new() { ["name"] = name, ["rules"] = rules });
            }
            catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException) { }
        }
        return lists;
    }

    static List<string> SameName(string folder, string name) => [.. Names(folder).Where(n => n.ToLowerInvariant() == name.ToLowerInvariant())];

    // An error text, or null when the list is stored.
    public static string? Save(string folder, string name, List<string> rules)
    {
        var old = SameName(folder, name);
        if (old.Count == 0 && Names(folder).Count >= MaxLists) return $"At most {MaxLists} lists per game";
        Directory.CreateDirectory(folder);
        var file = Path.Combine(folder, name + Suffix);
        File.WriteAllText(file + ".tmp", JsonSerializer.Serialize(new Dictionary<string, object> { ["v"] = 1, ["rules"] = rules }, J.Opts));
        foreach (var n in old) Builds.Delete(Path.Combine(folder, n + Suffix));
        File.Move(file + ".tmp", file, true);
        return null;
    }

    public static void Delete(string folder, string name)
    {
        foreach (var n in SameName(folder, name)) Builds.Delete(Path.Combine(folder, n + Suffix));
    }

    public static string RulesRefusal => $"At most {MaxRules} rules of up to {MaxLength} characters";
}
