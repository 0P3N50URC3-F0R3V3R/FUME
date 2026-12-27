using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

// Game page, installs, launching, saves: the /api/*.php handlers around the downloader and launcher.
public static class GameApi
{
    static Result NotAuth() => Result.OfJson(new { success = false, error = "Not authenticated" }, 401);
    static Result Err(int status, string error) => Result.OfJson(new { success = false, error }, status);
    static Dictionary<string, object?> D(params (string k, object? v)[] kv) => kv.ToDictionary(x => x.k, x => x.v);
    static string Str(JsonNode? n) => GameUtil.Str(n);
    static bool Truthy(string s) => s != "" && s != "0";

    static void Any(Router r, string name, Func<Ctx, Task<Result>> h) => r.Add(["*"], $"/api/{name}.php", h);
    static void Any(Router r, string name, Func<Ctx, Result> h) => r.Add(["*"], $"/api/{name}.php", h);

    static string AppIdOf(Ctx c) => c.Field("appid").Trim();

    public static void Register(Router r)
    {
        Any(r, "download", async c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            var appid = AppIdOf(c);
            if (appid == "") return Err(400, "Missing appid");
            var dl = c.Svc.Downloader; if (dl == null) return Err(500, "Downloader unavailable");
            if (c.Svc.Launcher?.IsRunning(appid) == true) return Err(423, "Close the game first");
            if (Launcher.Deleting.Contains(appid)) return Err(409, "The game is being uninstalled");
            var location = c.Field("location");
            try
            {
                if (Truthy(c.Field("shortcut"))) c.Db.Set("shortcut_" + appid, "1");
                var id = Truthy(c.Field("verify")) ? await dl.Verify(appid) : await dl.Enqueue(appid, location == "" ? null : location);
                return Result.OfJson(D(("success", true), ("download_id", id)));
            }
            catch (DownloadError e) { return Err(e.Status, e.Message); }
            catch (Exception e) { Log.Error("api/download: " + e.Message); return Err(500, e.Message); }
        });

        Any(r, "download_progress", c =>
        {
            if (c.User == null) return new Result { Status = 401 };
            var cutoff = Util.Now() - 30;
            var rows = c.Db.All(@"SELECT id, appid, game_name, status, downloaded_bytes, total_bytes, error_msg, kind,
                CASE WHEN json_valid(manifest_json) THEN json_extract(manifest_json, '$.build') END AS build
                FROM downloads WHERE status IN ('queued','downloading','verifying','extracting','paused')
                OR (status = 'error' AND (finished_at IS NULL OR finished_at > ?)) ORDER BY id ASC", cutoff);
            var list = new List<Dictionary<string, object?>>();
            foreach (var row in rows)
            {
                var dl = row.LN("downloaded_bytes") ?? 0; var tot = Math.Max(1, row.LN("total_bytes") ?? 0);
                var id = row.L("id");
                var retry = c.Svc.Downloader?.RetryState(id); var phase = c.Svc.Downloader?.PhaseState(id);
                var o = new Dictionary<string, object?>();
                if (retry != null) o["retry"] = new Dictionary<string, object?> { ["attempt"] = retry.Value.attempt, ["max"] = retry.Value.max };
                if (!string.IsNullOrEmpty(row.SN("kind"))) o["kind"] = row.SN("kind");
                o["id"] = id; o["appid"] = row["appid"]; o["name"] = row["game_name"];
                var st = row.S("status"); o["status"] = st == "verifying" ? "extracting" : st;
                o["downloaded_bytes"] = dl; o["total_bytes"] = row.LN("total_bytes") ?? 0;
                o["pct"] = phase != null ? phase.Value.pct : Math.Min(100, Math.Round((double)dl / tot * 1000) / 10);
                if (phase != null) o["phase"] = phase.Value.name;
                o["error"] = row["error_msg"];
                if (row.SN("build") is { Length: > 0 }) o["build"] = true;
                list.Add(o);
            }
            return Result.OfJson(D(("downloads", list), ("ts", Util.Now())));
        });

        Any(r, "download_control", c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            var action = c.Field("action");
            if (action is not ("pause" or "resume" or "cancel" or "retry")) return Err(400, "Bad action");
            long.TryParse(c.Field("id"), out var id);
            var row = c.Db.One("SELECT appid FROM downloads WHERE id = ?", id);
            if (row == null) return Err(404, "Download not found");
            if (action is "resume" or "retry" && Launcher.Deleting.Contains(row.S("appid"))) return Err(409, "The game is being uninstalled");
            var dl = c.Svc.Downloader; if (dl == null) return Err(500, "Downloader unavailable");
            try
            {
                var ok = action switch { "pause" => dl.Pause(id), "resume" => dl.Resume(id), "cancel" => dl.Cancel(id), _ => dl.Retry(id) };
                if (!ok) return Err(409, $"This download cannot be {action switch { "pause" => "paused", "resume" => "resumed", "cancel" => "canceled", _ => "retried" }} now");
                return Result.OfJson(new { success = true });
            }
            catch (DownloadError e) { return Err(e.Status, e.Message); }
            catch (Exception e) { Log.Error("api/download_control: " + e.Message); return Err(500, e.Message); }
        });

