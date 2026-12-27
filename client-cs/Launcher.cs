using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

public sealed class LaunchException(int status, string message) : Exception(message) { public int Status = status; }

// The Goldberg emulator files FUME writes next to a game: settings, dll, avatar. Shipped inside the exe.
public static class GbeFiles
{
    static string? dir;
    static readonly object gate = new();

    public static string Dir()
    {
        lock (gate)
        {
            if (dir != null) return dir;
            var asm = typeof(GbeFiles).Assembly;
            var names = asm.GetManifestResourceNames().Where(n => n.StartsWith("gbe/")).OrderBy(n => n, StringComparer.Ordinal).ToList();
            var root = Path.Combine(Paths.DataDir, "tools", "gbe");
            var stampFile = Path.Combine(root, ".stamp");
            long total = 0; foreach (var n in names) { using var s = asm.GetManifestResourceStream(n)!; total += s.Length; }
            var stamp = $"{names.Count}:{total}";
            if (File.Exists(stampFile) && File.ReadAllText(stampFile) == stamp) return dir = root;
            foreach (var n in names)
            {
                var rel = n["gbe/".Length..].Replace('/', Path.DirectorySeparatorChar);
                var dest = Path.Combine(root, rel);
                Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
                using var s = asm.GetManifestResourceStream(n)!; using var f = File.Create(dest);
                s.CopyTo(f);
            }
            Directory.CreateDirectory(root);
            File.WriteAllText(stampFile, stamp);
            return dir = root;
        }
    }
}

public static class Gbe
{
    static string TrimSlashes(string s) => Regex.Replace(s, @"^[\\/]+|[\\/]+$", "");
    static string OneLine(string v) => Regex.Replace(v, "[\r\n]+", " ");

    public static string DetectPe(string exe)
    {
        try
        {
            using var f = File.OpenRead(exe); var b = new byte[6];
            f.Seek(0x3c, SeekOrigin.Begin); if (f.Read(b, 0, 4) < 4) return "unknown";
            var pe = BitConverter.ToUInt32(b, 0);
            f.Seek(pe, SeekOrigin.Begin); if (f.Read(b, 0, 6) < 6) return "unknown";
            if (Encoding.Latin1.GetString(b, 0, 4) != "PE\0\0") return "unknown";
            var machine = BitConverter.ToUInt16(b, 4);
            return machine == 0x8664 ? "x64" : machine == 0x014c ? "x86" : "unknown";
        }
        catch { return "unknown"; }
    }

    public static void CopyDir(string src, string dst)
    {
        Directory.CreateDirectory(dst);
        foreach (var item in Directory.GetFileSystemEntries(src))
        {
            var d = Path.Combine(dst, Path.GetFileName(item));
            if (Directory.Exists(item)) CopyDir(item, d);
            else { try { File.Copy(item, d, true); } catch { } }
        }
    }

    static bool IsLegacy(string dll)
    {
        try { var b = File.ReadAllBytes(dll); var s = Encoding.Latin1.GetString(b); return s.Contains("force_account_name.txt") && !s.Contains("configs.user.ini"); } catch { return false; }
    }

    static bool KeepLegacy(string dir)
    {
        var found = false;
        foreach (var name in new[] { "steam_api.dll", "steam_api64.dll" })
        {
            var dll = Path.Combine(dir, name);
            if (IsLegacy(dll + ".original")) { try { File.Copy(dll + ".original", dll, true); found = true; } catch { Log.Warn("Failed to restore " + dll); } }
            else if (IsLegacy(dll)) found = true;
        }
        return found;
    }

