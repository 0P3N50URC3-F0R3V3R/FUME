using System.ComponentModel;
using System.Diagnostics;

namespace Fume;

public sealed class VerifyTab : TabPage
{
    const string Server = "fume-verify.exe";
    const string Caption = "FUME depot tools";

    readonly MainForm main;
    readonly ScanBoard board = new();
    readonly Dictionary<BoardRow, DataGridViewRow> gridRows = [];
    readonly Stopwatch watch = new();

    readonly DataGridView grid = new()
    {
        Dock = DockStyle.Fill,
        ReadOnly = true,
        AllowUserToAddRows = false,
        AllowUserToDeleteRows = false,
        AllowUserToResizeRows = false,
        RowHeadersVisible = false,
        MultiSelect = true,
        SelectionMode = DataGridViewSelectionMode.FullRowSelect,
        BackgroundColor = SystemColors.Window,
        BorderStyle = BorderStyle.FixedSingle,
        ColumnHeadersHeightSizeMode = DataGridViewColumnHeadersHeightSizeMode.AutoSize,
        AutoSizeRowsMode = DataGridViewAutoSizeRowsMode.AllCells,
    };
    readonly Button scan = PushButton("Scan");
    readonly Button quick = PushButton("Quick scan");
    readonly Button repairSelected = PushButton("Repair selected");
    readonly Button repairAll = PushButton("Repair all");
    readonly Button openQuarantine = PushButton("Open quarantine");
    readonly Button saveReport = PushButton("Save report");
    readonly Button cancel = PushButton("Cancel");
    readonly ProgressBar bar = new() { Minimum = 0, Maximum = 1000, Dock = DockStyle.Fill };
    readonly Label current = new() { AutoSize = true, Anchor = AnchorStyles.Left, AutoEllipsis = true };
    readonly Label eta = new() { AutoSize = true, Anchor = AnchorStyles.Right };
    readonly TextBox log = new()
    {
        Dock = DockStyle.Fill,
        Multiline = true,
        ReadOnly = true,
        ScrollBars = ScrollBars.Vertical,
        BackColor = SystemColors.Window,
        Font = new Font("Consolas", 9F),
        MaxLength = int.MaxValue,
    };

    CancellationTokenSource? cts;
    string? lastReport;
    bool lastQuick;

    public VerifyTab(MainForm main) : base("Verify")
    {
        this.main = main;
        Padding = new Padding(8);

        grid.Columns.Add(Column("App ID", 14, DataGridViewContentAlignment.MiddleLeft));
        grid.Columns.Add(Column("Name", 34, DataGridViewContentAlignment.MiddleLeft));
        grid.Columns.Add(Column("Kind", 12, DataGridViewContentAlignment.MiddleLeft));
        grid.Columns.Add(Column("Size", 14, DataGridViewContentAlignment.MiddleRight));
        grid.Columns.Add(Column("Status", 36, DataGridViewContentAlignment.MiddleLeft));

        var buttons = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, WrapContents = true };
        foreach (var b in new[] { scan, quick, repairSelected, repairAll, openQuarantine, saveReport }) buttons.Controls.Add(b);

