using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

public sealed record DepthGame(string AppId, string Name, string Cover, string Out, bool Force);

// `depth`: tools/fume-depth.exe as a background child of the server. It reads covers and writes pictures;
// the database is the server's, so each picture is stored here.
public sealed class DepthJob(Action<string> print, Func<DepthGame, bool> store, Action finished)
{
    const string FilesMissing = "Depth files are missing on this server: tools\\fume-depth.exe and tools\\depth-model.onnx.";
    readonly object gate = new();
    Process? child;
    Dictionary<string, DepthGame> jobs = new();
    string at = "";
    int made;
    string last = "No depth run yet.";

    // FUME_DEPTH names another tool. The shipped exe needs its model beside it.
    static string[]? FindCommand()
    {
        var named = Environment.GetEnvironmentVariable("FUME_DEPTH");
        if (!string.IsNullOrEmpty(named))
        {
            if (!File.Exists(named)) return null;
            return named.EndsWith(".js", StringComparison.OrdinalIgnoreCase) ? ["node", named] : [named];
        }
        var tools = Path.Combine(AppContext.BaseDirectory, "tools");
        var exe = Path.Combine(tools, "fume-depth.exe");
        return File.Exists(exe) && File.Exists(Path.Combine(tools, "depth-model.onnx")) ? [exe] : null;
    }

    static string Many(int n, string word) => $"{n} {word}{(n == 1 ? "" : "s")}";

    // Names come from admins and messages from the tool: they must not steer the terminal.
    static string Plain(string text) => Regex.Replace(text, @"[\x00-\x1f\x7f-\x9f]", " ");

    // A stopped or dead tool leaves pictures that no one will store. One may still be open for a moment.
    static void Drop(Dictionary<string, DepthGame> list)
    {
        foreach (var job in list.Values) try { File.Delete(job.Out); } catch { }
    }

    public bool Running { get { lock (gate) return child != null; } }

    public static string? Missing() => FindCommand() == null ? FilesMissing : null;

    public string Start(List<DepthGame> list)
    {
        lock (gate)
        {
            var command = FindCommand()!;
            var info = new ProcessStartInfo(command[0])
            {
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false, CreateNoWindow = true,
                StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8,
            };
            foreach (var a in command[1..]) info.ArgumentList.Add(a);
            Process own;
            try { own = Process.Start(info)!; }
            catch (Exception e) { return last = $"Depth failed: {e.Message}"; }
            child = own; at = ""; made = 0;
            jobs = list.ToDictionary(j => j.AppId);
            _ = Watch(own, jobs);
            _ = Feed(own, list);
            return $"Depth started: {Many(list.Count, "game")}.";
        }
    }

    static async Task Feed(Process own, List<DepthGame> list)
    {
        try
        {
            foreach (var j in list)
                await own.StandardInput.WriteAsync(new JsonObject { ["appid"] = j.AppId, ["cover"] = j.Cover, ["out"] = j.Out }.ToJsonString() + "\n");
            own.StandardInput.Close();
        }
        catch (IOException) { }
    }

    async Task Watch(Process own, Dictionary<string, DepthGame> mine)
    {
        var failed = new List<string>();
        var done = false;
        string? failure = null;
        var complaint = "";
        var errors = own.StandardError.ReadToEndAsync();
        try
        {
            while (await own.StandardOutput.ReadLineAsync() is { } line)
            {
                JsonNode? e;
                try { e = JsonNode.Parse(line); } catch { continue; }
                lock (gate)
                {
                    if (child != own) continue;
                    var job = (string?)e?["appid"] is { } id ? mine.GetValueOrDefault(id) : null;
                    switch ((string?)e?["t"])
                    {
                        case "depot" when job != null: at = $"Depth {e!["i"]}/{e["n"]}: {job.Name}"; break;
                        case "made" when job != null:
                            try { if (store(job)) made++; }
                            catch (Exception x) { failed.Add(job.AppId); print(Plain($"Depth: {job.Name}: {x.Message}")); }
                            break;
                        case "failed" when job != null: failed.Add(job.AppId); print(Plain($"Depth: {job.Name}: {(string?)e!["message"]}")); break;
                        case "error": failure = (string?)e!["message"]; break;
                        case "done": done = true; break;
                    }
                }
            }
            complaint = (await errors).Trim();
            await own.WaitForExitAsync();
        }
        catch (Exception e) { failure = e.Message; }
        lock (gate)
        {
            Drop(mine);
            if (child != own) return;
            child = null;
            if (made > 0) finished();
            var why = failure ?? (complaint.Length > 0 ? complaint.Split('\n')[^1].TrimEnd('\r') : $"the tool ended with code {own.ExitCode}");
            last = failure != null || !done
                ? $"Depth failed: {why}"
                : $"Done: {Many(made, "depth picture")}{(failed.Count > 0 ? $", {failed.Count} failed ({string.Join(", ", failed)})" : "")}.";
            print(last);
        }
    }

    public string Status()
    {
        lock (gate) return child == null ? last : at.Length > 0 ? at : "Depth is starting.";
    }

    public bool Kill()
    {
        lock (gate)
        {
            var running = child;
            child = null;
            if (running == null) return false;
            try { running.Kill(true); running.WaitForExit(2000); } catch { }
            Drop(jobs);
            if (made > 0) finished();
            return true;
        }
    }

    public string Stop()
    {
        if (!Kill()) return "No depth run is running.";
        lock (gate) return last = "Depth stopped.";
    }
}
