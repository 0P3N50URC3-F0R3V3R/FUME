using System.Text.Json;

namespace Fume;

public abstract record Message;
public sealed record Start(int V, string Tool, int Total) : Message;
public sealed record Game(string Appid, string Name, string Kind, bool Active, long Size) : Message;
public sealed record Depot(int I, int N, string Appid, string Name) : Message;
public sealed record Progress(string? Appid, long Done, long Total, long Bytes) : Message;
public sealed record FindingMsg(string Code, string Appid, string Detail, string? Path, string? Hash, string Fix, bool Hides) : Message;
public sealed record Fixed(string Appid, string Kind, string? Path) : Message;
public sealed record ErrorMsg(string? Path, string Message) : Message;
public sealed record Plan(string Appid, string Name, int Actions, long Bytes, bool Hide) : Message;
public sealed record Done(int Code, string? Report, int Files = 0, int Bad = 0, long Bytes = 0) : Message;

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
