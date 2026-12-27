using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

// Post-install steps / redistributables from the depot manifest. A failed or interrupted run is repeated from the
// first step, so steps must be safe to re-run.
public static class InstallSteps
{
    static readonly HashSet<int> Success = [0, 3010, 1638];
    static readonly TimeSpan DefaultTimeout = TimeSpan.FromMinutes(30);
    static readonly Regex BatchUnsafe = new(@"[&|<>^%\r\n]");

    static Exception Failed(string name, string why) => new IOException($"Install step failed: {name} ({why})");

    static string ResolveStepExe(string exe, string installDir)
    {
        if (Regex.IsMatch(exe, @"^([A-Za-z]:|[\\/])") || exe.Contains(':') || exe.Contains('\0')) throw Failed(exe, "exe must be a path relative to the install directory");
        if (exe.Split('\\', '/').Any(s => Regex.IsMatch(s, @"^\.\.[ .]*$"))) throw Failed(exe, "exe must not contain \"..\"");
        string real;
        try
        {
            var full = Path.GetFullPath(Path.Combine(installDir, exe));
            var fi = new FileInfo(full);
            if (!fi.Exists) throw new FileNotFoundException();
            real = fi.ResolveLinkTarget(true)?.FullName ?? fi.FullName;
        }
        catch (Exception) { throw Failed(exe, "file not found"); }
        var root = Fs.Canonical(installDir); var file = Fs.Canonical(real);
        if (file == root || !Fs.SameOrInside(file, root)) throw Failed(exe, "resolves outside the install directory");
        return real;
    }

    // Quotes group arguments; everything else splits on whitespace.
    public static List<string> ParseArgs(string? line)
    {
        var res = new List<string>(); var cur = new StringBuilder(); bool inTok = false, quoted = false;
        foreach (var ch in line ?? "")
        {
            if (ch == '"') { quoted = !quoted; inTok = true; }
            else if (!quoted && char.IsWhiteSpace(ch)) { if (inTok) res.Add(cur.ToString()); cur.Clear(); inTok = false; }
            else { cur.Append(ch); inTok = true; }
        }
        if (inTok) res.Add(cur.ToString());
        return res;
    }

    // Scripts and data files Windows does not run by itself: what ShellExecute gets instead. Null for anything else.
    // .sh has no built-in interpreter, so it goes to whatever the player's PC associates with it.
    public static (string File, string Args)? Interpreter(string file, string args)
    {
        var sys = Environment.GetFolderPath(Environment.SpecialFolder.System);
        return Path.GetExtension(file).ToLowerInvariant() switch
        {
            ".ps1" => (Path.Combine(sys, "WindowsPowerShell", "v1.0", "powershell.exe"), $"-NoProfile -ExecutionPolicy Bypass -File \"{file}\" {args}".TrimEnd()),
            ".reg" => (Path.Combine(sys, "reg.exe"), $"import \"{file}\" {args}".TrimEnd()),
            ".crt" => (Path.Combine(sys, "certutil.exe"), $"-user -addstore Root \"{file}\""),
            ".sh" => (file, args),
            _ => null,
        };
    }

    static async Task<int> Run(ProcessStartInfo psi, CancellationToken ct, TimeSpan timeout)
    {
        using var p = Process.Start(psi) ?? throw new IOException("could not start");
        using var reg = ct.Register(() => Kill(p));
        using var to = new CancellationTokenSource(timeout);
        try { await p.WaitForExitAsync(to.Token); }
        catch (OperationCanceledException) when (to.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            Kill(p);
            throw new TimeoutException();
        }
        ct.ThrowIfCancellationRequested();
        return p.ExitCode;
    }

    static void Kill(Process p)
    {
        try { p.Kill(true); } catch { }
    }

