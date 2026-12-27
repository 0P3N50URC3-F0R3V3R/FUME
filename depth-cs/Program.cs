// Depth pictures from cover art (white = near), for the server's `depth` command. Depth Anything V2 Small, on the CPU.
// stdin: one {"appid", "cover", "out"} per line. stdout: NDJSON. It only reads covers and writes the files named.
using System.Text;
using System.Text.Json.Nodes;
using Fume;
using Microsoft.ML.OnnxRuntime;

var utf8 = new UTF8Encoding(false);
using var stdout = new StreamWriter(Console.OpenStandardOutput(), utf8) { AutoFlush = true, NewLine = "\n" };
void Say(JsonObject e) => stdout.WriteLine(e.ToJsonString());

var jobs = new List<JsonNode>();
using (var stdin = new StreamReader(Console.OpenStandardInput(), utf8))
    while (stdin.ReadLine() is { } line)
        if (line.Length > 0) jobs.Add(JsonNode.Parse(line)!);

InferenceSession session;
try
{
    // ONNX Runtime writes its own log to stderr; a failure comes back as an exception anyway.
    var options = new SessionOptions { LogSeverityLevel = OrtLoggingLevel.ORT_LOGGING_LEVEL_FATAL };
    session = new InferenceSession(Path.Combine(AppContext.BaseDirectory, "depth-model.onnx"), options);
}
catch (Exception e)
{
    Say(new JsonObject { ["t"] = "error", ["message"] = e.Message });
    return;
}

using (session)
{
    for (var i = 0; i < jobs.Count; i++)
    {
        var appid = (string)jobs[i]["appid"]!;
        Say(new JsonObject { ["t"] = "depot", ["i"] = i + 1, ["n"] = jobs.Count, ["appid"] = appid });
        try
        {
            File.WriteAllBytes((string)jobs[i]["out"]!, Depth.Make(session, File.ReadAllBytes((string)jobs[i]["cover"]!)));
            Say(new JsonObject { ["t"] = "made", ["appid"] = appid });
        }
        catch (Exception e)
        {
            Say(new JsonObject { ["t"] = "failed", ["appid"] = appid, ["message"] = e.Message });
        }
    }
}
Say(new JsonObject { ["t"] = "done" });