        Any(r, "downloads_clear", c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            try { if (c.Svc.Downloader != null) c.Svc.Downloader.ClearHistory(); else c.Db.Exec("DELETE FROM downloads WHERE status IN ('complete','error','canceled')"); return Result.OfJson(new { success = true }); }
            catch (Exception e) { Log.Error("api/downloads_clear: " + e.Message); return Err(500, e.Message); }
        });

        Any(r, "launch", async c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            var appid = AppIdOf(c);
            if (appid == "") return Err(400, "Missing appid");
            var idx = c.HasField("command_index") && int.TryParse(c.Field("command_index"), out var i) ? i : -1;
            var l = c.Svc.Launcher; if (l == null) return Err(500, "Launcher unavailable");
            try
            {
                var res = await l.Launch(appid, idx, c.User);
                c.Svc.GameStarted();
                return Result.OfJson(D(("success", true), ("primary", res.primary), ("message", "Launching " + res.name)));
            }
            catch (LaunchException e) { return Err(e.Status, e.Message); }
            catch (Exception e) { Log.Error("api/launch: " + e.Message); return Err(500, e.Message); }
        });

        Any(r, "game_running", c => c.User == null ? NotAuth() : Result.OfJson(new { running = c.Svc.Launcher?.IsRunning(c.Query.GetValueOrDefault("appid", "")) == true }));

        Any(r, "game_stop", async c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            var stopped = c.Svc.Launcher != null && await c.Svc.Launcher.Kill(AppIdOf(c));
            return stopped ? Result.OfJson(new { success = true }) : Result.OfJson(new { success = false, error = "The game is not running" });
        });

        Any(r, "locations", async c =>
        {
            if (c.User == null) return NotAuth();
            var dl = c.Svc.Downloader;
            try
            {
                if (c.Method == "POST")
                {
                    var action = c.Field("action"); var path = c.Field("path");
                    if (action == "remove") Locs.Remove(c.Db, path); else if (action == "default") Locs.SetDefault(c.Db, path); else return Err(400, "Bad action");
                    return Result.OfJson(new { success = true });
                }
                var appid = (c.Query.GetValueOrDefault("appid") ?? "").Trim();
                if (appid != "")
                {
                    if (dl == null) return Err(500, "Downloader unavailable");
                    var o = await dl.InstallOptions(appid); o["success"] = true;
                    return Result.OfJson(o);
                }
                var main = Locs.Default(c.Db);
                var list = dl != null ? await dl.Locations() : Locs.List(c.Db).Select(p => D(("path", p), ("default", p == main), ("free", null))).ToList();
                return Result.OfJson(D(("success", true), ("locations", list)));
            }
            catch (DownloadError e) { return Err(e.Status, e.Message); }
            catch (Exception e) { Log.Error("api/locations: " + e.Message); return Err(500, e.Message); }
        });

        Any(r, "store_detail", async c =>
        {
            if (c.User == null) return NotAuth();
            var appid = (c.Query.GetValueOrDefault("appid") ?? "").Trim();
            if (appid == "") return Err(400, "Missing appid");
            var baseUrl = c.Svc.Remote?.Url ?? "";
            Dictionary<string, object?>? game = null;
            var body = await GameSync.RemoteGet(c.Svc, "/api.php?action=depot_info&appid=" + Uri.EscapeDataString(appid), 3000);
            if (body != null && GameUtil.Truthy(body["success"]))
            {
                var d = body["depot"] as JsonObject ?? [];
                var imgs = d["images"] as JsonObject ?? [];
                var imgUrls = new Dictionary<string, object?>();
                foreach (var type in new[] { "icon", "cover", "background", "logo", "banner", "depth" }.Concat(GameUtil.Videos).Concat(GameUtil.Screenshots))
                    if (imgs[type] != null) imgUrls[type + "_url"] = baseUrl + Str(imgs[type]);
                JsonObject settings = [];
                var sb = await GameSync.RemoteGet(c.Svc, "/api.php?action=depot_settings&appid=" + Uri.EscapeDataString(appid), 3000);
                if (sb != null && GameUtil.Truthy(sb["success"])) settings = sb;
                JsonNode? Or(JsonNode? n, JsonNode? def) => n ?? def;
                long.TryParse(Str(d["file_size"]), out var fileSize);
                game = D(("appid", Or(d["appid"]?.DeepClone(), appid)), ("name", Str(d["name"])), ("version", Str(d["version"])), ("description", Str(d["description"])),
                    ("file_size", fileSize), ("size_formatted", Fmt.Bytes(fileSize)), ("rar_filename", Str(d["rar_filename"])), ("dev", Str(d["dev"])), ("genre", Str(d["genre"])),
                    ("release_year", d["release_year"]?.DeepClone()), ("multiplayer", settings["multiplayer"]?.DeepClone() ?? false), ("multiplayer_type", Str(settings["multiplayer_type"])),
                    ("creators", Str(settings["creators"])), ("collection", Str(settings["collection"])), ("engine", Str(settings["engine"])),
                    ("launch_commands", settings["launch_commands"]?.DeepClone() ?? new JsonArray()), ("gbe_settings_path", Str(settings["gbe_settings_path"])));
                foreach (var (k, v) in imgUrls) game[k] = v;
            }
            return Result.OfJson(D(("success", true), ("game", game)));
        });

        Any(r, "game_folder", c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            var game = c.Db.One("SELECT install_path FROM games WHERE appid = ?", AppIdOf(c));
            if (game == null) return Err(404, "Game not installed");
            var dir = game.SN("install_path") ?? "";
            if (dir == "" || !Directory.Exists(dir)) return Err(404, "Game folder not found");
            try { Process.Start(new ProcessStartInfo("explorer.exe") { UseShellExecute = false, ArgumentList = { dir } }); return Result.OfJson(new { success = true }); }
            catch (Exception e) { Log.Error("api/game_folder: " + e.Message); return Err(500, e.Message); }
        });

        Any(r, "game_hide", c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            var appid = AppIdOf(c);
            if (appid == "") return Err(400, "Missing appid");
            c.Db.Run("UPDATE games SET hidden = ? WHERE appid = ?", Truthy(c.Field("hidden")) ? 1 : 0, appid);
            return Result.OfJson(new { success = true });
        });

        Any(r, "game_meta", c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            var appid = AppIdOf(c);
            if (appid == "") return Err(400, "Missing appid");
            if (c.HasField("favorite")) c.Db.Run("UPDATE games SET favorite = ? WHERE appid = ?", Truthy(c.Field("favorite")) ? 1 : 0, appid);
            if (c.HasField("category")) { var cat = c.Field("category").Trim(); c.Db.Run("UPDATE games SET category = ? WHERE appid = ?", cat.Length > 40 ? cat[..40] : cat, appid); }
            return Result.OfJson(new { success = true });
        });

        Any(r, "game_settings", GameSettingsAsync);
        Any(r, "game_identity", GameIdentity);

        Any(r, "game_shortcut", c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            var appid = AppIdOf(c);
            if (appid == "") return Err(400, "Missing appid");
            try
            {
                int? index = c.HasField("index") && int.TryParse(c.Field("index"), out var i) ? i : null;
                var res = Shortcuts.Create(c.Db, appid, index);
                if (res.TryGetValue("error", out var e) && e != null) return Err(404, e.ToString()!);
                res["success"] = true;
                return Result.OfJson(res);
            }
            catch (Exception e) { Log.Error("api/game_shortcut: " + e.Message); return Err(500, e.Message); }
        });

        Any(r, "game_delete", GameDelete);
        Any(r, "game_add", GameAdd);

        Any(r, "game_uninstall", async c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            var appid = AppIdOf(c);
            if (appid == "") return Err(400, "Missing appid");
            try
            {
                if (c.Svc.Downloader != null) await c.Svc.Downloader.CancelApp(appid);
                c.Db.Tx(() =>
                {
                    Saves.ForgetInstall(c.Db, appid);
                    c.Db.Run("DELETE FROM games WHERE appid = ?", appid);
                    c.Db.Run("DELETE FROM game_gbe_settings WHERE appid = ?", appid);
                });
                return Result.OfJson(new { success = true });
            }
            catch (Exception e) { Log.Error("api/game_uninstall: " + e.Message); return Err(500, e.Message); }
        });

        Any(r, "saves", SavesApi);
    }


    static async Task<Result> GameSettingsAsync(Ctx c)
    {
        if (c.User == null) return NotAuth();
        var appid = (c.Query.GetValueOrDefault("appid") ?? "").Trim();
        if (appid == "") return Err(400, "Missing appid");
        if (c.Method == "GET")
        {
            var row = c.Db.One("SELECT * FROM game_gbe_settings WHERE appid = ?", appid);
            JsonObject? serverSettings = null;
            if ((c.Svc.Remote?.Url ?? "") != "")
            {
                var decoded = await GameSync.RemoteGet(c.Svc, "/api.php?action=depot_settings&appid=" + Uri.EscapeDataString(appid), 3000);
                if (decoded != null && GameUtil.Truthy(decoded["success"])) serverSettings = decoded;
            }
            JsonNode? commands = null;
            try { var m = JsonNode.Parse(c.Db.One("SELECT manifest_json FROM games WHERE appid = ?", appid)?.SN("manifest_json") ?? ""); if (m?["launch_commands"] is JsonArray { Count: > 0 } lc) commands = lc; } catch { }
            commands ??= serverSettings?["launch_commands"];
            var options = ((commands as JsonArray) ?? []).OfType<JsonObject>().Select((cmd, i) =>
            {
                var label = Str(cmd["label"]); var exe = Str(cmd["exe_name"]);
                return D(("key", GameUtil.CommandKey(cmd)), ("label", label != "" && exe != "" ? $"{label} ({exe})" : label != "" ? label : exe != "" ? exe : $"Command {i + 1}"));
            }).ToList();
            // What each field shows while it follows Settings or the profile.
            var names = Identity.PlayerNames(c.User);
            var globals = GameOverrides.Settings.Keys.ToDictionary(k => k, k => c.Db.Get(k, GameOverrides.Defaults.GetValueOrDefault(k, "0")));
            (globals["gbe_name"], globals["epic_name"]) = names;
            foreach (var k in new[] { "steam_id", "emu_epic_id", "emu_epic_uid", "vpn_ips" }) globals[k] = c.User.SN(k) ?? "";
            var o = D(("success", true), ("local", row), ("server", serverSettings), ("overrides", GameOverrides.For(c.Db, appid)), ("globals", globals));
            if (options.Count > 0) o["launch_options"] = options;
            return Result.OfJson(o);
        }
        if (c.Method == "POST")
        {
            var preset = c.Field("launch_preset").Trim(); var extra = c.Field("extra_args").Trim();
            string dlc = "[]";
            if (J.Get(c.Json, "dlc_enabled") is { } dv && dv.ValueKind is JsonValueKind.Array or JsonValueKind.Object) dlc = dv.GetRawText();
            long.TryParse(c.Field("gbe_listen_port"), out var port);
            var offline = Truthy(c.Field("gbe_offline")) ? 1 : 0;
            long overlay = c.HasField("disable_overlay") && long.TryParse(c.Field("disable_overlay"), out var ov) ? ov : -1;
            // A save that does not name them keeps what is there.
            string? overrides = null;
            if (J.Get(c.Json, "overrides") is { } given)
            {
                if (given.ValueKind != JsonValueKind.Object || JsonNode.Parse(given.GetRawText()) is not JsonObject named) return Err(400, "Bad overrides");
                if (GameOverrides.Invalid(named) is { } bad) return Err(400, "Not a valid value for " + bad);
                overrides = named.ToJsonString();
            }
            c.Db.Run(@"INSERT INTO game_gbe_settings (appid, launch_preset, extra_args, dlc_enabled_json, gbe_listen_port, gbe_offline, disable_overlay, updated_at, overrides_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(appid) DO UPDATE SET launch_preset = excluded.launch_preset, extra_args = excluded.extra_args, dlc_enabled_json = excluded.dlc_enabled_json,
                gbe_listen_port = excluded.gbe_listen_port, gbe_offline = excluded.gbe_offline, disable_overlay = excluded.disable_overlay, updated_at = excluded.updated_at,
                overrides_json = COALESCE(excluded.overrides_json, game_gbe_settings.overrides_json)",
                appid, preset, extra, dlc, port, offline, overlay, Util.Now(), overrides);
            return Result.OfJson(new { success = true });
        }
        return Err(405, "Method not allowed");
    }

    static Result GameIdentity(Ctx c)
    {
        if (c.User == null) return NotAuth();
        var db = c.Db;
        try
        {
            if (c.Method == "GET")
            {
                var appid = (c.Query.GetValueOrDefault("appid") ?? "").Trim();
                if (appid == "") return Err(400, "Missing appid");
                var g = db.One("SELECT install_path, manifest_json FROM games WHERE appid = ?", appid);
                string? file = null;
                if (g != null) { var m = GameUtil.CachedManifest(g); file = m != null ? Identity.NemirFile(g.SN("install_path") ?? "", m["nemir_settings_path"] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null) : null; }
                var ids = file != null ? Identity.EnsureGameIdentity(db, appid, file) : db.One("SELECT epic_id, epic_product_id FROM game_identity WHERE appid = ?", appid) ?? new Row { ["epic_id"] = "", ["epic_product_id"] = "" };
                return Result.OfJson(D(("success", true), ("nemir", file != null), ("epic_id", ids["epic_id"]), ("epic_product_id", ids["epic_product_id"])));
            }
            if (c.Method == "POST")
            {
                var appid = AppIdOf(c);
                if (appid == "") return Err(400, "Missing appid");
                if (c.Field("action") == "reset") { var p = Identity.ResetGameIdentity(db, appid); return Result.OfJson(D(("success", true), ("epic_id", p["epic_id"]), ("epic_product_id", p["epic_product_id"]))); }
                var id = c.Field("epic_id").Trim(); var pid = c.Field("epic_product_id").Trim();
                if (!Identity.SetGameIdentity(db, appid, id, pid)) return Err(400, "Epic IDs must be 32 hexadecimal characters");
                return Result.OfJson(D(("success", true), ("epic_id", id), ("epic_product_id", pid)));
            }
        }
        catch (Exception e) { Log.Error("api/game_identity: " + e.Message); return Err(500, e.Message); }
        return Err(405, "Method not allowed");
    }

    // The Black Market's "Add to library": an entry from the server's manifest, nothing downloaded or installed.
    static async Task<Result> GameAdd(Ctx c)
    {
        if (c.Method != "POST") return Err(405, "POST required");
        if (c.User == null) return NotAuth();
        var appid = AppIdOf(c);
        if (appid == "") return Err(400, "Missing appid");
        if (!GameUtil.IsAppId(appid)) return Err(400, "Invalid appid");
        try
        {
            if (c.Db.Any("SELECT 1 FROM games WHERE appid = ?", appid)) return Result.OfJson(D(("success", true), ("added", false)));
            var m = await GameSync.RemoteGet(c.Svc, "/api.php?action=manifest&appid=" + Uri.EscapeDataString(appid), 8000);
            if (m == null)
            {
                using var res = c.Svc.Remote == null ? null : await c.Svc.Remote.Request("/api.php?action=manifest&appid=" + Uri.EscapeDataString(appid));
                return res != null && await GameUtil.RefusalMessage(res) is { Length: > 0 } paused
                    ? Err((int)res.StatusCode, paused) : Err(502, "Game not found, or the server cannot be reached");
            }
            if (!GameUtil.Truthy(m["success"]) || Str(m["appid"]) != appid) return Err(404, "Game not found on the server");
            var name = Str(m["name"]);
            var added = c.Db.Changes(@"INSERT INTO games (appid, name, install_path, exe_path, server_appid, version, manifest_json, update_available, incomplete)
                VALUES (?, ?, '', '', ?, ?, ?, 0, 0) ON CONFLICT(appid) DO NOTHING",
                appid, name != "" ? name : "App " + appid, appid, m["version"] == null ? null : Str(m["version"]), m.ToJsonString()) == 1;
            if (!added) return Result.OfJson(D(("success", true), ("added", false)));
            var (cached, _) = await GameSync.CacheGame(c.Svc, appid);
            return Result.OfJson(D(("success", true), ("added", true), ("cached", cached)));
        }
        catch (Exception e) { Log.Error("api/game_add: " + e.Message); return Err(500, e.Message); }
    }

    static async Task<Result> GameDelete(Ctx c)
    {
        if (c.Method != "POST") return Err(405, "POST required");
        if (c.User == null) return NotAuth();
        var appid = AppIdOf(c);
        if (appid == "") return Err(400, "Missing appid");
        if (!Launcher.Deleting.Add(appid)) return Err(409, "The game is being uninstalled");
        try
        {
            if (c.Svc.Launcher?.IsRunning(appid) == true) return Err(409, "Close the game first");
            if (c.Svc.Downloader != null) await c.Svc.Downloader.CancelApp(appid);
            var installPath = (c.Db.One("SELECT install_path FROM games WHERE appid = ?", appid)?.SN("install_path") ?? "").Trim();
            bool deleted = false, refused = false;
            if (installPath != "" && Directory.Exists(installPath))
            {
                if (Fs.IsProtectedDeleteTarget(installPath, Locs.List(c.Db))) { refused = true; Log.Warn($"game_delete: refusing to delete protected path {installPath}"); }
                else
                {
                    try { await Fs.RemoveTreeAsync(installPath); } catch { }
                    deleted = !Directory.Exists(installPath);
                    if (!deleted) { Log.Warn($"game_delete: could not fully remove {installPath}"); return Err(500, "Some files could not be deleted. Close anything using them and retry."); }
                }
            }
            c.Db.Tx(() =>
            {
                Saves.ForgetInstall(c.Db, appid);
                c.Db.Run("UPDATE games SET install_path = '', incomplete = 0, update_available = 0 WHERE appid = ?", appid);
            });
            var o = D(("success", true), ("files_deleted", deleted), ("path", installPath));
            if (refused) o["refused"] = true;
            return Result.OfJson(o);
        }
        catch (Exception e) { Log.Error("api/game_delete: " + e.Message); return Err(500, e.Message); }
        finally { Launcher.Deleting.Remove(appid); }
    }

    static async Task<Result> SavesApi(Ctx c)
    {
        if (c.Method != "GET" && c.Method != "POST") return Err(405, "Method not allowed");
        if (c.User == null) return NotAuth();
        var appid = (c.Method == "GET" ? c.Query.GetValueOrDefault("appid", "") : c.Field("appid")).Trim();
        if (appid == "") return Err(400, "Missing appid");
        var action = c.Method == "POST" ? c.Field("action") : c.Query.GetValueOrDefault("action") == "server" ? "server" : "list";
        if (action is not ("list" or "backup" or "restore" or "keep" or "upload" or "server_restore" or "server")) return Err(400, "Bad action");
        var name = c.Field("name");
        if (action == "restore" && !Saves.IsBackupName(name)) return Err(400, "Bad backup name");
        if (!c.Db.Any("SELECT 1 FROM games WHERE appid = ?", appid)) return Err(404, "Game not installed");
        try
        {
            if (action == "list")
            {
                var ask = c.Db.Get(Saves.AskKey(appid), "");
                var o = D(("success", true), ("backups", Saves.ListBackups(appid).Select(b => D(("name", b.Name), ("size", b.Size), ("mtime", b.Mtime))).ToList()), ("warnings", Saves.SavePathWarnings(c.Db, appid)));
                if (ask != "") { o["ask"] = true; if (Saves.IsBackupName(ask)) o["offer"] = ask; }
                return Result.OfJson(o);
            }
            if (action == "backup") return Result.OfJson(D(("success", true), ("file", await Saves.BackupSaves(c.Db, appid))));
            if (action == "keep") { c.Db.Set(Saves.AskKey(appid), ""); return Result.OfJson(new { success = true }); }
            if (action == "restore")
            {
                var busy = Saves.BusyReason(c.Db, appid, c.Svc.Launcher == null ? null : c.Svc.Launcher.IsRunning);
                if (busy != null) return Err(409, busy);
                return Result.OfJson(D(("success", true), ("files", await Saves.RestoreSaves(c.Db, appid, name))));
            }
            var sync = c.Svc.SaveSync; if (sync == null) return Err(503, "Server saves are not available");
            if (action is "upload" or "server_restore")
            {
                var busy = Saves.BusyReason(c.Db, appid, c.Svc.Launcher == null ? null : c.Svc.Launcher.IsRunning);
                if (busy != null) return Err(409, busy);
            }
            if (action == "server") { var st = await sync.GetStatus(appid); st["success"] = true; return Result.OfJson(st); }
            if (action == "upload") return Result.OfJson(D(("success", true), ("sent", await sync.UploadNow(appid))));
            var which = c.Field("which") is { Length: > 0 } w ? w : "current";
            if (which is not ("current" or "previous")) return Err(400, "Bad save");
            return Result.OfJson(D(("success", true), ("files", await sync.Restore(appid, which))));
        }
        catch (SaveException e) when (e.Status != 0) { return Err(e.Status, e.Message); }
        catch (Exception e) { Log.Error("api/saves: " + e.Message); return Err(500, e.Message); }
    }
}