    static bool ConvertAvatar(string src, string dst)
    {
        try
        {
            using var img = Image.FromFile(src);
            using var bmp = new Bitmap(184, 184);
            using (var g = Graphics.FromImage(bmp)) { g.InterpolationMode = InterpolationMode.HighQualityBicubic; g.DrawImage(img, 0, 0, 184, 184); }
            var enc = ImageCodecInfo.GetImageEncoders().First(e => e.MimeType == "image/jpeg");
            using var p = new EncoderParameters(1); p.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 90L);
            bmp.Save(dst, enc, p);
            return true;
        }
        catch { return false; }
    }

    // write_gbe_settings(). game: games row with exe_path set to the resolved exe; user: users row.
    public static string WriteSettings(Db db, Row game, Row user, bool showConsole, Action<string, bool>? onTarget)
    {
        var dataDir = Paths.DataDir; var gbeDir = GbeFiles.Dir();
        var appid = game.SN("appid") ?? "0";
        var baseDir = Path.Combine(dataDir, "games", GameUtil.SafeFilename(appid), "steam_settings");
        try { Directory.CreateDirectory(baseDir); } catch { throw new IOException("Failed to create steam_settings dir: " + baseDir); }

        var gbeName = (user.SN("gbe_name") ?? "");
        var persona = gbeName != "" ? gbeName : (user.SN("persona_name") is { Length: > 0 } pn ? pn : user.SN("username") ?? "Player");
        var steamId = user.SN("steam_id") ?? "0";
        var mine = GameOverrides.For(db, appid);
        string Get(string k, string def) => mine.GetValueOrDefault(k) ?? db.Get(k, def);
        bool Gb(string k, string def = "0") => Get(k, def) == "1";
        var disableOverlay = Gb("gbe_disable_overlay");
        long gbePort = long.TryParse(Get("gbe_listen_port", "47584"), out var p) && p != 0 ? p : 47584;
        var language = Get("language", "english");
        var offline = Gb("gbe_offline");
        var hd = Get("gbe_overlay_hook_delay", "3");
        var hookDelay = Math.Max(0, long.TryParse(hd, out var h) ? h : 3);

        File.WriteAllText(Path.Combine(baseDir, "configs.user.ini"),
            $"[user::general]\naccount_name={OneLine(persona)}\n" + (Regex.IsMatch(steamId, @"^[1-9]\d{0,19}$") ? $"account_steamid={steamId}\n" : "") + $"language={OneLine(language)}\n", new UTF8Encoding(false));
        File.WriteAllText(Path.Combine(baseDir, "account_name.txt"), persona, new UTF8Encoding(false));
        File.WriteAllText(Path.Combine(baseDir, "user_steam_id.txt"), steamId);
        File.WriteAllText(Path.Combine(baseDir, "steam_appid.txt"), Regex.IsMatch(appid, @"^\d+$") ? appid : (Regex.Match(appid, @"(\d+)$") is { Success: true } am ? am.Groups[1].Value : appid));
        File.WriteAllText(Path.Combine(baseDir, "language.txt"), language);

        var ips = Regex.Split(user.SN("vpn_ips") ?? "", @"[ \t\n\v\f\r,;]+").Select(s => s.Trim()).Where(s => s != "").ToList();
        try { ips = ips.Concat(db.All("SELECT DISTINCT ip_address FROM lan_players WHERE last_seen > ? AND ip_address != ''", Util.Now() - 300).Select(r => r.S("ip_address"))).Distinct().ToList(); } catch { }
        File.WriteAllText(Path.Combine(baseDir, "custom_broadcasts.txt"), string.Join("\n", ips.Where(s => s != "" && s != "0")));

        string B(bool v) => v ? "1" : "0";
        File.WriteAllText(Path.Combine(baseDir, "configs.main.ini"),
            "[main::general]\n" +
            $"enable_account_avatar={B(Gb("gbe_enable_account_avatar", "1"))}\nnew_app_ticket={B(Gb("gbe_new_app_ticket", "1"))}\ngc_token={B(Gb("gbe_gc_token", "1"))}\n" +
            $"enable_voice_chat={B(Gb("gbe_enable_voice_chat"))}\nshow_console={B(showConsole)}\ncrash_printer_location=crashes.txt\n\n" +
            $"[main::connectivity]\nlisten_port={gbePort}\ndisable_lan_only={B(Gb("gbe_disable_lan_only"))}\noffline={B(offline)}\n" +
            $"disable_networking={B(Gb("gbe_disable_networking"))}\ndisable_lobby_creation={B(Gb("gbe_disable_lobby_creation"))}\n\n" +
            $"[main::stats]\nrecord_playtime={B(Gb("gbe_record_playtime", "1"))}\n");

        var tmpl = Path.Combine(gbeDir, "steam_settings_template");
        var overlayTmpl = Path.Combine(tmpl, "configs.overlay.ini");
        if (File.Exists(overlayTmpl))
        {
            var ini = File.ReadAllText(overlayTmpl, Encoding.Latin1);
            ini = Regex.Replace(ini, @"^enable_experimental_overlay=\d", "enable_experimental_overlay=" + (disableOverlay ? "0" : "1"), RegexOptions.Multiline);
            ini = Regex.Replace(ini, @"^hook_delay_sec=\d+", "hook_delay_sec=" + hookDelay, RegexOptions.Multiline);
            ini = Regex.Replace(ini, @"^disable_achievement_notification=\d", "disable_achievement_notification=" + (Gb("gbe_overlay_achievement_notif", "1") ? "0" : "1"), RegexOptions.Multiline);
            ini = Regex.Replace(ini, @"^disable_friend_notification=\d", "disable_friend_notification=" + (Gb("gbe_overlay_friend_notif", "1") ? "0" : "1"), RegexOptions.Multiline);
            File.WriteAllText(Path.Combine(baseDir, "configs.overlay.ini"), ini, Encoding.Latin1);
        }
        foreach (var sub in new[] { "fonts", "sounds", "controller" })
        {
            var src = Path.Combine(tmpl, sub); var dst = Path.Combine(baseDir, sub);
            if (Directory.Exists(src) && !Directory.Exists(dst)) CopyDir(src, dst);
        }
        var avatarDst = Path.Combine(baseDir, "account_avatar.jpg");
        var avatarSrc = user.SN("avatar_path") ?? "";
        if (avatarSrc != "" && File.Exists(avatarSrc)) { if (!ConvertAvatar(avatarSrc, avatarDst)) try { File.Copy(avatarSrc, avatarDst, true); } catch { } }
        else { var def = Path.Combine(tmpl, "account_avatar.jpg"); if (File.Exists(def)) try { File.Copy(def, avatarDst, true); } catch { } }

        var installPath = (game.SN("install_path") ?? "").TrimEnd('\\', '/');
        var gbeRel = TrimSlashes(game.SN("gbe_settings_path") ?? "");
        var exePath = game.SN("exe_path") ?? "";
        var target = "";
        if (gbeRel != "" && installPath != "")
        {
            target = installPath + "\\" + gbeRel;
            if (!Fs.SameOrInside(Fs.Canonical(target), Fs.Canonical(installPath))) { Log.Warn($"GBE settings path escapes the install dir, skipping DLL copy for appid={appid}: {gbeRel}"); target = ""; }
        }
        else if (exePath != "" && File.Exists(exePath)) target = Path.GetDirectoryName(exePath)!;

        var archExe = exePath;
        if (gbeRel != "" && installPath != "" && target != "")
        {
            try { var c = Directory.GetFiles(target, "*.exe").OrderBy(x => x, StringComparer.Ordinal).FirstOrDefault(); if (c != null) archExe = c; } catch { }
        }
        if (target != "" && Directory.Exists(target))
        {
            var arch = archExe != "" && File.Exists(archExe) ? DetectPe(archExe) : "x64";
            var src = arch == "x86" ? Path.Combine(gbeDir, "win32", "steam_api.dll") : Path.Combine(gbeDir, "win64", "steam_api64.dll");
            var dstName = arch == "x86" ? "steam_api.dll" : "steam_api64.dll";
            var legacy = KeepLegacy(target);
            if (legacy) Log.Info($"Old Goldberg in {target}, keeping the game's own dll");
            else if (File.Exists(src))
            {
                var dst = Path.Combine(target, dstName);
                if (File.Exists(dst) && !File.Exists(dst + ".original")) try { File.Copy(dst, dst + ".original"); } catch { }
                try { File.Copy(src, dst, true); Log.Info($"Copied GBE {dstName} to {target}"); } catch { Log.Warn("Failed to copy GBE dll to " + dst); }
            }
            else Log.Warn("GBE source dll missing: " + src);
            CopyDir(baseDir, Path.Combine(target, "steam_settings"));
            var own = Path.Combine(target, "steam_settings", "settings");
            if (legacy && Directory.Exists(own))
            {
                File.WriteAllText(Path.Combine(own, "language.txt"), language);
                File.WriteAllText(Path.Combine(own, "listen_port.txt"), gbePort.ToString());
            }
            onTarget?.Invoke(target, legacy);
        }
        else Log.Warn("GBE target dir not found or empty — skipping DLL copy for appid=" + appid);
        return baseDir;
    }
}

