using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

// Tray, overlay hotkey, close behaviour and window geometry (port of core/desktop.js and windowstate.js).
public sealed class Desktop : IDisposable
{
    const int WM_HOTKEY = 0x0312, HotkeyId = 0x4655;
    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr hWnd, int id, uint mods, uint vk);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    readonly Form form; readonly Db db; readonly Services svc;
    readonly NotifyIcon tray;
    readonly Dictionary<string, Icon> icons = new();
    readonly System.Windows.Forms.Timer flash = new() { Interval = 700 };
    readonly System.Windows.Forms.Timer tick = new() { Interval = 1000 };
    readonly TrayStatus status;
    string color = "blue", shown = "Tray", balloonPage = "downloads";
    bool dot, green, quitting, hotkeyOn;
    string behavior = "tray";
    public Action OpenWindow = () => { };
    public Action<string> OpenPage = _ => { };
    public Action OpenFriends = () => { };

    static Icon LoadIcon(string name)
    {
        using var s = typeof(Desktop).Assembly.GetManifestResourceStream("app/" + name);
        if (s == null) return SystemIcons.Application;
        using var bmp = new Bitmap(s);
        using var small = new Bitmap(bmp, new Size(32, 32));
        return Icon.FromHandle(small.GetHicon());
    }

    public Desktop(Form form, Db db, Services svc)
    {
        this.form = form; this.db = db; this.svc = svc;
        status = new TrayStatus(() => Environment.TickCount64, text => Native.T(db, text));
        tray = new NotifyIcon { Icon = IconNamed(shown), Text = "FUME", Visible = true };
        tray.MouseClick += (_, e) =>
        {
            if (e.Button == MouseButtons.Left)
            {
                if (form.Visible && form.WindowState != FormWindowState.Minimized) HideWindow(); else ShowWindow();
            }
            else if (e.Button == MouseButtons.Right) PopMenu();
        };
        tray.BalloonTipClicked += (_, _) => { ShowWindow(); OpenPage(balloonPage); };
        flash.Tick += (_, _) => { green = !green; Paint(); };
        tick.Tick += (_, _) => TrayTick();
        tick.Start();
        form.VisibleChanged += (_, _) => { if (form.Visible) Seen("window"); };
        SetBehavior(db.Get("close_behavior", "tray"));
        form.FormClosing += OnClosing;
        form.Activated += (_, _) => Seen("window");
        RegisterHotkey(db.Get("fume_overlay_hotkey", "").Trim());
        form.HandleCreated += (_, _) => RegisterHotkey(db.Get("fume_overlay_hotkey", "").Trim());
        RestoreBounds();
        form.Move += (_, _) => ScheduleSave();
        form.Resize += (_, _) => ScheduleSave();
    }

    // ── tray ──

    Icon IconNamed(string name) => icons.TryGetValue(name, out var icon) ? icon : icons[name] = LoadIcon(name + ".png");

    // color is blue, orange, red or flash (green and blue in turn); dot marks unread messages.
    void Paint()
    {
        var name = color switch { "flash" => green ? "Tray_OK" : "Tray", "orange" => "Tray_busy", "red" => "Tray_warning", _ => "Tray" } + (dot ? "_dot" : "");
        if (name == shown) return;
        shown = name;
        tray.Icon = IconNamed(name);
    }

    public void Seen(string what)
    {
        if (form.InvokeRequired) { form.BeginInvoke(() => Seen(what)); return; }
        status.Seen(what);
    }

    public void TrayTick()
    {
        if (form.InvokeRequired) { form.Invoke(TrayTick); return; }
        if (svc.Downloader == null || svc.Uploader == null || svc.Remote == null) return;
        try
        {
            var result = status.Tick(Snapshot());
            color = result.Color; dot = result.Dot;
            if (color != "flash") flash.Stop();
            else if (!flash.Enabled) { green = true; flash.Start(); }
            Paint();
            if (tray.Text != result.Tooltip) tray.Text = result.Tooltip;
            foreach (var notice in result.Notices)
            {
                balloonPage = notice.Page == "uploads" ? TransferPage("up") : TransferPage("down");
                tray.ShowBalloonTip(5000, "FUME", notice.Text, ToolTipIcon.None);
            }
        }
        catch (Exception e) { Log.Warn("tray: " + e.Message); }
    }

    static string TransferPage(string kind) => kind == "up" ? "admin&tab=uploads" : "downloads";

    TrayStatus.Snapshot Snapshot()
    {
        var downloads = db.All("SELECT id, appid, game_name, status, total_bytes, downloaded_bytes FROM downloads")
            .Select(r => new TrayStatus.Download(r.L("id"), r.S("game_name"), r.S("status"), r.L("total_bytes"), r.L("downloaded_bytes"), svc.Downloader!.PhaseState(r.L("id"))?.pct, r.S("appid"), svc.Downloader!.PhaseState(r.L("id"))?.name)).ToList();
        var uploads = svc.Uploader!.List().Select(u =>
        {
            var appid = $"{u.GetValueOrDefault("appid")}";
            var name = db.One("SELECT name FROM games WHERE appid = ?", appid)?.S("name");
            if (string.IsNullOrEmpty(name)) name = GameUtil.Str(svc.Remote!.Snapshot().StoreCache.OfType<JsonObject>().FirstOrDefault(g => GameUtil.Str(g["appid"]) == appid)?["name"]);
            return new TrayStatus.Upload(appid, string.IsNullOrEmpty(name) ? $"{u.GetValueOrDefault("filename")}" : name, $"{u.GetValueOrDefault("status")}",
                Convert.ToInt64(u.GetValueOrDefault("total") ?? 0L), Convert.ToInt64(u.GetValueOrDefault("sent") ?? 0L), u.ContainsKey("check"));
        }).ToList();
        var remote = svc.Remote!;
        var connection = remote.Url == "" ? "none" : remote.Identity != null ? "offline" : remote.Online ? "ok" : remote.NeedsSignIn ? "signin" : "offline";
        // Messages and invites both have a chat row; their notifications stay unread when read in the chat window.
        var unread = db.Count("SELECT COUNT(*) AS n FROM chat_messages WHERE is_read = 0 AND is_outgoing = 0");
        return new TrayStatus.Snapshot(downloads, uploads, connection, unread, Form.ActiveForm == form);
    }

    static Bitmap Bar(int pct)
    {
        var bar = new Bitmap(100, 10);
        using var g = Graphics.FromImage(bar);
        using var fill = new SolidBrush(Color.FromArgb(255, 140, 26));
        g.FillRectangle(Brushes.Gainsboro, 0, 0, 100, 10);
        g.FillRectangle(fill, 0, 0, pct, 10);
        g.DrawRectangle(Pens.Gray, 0, 0, 99, 9);
        return bar;
    }

    void AddTransfers(ContextMenuStrip menu)
    {
        var (rows, more) = status.Menu;
        if (rows.Count == 0) return;
        menu.ImageScalingSize = new Size(100, 10);
        void Open(string kind) { ShowWindow(); OpenPage(TransferPage(kind)); }
        foreach (var row in rows)
        {
            var what = string.Join(" ", new[] { row.Label == null ? null : Native.T(db, row.Label), row.Pct == null ? null : $"{row.Pct}%" }.Where(x => x != null));
            var label = $"{(row.Kind == "down" ? "↓" : "↑")} {row.Name.Replace("&", "&&")}{(what == "" ? "" : "  " + what)}";
            menu.Items.Add(label, row.Pct is { } pct ? Bar(pct) : null, (_, _) => Open(row.Kind));
        }
        if (more > 0) menu.Items.Add($"+ {more} {Native.T(db, "queued")}", null, (_, _) => Open(rows[^1].Kind));
        // A Windows menu does not repaint while open.
        menu.Items.Add(new ToolStripMenuItem($"{Native.T(db, "Progress as of")} {DateTime.Now:HH:mm}. {Native.T(db, "Open the menu again to update.")}") { Enabled = false });
        menu.Items.Add(new ToolStripSeparator());
    }

    public void ShowWindow()
    {
        if (form.InvokeRequired) { form.BeginInvoke(ShowWindow); return; }
        if (form.WindowState == FormWindowState.Minimized) form.WindowState = FormWindowState.Normal;
        form.Show(); form.Activate();
    }

    void HideWindow() { form.TopMost = false; form.Hide(); }

    void PopMenu()
    {
        var menu = new ContextMenuStrip();
        AddTransfers(menu);
        var games = db.All(@"SELECT appid, name FROM games WHERE exe_path IS NOT NULL AND exe_path != '' AND COALESCE(install_path, '') != '' AND COALESCE(hidden, 0) = 0 ORDER BY install_date DESC LIMIT 5");
        foreach (var g in games)
        {
            var appid = g.S("appid");
            menu.Items.Add(g.S("name").Replace("&", "&&"), null, async (_, _) => await LaunchFromTray(appid));
        }
        if (games.Count > 0) menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(Native.T(db, "Open FUME"), null, (_, _) => ShowWindow());
        foreach (var (page, label) in new[] { ("store", "Black Market"), ("library", "Library"), ("community", "Community"), ("friends", "Friends"), ("chat", "Chat"), ("downloads", "Downloads"), ("profile", "Profile"), ("settings", "Settings") })
        {
            if (ReadOnly.On(db) && ReadOnly.Pages.Contains(page)) continue;
            menu.Items.Add(Native.T(db, label), null, (_, _) =>
            {
                // Friends and Chat open the small window, not a page of the main one.
                if (page is "friends" or "chat" && Auth.CurrentUser(db) != null) { OpenFriends(); return; }
                ShowWindow(); OpenPage(page);
            });
        }
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(Native.T(db, "Exit FUME"), null, (_, _) => Exit());
        menu.Show(Cursor.Position);
    }

    async Task LaunchFromTray(string appid)
    {
        var user = Auth.CurrentUser(db);
        if (user == null) { ShowWindow(); return; }
        try { await svc.Launcher!.Launch(appid, -1, user); GameStarted(); }
        catch (Exception e) { MessageBox.Show(e.Message, "FUME", MessageBoxButtons.OK, MessageBoxIcon.Error); }
    }

    // game_start_action: nothing | minimize | tray | exit
    public void GameStarted()
    {
        var action = db.Get("game_start_action", "nothing");
        form.BeginInvoke(() =>
        {
            if (action == "minimize") form.WindowState = FormWindowState.Minimized;
            else if (action == "tray" || (action == "exit" && Busy)) HideWindow();
            else if (action == "exit") _ = Task.Delay(1500).ContinueWith(_ => { svc.Launcher?.Stop(false); form.BeginInvoke(Quit); });
        });
    }

    // ── closing ──

    public void SetBehavior(string v) => behavior = v == "exit" ? "exit" : "tray";

    public void Quit() { quitting = true; form.Close(); }

    bool asking;
    bool Uploading => svc.Uploader?.Active() > 0;
    bool Downloading => svc.Downloader?.Active() == true;
    bool Busy => Uploading || Downloading;

    (string message, string detail) Warning() => (Uploading, Downloading) switch
    {
        (true, true) => ("An upload and a download are still running", "Exiting stops both. The download continues when FUME starts again. Upload the same folder or archive again to continue the upload."),
        (true, false) => ("An upload is still running", "Exiting stops it. Upload the same folder or archive again to continue where it stopped."),
        _ => ("A download is still running", "Exiting stops it. The download continues when FUME starts again."),
    };

    // A quit the user asked for. Updates and Windows shutting down use Quit() or close the form themselves.
    public void Exit()
    {
        if (quitting || !Busy) { Quit(); return; }
        // The dialog pumps messages, so a second request can arrive while it is open.
        if (asking) return;
        asking = true;
        try
        {
            var (message, detail) = Warning();
            ShowWindow();
            var keep = new TaskDialogButton(Native.T(db, "Keep running"));
            var leave = new TaskDialogButton(Native.T(db, "Exit anyway"));
            var page = new TaskDialogPage
            {
                Caption = "FUME",
                Icon = TaskDialogIcon.Warning,
                Heading = Native.T(db, message),
                Text = Native.T(db, detail),
                Buttons = { keep, leave },
                DefaultButton = keep,
                AllowCancel = true,
            };
            if (TaskDialog.ShowDialog(form, page) == leave) Quit();
        }
        finally { asking = false; }
    }

    void OnClosing(object? sender, FormClosingEventArgs e)
    {
        SaveBounds();
        if (quitting || e.CloseReason is CloseReason.WindowsShutDown or CloseReason.ApplicationExitCall or CloseReason.TaskManagerClosing) return;
        if (behavior != "exit") { e.Cancel = true; HideWindow(); return; }
        if (!Busy) { quitting = true; return; }
        e.Cancel = true;
        form.BeginInvoke(Exit);
    }

    // The in-page close button.
    public void RequestClose() { if (behavior == "exit") Exit(); else HideWindow(); }

    // ── overlay hotkey ──

    static readonly Dictionary<string, uint> Named = new(StringComparer.OrdinalIgnoreCase)
    {
        ["space"] = 0x20, ["enter"] = 0x0D, ["return"] = 0x0D, ["tab"] = 0x09, ["escape"] = 0x1B, ["esc"] = 0x1B, ["backspace"] = 0x08, ["delete"] = 0x2E, ["insert"] = 0x2D,
        ["home"] = 0x24, ["end"] = 0x23, ["pageup"] = 0x21, ["pagedown"] = 0x22, ["up"] = 0x26, ["down"] = 0x28, ["left"] = 0x25, ["right"] = 0x27,
        ["plus"] = 0xBB, ["="] = 0xBB, ["-"] = 0xBD, [","] = 0xBC, ["."] = 0xBE, ["/"] = 0xBF, [";"] = 0xBA, ["`"] = 0xC0, ["["] = 0xDB, ["]"] = 0xDD, ["\\"] = 0xDC, ["'"] = 0xDE,
    };

    static bool TryParse(string accel, out uint mods, out uint vk)
    {
        mods = 0; vk = 0;
        foreach (var raw in accel.Split('+'))
        {
            var part = raw.Trim();
            if (part == "") continue;
            switch (part.ToLowerInvariant())
            {
                case "ctrl": case "control": case "commandorcontrol": case "cmdorctrl": case "command": case "cmd": mods |= 0x2; break;
                case "alt": case "option": mods |= 0x1; break;
                case "shift": mods |= 0x4; break;
                case "super": case "meta": case "win": mods |= 0x8; break;
                default:
                    if (part.Length == 1 && char.IsLetterOrDigit(part[0])) vk = char.ToUpperInvariant(part[0]);
                    else if (Regex.IsMatch(part, "^[Ff]([1-9]|1[0-9]|2[0-4])$")) vk = 0x70u + uint.Parse(part[1..]) - 1;
                    else if (Named.TryGetValue(part, out var n)) vk = n;
                    else return false;
                    break;
            }
        }
        return vk != 0;
    }

    public void RegisterHotkey(string accel)
    {
        if (!form.IsHandleCreated) return;
        if (hotkeyOn) { UnregisterHotKey(form.Handle, HotkeyId); hotkeyOn = false; }
        if (accel == "") return;
        if (!TryParse(accel, out var mods, out var vk)) { Log.Warn("Failed to register hotkey (invalid): " + accel); return; }
        if (RegisterHotKey(form.Handle, HotkeyId, mods | 0x4000, vk)) { hotkeyOn = true; Log.Info("Overlay hotkey registered: " + accel); }
        else Log.Warn("Failed to register hotkey (conflict?): " + accel);
    }

    public void RegisterHotkeyAsync(string accel) { if (form.InvokeRequired) form.BeginInvoke(() => RegisterHotkey(accel)); else RegisterHotkey(accel); }

    public bool HandleMessage(ref Message m)
    {
        if (m.Msg != WM_HOTKEY || m.WParam.ToInt32() != HotkeyId) return false;
        if (form.Visible && Form.ActiveForm == form) { form.TopMost = false; form.Hide(); }
        else { form.TopMost = true; if (form.WindowState == FormWindowState.Minimized) form.WindowState = FormWindowState.Normal; form.Show(); form.Activate(); }
        return true;
    }

    // ── window geometry ──

    bool Remember => db.Get("remember_window", "1") == "1";
    System.Threading.Timer? saveTimer;

    void RestoreBounds()
    {
        if (!Remember) return;
        try
        {
            if (JsonNode.Parse(db.Get("window_state", "")) is not JsonObject s) return;
            int I(string k) => s[k] is JsonValue v && v.TryGetValue<int>(out var i) ? i : int.MinValue;
            int x = I("x"), y = I("y"), w = I("width"), h = I("height");
            if (w < 1 || h < 1) return;
            var r = new Rectangle(x == int.MinValue ? 0 : x, y == int.MinValue ? 0 : y, w, h);
            form.StartPosition = FormStartPosition.Manual;
            var area = Screen.AllScreens.Select(sc => sc.WorkingArea).ToList();
            var visible = x != int.MinValue && area.Any(a => Math.Min(r.Right, a.Right) - Math.Max(r.Left, a.Left) >= 100 && Math.Min(r.Top + 40, a.Bottom) - Math.Max(r.Top, a.Top) >= 20);
            if (!visible) { var p = Screen.PrimaryScreen!.WorkingArea; r.Width = Math.Min(r.Width, p.Width); r.Height = Math.Min(r.Height, p.Height); r.Location = new(p.X + (p.Width - r.Width) / 2, p.Y + (p.Height - r.Height) / 2); }
            form.Bounds = r;
            if (s["maximized"] is JsonValue mv && mv.TryGetValue<bool>(out var mx) && mx) form.WindowState = FormWindowState.Maximized;
        }
        catch { }
    }

    void ScheduleSave() { saveTimer?.Dispose(); saveTimer = new System.Threading.Timer(_ => { try { form.BeginInvoke(SaveBounds); } catch { } }, null, 400, Timeout.Infinite); }

    void SaveBounds()
    {
        if (!Remember || !form.IsHandleCreated || form.WindowState == FormWindowState.Minimized) return;
        var b = form.WindowState == FormWindowState.Normal ? form.Bounds : form.RestoreBounds;
        try { db.Set("window_state", JsonSerializer.Serialize(new { x = b.X, y = b.Y, width = b.Width, height = b.Height, maximized = form.WindowState == FormWindowState.Maximized })); } catch { }
    }

    public void Dispose() { saveTimer?.Dispose(); flash.Dispose(); tick.Dispose(); if (hotkeyOn && form.IsHandleCreated) UnregisterHotKey(form.Handle, HotkeyId); tray.Visible = false; tray.Dispose(); }
}