public static class Fmt
{
    public static string Bytes(long bytes, int precision = 2)
    {
        string[] units = ["B", "KB", "MB", "GB", "TB"];
        bytes = Math.Max(bytes, 0);
        var pow = bytes > 0 ? (int)Math.Floor(Math.Log(bytes) / Math.Log(1024)) : 0;
        pow = Math.Min(pow, units.Length - 1);
        var f = Math.Pow(10, precision);
        return $"{(Math.Round(bytes / Math.Pow(1024, pow) * f, MidpointRounding.AwayFromZero) / f).ToString(System.Globalization.CultureInfo.InvariantCulture)} {units[pow]}";
    }
}

public static class Shortcuts
{
    static JsonObject? ManifestOf(Row game) => GameUtil.CachedManifest(game);

    static List<(int index, string label)> CommandList(Row game)
    {
        var m = ManifestOf(game);
        var all = (m?["launch_commands"] as JsonArray)?.ToList() ?? [];
        var cmds = all.Select((n, i) => (n, i)).Where(x => x.n is JsonObject).ToList();
        if (cmds.Count == 0) { var n = Path.GetFileName(game.SN("exe_path") ?? ""); return [(-1, n == "" ? "Play" : n)]; }
        return cmds.Select((x, k) => (x.i, GameUtil.Str(((JsonObject)x.n!)["label"]) is { Length: > 0 } l ? l : GameUtil.Str(((JsonObject)x.n!)["exe_name"]) is { Length: > 0 } e ? e : $"Command {k + 1}")).ToList();
    }