// Spawns games and follows them: a stub launcher that exits quickly is followed to the processes it started.
public sealed class Launcher : IDisposable
{
    const int QuickExitMs = 3000, PollMs = 2000, HeartbeatMs = 60000;
    const string SessionsKey = "running_sessions";

    sealed class Session
    {
        public string Appid = "", Name = ""; public int Pid; public long StartedAt; public Watcher? Watcher;
    }

    readonly Services svc; readonly Db db;
    readonly Dictionary<string, Session> sessions = [];
    readonly object gate = new();
    readonly System.Threading.Timer heartbeat;
    bool stopped;
    public Action<string, string>? OnRunningGame;

    public Launcher(Services svc)
    {
        this.svc = svc; db = svc.Db;
        Reconcile();
        heartbeat = new System.Threading.Timer(_ => { lock (gate) if (sessions.Count > 0) Persist(); }, null, HeartbeatMs, HeartbeatMs);
    }

    static long NowMs => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    public bool IsRunning(string appid) { lock (gate) return sessions.ContainsKey(appid); }
    public (string appid, string name, int pid)? Running()
    {
        lock (gate) { var l = sessions.Values.LastOrDefault(); return l == null ? null : (l.Appid, l.Name, l.Pid); }
    }

    // Saved files over what FUME generated, then the player's identity over both.
    Dictionary<string, string>? ApplySavedFilesAndIdentity(string appid, string installPath, JsonObject? manifest, Row user, string gbeTarget, bool legacy)
    {
        var m = manifest ?? [];
        var (gbeName, epicName) = Identity.PlayerNames(user);
        var steamId = user.SN("steam_id") ?? "";
        string? FindNemir() => Identity.NemirFile(installPath, m["nemir_settings_path"] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null);
        T? Step<T>(string what, Func<T> fn) { try { return fn(); } catch (Exception e) { Log.Warn($"launch: {what} failed for appid={appid}: {e.Message}"); return default; } }
        var before = FindNemir();
        if (before != null) Step("adopting Epic IDs", () => Identity.EnsureGameIdentity(db, appid, before));
        var vars = Step("placeholders", () => Placeholders.Values(gbeName, steamId, Identity.OwnIds(user, Identity.EnsureGameIdentity(db, appid))));
        var (_, skipped) = Overrides.Apply(installPath, m["file_overrides"], gbeTarget != "" ? Path.Combine(gbeTarget, "steam_settings") : null, vars);
        foreach (var (p, why) in skipped) Log.Warn($"launch: saved file skipped for appid={appid}: {p} ({why})");
        Step("SmartSteamEmu identity", () => { var ini = Identity.FindSseIni(installPath); if (ini != null) Identity.ApplySseIdentity(ini, gbeName, steamId, appid); return 0; });
        if (gbeTarget != "") Step("GBE identity", () => { Identity.ApplyGbeIdentity(gbeTarget, gbeName, steamId, legacy); return 0; });
        var file = FindNemir();
        if (file == null)
        {
            if (GameUtil.Str(m["nemir_settings_path"]) != "") Log.Warn($"launch: no Nemir file under \"{GameUtil.Str(m["nemir_settings_path"])}\" for appid={appid}, Epic identity not applied");
            return vars;
        }
        Step("Nemir identity", () =>
        {
            var ids = Identity.OwnIds(user, Identity.EnsureGameIdentity(db, appid));
            if (!Identity.ApplyNemirIdentity(file, epicName, ids.S("epic_id"), ids.S("epic_product_id"))) Log.Warn($"launch: {file} is not valid JSON, Epic identity not applied");
            return 0;
        });
        return vars;
    }

