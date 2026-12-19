using System.ComponentModel;
using System.Diagnostics;

namespace Fume;

public sealed class ExtractTab : TabPage
{
    const string Extractor = "fume-extract.exe";
    const string Caption = "FUME depot tools";
    const int MaxListed = 5000;
    const string Outdated = "fume-extract.exe is outdated, update fume-verify.exe/fume-extract.exe";

    static bool probed;

    readonly MainForm main;

    readonly ComboBox games = new() { DropDownStyle = ComboBoxStyle.DropDownList, Dock = DockStyle.Fill };
    readonly TextBox build = new() { Dock = DockStyle.Fill, PlaceholderText = "empty = the current build" };
    readonly TextBox target = new() { Dock = DockStyle.Fill };
    readonly Button browse = PushButton("Browse...");
    readonly CheckBox checkOnly = new() { Text = "Check only (read every part, write nothing)", AutoSize = true };
    readonly Button start = PushButton("Start");
    readonly Button cancel = PushButton("Cancel");
    readonly Button openTarget = PushButton("Open target");
    readonly Button openArchive = PushButton("Open archive folder");
    readonly Label archiveNote = new() { AutoSize = true, Visible = false, MaximumSize = new Size(760, 0) };
    readonly ProgressBar bar = new() { Minimum = 0, Maximum = 1000, Dock = DockStyle.Fill };
    readonly Label status = new() { AutoSize = true, Anchor = AnchorStyles.Left, AutoEllipsis = true };
    readonly ListView failures = new() { Dock = DockStyle.Fill, View = View.Details, FullRowSelect = true, HeaderStyle = ColumnHeaderStyle.Nonclickable };

    CancellationTokenSource? cts;
    string? written;
    int failed;
    string? fatal;
    string? lastStderr;

    public ExtractTab(MainForm main) : base("Extract")
    {
        this.main = main;
        Padding = new Padding(8);

        failures.Columns.Add("Failed file", 360);
        failures.Columns.Add("Problem", 480);

        var form = new TableLayoutPanel { Dock = DockStyle.Top, AutoSize = true, ColumnCount = 3, RowCount = 4 };
        form.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        form.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        form.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        AddRow(form, 0, "Game", games);
        AddRow(form, 1, "Build", build);
        AddRow(form, 2, "Target folder", target);
        form.Controls.Add(browse, 2, 2);
        form.Controls.Add(checkOnly, 1, 3);

        var buttons = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, WrapContents = true };
        foreach (var b in new Control[] { start, cancel, openTarget, openArchive }) buttons.Controls.Add(b);

