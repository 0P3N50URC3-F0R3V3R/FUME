using Xunit;

namespace Fume.Tests;

public class ScanBoardTests
{
    static List<Message> Recorded(string name) =>
        File.ReadAllLines(Path.Combine(AppContext.BaseDirectory, "fixtures", $"{name}.ndjson")).Select(l => Protocol.Parse(l)!).ToList();

    static ScanBoard Listed(Func<Game, Game>? change = null)
    {
        var board = new ScanBoard();
        board.SetGames(Recorded("list").OfType<Game>().Select(g => change?.Invoke(g) ?? g).ToList());
        return board;
    }

    static void Run(ScanBoard board, string fixture, params string[] apps)
    {
        board.Begin(apps.Length == 0 ? null : apps);
        foreach (var m in Recorded(fixture)) board.Apply(m);
    }

    static string Status(ScanBoard board, string appid) => board.Row(appid)!.Status;

    static FindingMsg Chunk(string code, string appid, string hash) =>
        new(code, appid, "d", $"chunks/{hash[..2]}/{hash}.z", hash, "quarantine", true);

    [Fact]
    public void A_listed_game_is_not_checked_and_keeps_what_the_list_said()
    {
        var board = Listed();
        Assert.Equal(["2020860", "4400", "730", "9100"], board.Rows.Select(r => r.Appid));
        Assert.All(board.Rows, r => Assert.Equal("not checked", r.Status));
        var old = board.Row("4400")!;
        Assert.Equal(("Old Game", "archive", false, 13L), (old.Name, old.Kind, old.Active, old.Size));
    }

    [Fact]
    public void A_clean_scan_of_some_games_marks_only_those_OK()
    {
        var board = Listed();
        Run(board, "scan-clean", "2020860", "4400");
        Assert.Equal("OK", Status(board, "2020860"));
        Assert.Equal("OK", Status(board, "4400"));
        Assert.Equal("not checked", Status(board, "730"));
        Assert.Equal("not checked", Status(board, "9100"));
    }

    [Fact]
    public void The_damaged_scan_maps_its_findings_to_statuses()
    {
        var board = Listed();
        Run(board, "scan-damaged");
        Assert.Equal("OK", Status(board, "2020860"));
        Assert.Equal("OK", Status(board, "4400"));
        Assert.Equal("2 chunks bad - repair hides it", Status(board, "730"));
        Assert.Equal("needs attention", Status(board, "9100"));
    }

    [Fact]
    public void A_folder_with_no_game_gets_a_row_of_its_own()
    {
        var board = Listed();
        Run(board, "scan-damaged");
        var stray = board.Rows[^1];
        Assert.Equal(5, board.Rows.Count);
        Assert.True(stray.Stray);
        Assert.Equal(("777", "(no game in the database)", "needs attention"), (stray.Appid, stray.Name, stray.Status));
    }

    [Fact]
    public void A_game_on_a_missing_drive_is_unavailable_and_not_repairable()
    {
        var board = Listed();
        board.Begin(["730"]);
        board.Apply(new Depot(1, 1, "730", "Space Salvage"));
        board.Apply(new FindingMsg("storage-unavailable", "730", "d", null, null, "none", false));
        board.Apply(new Done(1, null));
        Assert.Equal("unavailable", Status(board, "730"));
        Assert.False(board.Row("730")!.Repairable);
    }

    [Fact]
    public void Rows_know_their_folder_from_the_list_and_a_stray_folder_from_its_finding()
    {
        var board = Listed(g => g.Appid == "730" ? g with { Folder = "E:\\FUME-depots\\730", Location = "aabbccddeeff" } : g);
        Run(board, "scan-damaged");
        Assert.Equal(("E:\\FUME-depots\\730", "aabbccddeeff"), (board.Row("730")!.Folder, board.Row("730")!.Location));
        Assert.EndsWith("\\data\\depots\\777", board.Row("777")!.Folder);
    }

    [Fact]
    public void A_game_that_is_hidden_already_says_hidden_not_that_repair_will_hide_it()
    {
        var board = Listed(g => g.Appid == "730" ? g with { Active = false } : g);
        Run(board, "scan-damaged");
        Assert.Equal("2 chunks bad - hidden", Status(board, "730"));
    }

