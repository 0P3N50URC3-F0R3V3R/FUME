using System.Diagnostics;
using System.Text.Json;
using Xunit;

namespace Fume.Tests;

public class ProtocolTests
{
    public static IEnumerable<object[]> Fixtures => new[] { "list", "scan-clean", "scan-damaged", "repair", "extract" }.Select(n => new object[] { n });

    static List<Message> Recorded(string name) =>
        File.ReadAllLines(Path.Combine(AppContext.BaseDirectory, "fixtures", $"{name}.ndjson")).Select(l => Protocol.Parse(l)!).ToList();

    [Theory, MemberData(nameof(Fixtures))]
    public void Parse_reads_every_line_of_each_fixture_without_null(string name)
    {
        var lines = File.ReadAllLines(Path.Combine(AppContext.BaseDirectory, "fixtures", $"{name}.ndjson"));
        Assert.NotEmpty(lines);
        var messages = lines.Select(l => Protocol.Parse(l)).ToList();
        Assert.All(messages, Assert.NotNull);
        Assert.IsType<Start>(messages[0]);
        Assert.IsType<Done>(messages[^1]);
        Assert.Single(messages.OfType<Done>());
    }

    [Fact]
    public void Unknown_t_is_ignored()
    {
        Assert.Null(Protocol.Parse("""{"t":"hello","x":1}"""));
        Assert.Null(Protocol.Parse("""{"x":1}"""));
        Assert.Null(Protocol.Parse("""{"t":5}"""));
        Assert.Null(Protocol.Parse("[1,2]"));
        Assert.Null(Protocol.Parse(""));
        Assert.Null(Protocol.Parse("   "));
    }

    [Fact]
    public void Newer_protocol_version_throws_with_the_update_message()
    {
        var e = Assert.Throws<NotSupportedException>(() => Protocol.Parse("""{"t":"start","v":2,"tool":"verify","total":3}"""));
        Assert.Equal("update fume-verify.exe/fume-extract.exe", e.Message);
        Assert.Equal(1, Protocol.Version);
    }

    [Fact]
    public void A_line_that_is_not_json_throws_json_exception()
    {
        Assert.ThrowsAny<JsonException>(() => Protocol.Parse("not json"));
        Assert.ThrowsAny<JsonException>(() => Protocol.Parse("""{"t":"start","v":"x","tool":"verify","total":1}"""));
    }

    [Fact]
    public void Each_line_type_has_its_fields()
    {
        Assert.Equal(new Start(1, "verify", 5), Protocol.Parse("""{"t":"start","v":1,"tool":"verify","total":5}"""));
        Assert.Equal(new Game("2020860", "Rush Rally 3", "chunks", true, 3002), Protocol.Parse("""{"t":"game","appid":"2020860","name":"Rush Rally 3","kind":"chunks","active":true,"size":3002}"""));
        Assert.Equal(new Depot(2, 5, "4400", "Old Game"), Protocol.Parse("""{"t":"depot","i":2,"n":5,"appid":"4400","name":"Old Game"}"""));
        Assert.Equal(new Plan("730", "Space Salvage", 4, 9000, true), Protocol.Parse("""{"t":"plan","appid":"730","name":"Space Salvage","actions":4,"bytes":9000,"hide":true}"""));
        Assert.Equal(new Fixed("730", "quarantine", "chunks/ab/x.z"), Protocol.Parse("""{"t":"fixed","appid":"730","kind":"quarantine","path":"chunks/ab/x.z"}"""));
        Assert.Equal(new Fixed("730", "hide", null), Protocol.Parse("""{"t":"fixed","appid":"730","kind":"hide"}"""));
    }

    [Fact]
    public void Games_and_start_carry_the_depot_locations()
    {
        Assert.Equal(new Game("730", "Space Salvage", "chunks", true, 5, "E:\\FUME-depots\\730", "aabbccddeeff", false),
            Protocol.Parse("""{"t":"game","appid":"730","name":"Space Salvage","kind":"chunks","active":true,"size":5,"folder":"E:\\FUME-depots\\730","location":"aabbccddeeff","available":false}"""));
        Assert.Null(((Game)Protocol.Parse("""{"t":"game","appid":"..","name":"x","kind":"none","active":true,"size":0,"folder":null,"location":"main","available":true}""")!).Folder);
        const string line = """{"t":"start","v":1,"tool":"verify","total":1,"locations":[{"id":"main","path":"C:\\data\\depots","available":true},{"id":"aabbccddeeff","path":"E:\\FUME-depots","available":false}]}""";
        var start = Assert.IsType<Start>(Protocol.Parse(line));
        Assert.Equal([new DepotLocation("main", "C:\\data\\depots", true), new DepotLocation("aabbccddeeff", "E:\\FUME-depots", false)], start.Locations);
        Assert.Equal(start, Protocol.Parse(line));
        Assert.NotEqual(start, start with { Locations = null });
    }