        var top = new TableLayoutPanel { Dock = DockStyle.Top, AutoSize = true, ColumnCount = 1, RowCount = 4 };
        top.Controls.Add(form, 0, 0);
        top.Controls.Add(archiveNote, 0, 1);
        top.Controls.Add(buttons, 0, 2);
        var progress = new TableLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, ColumnCount = 1, RowCount = 2 };
        progress.Controls.Add(status, 0, 0);
        progress.Controls.Add(bar, 0, 1);
        top.Controls.Add(progress, 0, 3);

        var body = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 2 };
        body.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        body.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        body.Controls.Add(top, 0, 0);
        body.Controls.Add(failures, 0, 1);
        Controls.Add(body);

        cancel.Enabled = false;
        openTarget.Enabled = false;
        openArchive.Visible = false;

        main.GamesChanged += OnGamesChanged;
        main.FormClosing += OnMainClosing;
        games.FormattingEnabled = true;
        games.Format += (_, e) => e.Value = e.ListItem is Game g ? $"{g.Appid}  {g.Name}  ({g.Kind}, {Format.Bytes(g.Size)})" : "";
        games.SelectedIndexChanged += (_, _) => ShowSelected();
        checkOnly.CheckedChanged += (_, _) => target.Enabled = browse.Enabled = !checkOnly.Checked && cts is null;
        browse.Click += (_, _) => Browse();
        start.Click += async (_, _) => await Operation(Extract);
        cancel.Click += (_, _) => cts?.Cancel();
        openTarget.Click += (_, _) => Open(written);
        openArchive.Click += (_, _) => OpenArchive();
    }

    static Button PushButton(string text) => new() { Text = text, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, Padding = new Padding(6, 2, 6, 2) };

    static void AddRow(TableLayoutPanel form, int row, string label, Control field)
    {
        form.Controls.Add(new Label { Text = label, AutoSize = true, Anchor = AnchorStyles.Left, Margin = new Padding(0, 0, 8, 0) }, 0, row);
        form.Controls.Add(field, 1, row);
    }

    Game? Selected => games.SelectedItem as Game;

    void OnGamesChanged()
    {
        var keep = Selected?.Appid;
        games.BeginUpdate();
        games.Items.Clear();
        foreach (var g in main.Games) games.Items.Add(g);
        games.EndUpdate();
        games.SelectedItem = main.Games.FirstOrDefault(g => g.Appid == keep);
        if (games.SelectedIndex < 0 && games.Items.Count > 0) games.SelectedIndex = 0;
        ShowSelected();
    }

    void ShowSelected()
    {
        var archive = Selected?.Kind == "archive";
        archiveNote.Visible = archive;
        openArchive.Visible = archive;
        start.Visible = !archive;
        if (archive) archiveNote.Text = $"{Selected!.Name} is stored as one archive, not in chunks: there is nothing to extract. Open the folder, copy the archive and unpack it yourself.";
    }

    void OnMainClosing(object? sender, FormClosingEventArgs e)
    {
        if (cts is null) return;
        if (MessageBox.Show(main, "A tool is still running. Cancel it and close the window?", Caption, MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) e.Cancel = true;
        else cts.Cancel();
    }

    async Task Operation(Func<CancellationToken, Task> body)
    {
        if (cts is not null) return;
        cts = new CancellationTokenSource();
        using var hold = main.Busy();
        SetRunning(true);
        try { await body(cts.Token); }
        catch (Exception e) { Say($"Stopped: {e.GetType().Name}: {e.Message}", warn: false); }
        finally
        {
            SetRunning(false);
            cts.Dispose();
            cts = null;
        }
    }

    void SetRunning(bool running)
    {
        start.Enabled = games.Enabled = build.Enabled = checkOnly.Enabled = !running;
        target.Enabled = browse.Enabled = !running && !checkOnly.Checked;
        cancel.Enabled = running;
        if (running)
        {
            openTarget.Enabled = false;
            bar.Value = 0;
        }
    }

    async Task Extract(CancellationToken ct)
    {
        if (Selected is not { } game)
        {
            Say("Pick a game first.", warn: true);
            return;
        }
        if (main.DataFolder.Length == 0)
        {
            Say("Pick the data folder of the server first.", warn: true);
            return;
        }
        var depot = Path.Combine(main.DataFolder, "depots", game.Appid);
        var check = checkOnly.Checked;
        string? folder = null;
        if (!check)
        {
            if (Validate(depot) is not { } valid) return;
            folder = valid;
        }

        if (!await Probe(ct)) return;

        failures.Items.Clear();
        failed = 0;
        fatal = null;
        lastStderr = null;
        written = null;
        bar.Value = 0;
        status.Text = "Starting...";
        var args = new List<string> { depot };
        if (folder is not null) args.Add(folder);
        if (build.Text.Trim() is { Length: > 0 } id) args.AddRange(["--build", id]);
        if (check) args.Add("--check");
        args.Add("--ndjson");

        Done? done = null;
        var result = await ToolCall.Run(main, Extractor, args, m =>
        {
            switch (m)
            {
                case Start s:
                    status.Text = $"{s.Total} files";
                    break;
                case Progress p:
                    bar.Value = p.Total == 0 ? 0 : (int)Math.Min(bar.Maximum, p.Done * bar.Maximum / p.Total);
                    status.Text = $"{p.Done}/{p.Total} files  {Format.Bytes(p.Bytes)}{(failed > 0 ? $"  {failed} failed" : "")}";
                    break;
                case ErrorMsg { Path: { } path } e:
                    failed++;
                    if (failed <= MaxListed) failures.Items.Add(new ListViewItem([path, e.Message]));
                    break;
                case ErrorMsg e:
                    fatal = e.Message;
                    break;
                case Done d:
                    done = d;
                    break;
            }
        }, line => lastStderr = line, ct);

        if (result.Failure is not null) Say(result.Failure, warn: true);
        else if (result.Code == -1) Say(check ? "Check cancelled." : "Extraction cancelled. Files written so far are still in the target folder.", warn: false);
        else if (done is null) Say(lastStderr ?? Outdated, warn: true);
        else if (result.Code == 1) Say(fatal ?? "fume-extract could not run (exit code 1).", warn: true);
        else
        {
            bar.Value = bar.Maximum;
            var size = Format.Bytes(done.Bytes);
            if (failed > MaxListed) failures.Items.Add(new ListViewItem([$"... and {failed - MaxListed} more", ""]));
            if (check)
                Say(done.Bad == 0 ? $"Check finished: all {done.Files} files can be rebuilt ({size})." : $"Check finished: {done.Bad} of {done.Files} files cannot be rebuilt, see the list.", warn: false);
            else
            {
                written = folder;
                openTarget.Enabled = true;
                Say(done.Bad == 0 ? $"Extracted {done.Files} files ({size}) to {folder}." : $"Extracted {done.Files - done.Bad} of {done.Files} files ({size}) to {folder}. {done.Bad} failed, see the list.", warn: false);
            }
        }
    }

    // A target inside the depots tree would put the game files into the depot folders the server serves from.
    string? Validate(string depot)
    {
        var text = target.Text.Trim().Trim('"');
        target.Text = text;
        if (text.Length == 0)
        {
            Say("Pick the target folder: where the game files are written.", warn: true);
            return null;
        }
        string full;
        try { full = Path.GetFullPath(text); }
        catch (Exception e) when (e is ArgumentException or NotSupportedException or PathTooLongException)
        {
            Say($"The target folder is not a valid path: {e.Message}", warn: true);
            return null;
        }
        var depots = Path.GetFullPath(Path.Combine(main.DataFolder, "depots"));
        if (IsInside(full, depots))
        {
            Say("The target folder is inside the depots folder of the server. Pick a folder outside the data folder.", warn: true);
            return null;
        }
        if (File.Exists(full))
        {
            Say("The target is a file, not a folder.", warn: true);
            return null;
        }
        if (Directory.Exists(full) && Directory.EnumerateFileSystemEntries(full).Any()
            && MessageBox.Show(main, $"{full} is not empty. Files with the same names will be overwritten. Continue?", Caption, MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes)
        {
            status.Text = "Not started.";
            return null;
        }
        return full;
    }

    static bool IsInside(string path, string folder)
    {
        var a = Path.TrimEndingDirectorySeparator(path) + Path.DirectorySeparatorChar;
        var b = Path.TrimEndingDirectorySeparator(folder) + Path.DirectorySeparatorChar;
        return a.StartsWith(b, StringComparison.OrdinalIgnoreCase);
    }

    // An old exe does not know --ndjson and prints text. A depot that is not there is refused before the tool reads or writes anything.
    async Task<bool> Probe(CancellationToken ct)
    {
        if (probed) return true;
        status.Text = "Checking fume-extract.exe...";
        var missing = Path.Combine(Path.GetTempPath(), "fume-probe-" + Guid.NewGuid().ToString("N"));
        var seen = false;
        var result = await ToolCall.Run(main, Extractor, [missing, "--check", "--ndjson"], m => seen |= m is Done, _ => { }, ct);
        if (result.Code == -1)
        {
            Say("Cancelled.", warn: false);
            return false;
        }
        if (result.Failure is not null)
        {
            Say(result.Failure, warn: true);
            return false;
        }
        if (!seen)
        {
            Say(Outdated, warn: true);
            return false;
        }
        probed = true;
        return true;
    }

    void Browse()
    {
        using var dialog = new FolderBrowserDialog { Description = "Folder to write the game files to", UseDescriptionForTitle = true, SelectedPath = target.Text };
        if (dialog.ShowDialog(main) == DialogResult.OK) target.Text = dialog.SelectedPath;
    }

    void OpenArchive()
    {
        if (Selected is not { } game) return;
        var folder = Path.Combine(main.DataFolder, "depots", game.Appid);
        if (!Directory.Exists(folder))
        {
            Say($"{folder} does not exist.", warn: true);
            return;
        }
        Open(folder);
    }

    void Open(string? folder)
    {
        if (folder is null) return;
        try { Process.Start(new ProcessStartInfo(folder) { UseShellExecute = true }); }
        catch (Exception e) when (e is Win32Exception or IOException) { Say($"Could not open {folder}: {e.Message}", warn: true); }
    }

    void Say(string text, bool warn)
    {
        status.Text = text;
        if (warn) MessageBox.Show(main, text, Caption, MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }
}
