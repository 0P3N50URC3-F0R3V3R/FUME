using System.Text.Json;
using System.Text.Json.Nodes;

namespace Fume;

public static class Api
{
    static Result NotAuth() => Result.OfJson(new { success = false, error = "Not authenticated" }, 401);
    static Result Err(int status, string error) => Result.OfJson(new { success = false, error }, status);
    static Dictionary<string, object?> D(params (string k, object? v)[] kv) => kv.ToDictionary(x => x.k, x => x.v);
    static string Str(JsonNode? n) => GameUtil.Str(n);

    static void Any(Router r, string name, Func<Ctx, Task<Result>> h) => r.Add(["*"], $"/api/{name}.php", h);
    static void Any(Router r, string name, Func<Ctx, Result> h) => r.Add(["*"], $"/api/{name}.php", h);

    static Func<string, byte[]?> Embedded = _ => null;
    public static void SetEmbedded(Func<string, byte[]?> f) => Embedded = f;

    public static void Register(Router r)
    {
        r.Get("/data_proxy.php", c => GameUtil.ServeData(c, Embedded));

        Any(r, "app_setting", c =>
        {
            var key = (c.Query.GetValueOrDefault("key") ?? "").Trim();
            if (key == "") return Result.OfJson(new { value = (string?)null });
            var row = c.Db.One("SELECT value FROM app_settings WHERE key = ? LIMIT 1", key);
            return Result.OfJson(D(("key", key), ("value", row == null ? null : row["value"]?.ToString() ?? "")));
        });

        Any(r, "me", c =>
        {
            var u = c.Db.One("SELECT steam_id, username, persona_name FROM users WHERE is_active = 1 LIMIT 1");
            return Result.OfJson(u == null ? D(("steam_id", null), ("username", null), ("persona_name", null)) : u);
        });

        Any(r, "exit", c =>
        {
            if (c.User == null) return new Result { Status = 401 };
            Task.Delay(100).ContinueWith(_ => c.Svc.Quit());
            return Result.OfJson(new { success = true });
        });

        Any(r, "server_status", async c =>
        {
            if (c.User == null) return NotAuth();
            var t0 = Environment.TickCount64;
            var info = await GameSync.RemoteGet(c.Svc, "/api.php?action=ping", 3000);
            var latency = Environment.TickCount64 - t0;
            if (info != null)
            {
                var v = info["version"];
                return Result.OfJson(D(("success", true), ("online", true), ("version", v == null ? "unknown" : Str(v)), ("latency_ms", latency)));
            }
            return Result.OfJson(D(("success", true), ("online", false), ("error", "Server unreachable"), ("latency_ms", latency)));
        });

        Any(r, "server_news", async c =>
        {
            if (c.User == null) return NotAuth();
            var body = await GameSync.RemoteGet(c.Svc, "/api.php?action=news&limit=20", 3000);
            if (body == null) return Result.OfJson(D(("success", false), ("online", false), ("news", new JsonArray())));
            return Result.OfJson(D(("success", true), ("news", body["news"]?.DeepClone() ?? new JsonArray())));
        });

        Any(r, "store_list", StoreList);
        Any(r, "installed_games", c => Result.OfJson(new
        {
            games = c.Db.All("SELECT appid, name, exe_path, install_path FROM games WHERE exe_path IS NOT NULL AND exe_path != '' AND COALESCE(install_path, '') != '' AND hidden = 0"),
        }));
        Any(r, "games", Games);

        Any(r, "sync_games", SyncGames);
        Any(r, "refresh_library", async c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            try
            {
                var res = await GameSync.RefreshLibrary(c.Svc);
                if (res == null) return Err(502, "Cannot reach the server; nothing was refreshed");
                res["success"] = true;
                return Result.OfJson(res);
            }
            catch (Exception e) { Log.Error("api/refresh_library: " + e.Message); return Err(500, e.Message); }
        });
        Any(r, "cache_metadata", async c =>
        {
            if (c.User == null) return NotAuth();
            var only = (c.Query.GetValueOrDefault("appid") ?? "").Trim();
            var games = only != "" ? c.Db.All("SELECT * FROM games WHERE appid = ?", only) : c.Db.All("SELECT * FROM games WHERE metadata_cached = 0 OR metadata_cached IS NULL");
            int cached = 0; var errors = new List<string>();
            foreach (var g in games)
            {
                var (ok, errs) = await GameSync.CacheGame(c.Svc, g.S("appid"));
                if (ok) cached++;
                errors.AddRange(errs);
            }
            return Result.OfJson(D(("success", true), ("cached", cached), ("errors", errors), ("total", games.Count)));
        });

