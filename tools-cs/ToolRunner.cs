using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace Fume;

// The program to start and the arguments that come before the tool's own: none for an exe, the script for node.
public sealed record ToolCommand(string File, string[] Prefix);

// Runs fume-verify.exe or fume-extract.exe with --ndjson. Both events are raised on a pool thread, not the form's.
public sealed class ToolRunner
{
    public const string FallbackVariable = "FUME_TOOLS_NODE_FALLBACK";

    static readonly UTF8Encoding Utf8 = new(false);
    static readonly Dictionary<string, string> Scripts = new(StringComparer.OrdinalIgnoreCase)
    {
        ["fume-verify.exe"] = "verify-depots.js",
        ["fume-extract.exe"] = "extract-depot.js",
    };

    public event Action<Message>? Received;
    public event Action<string>? StderrLine;

    public static string AppFolder
    {
        get
        {
            var exe = Environment.ProcessPath!;
            return Path.GetFileNameWithoutExtension(exe).Equals("dotnet", StringComparison.OrdinalIgnoreCase) ? AppContext.BaseDirectory : Path.GetDirectoryName(exe)!;
        }
    }

    public static string? Find(string exeName)
    {
        var file = Path.Combine(AppFolder, exeName);
        return File.Exists(file) ? file : null;
    }

    // The exe beside the app. Only when FUME_TOOLS_NODE_FALLBACK names a folder of the Node tools (development, tests) is the
    // script of that tool run under node instead; a release never gets here without its exes.
    public static ToolCommand? Locate(string exeName)
    {
        if (Find(exeName) is { } exe) return new ToolCommand(exe, []);
        var folder = Environment.GetEnvironmentVariable(FallbackVariable);
        if (string.IsNullOrEmpty(folder) || !Scripts.TryGetValue(exeName, out var script)) return null;
        var path = Path.Combine(folder, script);
        return File.Exists(path) ? new ToolCommand("node", [path]) : null;
    }

    public Task<int> RunAsync(ToolCommand tool, IEnumerable<string> args, CancellationToken ct) =>
        RunAsync(tool.File, tool.Prefix.Concat(args), ct);

    // The exit code of the tool, or -1 when ct ended the run (the whole process tree is killed). A line that is no protocol
    // line is skipped; a newer protocol, or a handler that throws, ends the run and is thrown from here.
    public async Task<int> RunAsync(string exe, IEnumerable<string> args, CancellationToken ct)
    {
        var info = new ProcessStartInfo(exe)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Utf8,
            StandardErrorEncoding = Utf8,
        };
        foreach (var arg in args) info.ArgumentList.Add(arg);

        using var process = Process.Start(info)!;
        process.StandardInput.Close();

        void Kill()
        {
            try { process.Kill(true); }
            catch (Exception e) when (e is InvalidOperationException or Win32Exception) { }
        }

        var cancelled = false;
        using var registration = ct.Register(() =>
        {
            if (process.HasExited) return;
            cancelled = true;
            Kill();
        });

        var failures = new ConcurrentQueue<Exception>();
        // A pipe nobody reads fills up and blocks the child, so a handler that throws kills the child instead of leaving it there.
        Task Pump(StreamReader reader, Action<string> handle) => Task.Run(async () =>
        {
            try
            {
                while (await reader.ReadLineAsync() is { } line) handle(line);
            }
            catch (Exception e)
            {
                failures.Enqueue(e);
                Kill();
            }
        });

        var stdout = Pump(process.StandardOutput, line =>
        {
            Message? message;
            try { message = Protocol.Parse(line); }
            catch (JsonException) { return; }
            if (message is not null) Received?.Invoke(message);
        });
        var stderr = Pump(process.StandardError, line => StderrLine?.Invoke(line));

        await process.WaitForExitAsync();
        await Task.WhenAll(stdout, stderr);

        if (failures.TryDequeue(out var failure)) throw failure;
        return cancelled ? -1 : process.ExitCode;
    }
}