    // Writes <desktop>\<name>.lnk straight to the game's exe, so FUME need not be running.
    public static Dictionary<string, object?> Create(Db db, string appid, int? index)
    {
        var game = db.One("SELECT * FROM games WHERE appid = ?", appid);
        if (game == null || (game.SN("install_path") ?? "") == "") return new() { ["error"] = "Game not installed" };
        var list = CommandList(game);
        if (index == null && list.Count > 1) return new() { ["choose"] = list.Select(x => new Dictionary<string, object?> { ["index"] = x.index, ["label"] = x.label }).ToList() };
        var idx = index ?? -1;
        var (exe, args, _, _) = GameUtil.ResolveCommand(game, ManifestOf(game), idx, "", "");
        if (exe == "" || !File.Exists(exe)) return new() { ["error"] = "Game executable not found" };
        var label = list.Count > 1 ? list.FirstOrDefault(x => x.index == idx).label : "";
        var gname = game.S("name");
        var name = GameUtil.SafeFilename(!string.IsNullOrEmpty(label) ? $"{gname} - {label}" : gname);
        if (name == "") name = "Game";
        var file = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), name + ".lnk");
        try
        {
            var t = Type.GetTypeFromProgID("WScript.Shell")!;
            dynamic sh = Activator.CreateInstance(t)!;
            dynamic lnk = sh.CreateShortcut(file);
            var run = InstallSteps.Interpreter(exe, args) ?? (exe, args);
            lnk.TargetPath = run.File; lnk.WorkingDirectory = Path.GetDirectoryName(exe); lnk.Arguments = run.Args; lnk.Description = gname; lnk.IconLocation = run.File + ",0";
            lnk.Save();
        }
        catch { return new() { ["error"] = "Could not write the shortcut" }; }
        return new() { ["path"] = file };
    }
}