        Any(r, "notif_count", c => Result.OfJson(new { unread = c.Db.Count("SELECT COUNT(*) AS n FROM notifications WHERE is_read = 0") }));
        Any(r, "notif_recent", c =>
        {
            if (c.User == null) return NotAuth();
            return Result.OfJson(D(("success", true), ("notifications", Notifs(c.Db.All("SELECT id, type, data_json, timestamp FROM notifications WHERE id > ? ORDER BY id DESC LIMIT 20", long.TryParse(c.Db.Get("notif_cleared_id", "0"), out var cleared) ? cleared : 0)))));
        });
        Any(r, "notif_clear", c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            c.Db.Set("notif_cleared_id", c.Db.Count("SELECT COALESCE(MAX(id), 0) AS last FROM notifications").ToString());
            c.Db.Exec("UPDATE notifications SET is_read = 1 WHERE is_read = 0");
            return Result.OfJson(new { success = true });
        });
        Any(r, "notif_stream", c =>
        {
            if (c.User == null) return new Result { Status = 401 };
            var rows = c.Db.All("SELECT id, type, data_json, timestamp FROM notifications WHERE is_read = 0 ORDER BY id ASC LIMIT 50");
            if (rows.Count > 0) { c.Db.Exec($"UPDATE notifications SET is_read = 1 WHERE id IN ({string.Join(",", rows.Select(x => x.L("id")))})"); }
            return Result.OfJson(new { notifications = Notifs(rows) });
        });
        Any(r, "tray_seen", c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            var what = c.Field("what");
            if (what is not ("downloads" or "uploads")) return Result.OfJson(new { success = false });
            c.Svc.TraySeen(what);
            return Result.OfJson(new { success = true });
        });
        Any(r, "chat_unread", c =>
        {
            if (c.User == null) return NotAuth();
            // Which conversation a received message belongs to: '' is the LAN broadcast.
            const string conversation = "CASE WHEN to_steam_id IN ('', 'gbe_broadcast') THEN '' ELSE from_steam_id END";
            const string unread = "is_read = 0 AND is_outgoing = 0";
            if (c.Method == "POST")
            {
                var changed = c.Query.TryGetValue("with", out var one)
                    ? c.Db.Run($"UPDATE chat_messages SET is_read = 1 WHERE {unread} AND {conversation} = ?", one)
                    : c.Db.Run($"UPDATE chat_messages SET is_read = 1 WHERE {unread}");
                if (changed > 0) c.Svc.Push("chat_read", new { });
            }
            else if (c.Method != "GET") return Err(405, "Method not allowed");
            var rows = c.Db.All($"SELECT {conversation} AS sid, COUNT(*) AS n FROM chat_messages WHERE {unread} GROUP BY sid");
            return Result.OfJson(D(("success", true), ("unread", rows.Sum(x => x.L("n"))), ("by", rows.ToDictionary(x => x.S("sid"), x => x.L("n")))));
        });
        Any(r, "friends_list", FriendsList);
        GameApi.Register(r);
        ApiMore.Register(r);
    }

    static List<Dictionary<string, object?>> Notifs(List<Row> rows) => rows.Select(x =>
    {
        JsonNode? data = null;
        try { data = JsonNode.Parse(x.SN("data_json") ?? ""); } catch { }
        return D(("id", x["id"]), ("type", x["type"]), ("data", data), ("timestamp", x["timestamp"] ?? 0L));
    }).ToList();

    static Result FriendsList(Ctx c)
    {
        if (c.User == null) return NotAuth();
        var friends = c.Db.All("SELECT * FROM friends ORDER BY is_pinned DESC, display_name");
        var lan = c.Db.All("SELECT steam_id, persona_name, status, current_appid, current_game, ip_address FROM lan_players WHERE last_seen >= ?", Util.Now() - 30);
        var bySid = lan.ToDictionary(l => l.S("steam_id"), l => l);
        foreach (var f in friends)
        {
            if (bySid.TryGetValue(f.S("steam_id"), out var l))
            {
                f["online"] = true; f["status"] = l["status"]; f["current_appid"] = l["current_appid"]; f["current_game"] = l["current_game"]; f["ip_address"] = l["ip_address"];
            }
            else { f["online"] = false; f["status"] = "offline"; }
        }
        return Result.OfJson(D(("success", true), ("friends", friends), ("lan", lan)));
    }

    static JsonArray ValidDepots(JsonNode? n) => new(((n as JsonArray) ?? []).OfType<JsonObject>().Where(g => GameUtil.IsAppId(g["appid"] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null)).Select(g => (JsonNode)g.DeepClone()).ToArray());

    static async Task<Result> StoreList(Ctx c)
    {
        if (c.User == null) return NotAuth();
        var db = c.Db;
        try
        {
            var installed = db.All("SELECT appid FROM games WHERE exe_path IS NOT NULL AND exe_path != '' AND COALESCE(install_path, '') != '' AND hidden = 0").Select(x => x.S("appid")).ToHashSet();
            JsonArray Mark(JsonArray games)
            {
                foreach (var g in games.OfType<JsonObject>()) g["installed"] = installed.Contains(g["appid"] == null ? "" : Str(g["appid"]));
                return games;
            }
            string CachedFor(string u) => u != "" && db.Get("store_cache_url", "") == u ? db.Get("store_cache_data", "") : "";
            JsonArray Decode(string data)
            {
                try
                {
                    var off = GameUtil.UnavailableSet(db);
                    return new(ValidDepots(JsonNode.Parse(data)).Where(g => !off.Contains(Str(g!["appid"]))).Select(g => g!.DeepClone()).ToArray());
                }
                catch { return []; }
            }
            var url = c.Svc.Remote?.Url ?? db.Get("server_url", "").TrimEnd('/');
            long.TryParse(db.Get("store_cache_ts", "0"), out var cacheTs);
            var cacheData = CachedFor(url);
            if (cacheData != "" && Util.Now() - cacheTs < 60) return Result.OfJson(D(("success", true), ("online", true), ("games", Mark(Decode(cacheData)))));

            var body = await GameSync.RemoteGet(c.Svc, "/api.php?action=depot_list", 3000);
            if (body == null)
            {
                var stale = CachedFor(c.Svc.Remote?.Url ?? "");
                if (stale != "") return Result.OfJson(D(("success", true), ("online", false), ("stale", true), ("games", Mark(Decode(stale)))));
                using var res = c.Svc.Remote == null ? null : await c.Svc.Remote.Request("/api.php?action=depot_list");
                var refusal = res == null ? "" : await GameUtil.RefusalMessage(res);
                return Result.OfJson(D(("success", false), ("online", false), ("error", refusal.Length > 0 ? refusal : "Server unreachable")));
            }
            var games = Mark(ValidDepots(body["games"]));
            GameUtil.RememberUnavailable(db, body["unavailable"]);
            db.Set("store_cache_url", url);
            db.Set("store_cache_data", games.ToJsonString());
            db.Set("store_cache_ts", Util.Now().ToString());
            return Result.OfJson(D(("success", true), ("online", true), ("games", games)));
        }
        catch (Exception e) { return Result.OfJson(D(("success", false), ("online", false), ("error", e.Message))); }
    }

    static async Task<Result> Games(Ctx c)
    {
        if (c.User == null) return NotAuth();
        var showHidden = c.Query.GetValueOrDefault("show_hidden") == "1";
        var filter = (c.Query.GetValueOrDefault("appid") ?? "").Trim();
        try
        {
            var sql = @"SELECT id, appid, name, install_path, exe_path, cover_path, background_path, icon_path, logo_path, banner_path, playtime_minutes,
                last_played, hidden, version, description, genre, dev, release_year, metadata_cached, update_available, incomplete, build_id, favorite, category, kind FROM games";
            var where = new List<string>(); var prm = new List<object?>();
            if (!showHidden && filter == "") where.Add("hidden = 0");
            if (filter != "") { where.Add("appid = ?"); prm.Add(filter); }
            if (where.Count > 0) sql += " WHERE " + string.Join(" AND ", where);
            sql += " ORDER BY last_played DESC NULLS LAST, name COLLATE NOCASE";
            var rows = c.Db.All(sql, prm.ToArray());
            if (filter == "")
            {
                var off = GameUtil.UnavailableSet(c.Db);
                rows.RemoveAll(g => g.S("install_path") == "" && off.Contains(g.S("appid")));
            }
            var missing = await Task.WhenAll(rows.Select(g => GameUtil.ExeMissing(c.Db, g.S("appid"))));
            for (int i = 0; i < rows.Count; i++)
            {
                var g = rows[i];
                g["exe_missing"] = missing[i];
                g["from_build"] = !string.IsNullOrEmpty(g.SN("build_id"));
                // A game is the usual thing: only a tool says what it is.
                if (g.SN("kind") != "tool") g.Remove("kind");
                g.Remove("build_id");
                var appid = GameUtil.UrlEncode(g.S("appid"));
                g["playtime_formatted"] = GameUtil.FormatMinutes(g.L("playtime_minutes"));
                foreach (var t in new[] { "cover", "icon", "background", "logo", "banner" }) g[t + "_url"] = $"/data_proxy.php?type={t}&appid={appid}";
                if (GameUtil.GameImage(g.S("appid"), "depth") != null) g["depth_url"] = $"/data_proxy.php?type=depth&appid={appid}";
                if (filter == "") continue;
                var shots = GameUtil.Screenshots.Where(t => GameUtil.GameImage(g.S("appid"), t) != null).ToList();
                if (shots.Count > 0) g["screenshots"] = shots.Select(t => $"/data_proxy.php?type={t}&appid={appid}").ToList();
            }
            return Result.OfJson(D(("success", true), ("games", rows)));
        }
        catch (Exception e) { Log.Error("api/games: " + e.Message); return Err(500, e.Message); }
    }

    static async Task<Result> SyncGames(Ctx c)
    {
        if (c.User == null) return NotAuth();
        try
        {
            if (c.Query.GetValueOrDefault("appid") is { Length: > 0 } one)
                return Result.OfJson(D(("success", true), ("updates", await GameSync.RefreshManifests(c.Svc, only: one))));
            var body = await GameSync.RemoteGet(c.Svc, "/api.php?action=depot_list", 10_000);
            if (body == null) return Err(502, "Server unreachable (0)");
            var entries = ((body["games"] as JsonArray) ?? []).OfType<JsonObject>().ToList();
            var installed = c.Db.All("SELECT appid FROM games").Select(x => x.S("appid")).ToList();
            var have = installed.ToHashSet();
            // A server from before tools says nothing about the kind: what is known stays.
            foreach (var g in entries)
                if (have.Contains(Str(g["appid"])) && Str(g["kind"]) is "tool" or "game")
                    c.Db.Run("UPDATE games SET kind = ? WHERE appid = ?", Str(g["kind"]), Str(g["appid"]));
            var fresh = entries.Where(g => g["appid"] != null && Str(g["appid"]) != "" && !have.Contains(Str(g["appid"]))).Select(g => g.DeepClone()).ToList();
            var updates = await GameSync.RefreshManifests(c.Svc);
            return Result.OfJson(D(("success", true), ("new_available", fresh), ("installed", installed.Select(a => D(("appid", a))).ToList()),
                ("total_remote", entries.Count), ("updates", updates)));
        }
        catch (Exception e) { Log.Error("api/sync_games: " + e.Message); return Err(500, e.Message); }
    }
}
