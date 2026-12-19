using Xunit;

namespace Fume.Tests;

public class LocateTests : IDisposable
{
    const string Variable = "FUME_TOOLS_NODE_FALLBACK";
    readonly string dir = Directory.CreateTempSubdirectory("fume-fallback-").FullName;

    public LocateTests() => Environment.SetEnvironmentVariable(Variable, null);

    public void Dispose()
    {
        Environment.SetEnvironmentVariable(Variable, null);
        Directory.Delete(dir, true);
    }

    [Fact]
    public void Without_the_variable_a_missing_exe_is_not_found()
    {
        File.WriteAllText(Path.Combine(dir, "verify-depots.js"), "");
        Assert.Null(ToolRunner.Locate("fume-verify.exe"));
    }

    [Fact]
    public void With_the_variable_the_script_of_that_tool_runs_under_node()
    {
        File.WriteAllText(Path.Combine(dir, "verify-depots.js"), "");
        File.WriteAllText(Path.Combine(dir, "extract-depot.js"), "");
        Environment.SetEnvironmentVariable(Variable, dir);
        Assert.Equal(new ToolCommand("node", [Path.Combine(dir, "verify-depots.js")]), ToolRunner.Locate("fume-verify.exe"), new CommandComparer());
        Assert.Equal(new ToolCommand("node", [Path.Combine(dir, "extract-depot.js")]), ToolRunner.Locate("fume-extract.exe"), new CommandComparer());
    }

    [Fact]
    public void A_missing_script_or_an_unknown_tool_is_not_found_even_with_the_variable()
    {
        Environment.SetEnvironmentVariable(Variable, dir);
        Assert.Null(ToolRunner.Locate("fume-verify.exe"));
        File.WriteAllText(Path.Combine(dir, "verify-depots.js"), "");
        Assert.Null(ToolRunner.Locate("something-else.exe"));
    }

    [Fact]
    public void An_exe_beside_the_app_wins_over_the_fallback()
    {
        File.WriteAllText(Path.Combine(dir, "verify-depots.js"), "");
        Environment.SetEnvironmentVariable(Variable, dir);
        var beside = Path.Combine(AppContext.BaseDirectory, "fume-verify.exe");
        File.WriteAllText(beside, "");
        try { Assert.Equal(new ToolCommand(beside, []), ToolRunner.Locate("fume-verify.exe"), new CommandComparer()); }
        finally { File.Delete(beside); }
    }

    [Fact]
    public async Task The_script_is_the_first_argument_and_the_tool_arguments_follow()
    {
        var script = Path.Combine(dir, "verify-depots.js");
        File.WriteAllText(script, "console.log(JSON.stringify({ t: 'done', code: process.argv.length, report: process.argv.slice(2).join('|') }));");
        Environment.SetEnvironmentVariable(Variable, dir);
        var runner = new ToolRunner();
        var received = new List<Message>();
        runner.Received += received.Add;
        var code = await runner.RunAsync(ToolRunner.Locate("fume-verify.exe")!, ["list", "--ndjson"], CancellationToken.None);
        Assert.Equal(0, code);
        Assert.Equal(new Done(4, "list|--ndjson"), Assert.Single(received));
    }

    // The tool is a script run under node through the fallback; a form on its own STA thread plays the window.
    ToolResult RunInWindow(string script, Action<Message> onMessage, Action<string> onStderr, out List<int> threads, out TimeSpan took)
    {
        File.WriteAllText(Path.Combine(dir, "verify-depots.js"), script);
        Environment.SetEnvironmentVariable(Variable, dir);
        ToolResult? result = null;
        Exception? error = null;
        var seen = new List<int>();
        var watch = System.Diagnostics.Stopwatch.StartNew();
        var thread = new Thread(() =>
        {
            using var form = new Form { ShowInTaskbar = false, StartPosition = FormStartPosition.Manual, Location = new Point(-32000, -32000), Size = new Size(50, 50) };
            form.Shown += async (_, _) =>
            {
                try
                {
                    result = await ToolCall.Run(form, "fume-verify.exe", ["list"], m => { seen.Add(Environment.CurrentManagedThreadId); onMessage(m); }, onStderr, CancellationToken.None);
                }
                catch (Exception e) { error = e; }
                finally { form.Close(); }
            };
            Application.Run(form);
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        Assert.True(thread.Join(TimeSpan.FromSeconds(60)), "the window did not finish");
        took = watch.Elapsed;
        threads = seen;
        Assert.Null(error);
        return result!;
    }

    [Fact]
    public void What_the_tool_says_reaches_the_handlers_on_the_window_thread_in_order()
    {
        var lines = new List<string>();
        var result = RunInWindow(
            "console.log(JSON.stringify({ t: 'start', v: 1, tool: 'verify', total: 2 })); console.log(JSON.stringify({ t: 'done', code: 0 })); console.error('said');",
            m => lines.Add(m.GetType().Name), s => lines.Add(s), out var threads, out _);
        Assert.Equal(new ToolResult(0, null), result);
        Assert.Equal(["Start", "Done"], lines.Where(l => l != "said"));
        Assert.Contains("said", lines);
        Assert.Single(threads.Distinct());
    }

    [Fact]
    public void A_handler_that_throws_ends_the_run_and_is_a_failure_not_an_exception()
    {
        var result = RunInWindow(
            "console.log(JSON.stringify({ t: 'start', v: 1, tool: 'verify', total: 2 })); setTimeout(() => {}, 30000);",
            m => throw new IOException("the log file is locked"), _ => { }, out _, out var took);
        Assert.Equal(2, result.Code);
        Assert.Contains("the log file is locked", result.Failure);
        Assert.True(took < TimeSpan.FromSeconds(15), $"the tool was left running for {took}");
    }

    [Fact]
    public void A_tool_that_speaks_another_protocol_is_a_failure_that_names_what_to_update()
    {
        var result = RunInWindow(
            "console.log(JSON.stringify({ t: 'start', v: 2, tool: 'verify', total: 1 })); setTimeout(() => {}, 30000);",
            _ => { }, _ => { }, out _, out var took);
        Assert.Equal(2, result.Code);
        Assert.Contains("update fume-verify.exe/fume-extract.exe and FumeDepotTools.exe", result.Failure);
        Assert.True(took < TimeSpan.FromSeconds(15), $"the tool was left running for {took}");
    }

    [Fact]
    public void A_stderr_handler_that_throws_is_a_failure_too()
    {
        var result = RunInWindow(
            "console.error('x'); setTimeout(() => {}, 30000);",
            _ => { }, s => throw new InvalidOperationException("no window any more"), out _, out var took);
        Assert.Equal(2, result.Code);
        Assert.Contains("no window any more", result.Failure);
        Assert.True(took < TimeSpan.FromSeconds(15), $"the tool was left running for {took}");
    }

    sealed class CommandComparer : IEqualityComparer<ToolCommand?>
    {
        public bool Equals(ToolCommand? a, ToolCommand? b) => a is not null && b is not null && a.File == b.File && a.Prefix.SequenceEqual(b.Prefix);
        public int GetHashCode(ToolCommand? c) => c?.File.GetHashCode() ?? 0;
    }
}
