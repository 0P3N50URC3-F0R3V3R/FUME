using System.Text.Json;

namespace Fume;

public abstract record Message;
public sealed record Start(int V, string Tool, int Total, IReadOnlyList<DepotLocation>? Locations = null) : Message
{
    // A record compares a list by reference.
    public bool Equals(Start? other) => other is not null && (V, Tool, Total) == (other.V, other.Tool, other.Total)
        && (Locations ?? []).SequenceEqual(other.Locations ?? []);

    public override int GetHashCode() => HashCode.Combine(V, Tool, Total);
}
// Folder is the absolute path of the game's depot folder, null when its App ID or its location gives none.
public sealed record Game(string Appid, string Name, string Kind, bool Active, long Size, string? Folder = null, string Location = DepotLocation.Main, bool Available = true) : Message;
public sealed record Depot(int I, int N, string Appid, string Name) : Message;
public sealed record Progress(string? Appid, long Done, long Total, long Bytes) : Message;
public sealed record FindingMsg(string Code, string Appid, string Detail, string? Path, string? Hash, string Fix, bool Hides, string? Folder = null) : Message;
public sealed record Fixed(string Appid, string Kind, string? Path) : Message;
public sealed record ErrorMsg(string? Path, string Message) : Message;
public sealed record Plan(string Appid, string Name, int Actions, long Bytes, bool Hide) : Message;
public sealed record Done(int Code, string? Report, int Files = 0, int Bad = 0, long Bytes = 0) : Message;

// A folder that holds depots: the main one, in the data folder, or one on another drive.
public sealed record DepotLocation(string Id, string Path, bool Available)
{
    public const string Main = "main";

    // The location that the folder is, or is in.
    public static DepotLocation? Holding(IEnumerable<DepotLocation> locations, string folder) =>
        locations.FirstOrDefault(l => Slashed(folder).StartsWith(Slashed(l.Path), StringComparison.OrdinalIgnoreCase));

    static string Slashed(string path) =>
        System.IO.Path.TrimEndingDirectorySeparator(System.IO.Path.GetFullPath(path)) + System.IO.Path.DirectorySeparatorChar;
}

public static class Protocol
{
    public const int Version = 1;

    static readonly JsonSerializerOptions Options = new() { PropertyNameCaseInsensitive = true };

    static readonly Dictionary<string, Type> Types = new()
    {
        ["start"] = typeof(Start),
        ["game"] = typeof(Game),
        ["depot"] = typeof(Depot),
        ["progress"] = typeof(Progress),
        ["finding"] = typeof(FindingMsg),
        ["fixed"] = typeof(Fixed),
        ["error"] = typeof(ErrorMsg),
        ["plan"] = typeof(Plan),
        ["done"] = typeof(Done),
    };

    // Null for a blank line and for a type this version does not know; JsonException for a line that is no JSON of that shape.
    public static Message? Parse(string line)
    {
        if (string.IsNullOrWhiteSpace(line)) return null;
        using var doc = JsonDocument.Parse(line);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object
            || !root.TryGetProperty("t", out var t) || t.ValueKind != JsonValueKind.String
            || !Types.TryGetValue(t.GetString()!, out var type)) return null;

        var message = (Message?)root.Deserialize(type, Options);
        if (message is Start { V: not Version }) throw new NotSupportedException("update fume-verify.exe/fume-extract.exe");
        return message;
    }
}