    [Fact]
    public void One_bad_chunk_is_singular_and_a_chunk_is_counted_once()
    {
        var board = Listed();
        board.Begin(["730"]);
        board.Apply(new Depot(1, 1, "730", "Space Salvage"));
        board.Apply(Chunk("chunk-corrupt", "730", new string('a', 64)));
        board.Apply(Chunk("chunk-size", "730", new string('a', 64)));
        board.Apply(new Done(1, null));
        Assert.Equal("1 chunk bad - repair hides it", Status(board, "730"));
    }

    [Fact]
    public void A_depot_is_checking_until_the_next_depot_line_or_done()
    {
        var board = Listed();
        board.Begin(null);
        board.Apply(new Start(1, "verify", 4));
        board.Apply(new Depot(1, 4, "2020860", "Rush Rally 3"));
        Assert.Equal("checking", Status(board, "2020860"));
        board.Apply(new Depot(2, 4, "4400", "Old Game"));
        Assert.Equal("OK", Status(board, "2020860"));
        Assert.Equal("checking", Status(board, "4400"));
        board.Apply(new Done(0, null));
        Assert.Equal("OK", Status(board, "4400"));
    }

    [Fact]
    public void Statuses_survive_a_new_list_and_follow_the_games_that_were_hidden_meanwhile()
    {
        var board = Listed();
        Run(board, "scan-damaged");
        board.SetGames(Recorded("list").OfType<Game>().Where(g => g.Appid != "9100").Select(g => g.Appid == "730" ? g with { Active = false } : g).ToList());
        Assert.Equal("2 chunks bad - hidden", Status(board, "730"));
        Assert.Equal("OK", Status(board, "2020860"));
        Assert.Null(board.Row("9100"));
        Assert.Equal("needs attention", Status(board, "777"));
    }

    [Fact]
    public void Cancel_marks_the_unfinished_games_of_the_run_and_keeps_the_finished_ones()
    {
        var board = Listed();
        board.Begin(null);
        foreach (var m in Recorded("scan-damaged").TakeWhile(m => m is not Depot { I: 5 })) board.Apply(m);
        board.Stop(cancelled: true);
        Assert.Equal("OK", Status(board, "2020860"));
        Assert.Equal("OK", Status(board, "4400"));
        Assert.Equal("2 chunks bad - repair hides it", Status(board, "730"));
        Assert.Equal("cancelled", Status(board, "9100"));
    }

    [Fact]
    public void Cancel_in_the_middle_of_a_depot_marks_it_and_the_ones_not_reached()
    {
        var board = Listed();
        board.Begin(null);
        foreach (var m in Recorded("scan-damaged").TakeWhile(m => m is not Depot { I: 3 })) board.Apply(m);
        board.Apply(new Depot(3, 5, "730", "Space Salvage"));
        board.Apply(new Progress("730", 1, 4, 0));
        board.Stop(cancelled: true);
        Assert.Equal("OK", Status(board, "4400"));
        Assert.Equal("cancelled", Status(board, "730"));
        Assert.Equal("cancelled", Status(board, "9100"));
    }

    [Fact]
    public void Cancel_leaves_games_outside_the_run_alone()
    {
        var board = Listed();
        Run(board, "scan-clean", "2020860", "4400");
        board.Begin(["730"]);
        board.Apply(new Depot(1, 1, "730", "Space Salvage"));
        board.Stop(cancelled: true);
        Assert.Equal("cancelled", Status(board, "730"));
        Assert.Equal("OK", Status(board, "2020860"));
        Assert.Equal("not checked", Status(board, "9100"));
    }

    [Fact]
    public void A_run_that_stopped_without_being_cancelled_only_takes_back_the_game_it_was_in()
    {
        var board = Listed();
        Run(board, "scan-clean", "2020860", "4400");
        board.Begin(null);
        board.Apply(new Depot(1, 4, "2020860", "Rush Rally 3"));
        board.Stop(cancelled: false);
        Assert.Equal("not checked", Status(board, "2020860"));
        Assert.Equal("OK", Status(board, "4400"));
        Assert.Equal("not checked", Status(board, "730"));
    }

