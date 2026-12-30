using System.Diagnostics;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Fume;

public sealed class MainForm : Form
{
    const string Origin = "https://fume.app";
    readonly WebView2 view = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(0x1b, 0x28, 0x38) };
    readonly Db db;
    readonly Services svc = new();
    readonly Router router;
    readonly Assembly asm = typeof(MainForm).Assembly;
    CoreWebView2Environment? env;
    GameSync.Backfill? backfill;
    Desktop? desktop;
    IDisposable? autoSync;
    readonly System.Windows.Forms.Timer taskbar = new() { Interval = 1000 };

    public MainForm()
    {
        Text = "FUME";
        BackColor = Color.FromArgb(0x1b, 0x28, 0x38);
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(1280, 800);
        MinimumSize = new Size(900, 600);
        using (var s = asm.GetManifestResourceStream("app/Logo.png"))
            if (s != null) { using var bmp = new Bitmap(s); Icon = Icon.FromHandle(bmp.GetHicon()); }
        Controls.Add(view);

        db = Schema.Open(Path.Combine(Paths.DataDir, "fume.db"));
        svc.Db = db;
        Log.Rotate(int.TryParse(db.Get("log_max_files", "10"), out var keep) ? Math.Clamp(keep, 1, 100) : 10);
        svc.Push = Push;
        svc.WindowAction = WindowAction;
        router = new Router(db, svc);
        Routes.Register(router);
        ConsoleSession.Register(router, svc);
        svc.Quit = () => BeginInvoke(() => desktop?.Exit());
        desktop = new Desktop(this, db, svc) { OpenPage = page => view.CoreWebView2?.Navigate(Origin + "/?page=" + page), OpenFriends = () => OpenPopup(Origin + "/?page=friends&popup=1") };
        svc.Desktop = desktop;
        svc.UnreadRefresh = desktop.RefreshUnread;
        svc.GameStarted = desktop.GameStarted;
        Api.SetEmbedded(name => { using var s = asm.GetManifestResourceStream("assets/img\\" + name); if (s == null) return null; var ms = new MemoryStream(); s.CopyTo(ms); return ms.ToArray(); });
        Load += async (_, _) =>
        {
            svc.Update = UpdateService.Create(db, Push, () => BeginInvoke(() => desktop?.Quit()), ConfirmUpdate, out var updateStartup);
            // Nothing else may run while an automatic update replaces the files.
            if (db.Get("update_mode", "ask") == "auto" && await updateStartup()) return;
            await InitWebView();
            svc.Remote = new Remote(db, Push);
            backfill = new GameSync.Backfill(svc);
            svc.Account = new ServerAccount(db, svc.Remote);
            svc.Profile = new ProfileSync(db, svc.Account);
            svc.Uploader = new Uploader(svc.Account, Push);
            svc.Scanner = new Scanner(svc.Account, Push);
            autoSync = StartAutoSync();
            svc.SaveSync = new SaveSync(db, svc.Account, Push);
            svc.Beacon = new Beacon(db, Push);
            svc.Gbe = new GbeNet(db, Push);
            svc.Remote.ChatDelete = d => { if (d != null && long.TryParse(Fume.GameUtil.Str(d["id"]), out var id)) ApiChat.DeleteOwnChatMessage(db, Push, id, Fume.GameUtil.Str(d["from_steam_id"])); };
            svc.OnGameExit = async appid =>
            {
                if (svc.SaveSync != null && svc.SaveSync.Mode() != "local") await svc.SaveSync.AfterExit(appid);
                else if (await Saves.BackupSaves(db, appid) is { } file)
                    GbeEvents.PushNotification(db, Push, "save_backup", new Dictionary<string, object?> { ["name"] = Saves.GameInfo(db, appid)?.Game?.S("name") ?? appid, ["appid"] = appid, ["file"] = file }, Util.Now());
                await svc.Profile.Sync();
            };
            svc.Launcher = new Launcher(svc) { OnRunningGame = (appid, name) => svc.Beacon?.SetRunningGame(appid, name) };
            svc.Downloader = new Downloader(svc, svc.Launcher.IsRunning, appid => Shortcuts.Create(db, appid, null));
            // Set on every tick: the taskbar button, and its bar with it, is made anew when the window comes back from the tray.
            taskbar.Tick += (_, _) => { if (Visible) Taskbar.Progress(Handle, svc.Downloader.Progress()); };
            taskbar.Start();
            _ = Task.Run(async () => { try { await svc.Downloader.ResumePending(); } catch (Exception e) { Log.Error("resume downloads: " + e.Message); } });
            try { await updateStartup(); }
            catch (Exception e) { Log.Warn("update: " + e.Message); }
        };
        FormClosed += (_, _) => { foreach (var p in popupForms.Values.ToList()) p.Close(); var wasReset = resetting; taskbar.Dispose(); svc.Console?.Stop(); backfill?.Dispose(); autoSync?.Dispose(); svc.Uploader?.Dispose(); svc.Scanner?.Dispose(); desktop?.Dispose(); svc.Beacon?.Dispose(); svc.Gbe?.Dispose(); svc.Downloader?.Dispose(); svc.Launcher?.Stop(true); svc.Remote?.Dispose(); db.Dispose(); if (wasReset) ResetFiles(); };
    }

    Task<bool> ConfirmUpdate(UpdateAvailable available)
    {
        var install = new TaskDialogButton(Native.T(db, "Install now"));
        var later = new TaskDialogButton(Native.T(db, "Later"));
        var page = new TaskDialogPage
        {
            Caption = Native.T(db, "FUME update"),
            Heading = Native.T(db, "A new version of FUME is available"),
            Text = $"{Native.T(db, "Version")} {available.Version}{(available.Prerelease ? " (" + Native.T(db, "pre-release") + ")" : "")}\n\n{(available.Notes.Length > 600 ? available.Notes[..600] : available.Notes)}",
            Buttons = { install, later },
            DefaultButton = install,
        };
        return Task.FromResult(TaskDialog.ShowDialog(this, page) == install);
    }

    async Task InitWebView()
    {
        var debugPort = Environment.GetEnvironmentVariable("FUME_DEBUG_PORT");
        // The pages are https, FUME servers are http: without this their pictures and videos are asked for over https
        // whenever the server is named by a host name.
        var args = "--autoplay-policy=no-user-gesture-required --disable-features=AutoupgradeMixedContent" + (string.IsNullOrEmpty(debugPort) ? "" : $" --remote-debugging-port={debugPort}");
        var options = new CoreWebView2EnvironmentOptions(args);
        env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Paths.DataDir, "webview2"), options);
        await view.EnsureCoreWebView2Async(env);
        var wv = view.CoreWebView2;
        wv.Settings.AreDefaultContextMenusEnabled = false;
        wv.Settings.IsStatusBarEnabled = false;
        wv.Settings.AreBrowserAcceleratorKeysEnabled = db.Get("dev_mode", "0") == "1";
        wv.Settings.IsNonClientRegionSupportEnabled = true;
        await wv.AddScriptToExecuteOnDocumentCreatedAsync(Bridge.Preload);
        wv.AddWebResourceRequestedFilter(Origin + "/*", CoreWebView2WebResourceContext.All);
        wv.WebResourceRequested += OnRequest;
        wv.WebMessageReceived += OnMessage;
        wv.NavigationStarting += (_, e) =>
        {
            if (e.Uri.StartsWith(Origin + "/") || e.Uri.StartsWith("about:")) return;
            e.Cancel = true;
            OpenExternal(e.Uri);
        };
        wv.NewWindowRequested += (_, e) =>
        {
            e.Handled = true;
            if (e.Uri.StartsWith(Origin + "/")) OpenPopup(e.Uri); else OpenExternal(e.Uri);
        };
        wv.NavigationCompleted += (_, _) => ReplaySnapshot(wv);
        wv.Navigate(Origin + "/");
    }

    static void OpenExternal(string uri)
    {
        if (!Regex.IsMatch(uri, "^https?://", RegexOptions.IgnoreCase)) return;
        try { Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true }); } catch (Exception e) { Log.Warn("openExternal: " + e.Message); }
    }

    void OpenPopup(string uri)
    {
        var query = System.Web.HttpUtility.ParseQueryString(new Uri(uri).Query);
        var page = query["page"] ?? "";
        // One window per conversation or player: asking again brings it forward.
        var id = page + "|" + (query["with"] ?? query["sid"] ?? "");
        if (popupForms.TryGetValue(id, out var open))
        {
            if (open.WindowState == FormWindowState.Minimized) open.WindowState = FormWindowState.Normal;
            open.Activate();
            return;
        }
        var friends = page == "friends";
        var f = new Form
        {
            Text = "FUME", Icon = Icon, BackColor = BackColor, MaximizeBox = !friends,
            ClientSize = friends ? new Size(300, 620) : page == "chat" ? new Size(420, 540) : new Size(460, 560),
            MinimumSize = friends ? new Size(260, 360) : new Size(280, 300),
        };
        var v = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor };
        f.Controls.Add(v);
        f.Load += async (_, _) =>
        {
            await v.EnsureCoreWebView2Async(env);
            var wv = v.CoreWebView2;
            wv.Settings.AreDefaultContextMenusEnabled = false;
            await wv.AddScriptToExecuteOnDocumentCreatedAsync(Bridge.Preload);
            wv.AddWebResourceRequestedFilter(Origin + "/*", CoreWebView2WebResourceContext.All);
            wv.WebResourceRequested += OnRequest;
            wv.WebMessageReceived += OnMessage;
            wv.NavigationStarting += (_, e) => { if (!e.Uri.StartsWith(Origin + "/")) { e.Cancel = true; OpenExternal(e.Uri); } };
            wv.NewWindowRequested += (_, e) =>
            {
                e.Handled = true;
                if (e.Uri.StartsWith(Origin + "/")) OpenPopup(e.Uri); else OpenExternal(e.Uri);
            };
            wv.WindowCloseRequested += (_, _) => f.Close();
            wv.DocumentTitleChanged += (_, _) => f.Text = wv.DocumentTitle;
            wv.NavigationCompleted += (_, _) => { ReplaySnapshot(wv); if (Form.ActiveForm == f) v.Focus(); };
            wv.Navigate(uri);
        };
        f.Activated += (_, _) => v.Focus();
        popups.Add(v);
        popupForms[id] = f;
        f.FormClosed += (_, _) => { popups.Remove(v); popupForms.Remove(id); };
        // No owner: like a messenger window it does not minimise or stay on top with the main one.
        f.Show();
    }
    readonly List<WebView2> popups = [];
    readonly Dictionary<string, Form> popupForms = [];

    // ── page requests ──

    static readonly Dictionary<string, string> Mime = new(StringComparer.OrdinalIgnoreCase)
    {
        [".css"] = "text/css; charset=utf-8", [".js"] = "application/javascript; charset=utf-8", [".png"] = "image/png",
        [".jpg"] = "image/jpeg", [".jpeg"] = "image/jpeg", [".gif"] = "image/gif", [".svg"] = "image/svg+xml", [".ico"] = "image/x-icon",
        [".woff"] = "font/woff", [".woff2"] = "font/woff2", [".ttf"] = "font/ttf", [".map"] = "application/json", [".json"] = "application/json",
    };

    string Csp => string.Join("; ", "default-src 'self' " + Origin, $"script-src 'self' {Origin} 'nonce-{Services.Nonce}'", "style-src 'self' 'unsafe-inline' " + Origin,
        "img-src 'self' data: blob: http: https:", "font-src 'self' data: " + Origin, "connect-src 'self' ws: wss: http: https:",
        "media-src 'self' blob: http: https:", "object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'");

    async void OnRequest(object? sender, CoreWebView2WebResourceRequestedEventArgs e)
    {
        var def = e.GetDeferral();
        try
        {
            var uri = new Uri(e.Request.Uri);
            Result res;
            if (uri.AbsolutePath.StartsWith("/assets/")) res = Asset(uri.AbsolutePath["/assets/".Length..]);
            else
            {
                byte[] body = [];
                if (e.Request.Content != null) { using var ms = new MemoryStream(); await e.Request.Content.CopyToAsync(ms); body = ms.ToArray(); }
                var headers = new Dictionary<string, string>();
                foreach (var h in e.Request.Headers) headers[h.Key] = h.Value;
                res = await router.Dispatch(e.Request.Method, uri, headers, body);
            }
            e.Response = MakeResponse(res);
        }
        catch (Exception ex)
        {
            Log.Error("request failed: " + ex);
            e.Response = env!.CreateWebResourceResponse(null, 500, "Error", "");
        }
        finally { def.Complete(); }
    }

    Result Asset(string rel)
    {
        string name;
        try { name = Uri.UnescapeDataString(rel); } catch { return Result.Text("Bad request", 400); }
        if (name.Contains('\\') || name.Contains("..")) return Result.Text("Forbidden", 403);
        using var s = asm.GetManifestResourceStream("assets/" + name.Replace('/', '\\')) ?? asm.GetManifestResourceStream("assets/" + name);
        if (s == null) return Result.Text("Not found", 404);
        var ms = new MemoryStream(); s.CopyTo(ms);
        return new Result { Bytes = ms.ToArray(), ContentType = Mime.GetValueOrDefault(Path.GetExtension(name), "application/octet-stream"), Headers = { ["X-Content-Type-Options"] = "nosniff" } };
    }

    CoreWebView2WebResourceResponse MakeResponse(Result r)
    {
        byte[] bytes; string ct = r.ContentType;
        if (r.Json != null) { bytes = JsonSerializer.SerializeToUtf8Bytes(r.Json); if (ct == "") ct = "application/json; charset=utf-8"; }
        else if (r.Html != null) { bytes = Encoding.UTF8.GetBytes(r.Html); if (ct == "") ct = "text/html; charset=utf-8"; }
        else { bytes = r.Bytes ?? []; }
        var sb = new StringBuilder();
        if (ct != "") sb.Append("Content-Type: ").Append(ct).Append("\r\n");
        if (!r.Headers.ContainsKey("Cache-Control") && !r.Headers.ContainsKey("X-Content-Type-Options")) sb.Append("Cache-Control: no-store\r\n");
        sb.Append("Content-Security-Policy: ").Append(Csp).Append("\r\n");
        foreach (var (k, v) in r.Headers)
            sb.Append(k).Append(": ").Append(k == "Location" ? new Uri(new Uri(Origin + "/"), v).AbsoluteUri : v).Append("\r\n");
        var reason = r.Status switch { 200 => "OK", 302 => "Found", 404 => "Not Found", 500 => "Error", _ => "OK" };
        var body = r.Status is 204 or 304 ? null : new MemoryStream(bytes);
        return env!.CreateWebResourceResponse(body, r.Status, reason, sb.ToString());
    }

    // ── messages from the page ──

    void OnMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (!(e.Source?.StartsWith(Origin + "/") ?? false)) return;
        JsonElement m;
        try { m = JsonDocument.Parse(e.WebMessageAsJson).RootElement.Clone(); } catch { return; }
        var type = (J.AsString(J.Get(m, "type")) ?? "");
        switch (type)
        {
            case "window_minimize": WindowState = FormWindowState.Minimized; break;
            case "window_maximize": WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized; break;
            case "window_close": desktop?.RequestClose(); break;
            case "set_server_url": if (J.AsString(J.Get(m, "url")) is { Length: > 0 } u) svc.Remote?.SetUrl(u); break;
            case "set_overlay_hotkey": desktop?.RegisterHotkey((J.AsString(J.Get(m, "hotkey")) ?? "").Trim()); break;
            case "set_close_behavior": desktop?.SetBehavior(J.AsString(J.Get(m, "behavior")) ?? ""); break;
            case "refresh_store": _ = svc.Remote?.RefreshStore(); break;
            case "refresh_news": _ = svc.Remote?.RefreshNews(); break;
            case "scan_cancel": svc.Scanner?.Cancel(); break;
            case "download_attachment": _ = SaveAttachment(J.AsString(J.Get(m, "url")) ?? "", (J.AsString(J.Get(m, "filename")) ?? "")); break;
            case "show_profile":
                var sid = J.AsString(J.Get(m, "steam_id")) ?? "";
                if (sid != "" && !Regex.IsMatch(sid, "^[0-9]{1,20}$")) break;
                desktop?.ShowWindow();
                view.CoreWebView2?.Navigate(Origin + "/?page=" + (sid == "" ? "friends" : "player&sid=" + sid));
                break;
            case "gbe_send_chat":
                if ((J.AsString(J.Get(m, "to_steam_id")) ?? "") is { Length: > 0 } cto && (J.AsString(J.Get(m, "message")) ?? "") is { Length: > 0 } cmsg && (J.AsString(J.Get(m, "to_ip")) ?? "") is { Length: > 0 } cip) svc.Gbe?.SendChat(cto, cmsg, cip);
                break;
            case "gbe_send_invite":
                if ((J.AsString(J.Get(m, "to_steam_id")) ?? "") is { Length: > 0 } ito && (J.AsString(J.Get(m, "lobby_id")) ?? "") is { Length: > 0 } ilob && (J.AsString(J.Get(m, "to_ip")) ?? "") is { Length: > 0 } iip) svc.Gbe?.SendInvite(ito, ilob, iip);
                break;
            case "upload": case "scan": _ = SourceAction(sender, m, type, e); break;
            case "list_folder": ListFolder(sender, m); break;
            case "clear_cache": _ = ClearCache(sender, m); break;
            case "reset_client": _ = ResetClient(sender, m); break;
            case "pick_folder": _ = PickFolder(sender, m); break;
            case "add_location": _ = AddLocation(sender, m); break;
            case "export_saves": _ = SavesDialog(sender, m, true); break;
            case "import_saves": _ = SavesDialog(sender, m, false); break;
            default: Reply(sender, m, new { ok = false, error = "Not available yet" }); break;
        }
    }

    readonly Dictionary<string, string> folders = [];

    async Task SourceAction(object? sender, JsonElement m, string type, CoreWebView2WebMessageReceivedEventArgs e)
    {
        object r;
        try
        {
            string? source = null;
            var token = J.AsString(J.Get(m, "token")) ?? "";
            if (token != "") folders.TryGetValue(token, out source);
            else if (e.AdditionalObjects is { Count: > 0 } && e.AdditionalObjects[0] is CoreWebView2File f) source = f.Path;
            var ignore = IgnoreRules.Clean(J.Get(m, "ignore"));
            if (string.IsNullOrEmpty(source)) r = new { ok = false, error = token != "" ? "Pick the folder again" : "Pick a folder or a file first" };
            else if (ignore == null) r = new { ok = false, error = "Bad ignore list" };
            else if (type == "upload")
            {
                var appid = J.AsString(J.Get(m, "appid")) ?? "";
                var mode = J.AsString(J.Get(m, "mode")) ?? "";
                var publish = J.Get(m, "publish") is { ValueKind: JsonValueKind.True };
                var (ok, error) = svc.Uploader != null ? await svc.Uploader.Start(appid, source, mode == "" ? "resume" : mode, publish, ignore) : (false, "Not available");
                r = ok ? new { ok = true } : new { ok = false, error };
            }
            else r = svc.Scanner != null ? await svc.Scanner.Start(source, ignore) : new Dictionary<string, object?> { ["ok"] = false, ["error"] = "Not available" };
        }
        catch (Exception ex) { Log.Error(type + ": " + ex); r = new { ok = false, error = ex.Message }; }
        Reply(sender, m, r);
    }

    // One level of a picked folder, for ticking what to leave out of an upload.
    void ListFolder(object? sender, JsonElement m)
    {
        folders.TryGetValue(J.AsString(J.Get(m, "token")) ?? "", out var root);
        var dir = J.AsString(J.Get(m, "dir")) ?? "";
        object r;
        if (root == null) r = new { ok = false, error = "Pick the folder again" };
        else if (dir != "" && Fs.UnsafeRelative(dir) != null) r = new { ok = false, error = "Not allowed" };
        else
        {
            try
            {
                var entries = new DirectoryInfo(Path.Combine(root, dir)).GetFileSystemInfos()
                    // A link is listed but not opened.
                    .Select(x => new { name = x.Name, dir = x is DirectoryInfo && (x.Attributes & FileAttributes.ReparsePoint) == 0 })
                    .OrderByDescending(x => x.dir).ThenBy(x => x.name, StringComparer.OrdinalIgnoreCase).Take(2000).ToList();
                r = new { ok = true, entries };
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { r = new { ok = false, error = "The folder or file cannot be read" }; }
        }
        Reply(sender, m, r);
    }

    async Task SaveAttachment(string url, string filename)
    {
        if (url == "" || filename == "") return;
        try
        {
            var safe = Path.GetFileName(filename.Replace('\\', '/'));
            using var d = new SaveFileDialog { Title = Native.T(db, "Save Attachment"), FileName = safe };
            if (d.ShowDialog(this) != DialogResult.OK) return;
            byte[]? data;
            if (Regex.IsMatch(url, "^https?://", RegexOptions.IgnoreCase)) data = svc.Remote == null ? null : await svc.Remote.GetBuffer(url, 30_000, 60L * 1024 * 1024);
            else if (url.StartsWith('/'))
            {
                var res = await router.Dispatch("GET", new Uri(Origin + url), new(), []);
                if (res.Status is 301 or 302 or 303 or 307 or 308 && res.Headers.GetValueOrDefault("Location") is { } loc && Regex.IsMatch(loc, "^https?://", RegexOptions.IgnoreCase))
                    data = svc.Remote == null ? null : await svc.Remote.GetBuffer(loc, 30_000, 60L * 1024 * 1024);
                else data = res.Status == 200 ? res.Bytes : null;
            }
            else throw new Exception("Unsupported attachment URL");
            if (data == null) throw new Exception("download failed: " + url);
            await File.WriteAllBytesAsync(d.FileName, data);
            Log.Info("Attachment saved: " + d.FileName);
        }
        catch (Exception ex) { Log.Error("Attachment download failed: " + ex.Message); }
    }

    Task ClearCache(object? sender, JsonElement m)
    {
        Reply(sender, m, new { ok = true });
        _ = Task.Run(() => view.Invoke(async () =>
        {
            try { await view.CoreWebView2.Profile.ClearBrowsingDataAsync(CoreWebView2BrowsingDataKinds.DiskCache | CoreWebView2BrowsingDataKinds.IndexedDb | CoreWebView2BrowsingDataKinds.CacheStorage | CoreWebView2BrowsingDataKinds.ServiceWorkers | CoreWebView2BrowsingDataKinds.GeneralAutofill); }
            catch (Exception ex) { Log.Warn("clear cache: " + ex.Message); }
        }));
        return Task.CompletedTask;
    }

    Task ResetClient(object? sender, JsonElement m)
    {
        var yes = MessageBox.Show(this, Native.T(db, "Sign-in, settings, library and cached data are erased and FUME restarts. Installed game files stay on disk."), Native.T(db, "Reset the whole client?"), MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) == DialogResult.Yes;
        if (!yes) { Reply(sender, m, new { ok = false }); return Task.CompletedTask; }
        resetting = true;
        desktop?.Quit();
        return Task.CompletedTask;
    }
    bool resetting;

    static void ResetFiles()
    {
        foreach (var suffix in new[] { "", "-wal", "-shm" }) { try { File.Delete(Path.Combine(Paths.DataDir, "fume.db" + suffix)); } catch { } }
        try { Directory.Delete(Path.Combine(Paths.DataDir, "webview2"), true); } catch { }
        try { Process.Start(new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = true }); } catch { }
    }

    IDisposable StartAutoSync()
    {
        var done = false; var running = false;
        async Task Run()
        {
            if (done || running || db.Get("auto_sync", "1") != "1") return;
            running = true;
            try
            {
                var sync = await router.Dispatch("GET", new Uri(Origin + "/api/sync_games.php"), new(), []);
                if (sync.Status >= 300) return;
                done = true;
                await router.Dispatch("GET", new Uri(Origin + "/api/cache_metadata.php"), new(), []);
            }
            catch (Exception e) { Log.Warn("auto sync failed: " + e.Message); }
            finally { running = false; }
        }
        var off = svc.Remote!.OnOnline(() => { _ = Run(); });
        if (svc.Remote.Snapshot().LastOnline) _ = Run();
        return off;
    }

    string? PickDir(string title)
    {
        using var d = new FolderBrowserDialog { Description = Native.T(db, title), UseDescriptionForTitle = true };
        return d.ShowDialog(this) == DialogResult.OK ? d.SelectedPath : null;
    }

    Task PickFolder(object? sender, JsonElement m)
    {
        var dir = PickDir("Pick a folder");
        if (dir == null) { Reply(sender, m, new { ok = false, error = "Cancelled" }); return Task.CompletedTask; }
        var token = Guid.NewGuid().ToString();
        folders[token] = dir;
        Reply(sender, m, new { ok = true, token, name = Path.GetFileName(dir) is { Length: > 0 } n ? n : dir });
        return Task.CompletedTask;
    }

    Task AddLocation(object? sender, JsonElement m)
    {
        var dir = PickDir("Pick a folder to install games into");
        if (dir == null) { Reply(sender, m, new { ok = false, error = "Cancelled" }); return Task.CompletedTask; }
        try { Reply(sender, m, new { ok = true, path = Locs.Add(db, dir) }); }
        catch (Exception e) { Reply(sender, m, new { ok = false, error = e.Message }); }
        return Task.CompletedTask;
    }

    async Task SavesDialog(object? sender, JsonElement m, bool export)
    {
        var appid = J.AsString(J.Get(m, "appid")) ?? "";
        object r;
        try
        {
            if (db.Get("session_user_id", "") == "") throw new Exception("Not allowed");
            if (!db.Any("SELECT 1 FROM games WHERE appid = ?", appid)) throw new Exception("Game not installed");
            string? Busy() => export ? (svc.Launcher?.IsRunning(appid) == true ? "Game is running" : null) : Saves.BusyReason(db, appid, svc.Launcher == null ? null : svc.Launcher.IsRunning);
            if (Busy() is { } b) throw new Exception(b);
            string? file;
            if (export)
            {
                using var d = new SaveFileDialog { Title = Native.T(db, "Export saves"), FileName = Saves.ExportName(db, appid), Filter = "Zip|*.zip" };
                file = d.ShowDialog(this) == DialogResult.OK ? d.FileName : null;
            }
            else
            {
                using var d = new OpenFileDialog { Title = Native.T(db, "Import saves"), Filter = "Zip|*.zip" };
                file = d.ShowDialog(this) == DialogResult.OK ? d.FileName : null;
            }
            if (file == null) throw new Exception("Cancelled");
            if (Busy() is { } b2) throw new Exception(b2);
            if (export) { var res = await Saves.ExportSaves(db, appid, file); r = new { ok = true, files = res }; }
            else { var res = await Saves.ImportSaves(db, appid, file); r = new { ok = true, files = res }; }
        }
        catch (Exception e) { r = new { ok = false, error = e.Message }; }
        Reply(sender, m, r);
    }

    void Reply(object? sender, JsonElement m, object data)
    {
        if (J.Get(m, "id") is not { } id || sender is not CoreWebView2 wv) return;
        wv.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "__reply", id = id.GetInt64(), data }));
    }

    void Push(string type, object? data)
    {
        if (type == "notification") desktop?.RefreshUnread();
        void Send()
        {
            var json = JsonSerializer.Serialize(new { type, data });
            if (view.CoreWebView2 != null) view.CoreWebView2.PostWebMessageAsJson(json);
            foreach (var p in popups) p.CoreWebView2?.PostWebMessageAsJson(json);
        }
        if (InvokeRequired) BeginInvoke(Send); else Send();
    }

    void WindowAction(string a) { }

    // Every navigation is a full page load, so the current server state is replayed to it.
    void ReplaySnapshot(CoreWebView2 wv)
    {
        var remote = svc.Remote;
        if (remote == null || !wv.Source.StartsWith(Origin + "/")) return;
        void Send(string type, object? data) => wv.PostWebMessageAsJson(JsonSerializer.Serialize(new { type, data }));
        var snap = remote.Snapshot();
        Send("remote_url", snap.RemoteUrl);
        Send("store", snap.StoreCache);
        Send("news", snap.NewsCache);
        Send("status", new { online = snap.LastOnline });
        if (svc.Launcher?.Running() is { } game) Send("running_game", new { appid = game.appid, name = game.name });
        if (remote.Identity is { } mm) Send("server_identity", new { mismatch = true, url = mm.Url, pinned = mm.Pinned, seen = mm.Seen });
        if (remote.Url != "")
        {
            if (snap.StoreCache.Count == 0) _ = remote.RefreshStore(force: true);
            if (snap.NewsCache.Count == 0) _ = remote.RefreshNews(force: true);
        }
    }

    // ── frameless window: the page draws the title bar ──

    const int WM_NCCALCSIZE = 0x0083;
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct NCCALCSIZE_PARAMS { public RECT r0, r1, r2; public IntPtr pos; }
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);

    protected override void WndProc(ref Message m)
    {
        if (desktop != null && desktop.HandleMessage(ref m)) return;
        if (m.Msg == WM_NCCALCSIZE && m.WParam != IntPtr.Zero)
        {
            var p = Marshal.PtrToStructure<NCCALCSIZE_PARAMS>(m.LParam);
            var top = p.r0.Top;
            base.WndProc(ref m);
            p = Marshal.PtrToStructure<NCCALCSIZE_PARAMS>(m.LParam);
            p.r0.Top = top + (WindowState == FormWindowState.Maximized ? GetSystemMetrics(33) + GetSystemMetrics(92) : 0);
            Marshal.StructureToPtr(p, m.LParam, false);
            m.Result = IntPtr.Zero;
            return;
        }
        base.WndProc(ref m);
    }
}