    [Theory]
    [InlineData("C:\\data\\depots", "main")]
    [InlineData("c:\\DATA\\depots\\new\\", "main")]
    [InlineData("E:\\FUME-depots\\730\\out", "aabbccddeeff")]
    [InlineData("E:\\FUME-depots\\..\\FUME-depots", "aabbccddeeff")]
    [InlineData("E:\\FUME-depots2", null)]
    [InlineData("E:\\", null)]
    [InlineData("C:\\data", null)]
    public void A_folder_inside_any_location_is_found_to_be(string folder, string? id)
    {
        DepotLocation[] locations = [new("main", "C:\\data\\depots", true), new("aabbccddeeff", "E:\\FUME-depots", false)];
        Assert.Equal(id, DepotLocation.Holding(locations, folder)?.Id);
    }

    [Fact]
    public void Verify_and_extract_progress_differ_in_appid_and_bytes()
    {
        Assert.Equal(new Progress("730", 3, 5, 0), Protocol.Parse("""{"t":"progress","appid":"730","done":3,"total":5}"""));
        Assert.Equal(new Progress(null, 3, 5, 120), Protocol.Parse("""{"t":"progress","done":3,"total":5,"bytes":120}"""));
        Assert.Equal(new Progress(null, 1, 1, 5_000_000_000), Protocol.Parse("""{"t":"progress","done":1,"total":1,"bytes":5000000000}"""));
    }

    [Fact]
    public void Findings_keep_optional_path_and_hash_and_skip_the_fields_they_do_not_know()
    {
        var full = Protocol.Parse("""{"t":"finding","code":"chunk-corrupt","appid":"730","detail":"d","path":"chunks/ab/x.z","hash":"abc","fix":"quarantine","hides":true}""");
        Assert.Equal(new FindingMsg("chunk-corrupt", "730", "d", "chunks/ab/x.z", "abc", "quarantine", true), full);
        var bare = Protocol.Parse("""{"t":"finding","code":"sizes","appid":"730","detail":"d","install_size":5,"file_size":6,"fix":"set-sizes","hides":false}""");
        Assert.Equal(new FindingMsg("sizes", "730", "d", null, null, "set-sizes", false), bare);
    }

    [Fact]
    public void Errors_may_have_no_path_and_done_may_have_no_report()
    {
        Assert.Equal(new ErrorMsg(null, "boom"), Protocol.Parse("""{"t":"error","message":"boom"}"""));
        Assert.Equal(new ErrorMsg("a/b.txt", "bad"), Protocol.Parse("""{"t":"error","path":"a/b.txt","message":"bad"}"""));
        Assert.Equal(new ErrorMsg("chunks/ab/x.z", "denied"), Protocol.Parse("""{"t":"error","appid":"730","kind":"quarantine","path":"chunks/ab/x.z","message":"denied"}"""));
        Assert.Equal(new Done(0, null), Protocol.Parse("""{"t":"done","code":0}"""));
        Assert.Equal(new Done(1, null), Protocol.Parse("""{"t":"done","code":1,"checked":2,"report":null}"""));
        Assert.Equal(new Done(2, null, 4, 2, 17), Protocol.Parse("""{"t":"done","code":2,"files":4,"bad":2,"bytes":17}"""));
        Assert.Equal(new Done(2, "r.txt", 3, 2, 3), Protocol.Parse("""{"t":"done","code":2,"files":3,"bad":2,"bytes":3,"report":"r.txt"}"""));
    }

    [Fact]
    public void List_fixture_has_every_kind_and_start_counts_the_games()
    {
        var all = Recorded("list");
        var games = all.OfType<Game>().ToList();
        Assert.Equal(all.OfType<Start>().Single().Total, games.Count);
        Assert.Equal(new[] { "archive", "chunks", "none" }, games.Select(g => g.Kind).Distinct().Order());
        Assert.Contains(games, g => g.Active);
        Assert.Contains(games, g => !g.Active);
        Assert.Contains(games, g => g.Size > 0);
        Assert.All(games, g => Assert.EndsWith($"\\data\\depots\\{g.Appid}", g.Folder));
        Assert.Equal("main", Assert.Single(all.OfType<Start>().Single().Locations!).Id);
        Assert.Equal(new Done(0, null), all[^1]);
    }