    static async Task RunStep(JsonObject step, string installDir, Action<string> log, CancellationToken ct, TimeSpan timeout)
    {
        var stepExe = GameUtil.Str(step["exe"]);
        var exe = ResolveStepExe(stepExe, installDir);
        var args = step["args"] == null ? "" : GameUtil.Str(step["args"]);
        var cwd = Path.GetDirectoryName(exe)!;
        var ext = Path.GetExtension(exe).ToLowerInvariant();
        var batch = ext is ".bat" or ".cmd"; var msi = ext == ".msi";
        var script = Interpreter(exe, args);
        if (!batch && !msi && script == null && ext != ".exe" && ext != ".com") throw Failed(stepExe, "unsupported file type; use .exe, .com, .msi, .bat, .cmd, .ps1, .reg, .crt or .sh");
        if (batch && BatchUnsafe.IsMatch(args)) throw Failed(stepExe, "args of a .bat/.cmd step must not contain & | < > ^ % or line breaks");
        var elevate = step["elevate"] is JsonValue ev && ev.TryGetValue<bool>(out var eb) && eb;
        var viaShell = batch || msi || script != null || elevate;
        log($"install step: {stepExe} {args}{(elevate ? " (elevated)" : "")}".TrimEnd());
        int code;
        try
        {
            ProcessStartInfo psi;
            if (viaShell)
            {
                var sys = Environment.GetFolderPath(Environment.SpecialFolder.System);
                var run = script ?? (msi ? (Path.Combine(sys, "msiexec.exe"), $"/i \"{exe}\"{(args != "" ? " " + args : "")}") : (exe, args));
                psi = new ProcessStartInfo(run.File) { UseShellExecute = true, WorkingDirectory = cwd, Arguments = run.Args };
                if (elevate) psi.Verb = "runas";
                if (batch || ext is ".ps1" or ".reg") psi.WindowStyle = ProcessWindowStyle.Hidden;
            }
            else
            {
                psi = new ProcessStartInfo(exe) { UseShellExecute = false, WorkingDirectory = cwd, CreateNoWindow = false };
                foreach (var a in ParseArgs(args)) psi.ArgumentList.Add(a);
            }
            code = await Run(psi, ct, timeout);
        }
        catch (OperationCanceledException) { throw; }
        catch (TimeoutException) { throw Failed(stepExe, $"timed out after {(int)timeout.TotalSeconds} s{(elevate ? "; the elevated process may still be running" : "")}"); }
        catch (System.ComponentModel.Win32Exception e) when (!viaShell && e.NativeErrorCode == 740) { throw Failed(stepExe, "requires administrator rights; set \"elevate\": true on this step"); }
        catch (Exception e) { throw Failed(stepExe, e.Message); }
        if (!Success.Contains(code)) throw Failed(stepExe, $"exit {code}");
        log($"install step done: {stepExe} (exit {code}{(code == 3010 ? ", reboot required" : "")})");
    }

    public static async Task RunAll(JsonNode? steps, string installDir, Action<string> log, CancellationToken ct, TimeSpan? timeout = null)
    {
        if (steps == null) return;
        if (steps is not JsonArray arr) throw new IOException("Install steps must be an array");
        for (int i = 0; i < arr.Count; i++)
        {
            ct.ThrowIfCancellationRequested();
            var label = $"#{i + 1}";
            var step = arr[i] as JsonObject;
            try
            {
                if (step == null) throw Failed(label, "step is not an object");
                if (step["when"] != null && GameUtil.Str(step["when"]) != "after_extract") { log($"install step {label} skipped: when={GameUtil.Str(step["when"])}"); continue; }
                if (step["exe"] is not JsonValue xv || !xv.TryGetValue<string>(out var xs) || xs == "") throw Failed(label, "step has no exe");
                if (step["args"] != null && !(step["args"] is JsonValue av && av.TryGetValue<string>(out _))) throw Failed(xs, "args must be a string");
                await RunStep(step, installDir, log, ct, timeout ?? DefaultTimeout);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception e) when (step?["optional"] is JsonValue ov && ov.TryGetValue<bool>(out var ob) && ob) { log($"optional {e.Message}; continuing"); }
        }
        ct.ThrowIfCancellationRequested();
    }
}