    // Appids whose folder is being deleted. The delete runs beside everything else, so nothing may write into
    // the folder or start from it meanwhile. Used from the UI thread only.
    public static readonly HashSet<string> Deleting = [];

    public async Task<(int pid, bool primary, string name)> Launch(string appid, int commandIndex, Row? user)
    {
        if (Deleting.Contains(appid)) throw new LaunchException(409, "The game is being uninstalled");
        appid = appid.Trim();
        var u = user ?? Auth.CurrentUser(db) ?? throw new LaunchException(401, "Not authenticated");
        var game = db.One("SELECT * FROM games WHERE appid = ? LIMIT 1", appid) ?? throw new LaunchException(404, "Game not installed");
        if (game.L("incomplete") != 0) throw new LaunchException(409, "This game is still updating");

        var manifest = GameUtil.CachedManifest(game);
        if (manifest != null && manifest.ContainsKey("gbe_settings_path"))
        {
            var rel = GameUtil.Str(manifest["gbe_settings_path"]);
            if (rel != (game.SN("gbe_settings_path") ?? "")) { db.Run("UPDATE games SET gbe_settings_path = ? WHERE appid = ?", rel, appid); game["gbe_settings_path"] = rel; }
        }
        var pg = db.One("SELECT extra_args, launch_preset FROM game_gbe_settings WHERE appid = ?", appid);
        var extra = (pg?.SN("extra_args") ?? "").Trim();
        var (exe, args, primary, installPath) = GameUtil.ResolveCommand(game, manifest, commandIndex, extra, pg?.SN("launch_preset") ?? "");

        bool Inside() => installPath != "" && Directory.Exists(installPath) && Fs.SameOrInside(Fs.Canonical(exe), Fs.Canonical(installPath));
        if (exe == "" || !File.Exists(exe) || !Inside()) { Log.Error("launch: exe not found or outside install dir: " + exe); throw new LaunchException(404, "Game executable not found"); }

        game["exe_path"] = exe;
        string gbeTarget = ""; bool legacy = false;
        // Every emulator is told the same player.
        var mine = GameOverrides.For(db, appid);
        var player = GameOverrides.WithPersona(u, mine);
        var console = (mine.GetValueOrDefault("gbe_show_console") ?? db.Get("gbe_show_console", "0")) == "1";
        try { Gbe.WriteSettings(db, game, player, console, (d, l) => { gbeTarget = d; legacy = l; }); }
        catch (Exception e) { Log.Error("api/launch: " + e.Message); throw; }
        var vars = ApplySavedFilesAndIdentity(appid, installPath, manifest, player, gbeTarget, legacy);
        // Over the admin's saved files, which were written after FUME's own settings.
        if (gbeTarget != "" && !legacy)
            foreach (var (name, ini) in GameOverrides.Inis(mine))
                try
                {
                    var file = Path.Combine(gbeTarget, "steam_settings", name);
                    var current = File.Exists(file) ? File.ReadAllText(file, Encoding.Latin1) : "";
                    var next = Overrides.MergeIni(current, ini);
                    if (next != current) Fs.WriteContained(installPath, Path.GetRelativePath(installPath, file), Encoding.Latin1.GetBytes(next));
                }
                catch (Exception e) { Log.Warn($"launch: per-game {name} failed for appid={appid}: {e.Message}"); }
        var launchArgs = vars != null ? Placeholders.Expand(args, vars.ToDictionary(k => k.Key, k => k.Value.Replace("\"", ""))) : args;

        int pid; Process? child;
        try { (pid, child) = StartGame(exe, launchArgs); }
        catch (Exception e) { Log.Error($"launch_game: failed for {exe}: {e.Message}"); throw new LaunchException(500, "Failed to spawn process"); }

        var startedMs = NowMs; var ts = startedMs / 1000;
        db.Run("UPDATE games SET last_played = ? WHERE appid = ?", ts, appid);
        var data = new Dictionary<string, object?> { ["name"] = game.S("name") };
        var nid = db.Run("INSERT INTO notifications (type, data_json, timestamp, is_read) VALUES (?, ?, ?, 0)", "game_launched", JsonSerializer.Serialize(data), ts);
        svc.Push("notification", new Dictionary<string, object?> { ["id"] = nid, ["type"] = "game_launched", ["data"] = data, ["timestamp"] = ts });
        Track(appid, game.S("name"), installPath, pid, child, startedMs);
        return (pid, primary, game.S("name"));
    }