    [Theory]
    [InlineData("scan-clean", 0)]
    [InlineData("scan-damaged", 1)]
    public void Scan_fixtures_count_depot_lines_and_end_with_the_exit_code(string name, int code)
    {
        var all = Recorded(name);
        var depots = all.OfType<Depot>().ToList();
        Assert.Equal(all.OfType<Start>().Single().Total, depots.Count);
        Assert.Equal(Enumerable.Range(1, depots.Count), depots.Select(d => d.I));
        Assert.All(depots, d => Assert.Equal(depots.Count, d.N));
        Assert.Equal(code, all.OfType<Done>().Single().Code);
        Assert.NotNull(all.OfType<Done>().Single().Report);
        Assert.Equal(code != 0, all.OfType<FindingMsg>().Any());
        Assert.All(all.OfType<Progress>(), p => { Assert.NotNull(p.Appid); Assert.Equal(0, p.Bytes); });
    }

    [Fact]
    public void Damaged_scan_has_findings_with_and_without_paths_and_hashes()
    {
        var findings = Recorded("scan-damaged").OfType<FindingMsg>().ToList();
        Assert.Contains(findings, f => f.Code == "chunk-corrupt" && f.Hash is { Length: 64 } && f.Path is not null && f.Hides && f.Fix == "quarantine");
        Assert.Contains(findings, f => f.Code == "chunk-missing" && f.Hides);
        Assert.Contains(findings, f => f.Path is null);
        Assert.Contains(findings, f => !f.Hides);
    }

    [Fact]
    public void Repair_fixture_has_a_plan_fixed_lines_and_the_damage_that_is_left()
    {
        var all = Recorded("repair");
        Assert.Contains(all.OfType<Plan>(), p => p.Hide && p.Actions > 0 && p.Bytes > 0);
        Assert.Contains(all.OfType<Fixed>(), f => f.Kind == "quarantine" && f.Path is not null);
        Assert.Contains(all.OfType<Fixed>(), f => f.Kind == "hide" && f.Path is null);
        Assert.Equal(1, all.OfType<Done>().Single().Code);
    }

    [Fact]
    public void Extract_fixture_has_progress_without_appid_and_errors_with_paths()
    {
        var all = Recorded("extract");
        Assert.Equal(all.OfType<Start>().Single().Total, all.OfType<Progress>().Last().Total);
        Assert.All(all.OfType<Progress>(), p => { Assert.Null(p.Appid); Assert.True(p.Bytes >= 0); });
        Assert.NotEmpty(all.OfType<ErrorMsg>());
        Assert.All(all.OfType<ErrorMsg>(), e => Assert.NotNull(e.Path));
        Assert.Equal(2, all.OfType<Done>().Single().Code);
    }
}

public sealed class ToolRunnerTests : IDisposable
{
    readonly string dir = Directory.CreateTempSubdirectory("fume-runner-").FullName;
    int stubs;

    public void Dispose() => Directory.Delete(dir, true);

    static string Fixture(string name) => Path.Combine(AppContext.BaseDirectory, "fixtures", $"{name}.ndjson");

    string Stub(string body)
    {
        var file = Path.Combine(dir, $"stub{++stubs}.cmd");
        File.WriteAllText(file, "@echo off\r\n" + body);
        return file;
    }

    static CancellationToken Limit() => new CancellationTokenSource(TimeSpan.FromSeconds(60)).Token;

    [Theory]
    [InlineData("list", 0)]
    [InlineData("scan-damaged", 1)]
    [InlineData("repair", 1)]
    [InlineData("extract", 2)]
    public async Task Stub_echoing_a_fixture_raises_Received_in_order_and_returns_the_exit_code(string name, int code)
    {
        var received = new List<Message>();
        var runner = new ToolRunner();
        runner.Received += received.Add;

        var exit = await runner.RunAsync(Stub($"type \"{Fixture(name)}\"\r\nexit {code}"), [], Limit());

        Assert.Equal(code, exit);
        var expected = File.ReadAllLines(Fixture(name)).Select(l => Protocol.Parse(l)!).ToList();
        Assert.Equal(expected, received);
    }

    [Fact]
    public async Task The_arguments_reach_the_exe_one_by_one()
    {
        var runner = new ToolRunner();
        var seen = new List<string>();
        runner.StderrLine += seen.Add;

        await runner.RunAsync(Stub("echo %1>&2\r\necho %2>&2\r\necho %3>&2"), ["scan", "--data", "C:\\a folder\\data"], Limit());

        Assert.Equal(new[] { "scan", "--data", "\"C:\\a folder\\data\"" }, seen);
    }

