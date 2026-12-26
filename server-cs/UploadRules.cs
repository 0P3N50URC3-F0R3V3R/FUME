using System.Text.Json;
using System.Text.Json.Nodes;

// What an admin's client refuses to upload. Mirrors server-node/src/uploadrules.js.
public static class UploadRules
{
    public const string Key = "upload_rules";
    const int MaxEntries = 500, MaxLength = 500;
    static readonly string[] Lists = ["folders", "only", "files"];

    static JsonObject Defaults() => new()
    {
        ["folders"] = Array(
            "%SystemRoot%", @"%SystemDrive%\Windows.old", @"?:\$Recycle.Bin", @"?:\System Volume Information", @"?:\Recovery", @"?:\Boot",
            @"%ProgramData%\Microsoft", @"%APPDATA%\Microsoft", @"%LOCALAPPDATA%\Microsoft",
            @"%ProgramFiles%\Common Files", @"%ProgramFiles(x86)%\Common Files"),
        ["only"] = Array("%ProgramFiles%", "%ProgramFiles(x86)%", "%ProgramData%", @"%SystemDrive%\Users", "%USERPROFILE%", "%APPDATA%", "%LOCALAPPDATA%"),
        ["files"] = Array("pagefile.sys", "hiberfil.sys", "swapfile.sys", "NTUSER.DAT"),
    };

    static JsonArray Array(params string[] items) => new(items.Select(x => (JsonNode)JsonValue.Create(x)!).ToArray());

    // The cleaned lists, or null when the body is not them.
    public static JsonObject? Clean(JsonElement? body)
    {
        if (body is not { ValueKind: JsonValueKind.Object } o) return null;
        var rules = new JsonObject();
        foreach (var name in Lists)
        {
            if (!o.TryGetProperty(name, out var list) || list.ValueKind != JsonValueKind.Array || list.GetArrayLength() > MaxEntries) return null;
            var items = new List<string>();
            foreach (var x in list.EnumerateArray())
            {
                if (x.ValueKind != JsonValueKind.String || x.GetString()!.Length > MaxLength) return null;
                if (x.GetString()!.Trim() is { Length: > 0 } line) items.Add(line);
            }
            rules[name] = Array([.. items]);
        }
        return rules;
    }

    public static Dictionary<string, object?> Reply(string dataDir)
    {
        JsonObject? stored = null;
        try
        {
            var file = File.ReadAllText(Path.Combine(dataDir, "config.json"));
            if (JsonDocument.Parse(file.TrimStart('\uFEFF')).RootElement.TryGetProperty(Key, out var saved)) stored = Clean(saved);
        }
        catch { }
        var rules = stored ?? Defaults();
        var reply = new Dictionary<string, object?> { ["success"] = true };
        foreach (var name in Lists) reply[name] = rules[name]!.DeepClone();
        return reply;
    }

    public static string Refusal => $"Accepted: folders, only, files (lists of up to {MaxEntries} lines), or reset";
}