    static (int pid, Process? child) StartGame(string exe, string args)
    {
        if (!File.Exists(exe)) throw new IOException("exe not found");
        var cwd = Path.GetDirectoryName(exe)!;
        Process Shell(string why, (string File, string Args)? run = null)
        {
            Log.Info($"launch_game: using ShellExecute for {exe} ({why})");
            return Process.Start(new ProcessStartInfo(run?.File ?? exe) { UseShellExecute = true, WorkingDirectory = cwd, Arguments = run?.Args ?? args }) ?? throw new IOException("ShellExecute returned no process");
        }
        if (Regex.IsMatch(exe, @"\.(bat|cmd)$", RegexOptions.IgnoreCase)) { var p = Shell("batch file"); return (p.Id, null); }
        if (InstallSteps.Interpreter(exe, args) is { } script) { var p = Shell("script", script); return (p.Id, null); }
        try
        {
            var psi = new ProcessStartInfo(exe) { UseShellExecute = false, WorkingDirectory = cwd, CreateNoWindow = false };
            foreach (var a in InstallSteps.ParseArgs(args)) psi.ArgumentList.Add(a);
            var p = Process.Start(psi) ?? throw new IOException("could not start");
            p.EnableRaisingEvents = true;
            return (p.Id, p);
        }
        catch (System.ComponentModel.Win32Exception e) when (e.NativeErrorCode == 740 || e.NativeErrorCode == 193)
        {
            var p = Shell(e.NativeErrorCode.ToString()); return (p.Id, null);
        }
    }