    [Fact]
    public async Task Malformed_json_line_is_skipped_not_thrown()
    {
        var received = new List<Message>();
        var runner = new ToolRunner();
        runner.Received += received.Add;
        var body = string.Join("\r\n",
            "echo not json",
            """echo {"t":"start","v":1,"tool":"verify","total":1}""",
            """echo {"t":"start","v":"one"}""",
            "echo {",
            """echo {"t":"hello"}""",
            """echo {"t":"done","code":0}""",
            "exit 0");

        var exit = await runner.RunAsync(Stub(body), [], Limit());

        Assert.Equal(0, exit);
        Assert.Equal<Message>([new Start(1, "verify", 1), new Done(0, null)], received);
    }

    [Fact]
    public async Task A_run_with_no_start_line_is_fine()
    {
        var received = new List<Message>();
        var runner = new ToolRunner();
        runner.Received += received.Add;

        var exit = await runner.RunAsync(Stub("""
            echo {"t":"error","message":"no database"}
            echo {"t":"done","code":2}
            exit 2
            """.ReplaceLineEndings("\r\n")), [], Limit());

        Assert.Equal(2, exit);
        Assert.Equal<Message>([new ErrorMsg(null, "no database"), new Done(2, null)], received);
    }

    [Fact]
    public async Task Stderr_is_read_while_the_child_runs_so_a_full_pipe_never_blocks_it()
    {
        var lines = new List<string>();
        var received = new List<Message>();
        var runner = new ToolRunner();
        runner.StderrLine += lines.Add;
        runner.Received += received.Add;
        var wide = new string('x', 80);

        var exit = await runner.RunAsync(Stub($"for /l %%i in (1,1,2500) do echo {wide}>&2\r\necho {{\"t\":\"done\",\"code\":0}}\r\nexit 0"), [], Limit());

        Assert.Equal(0, exit);
        Assert.Equal(2500, lines.Count);
        Assert.All(lines, l => Assert.Equal(wide, l));
        Assert.Equal<Message>([new Done(0, null)], received);
    }

    [Fact]
    public async Task A_newer_protocol_ends_the_run_with_the_update_message()
    {
        var runner = new ToolRunner();
        var inner = Stub("powershell -NoProfile -Command Start-Sleep 30");
        var watch = Stopwatch.StartNew();

        var e = await Assert.ThrowsAsync<NotSupportedException>(() => runner.RunAsync(
            Stub($"echo {{\"t\":\"start\",\"v\":2,\"tool\":\"verify\",\"total\":1}}\r\ncmd /c \"{inner}\"\r\nexit 0"), [], Limit()));

        Assert.Equal("update fume-verify.exe/fume-extract.exe", e.Message);
        Assert.True(watch.Elapsed < TimeSpan.FromSeconds(15), $"the child was not stopped ({watch.Elapsed})");
    }

    [Fact]
    public async Task Cancel_returns_minus_one_and_stops_the_whole_process_tree()
    {
        var started = Path.Combine(dir, "started.txt");
        var marker = Path.Combine(dir, "marker.txt");
        var inner = Stub($"echo x> \"{started}\"\r\npowershell -NoProfile -Command Start-Sleep 5\r\necho x> \"{marker}\"");
        var outer = Stub($"echo {{\"t\":\"start\",\"v\":1,\"tool\":\"verify\",\"total\":1}}\r\ncmd /c \"{inner}\"\r\nexit 0");
        var runner = new ToolRunner();
        using var cts = new CancellationTokenSource();

        var run = runner.RunAsync(outer, [], cts.Token);
        var waiting = Stopwatch.StartNew();
        while (!File.Exists(started))
        {
            Assert.True(waiting.Elapsed < TimeSpan.FromSeconds(30), "the grandchild never started");
            await Task.Delay(20);
        }
        var watch = Stopwatch.StartNew();
        cts.Cancel();
        var exit = await run.WaitAsync(TimeSpan.FromSeconds(30));

        Assert.Equal(-1, exit);
        Assert.True(watch.Elapsed < TimeSpan.FromSeconds(3), $"the run ended only after {watch.Elapsed}");
        await Task.Delay(TimeSpan.FromSeconds(7));
        Assert.False(File.Exists(marker), "the grandchild kept running after the cancel");
    }

    [Fact]
    public void Find_looks_beside_the_app_only()
    {
        var name = $"fume-runner-test-{Guid.NewGuid():N}.exe";
        var beside = Path.Combine(AppContext.BaseDirectory, name);
        Assert.Null(ToolRunner.Find(name));
        File.WriteAllText(beside, "");
        try { Assert.Equal(beside, ToolRunner.Find(name)); }
        finally { File.Delete(beside); }
        Assert.Null(ToolRunner.Find(name));
    }
}
