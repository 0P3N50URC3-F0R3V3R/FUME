using System.Text.Json;

namespace Fume;

// FumeDepotTools.json beside the exe: what the window remembers.
public sealed record Settings(string? DataFolder)
{
    static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);

    public static Settings Load(string file)
    {
        try { return JsonSerializer.Deserialize<Settings>(File.ReadAllText(file), Options) ?? new Settings(DataFolder: null); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { return new Settings(DataFolder: null); }
    }

    // An exe in a folder that cannot be written to just forgets.
    public void Save(string file)
    {
        try { File.WriteAllText(file, JsonSerializer.Serialize(this, Options)); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    // The tools sit in the tools folder of the server, so its data folder is the one beside that.
    public static string InitialFolder(Settings saved, string appFolder)
    {
        if (!string.IsNullOrWhiteSpace(saved.DataFolder)) return saved.DataFolder;
        var beside = Path.GetFullPath(Path.Combine(appFolder, "..", "data"));
        return Directory.Exists(beside) ? beside : "";
    }
}