    // One tracked session per appid: a relaunch takes over a still-live session, keeping its start time.
    void Track(string appid, string name, string installPath, int pid, Process? child, long startedAt)
    {
        Session? prev;
        lock (gate) sessions.TryGetValue(appid, out prev);
        if (prev != null) { startedAt = prev.StartedAt; prev.Watcher?.Stop(); lock (gate) sessions.Remove(appid); }
        var entry = new Session { Appid = appid, Name = name, Pid = pid, StartedAt = startedAt };
        var w = new Watcher(svc, pid, child, appid, name, installPath, startedAt, () => { lock (gate) { if (sessions.TryGetValue(appid, out var s) && s == entry) sessions.Remove(appid); Persist(); } }, OnRunningGame);
        entry.Watcher = w;
        if (!w.Ended) { lock (gate) { sessions[appid] = entry; Persist(); } }
        _ = w.Done.ContinueWith(t =>
        {
            if (!t.Result) return;
            var other = Running();
            if (other == null) return;
            try { OnRunningGame?.Invoke(other.Value.appid, other.Value.name); } catch { }
            svc.Push("running_game", new Dictionary<string, object?> { ["appid"] = other.Value.appid, ["name"] = other.Value.name });
        });
    }

    void Persist()
    {
        try
        {
            var t = NowMs;
            lock (gate) db.Set(SessionsKey, JsonSerializer.Serialize(sessions.Values.Select(s => new Dictionary<string, object?> { ["appid"] = s.Appid, ["pid"] = s.Pid, ["startedAt"] = s.StartedAt, ["lastSeen"] = t })));
        }
        catch { }
    }

    static bool PidAlive(int pid) { try { using var p = Process.GetProcessById(pid); return !p.HasExited; } catch (ArgumentException) { return false; } catch { return true; } }

