using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;

// `verify`: fume-verify scan as a background child of the server. It only reads; repair needs the server stopped.
public sealed class VerifyJob(string dataDir, Action<string> print)
{
    readonly object gate = new();
    Process? child;
    string? name;
    long index, total, percent;
    string last = "No verify has run.";

    static string? FindTool()
    {
        var named = Environment.GetEnvironmentVariable("FUME_VERIFY");
        var file = string.IsNullOrEmpty(named) ? Path.Combine(AppContext.BaseDirectory, "tools", "fume-verify.exe") : named;
        return File.Exists(file) ? file : null;
    }

    public string Start(string? appid, bool quick)
    {
        lock (gate)
        {
            if (child != null) return "A verify is already running.";
            var tool = FindTool();
            if (tool == null) return "Verify is not installed on this server.";
            var script = tool.EndsWith(".js", StringComparison.OrdinalIgnoreCase);
            var info = new ProcessStartInfo(script ? "node" : tool)
            {
                RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false, CreateNoWindow = true,
                StandardOutputEncoding = Encoding.UTF8,
            };
            if (script) info.ArgumentList.Add(tool);
            foreach (var a in new[] { "scan", "--ndjson", "--data", dataDir }) info.ArgumentList.Add(a);
            if (appid != null) { info.ArgumentList.Add("--app"); info.ArgumentList.Add(appid); }
            if (quick) info.ArgumentList.Add("--quick");
            Process own;
            try { own = Process.Start(info)!; }
            catch (Exception e) { return last = $"Verify failed: {e.Message}"; }
            child = own; name = null; index = total = percent = 0;
            _ = Watch(own);
            return "Verify started.";
        }
    }

    async Task Watch(Process own)
    {
        JsonNode? result = null;
        string? failure = null;
        var errors = own.StandardError.ReadToEndAsync();
        try
        {
            while (await own.StandardOutput.ReadLineAsync() is { } line)
            {
                JsonNode? e;
                try { e = JsonNode.Parse(line); } catch { continue; }
                lock (gate)
                {
                    switch ((string?)e?["t"])
                    {
                        case "start": total = (long)e["total"]!; break;
                        case "depot": index = (long)e["i"]!; total = (long)e["n"]!; name = (string?)e["name"]; percent = 0; break;
                        case "progress": if ((long)e["total"]! > 0) percent = (long)e["done"]! * 100 / (long)e["total"]!; break;
                        case "error": failure = (string?)e["message"]; break;
                        case "done": result = e; break;
                    }
                }
            }
            await errors;
            await own.WaitForExitAsync();
        }
        catch (Exception e) { failure = e.Message; }
        lock (gate)
        {
            if (child != own) return;
            child = null;
            last = failure != null || result == null || (long)result["code"]! == 2
                ? $"Verify failed: {failure ?? $"the tool ended with code {own.ExitCode}"}"
                : $"Done: {result["clean"]} of {result["checked"]} clean, {result["problems"]} problems. Report: {result["report"]}";
            print(last);
        }
    }

    public string Status()
    {
        lock (gate)
        {
            if (child == null) return last;
            return name != null ? $"Checking {index}/{total}: {name} ({percent}%)" : "Verify is starting.";
        }
    }

    public bool Kill()
    {
        lock (gate)
        {
            var running = child;
            child = null;
            if (running == null) return false;
            try { running.Kill(true); } catch { }
            return true;
        }
    }

    public string Stop()
    {
        if (!Kill()) return "No verify is running.";
        lock (gate) return last = "Verify stopped.";
    }
}
