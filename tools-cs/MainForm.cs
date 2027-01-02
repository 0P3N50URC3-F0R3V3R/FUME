namespace Fume;

public sealed class MainForm : Form
{
    static readonly string SettingsFile = Path.Combine(ToolRunner.AppFolder, "FumeDepotTools.json");

    readonly TextBox folderBox = new() { Anchor = AnchorStyles.Left | AnchorStyles.Right };
    readonly Button browse = new() { Text = "Browse...", AutoSize = true };
    readonly SemaphoreSlim listing = new(1, 1);
    List<Game> games = [];
    int busy;

    public MainForm()
    {
        DataFolder = Settings.InitialFolder(Settings.Load(SettingsFile), ToolRunner.AppFolder);
        folderBox.Text = DataFolder;

        SuspendLayout();
        AutoScaleDimensions = new SizeF(96F, 96F);
        AutoScaleMode = AutoScaleMode.Dpi;
        Text = "FUME depot tools";
        StartPosition = FormStartPosition.CenterScreen;

        var folderRow = new TableLayoutPanel { Dock = DockStyle.Top, AutoSize = true, ColumnCount = 3, RowCount = 1 };
        folderRow.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        folderRow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        folderRow.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        folderRow.Controls.Add(new Label { Text = "Data folder", AutoSize = true, Anchor = AnchorStyles.Left, Margin = new Padding(0, 0, 8, 0) }, 0, 0);
        folderRow.Controls.Add(folderBox, 1, 0);
        folderRow.Controls.Add(browse, 2, 0);

        var tabs = new TabControl { Dock = DockStyle.Fill };
        tabs.TabPages.Add(new VerifyTab(this));
        tabs.TabPages.Add(new ExtractTab(this));

        var body = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 2, Padding = new Padding(8) };
        body.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        body.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        body.Controls.Add(folderRow, 0, 0);
        body.Controls.Add(tabs, 0, 1);
        Controls.Add(body);
        ActiveControl = tabs;

        ClientSize = new Size(980, 720);
        MinimumSize = new Size(760, 560);
        ResumeLayout(false);

        browse.Click += (_, _) => Browse();
        folderBox.Leave += (_, _) => Commit();
        folderBox.KeyDown += (_, e) =>
        {
            if (e.KeyCode != Keys.Enter) return;
            e.SuppressKeyPress = true;
            Commit();
        };
        Shown += async (_, _) => await LoadGamesAsync();
    }

    public string DataFolder { get; private set; }
    public IReadOnlyList<Game> Games => games;
    public IReadOnlyList<DepotLocation> Locations { get; private set; } = [];
    public string? GamesError { get; private set; }

    // Raised on the window's thread after every attempt to read the list, a failed one included (then Games is empty and GamesError says why).
    public event Action? GamesChanged;

    // While a tool runs the data folder stays as it is.
    public IDisposable Busy()
    {
        busy++;
        SetBusy();
        var held = true;
        return new Hold(() =>
        {
            if (!held) return;
            held = false;
            busy--;
            SetBusy();
        });
    }

    // Runs "fume-verify list": the game list and, at the same time, the proof that the exe beside the window speaks this protocol.
    // The answer is null, or what is wrong. A cancelled run changes nothing and answers "Cancelled."
    public async Task<string?> LoadGamesAsync(CancellationToken ct = default)
    {
        await listing.WaitAsync();
        try
        {
            if (DataFolder.Length == 0) return Publish([], "Pick the data folder of the server: the one that holds fume.db.");

            var found = new List<Game>();
            IReadOnlyList<DepotLocation>? locations = null;
            var started = false;
            var finished = false;
            string? said = null;
            var errors = new List<string>();
            var result = await ToolCall.Run(this, "fume-verify.exe", ["list", "--ndjson", "--data", DataFolder], message =>
            {
                switch (message)
                {
                    case Start start:
                        started = true;
                        locations = start.Locations;
                        break;
                    case Game game: found.Add(game); break;
                    case ErrorMsg error: said = error.Message; break;
                    case Done: finished = true; break;
                }
            }, errors.Add, ct);

            if (result.Code == -1) return "Cancelled.";
            if (result.Failure is not null) return Publish([], result.Failure);
            // A tool that is current but fails (no such folder) answers with an error and done and no start; one from before
            // --ndjson prints no protocol line at all.
            if (!started && !finished) return Publish([], "exe is outdated, update fume-verify.exe/fume-extract.exe (it does not answer --ndjson).");
            if (result.Code != 0 || !started) return Publish([], said ?? Last(errors) ?? $"fume-verify list failed (exit code {result.Code}).");
            // One from before depot locations would call every game on another drive missing, and a repair would hide them.
            if (locations is null) return Publish([], "exe is outdated, update fume-verify.exe/fume-extract.exe (it does not know depot locations).");
            return Publish(found, null, locations);
        }
        finally { listing.Release(); }
    }

    string? Publish(List<Game> list, string? error, IReadOnlyList<DepotLocation>? locations = null)
    {
        games = list;
        Locations = locations ?? [];
        GamesError = error;
        GamesChanged?.Invoke();
        return error;
    }

    static string? Last(List<string> lines) => lines.LastOrDefault(l => l.Length > 0) is { } line ? (line.StartsWith("Error: ") ? line[7..] : line) : null;

    void Browse()
    {
        using var dialog = new FolderBrowserDialog { Description = "Data folder of the server (the one that holds fume.db)", UseDescriptionForTitle = true, SelectedPath = DataFolder };
        if (dialog.ShowDialog(this) != DialogResult.OK) return;
        folderBox.Text = dialog.SelectedPath;
        Commit();
    }

    void Commit()
    {
        var text = folderBox.Text.Trim().Trim('"');
        folderBox.Text = text;
        if (text == DataFolder) return;
        DataFolder = text;
        new Settings(text).Save(SettingsFile);
        _ = LoadGamesAsync();
    }

    void SetBusy() => folderBox.Enabled = browse.Enabled = busy == 0;

    sealed class Hold(Action release) : IDisposable
    {
        public void Dispose() => release();
    }
}