    // At startup: adopt sessions whose process is still alive, account the dead ones up to the last heartbeat.
    void Reconcile()
    {
        JsonArray? list = null;
        try { list = JsonNode.Parse(db.Get(SessionsKey, "[]")) as JsonArray; } catch { }
        if (list == null || list.Count == 0) return;
        try { db.Set(SessionsKey, "[]"); } catch { }
        var bootMs = NowMs - Environment.TickCount64;
        foreach (var p in list.OfType<JsonObject>())
        {
            try
            {
                var appid = GameUtil.Str(p["appid"]);
                var game = db.One("SELECT * FROM games WHERE appid = ?", appid);
                if (game == null || !long.TryParse(GameUtil.Str(p["startedAt"]), out var startedAt)) continue;
                var last = long.TryParse(GameUtil.Str(p["lastSeen"]), out var l) ? l : startedAt;
                var pid = int.TryParse(GameUtil.Str(p["pid"]), out var pi) ? pi : 0;
                if (last >= bootMs && pid > 0 && PidAlive(pid)) Track(appid, game.S("name"), game.SN("install_path") ?? "", pid, null, startedAt);
                else
                {
                    var minutes = Math.Max(1, (long)Math.Ceiling((last - startedAt) / 60000.0));
                    db.Run("UPDATE games SET playtime_minutes = COALESCE(playtime_minutes, 0) + ?, last_played = ? WHERE appid = ?", minutes, last / 1000, appid);
                }
            }
            catch (Exception e) { Log.Error("launcher: session reconcile failed: " + e.Message); }
        }
        Persist();
    }

    public async Task<bool> Kill(string appid)
    {
        Session? s; lock (gate) sessions.TryGetValue(appid, out s);
        if (s == null) return false;
        var game = db.One("SELECT install_path FROM games WHERE appid = ?", s.Appid);
        var others = await Watcher.CimFindPids(game?.SN("install_path") ?? "");
        foreach (var pid in new HashSet<int>(others.Append(s.Pid)))
        {
            if (pid <= 0 || pid == Environment.ProcessId) continue;
            try { using var p = Process.Start(new ProcessStartInfo("taskkill", $"/PID {pid} /T /F") { CreateNoWindow = true, UseShellExecute = false }); if (p != null) await p.WaitForExitAsync(); } catch { }
        }
        return true;
    }

    // App shutdown: write the elapsed minutes and last_played, forget the sessions.
    public void Stop(bool account)
    {
        if (stopped) return;
        stopped = true;
        heartbeat.Dispose();
        List<Session> list; lock (gate) list = [.. sessions.Values];
        foreach (var s in list) s.Watcher?.Stop(account);
        lock (gate) sessions.Clear();
        if (account) Persist();
    }

    public void Dispose() => Stop(true);

    // ── session watcher ──

    sealed class Watcher
    {
        readonly Services svc; readonly Db db; readonly int pid; readonly string appid, name, installPath;
        readonly long procStart, t0; readonly Action onEnded; readonly Action<string, string>? onRunning;
        volatile bool ended, stopped;
        System.Threading.Timer? timer;
        readonly TaskCompletionSource<bool> done = new();
        public Task<bool> Done => done.Task;
        public bool Ended => ended;

        public Watcher(Services svc, int pid, Process? child, string appid, string name, string installPath, long startedAt, Action onEnded, Action<string, string>? onRunning)
        {
            this.svc = svc; db = svc.Db; this.pid = pid; this.appid = appid; this.name = name; this.installPath = installPath; this.onEnded = onEnded; this.onRunning = onRunning;
            procStart = NowMs; t0 = startedAt;
            try { onRunning?.Invoke(appid, name); } catch (Exception e) { Log.Error("procmon: beacon failed: " + e.Message); }
            svc.Push("running_game", new Dictionary<string, object?> { ["appid"] = appid, ["name"] = name });
            if (child != null)
            {
                int handled = 0;
                void Once() { if (Interlocked.Exchange(ref handled, 1) == 0) _ = OnMainExit(); }
                child.Exited += (_, _) => Once();
                if (child.HasExited) Once();
            }
            else timer = new System.Threading.Timer(_ => { if (stopped || ended) { ClearTimer(); return; } if (!PidAlive(pid)) { ClearTimer(); _ = OnMainExit(); } }, null, PollMs, PollMs);
        }

        void ClearTimer() { var t = timer; timer = null; t?.Dispose(); }

