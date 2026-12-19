using System.ComponentModel;

namespace Fume;

// Failure is set when the tool could not be run at all (not found, would not start, speaks another protocol, a handler failed);
// Code is then 2. Code is -1 when the run was cancelled.
public sealed record ToolResult(int Code, string? Failure);

// One run of a tool for a window: what it says is handed over on the window's thread, in the order it was said. It does not
// throw: a handler that fails ends the run, the tool is killed and the failure is the result.
public static class ToolCall
{
    public static async Task<ToolResult> Run(Control ui, string exeName, IEnumerable<string> args, Action<Message> onMessage, Action<string> onStderr, CancellationToken ct)
    {
        var tool = ToolRunner.Locate(exeName);
        if (tool is null) return new ToolResult(2, $"{exeName} was not found next to FumeDepotTools.exe ({ToolRunner.AppFolder}). Copy it into that folder.");

        using var stop = CancellationTokenSource.CreateLinkedTokenSource(ct);
        Exception? fault = null;

        void Post(Action handler)
        {
            if (ui.IsDisposed || !ui.IsHandleCreated) return;
            try
            {
                ui.BeginInvoke(() =>
                {
                    if (fault is not null) return;
                    try { handler(); }
                    catch (Exception e)
                    {
                        fault = e;
                        stop.Cancel();
                    }
                });
            }
            catch (ObjectDisposedException) { }
        }

        var runner = new ToolRunner();
        runner.Received += message => Post(() => onMessage(message));
        runner.StderrLine += line => Post(() => onStderr(line));
        try
        {
            var code = await runner.RunAsync(tool, args, stop.Token);
            return fault is not null ? Faulty(exeName, fault) : new ToolResult(code, null);
        }
        catch (Win32Exception e)
        {
            return new ToolResult(2, $"Could not start {tool.File}: {e.Message}");
        }
        catch (NotSupportedException)
        {
            return new ToolResult(2, $"{exeName} and this window speak different protocol versions: update fume-verify.exe/fume-extract.exe and FumeDepotTools.exe from the same release.");
        }
        catch (Exception e)
        {
            return Faulty(exeName, e);
        }
    }

    static ToolResult Faulty(string exeName, Exception e) => new(2, $"Stopped {exeName}: {e.GetType().Name}: {e.Message}");
}