    [Fact]
    public void A_cancel_discards_what_the_unreached_games_had_from_an_earlier_scan()
    {
        var board = Listed();
        Run(board, "scan-damaged");
        board.Begin(null);
        board.Apply(new Depot(1, 4, "2020860", "Rush Rally 3"));
        board.Stop(cancelled: true);
        Assert.Equal("cancelled", Status(board, "730"));
        Assert.False(board.Row("730")!.Repairable);
    }

    [Fact]
    public void Progress_counts_depot_lines_and_the_share_of_the_current_depot()
    {
        var board = Listed();
        board.Begin(null);
        Assert.Equal(0, board.Fraction);
        board.Apply(new Start(1, "verify", 5));
        board.Apply(new Depot(2, 5, "4400", "Old Game"));
        Assert.Equal(0.2, board.Fraction, 6);
        board.Apply(new Progress("4400", 13, 26, 0));
        Assert.Equal(0.3, board.Fraction, 6);
        Assert.Equal((2, 5, 13L, 26L, "4400"), (board.Index, board.Count, board.DepotDone, board.DepotTotal, board.Current?.Appid));
        board.Apply(new Progress("2020860", 1, 1, 0));
        Assert.Equal(0.3, board.Fraction, 6);
        board.Apply(new Done(0, null));
        Assert.Equal(1, board.Fraction);
    }

    [Fact]
    public void A_depot_whose_size_is_not_known_yet_counts_for_none_of_its_share()
    {
        var board = Listed();
        board.Begin(null);
        board.Apply(new Depot(1, 4, "2020860", "Rush Rally 3"));
        board.Apply(new Progress("2020860", 0, 0, 0));
        Assert.Equal(0, board.Fraction);
    }

    [Fact]
    public void A_failing_run_with_no_start_line_changes_nothing()
    {
        var board = Listed();
        board.Begin(null);
        board.Apply(new ErrorMsg(null, "data folder not found"));
        board.Apply(new Done(2, null));
        Assert.All(board.Rows, r => Assert.Equal("not checked", r.Status));
        Assert.Equal(0, board.Fraction);
    }

    [Fact]
    public void Only_games_with_a_fix_for_something_are_repairable()
    {
        var board = Listed();
        Run(board, "scan-damaged");
        Assert.Equal(["730", "9100"], board.Rows.Where(r => r.Repairable).Select(r => r.Appid));
        board.Begin(["2020860"]);
        board.Apply(new Depot(1, 1, "2020860", "Rush Rally 3"));
        board.Apply(new FindingMsg("unused", "2020860", "d", "build.x.json", null, "prune", false));
        board.Apply(new Done(1, null));
        Assert.False(board.Row("2020860")!.Repairable);
        Assert.Equal("needs attention", Status(board, "2020860"));
    }

    [Fact]
    public void A_scan_of_everything_forgets_the_folders_of_the_last_one_a_scan_of_some_keeps_them()
    {
        var board = Listed();
        Run(board, "scan-damaged");
        board.Begin(["2020860"]);
        Assert.NotNull(board.Row("777"));
        board.Begin(null);
        Assert.Null(board.Row("777"));
    }

    [Fact]
    public void Rows_are_reported_as_they_change()
    {
        var board = Listed();
        var changed = new List<string>();
        var added = new List<string>();
        board.Changed += r => changed.Add($"{r.Appid}:{r.Status}");
        board.Added += r => added.Add(r.Appid);
        board.Begin(null);
        board.Apply(new Depot(1, 2, "2020860", "Rush Rally 3"));
        board.Apply(new Depot(2, 2, "777", "(no game in the database)"));
        Assert.Equal(["2020860:checking", "2020860:OK"], changed);
        Assert.Equal(["777"], added);
    }

    [Fact]
    public void A_new_list_tells_the_view_to_start_over()
    {
        var board = new ScanBoard();
        var resets = 0;
        board.Reset += () => resets++;
        board.SetGames(Recorded("list").OfType<Game>().ToList());
        board.Begin(null);
        Assert.Equal(1, resets);
        board.Apply(new Depot(1, 1, "777", "(no game in the database)"));
        board.Begin(null);
        Assert.Equal(2, resets);
    }
}