        long RecordPlaytime(long endedAt)
        {
            var minutes = Math.Max(1, (long)Math.Ceiling((endedAt - t0) / 60000.0));
            try { db.Run("UPDATE games SET playtime_minutes = COALESCE(playtime_minutes, 0) + ?, last_played = ? WHERE appid = ?", minutes, endedAt / 1000, appid); }
            catch (Exception e) { Log.Error("procmon: playtime update failed: " + e.Message); }
            return minutes;
        }

        async Task End()
        {
            if (ended || stopped) return;
            ended = true; ClearTimer();
            try { onEnded(); } catch (Exception e) { Log.Error("procmon: onEnded failed: " + e.Message); }
            var endedAt = NowMs; var minutes = RecordPlaytime(endedAt);
            try { onRunning?.Invoke("0", ""); } catch { }
            svc.Push("running_game", null);
            try
            {
                if (svc.OnGameExit != null) await svc.OnGameExit(appid);
                else await LocalBackup(endedAt);
            }
            catch (Exception e) { Log.Error($"saves: backup after exit of {appid} failed: {e.Message}"); }
            svc.Push("game_exited", new Dictionary<string, object?> { ["appid"] = appid, ["minutes"] = minutes });
            done.TrySetResult(true);
        }

        async Task LocalBackup(long endedAt)
        {
            var file = await Saves.BackupSaves(db, appid);
            if (file == null) return;
            GbeEvents.PushNotification(db, svc.Push, "save_backup", new Dictionary<string, object?> { ["name"] = name, ["appid"] = appid, ["file"] = file }, endedAt / 1000);
        }

        void Follow(List<int> pids)
        {
            var live = pids;
            timer = new System.Threading.Timer(async _ =>
            {
                if (stopped || ended) { ClearTimer(); return; }
                live = live.Where(PidAlive).ToList();
                if (live.Count > 0) return;
                ClearTimer();
                var next = (await Siblings()).Where(PidAlive).ToList();
                if (stopped || ended) return;
                if (next.Count > 0) Follow(next); else await End();
            }, null, PollMs, PollMs);
        }

        async Task<List<int>> Siblings()
        {
            try { return (await CimFindPids(installPath)).Where(p => p != pid && p != Environment.ProcessId).ToList(); }
            catch (Exception e) { Log.Warn("procmon: sibling scan failed: " + e.Message); return []; }
        }

        async Task OnMainExit()
        {
            if (ended || stopped) return;
            if (NowMs - procStart < QuickExitMs)
            {
                var pids = await Siblings();
                if (stopped) return;
                if (pids.Count > 0) { Follow(pids); return; }
            }
            await End();
        }

        public void Stop(bool account = false)
        {
            if (stopped || ended) return;
            stopped = true; ClearTimer();
            if (account) RecordPlaytime(NowMs);
            done.TrySetResult(false);
        }

        // The install path travels in an environment variable: nothing user- or server-controlled is interpolated
        // into the PowerShell script. The trailing separator keeps "Foo" from matching "Foobar".
        const string CimScript = "$p = $env:FUME_INSTALL_PATH; Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($p, 'OrdinalIgnoreCase') } | Select-Object -ExpandProperty ProcessId";

        public static async Task<List<int>> CimFindPids(string installPath)
        {
            if (installPath == "") return [];
            var dir = installPath.EndsWith('\\') || installPath.EndsWith('/') ? installPath : installPath + "\\";
            try
            {
                var psi = new ProcessStartInfo("powershell", ["-NoProfile", "-NonInteractive", "-Command", CimScript]) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true };
                psi.Environment["FUME_INSTALL_PATH"] = dir;
                using var p = Process.Start(psi)!;
                using var to = new CancellationTokenSource(15000);
                var text = await p.StandardOutput.ReadToEndAsync(to.Token);
                await p.WaitForExitAsync(to.Token);
                return text.Split('\n').Select(l => l.Trim()).Where(l => Regex.IsMatch(l, @"^\d+$")).Select(int.Parse).Distinct().ToList();
            }
            catch (Exception e) { Log.Warn("procmon: CIM scan failed: " + e.Message); return []; }
        }
    }
}