        var progress = new TableLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, ColumnCount = 3, RowCount = 2 };
        progress.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        progress.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        progress.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        progress.Controls.Add(current, 0, 0);
        progress.Controls.Add(eta, 1, 0);
        progress.Controls.Add(cancel, 2, 0);
        progress.Controls.Add(bar, 0, 1);
        progress.SetColumnSpan(bar, 3);

        var body = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 4 };
        body.RowStyles.Add(new RowStyle(SizeType.Percent, 62));
        body.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        body.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        body.RowStyles.Add(new RowStyle(SizeType.Percent, 38));
        body.Controls.Add(grid, 0, 0);
        body.Controls.Add(buttons, 0, 1);
        body.Controls.Add(progress, 0, 2);
        body.Controls.Add(log, 0, 3);
        Controls.Add(body);

        cancel.Enabled = false;
        saveReport.Enabled = false;

        board.Reset += Rebuild;
        board.Added += AddRow;
        board.Changed += Display;
        main.GamesChanged += OnGamesChanged;
        main.FormClosing += OnMainClosing;

        scan.Click += async (_, _) => await Operation(ct => Scan(false, ct));
        quick.Click += async (_, _) => await Operation(ct => Scan(true, ct));
        repairSelected.Click += async (_, _) => await RepairClick(false);
        repairAll.Click += async (_, _) => await RepairClick(true);
        openQuarantine.Click += (_, _) => OpenQuarantine();
        saveReport.Click += (_, _) => SaveReport();
        cancel.Click += (_, _) => cts?.Cancel();
    }

    static Button PushButton(string text) => new() { Text = text, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, Padding = new Padding(6, 2, 6, 2) };

    static DataGridViewTextBoxColumn Column(string title, float weight, DataGridViewContentAlignment align) => new()
    {
        HeaderText = title,
        FillWeight = weight,
        AutoSizeMode = DataGridViewAutoSizeColumnMode.Fill,
        SortMode = DataGridViewColumnSortMode.NotSortable,
        DefaultCellStyle = new DataGridViewCellStyle { Alignment = align },
    };

    void OnGamesChanged()
    {
        board.SetGames(main.Games);
        if (main.GamesError is { } error) Log(error);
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
        catch (Exception e)
        {
            board.Stop(false);
            Failed($"Stopped: {e.GetType().Name}: {e.Message}");
        }
        finally
        {
            SetRunning(false);
            cts.Dispose();
            cts = null;
        }
    }

    void SetRunning(bool running)
    {
        scan.Enabled = quick.Enabled = repairSelected.Enabled = repairAll.Enabled = !running;
        cancel.Enabled = running;
        eta.Text = "";
        if (running) bar.Value = 0;
    }

    // The list is read first: it fills the grid, and it shows that the exe answers the protocol before anything is run for real.
    async Task<bool> Probe(CancellationToken ct)
    {
        current.Text = "Reading the list of games...";
        var error = await main.LoadGamesAsync(ct);
        if (ct.IsCancellationRequested) Log("Cancelled.");
        return error is null;
    }

    async Task Scan(bool quickScan, CancellationToken ct)
    {
        if (!await Probe(ct)) return;
        lastQuick = quickScan;
        Log($"{(quickScan ? "Quick scan" : "Scan")} of {main.DataFolder}");
        var run = await Execute(["scan", "--data", main.DataFolder, .. quickScan ? ["--quick"] : Array.Empty<string>()], null, quiet: false, keepReport: true, ct);
        Finish(quickScan ? "Quick scan" : "Scan", run, "no problems found", "problems found, see the status column");
    }

    async Task RepairClick(bool all)
    {
        if (cts is not null) return;
        var wanted = (all ? board.Rows : SelectedRows()).Where(r => r.Repairable).Select(r => r.Appid).ToList();
        if (wanted.Count == 0)
        {
            Say(all ? "Nothing to repair. Scan first: repair works on what a scan found."
                    : "Nothing to repair in the selected games. Scan first, then select games that have problems.");
            return;
        }
        await Operation(ct => Repair(wanted, ct));
    }

    async Task Repair(List<string> wanted, CancellationToken ct)
    {
        if (!await Probe(ct)) return;
        var targets = wanted.Select(board.Row).Where(r => r is { Repairable: true }).Select(r => r!).ToList();
        if (targets.Count == 0)
        {
            Say("The games to repair are gone from the list. Scan again.");
            return;
        }

        // Nothing is changed by this run: with no --yes and no answer to the question it ends on "Nothing was changed". It takes the
        // database lock first, so a running server stops it before anything else happens.
        current.Text = "Checking that the server is stopped...";
        var check = await Spawn(["repair", "--data", main.DataFolder, "--quick", "--app", targets[0].Appid], _ => { }, quiet: true, ct);
        if (check.Failure is not null) return;
        if (check.Code == -1)
        {
            Log("Cancelled.");
            return;
        }
        if (Refusal(check) is { } refusal)
        {
            Refuse(refusal);
            return;
        }

        // Their paths are absolute: a copied data folder still names the drives of the live server.
        var allowed = new List<string>();
        foreach (var location in main.Locations.Where(l => l.Id != DepotLocation.Main))
        {
            var there = targets.Count(r => r.Location == location.Id);
            if (there == 0) continue;
            if (MessageBox.Show(main, $"{there} {(there == 1 ? "game" : "games")} to repair {(there == 1 ? "is" : "are")} in another depot location:\r\n\r\n{location.Path}\r\n\r\nMay the repair change files there? If this data folder is a copy, they are still the files of the original server.",
                Caption, MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) == DialogResult.Yes) allowed.Add(location.Path);
            else
            {
                targets.RemoveAll(r => r.Location == location.Id);
                Log($"Nothing is changed on {location.Path}.");
            }
        }
        if (targets.Count == 0)
        {
            Log("Repair not started.");
            current.Text = "Repair not started.";
            return;
        }

        using (var dialog = new RepairDialog(targets, lastQuick))
        {
            if (dialog.ShowDialog(main) != DialogResult.OK)
            {
                Log("Repair not started.");
                return;
            }
        }

        var ids = targets.Select(r => r.Appid).ToList();
        Log($"Repair of {ids.Count} {(ids.Count == 1 ? "game" : "games")}: {string.Join(", ", ids)}");
        var run = await Execute(["repair", "--yes", "--data", main.DataFolder, .. allowed.SelectMany(path => new[] { "--allow-location", path }), .. lastQuick ? ["--quick"] : Array.Empty<string>(), "--app", .. ids], ids, quiet: false, keepReport: true, ct);
        if (Refusal(run) is { } late)
        {
            Refuse(late);
            return;
        }
        var cancelled = run.Code == -1;
        Finish("Repair", run, "everything repaired", "games that need a re-upload are hidden, see the report");

        // Hidden games, and what is left of the damage: both are what the tool says now, not what the repair run said at its start.
        if (run.Failure is not null || run.Code == 2) return;
        await main.LoadGamesAsync(cancelled ? CancellationToken.None : ct);
        if (cancelled) return;
        current.Text = "Checking the repaired games again...";
        await Execute(["scan", "--quick", "--data", main.DataFolder, "--app", .. ids], ids, quiet: true, keepReport: false, ct);
        current.Text = "Repair finished";
    }

    // The server is running, or whatever else made the tool refuse to start (a folder that is gone), as the tool said it.
    static string? Refusal(Run run)
    {
        if (run.Failure is not null || run.Code != 2) return null;
        var running = run.Said.FirstOrDefault(l => l.Contains("server is running", StringComparison.OrdinalIgnoreCase));
        return (running ?? run.Said.LastOrDefault(l => l.Length > 0) ?? "fume-verify could not run (exit code 2).").Replace("Error: ", "");
    }

    void Refuse(string text)
    {
        Log(text);
        current.Text = text;
        MessageBox.Show(main, text, Caption, MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }

    void Failed(string text)
    {
        Log(text);
        current.Text = text;
    }

    void Say(string text)
    {
        Log(text);
        MessageBox.Show(main, text, Caption, MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    void Finish(string what, Run run, string clean, string problems)
    {
        var text = run.Failure is not null ? $"{what} could not run"
            : run.Code == -1 ? $"{what} cancelled"
            : run.Code == 0 ? $"{what} finished: {clean}"
            : run.Code == 1 ? $"{what} finished: {problems}"
            : $"{what} could not run";
        Log(text);
        current.Text = text;
        eta.Text = "";
    }

    sealed record Run(int Code, string? Failure, List<string> Said);

    async Task<Run> Spawn(IEnumerable<string> args, Action<Message> onMessage, bool quiet, CancellationToken ct)
    {
        var said = new List<string>();
        var result = await ToolCall.Run(main, Server, args, m =>
        {
            if (m is ErrorMsg error) said.Add(error.Message);
            onMessage(m);
        }, line =>
        {
            said.Add(line);
            if (!quiet) Log(line);
        }, ct);
        if (result.Failure is not null) Log(result.Failure);
        return new Run(result.Code, result.Failure, said);
    }

    // One tool run whose answer goes onto the board (so it speaks NDJSON). apps are the games it is about, null for all of them.
    async Task<Run> Execute(IEnumerable<string> args, IEnumerable<string>? apps, bool quiet, bool keepReport, CancellationToken ct)
    {
        board.Begin(apps);
        watch.Restart();
        var run = await Spawn([.. args, "--ndjson"], m =>
        {
            board.Apply(m);
            switch (m)
            {
                case Done { Report: { } report } when keepReport:
                    lastReport = report;
                    saveReport.Enabled = true;
                    break;
                case Plan when !quiet:
                    current.Text = "Applying the repair plan...";
                    eta.Text = "";
                    break;
                case Fixed fixedLine:
                    current.Text = $"{fixedLine.Appid}  {fixedLine.Kind}  {fixedLine.Path}".TrimEnd();
                    break;
                case Depot or Progress:
                    ShowProgress();
                    break;
            }
        }, quiet, ct);
        board.Stop(run.Code == -1);
        bar.Value = run.Code is 0 or 1 ? bar.Maximum : bar.Value;
        return run;
    }

    void ShowProgress()
    {
        var fraction = board.Fraction;
        bar.Value = (int)(fraction * bar.Maximum);
        if (board.Current is { } row)
        {
            var unit = board.DepotTotal == 0 ? ""
                : row.Kind == "archive" ? $"{Format.Bytes(board.DepotDone)} / {Format.Bytes(board.DepotTotal)}"
                : $"{board.DepotDone}/{board.DepotTotal} chunks";
            current.Text = $"{board.Index}/{board.Count}  {row.Appid}  {row.Name}  {unit}".TrimEnd();
        }
        var elapsed = watch.Elapsed;
        eta.Text = fraction >= 0.02 && elapsed > TimeSpan.FromSeconds(2) ? $"ETA {Format.Duration(elapsed * ((1 - fraction) / fraction))}" : "";
    }

    IEnumerable<BoardRow> SelectedRows() =>
        grid.SelectedRows.Cast<DataGridViewRow>().OrderBy(r => r.Index).Select(r => (BoardRow)r.Tag!);

    void Rebuild()
    {
        var selected = SelectedRows().Select(r => r.Appid).ToHashSet(StringComparer.Ordinal);
        grid.Rows.Clear();
        gridRows.Clear();
        foreach (var row in board.Rows) AddRow(row);
        grid.ClearSelection();
        foreach (DataGridViewRow r in grid.Rows) r.Selected = selected.Contains(((BoardRow)r.Tag!).Appid);
    }

    void AddRow(BoardRow row)
    {
        var index = grid.Rows.Add();
        var gridRow = grid.Rows[index];
        gridRow.Tag = row;
        gridRows[row] = gridRow;
        Display(row);
    }

    void Display(BoardRow row)
    {
        if (!gridRows.TryGetValue(row, out var gridRow)) return;
        gridRow.SetValues(row.Appid, row.Name, row.Kind, row.Size == 0 ? "-" : Format.Bytes(row.Size), row.Status);
        gridRow.Cells[4].Style.ForeColor = Tone(row);
    }

    static Color Tone(BoardRow row) => row.Phase switch
    {
        Phase.NotChecked or Phase.Cancelled => SystemColors.GrayText,
        Phase.Checking => Color.FromArgb(0x0b, 0x5c, 0xad),
        _ => row.Status == "OK" ? Color.FromArgb(0x1a, 0x7f, 0x37)
            : row.Status.Contains("bad") ? Color.FromArgb(0xb3, 0x26, 0x1e)
            : Color.FromArgb(0x9a, 0x67, 0x00),
    };

    void OpenQuarantine()
    {
        var row = SelectedRows().FirstOrDefault();
        if (row is null)
        {
            Say("Select a game first.");
            return;
        }
        var folder = row.Folder is null ? null : Path.Combine(row.Folder, "quarantine");
        var newest = Directory.Exists(folder) ? Directory.GetDirectories(folder).OrderBy(Path.GetFileName, StringComparer.Ordinal).LastOrDefault() : null;
        if (newest is null)
        {
            Say($"{row.Appid} {row.Name} has no quarantine folder: nothing of it was moved aside.");
            return;
        }
        try { Process.Start(new ProcessStartInfo(newest) { UseShellExecute = true }); }
        catch (Exception e) when (e is Win32Exception or IOException) { Say($"Could not open {newest}: {e.Message}"); }
    }

    void SaveReport()
    {
        if (lastReport is null || !File.Exists(lastReport))
        {
            Say("There is no report to save. Run a scan or a repair first.");
            return;
        }
        using var dialog = new SaveFileDialog { FileName = Path.GetFileName(lastReport), Filter = "Text report (*.txt)|*.txt|All files (*.*)|*.*", DefaultExt = "txt", OverwritePrompt = true };
        if (dialog.ShowDialog(main) != DialogResult.OK) return;
        try { File.Copy(lastReport, dialog.FileName, true); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            Say($"Could not save the report: {e.Message}");
            return;
        }
        Log($"Report saved to {dialog.FileName}");
    }

    void Log(string text)
    {
        if (log.TextLength > 200_000) log.Text = log.Text[^100_000..];
        log.AppendText(text + Environment.NewLine);
    }

    sealed class RepairDialog : Form
    {
        public RepairDialog(IReadOnlyList<BoardRow> targets, bool quick)
        {
            SuspendLayout();
            AutoScaleDimensions = new SizeF(96F, 96F);
            AutoScaleMode = AutoScaleMode.Dpi;
            Text = "Repair";
            StartPosition = FormStartPosition.CenterParent;
            ShowInTaskbar = false;
            MinimizeBox = false;
            MaximizeBox = false;

            var total = targets.Sum(r => r.Size);
            var intro = new Label
            {
                AutoSize = true,
                MaximumSize = new Size(620, 0),
                Margin = new Padding(0, 0, 0, 8),
                Text = $"Repair {targets.Count} {(targets.Count == 1 ? "game" : "games")} ({Format.Bytes(total)}) as the last {(quick ? "quick scan" : "scan")} found?\r\n\r\n"
                    + "Bad files are moved into a quarantine folder inside the depot of the game; only empty files are deleted. "
                    + "A game that needs a re-upload is hidden until it is uploaded again from the admin client and published.\r\n\r\n"
                    + "The server must stay stopped while this runs.",
            };

            var list = new ListView { Dock = DockStyle.Fill, View = View.Details, FullRowSelect = true, HeaderStyle = ColumnHeaderStyle.Nonclickable, MinimumSize = new Size(620, 160) };
            list.Columns.Add("App ID", 90);
            list.Columns.Add("Name", 200);
            list.Columns.Add("Size", 80, HorizontalAlignment.Right);
            list.Columns.Add("Found", 240);
            foreach (var r in targets) list.Items.Add(new ListViewItem([r.Appid, r.Name, r.Size == 0 ? "-" : Format.Bytes(r.Size), r.Status]));

            var ok = new Button { Text = "Repair", DialogResult = DialogResult.OK, AutoSize = true, Padding = new Padding(8, 2, 8, 2) };
            var no = new Button { Text = "Cancel", DialogResult = DialogResult.Cancel, AutoSize = true, Padding = new Padding(8, 2, 8, 2) };
            var buttons = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, FlowDirection = FlowDirection.RightToLeft };
            buttons.Controls.Add(no);
            buttons.Controls.Add(ok);
            AcceptButton = ok;
            CancelButton = no;

            var body = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 3, Padding = new Padding(12) };
            body.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            body.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            body.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            body.Controls.Add(intro, 0, 0);
            body.Controls.Add(list, 0, 1);
            body.Controls.Add(buttons, 0, 2);
            Controls.Add(body);

            ClientSize = new Size(660, 440);
            MinimumSize = new Size(480, 360);
            ResumeLayout(false);
        }
    }
}
