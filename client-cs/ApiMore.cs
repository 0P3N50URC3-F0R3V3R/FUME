using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

public static class ApiMore
{
    static Result NotAuth() => Result.OfJson(new { success = false, error = "Not authenticated" }, 401);
    static Result Err(int status, string error) => Result.OfJson(new { success = false, error }, status);

    static void Any(Router r, string name, Func<Ctx, Result> h) => r.Add(["*"], $"/api/{name}.php", h);

    public static void Register(Router r)
    {
        Any(r, "friend_add", c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            var sid = c.Field("steam_id").Trim(); var name = c.Field("display_name").Trim();
            if (sid == "" || name == "") return Err(400, "steam_id and display_name required");
            if (!Regex.IsMatch(sid, "^[0-9]{1,20}$")) return Err(400, "Steam ID must be 1-20 digits");
            try
            {
                c.Db.Run(@"INSERT INTO friends (steam_id, display_name, added_date, is_pinned) VALUES (?, ?, ?, 0)
                    ON CONFLICT(steam_id) DO UPDATE SET display_name = excluded.display_name", sid, name, Util.Now());
                Log.Info($"Friend added: {name} ({sid})");
                return Result.OfJson(new { success = true });
            }
            catch (Exception e) { Log.Error("api/friend_add: " + e.Message); return Err(500, e.Message); }
        });

        Any(r, "friend_pin", c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            c.Db.Run("UPDATE friends SET is_pinned = ? WHERE steam_id = ?", c.Field("pinned") == "1" ? 1 : 0, c.Field("steam_id"));
            return Result.OfJson(new { success = true });
        });
        Any(r, "friend_remove", c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            if (c.User == null) return NotAuth();
            var sid = c.Field("steam_id").Trim();
            if (sid == "") return Err(400, "Missing steam_id");
            try { return Result.OfJson(new { success = true, removed = c.Db.Run("DELETE FROM friends WHERE steam_id = ?", sid) > 0 ? 1 : 0 }); }
            catch (Exception e) { Log.Error("api/friend_remove: " + e.Message); return Err(500, e.Message); }
        });

        Any(r, "players", c =>
        {
            if (c.User == null) return NotAuth();
            var now = Util.Now();
            var rows = c.Db.All(@"SELECT steam_id, username, persona_name, status, current_appid, current_game, ip_address, last_seen
                FROM lan_players WHERE last_seen >= ? ORDER BY persona_name COLLATE NOCASE", now - 30);
            return Result.OfJson(new { success = true, players = rows, now });
        });

        Any(r, "logs_tail", c =>
        {
            if (c.User == null) return NotAuth();
            var file = Path.Combine(Paths.DataDir, "fume.log");
            if (c.Query.ContainsKey("clear"))
            {
                try { File.WriteAllText(file, ""); } catch { }
                return Result.OfJson(new { success = true, lines = Array.Empty<string>() });
            }
            var n = Math.Max(50, Math.Min(2000, int.TryParse(c.Query.GetValueOrDefault("lines", "200"), out var l) ? l : 200));
            string text;
            try { using var fs = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete); using var sr = new StreamReader(fs); text = sr.ReadToEnd(); }
            catch { return Result.OfJson(new { success = true, lines = Array.Empty<string>() }); }
            var lines = text.Split('\n').Select(x => x.TrimEnd('\r')).Where(x => x != "").ToList();
            return Result.OfJson(new { success = true, lines = lines.TakeLast(n).ToList(), total = lines.Count });
        });

        ApiChat.Register(r);
        UpdateService.Register(r);
        PagesAdmin.Register(r);
        Any(r, "settings_save", PagesSettings.Save);
        Any(r, "profile_update", PagesProfile.ProfileUpdate);
        Any(r, "server_identity", c =>
        {
            if (c.User == null) return NotAuth();
            var remote = c.Svc.Remote;
            if (c.Method == "GET") return Result.OfJson(new { success = true, mismatch = remote?.Identity is { } m ? new { url = m.Url, pinned = m.Pinned, seen = m.Seen } : null });
            if (c.Method != "POST") return Err(405, "Method not allowed");
            if (c.Field("action") != "trust") return Err(400, "Unknown action");
            if (remote == null || !remote.TrustIdentity(c.Field("seen"))) return Err(409, "The server identity is not the one shown. Reload the page.");
            return Result.OfJson(new { success = true });
        });
    }
}

public static class ApiChat
{
    static Result? Players(Ctx c) => c.User == null ? NotAuth()
        : c.Svc.Account?.GetStatus().SignedIn != true ? Result.OfJson(new { success = false, error = "Sign in to your server account to see the players" }) : null;
    static string PlayerId(Ctx c) => new(c.Query.GetValueOrDefault("id", "").Where(char.IsAsciiDigit).ToArray());

    static Result NotAuth() => Result.OfJson(new { success = false, error = "Not authenticated" }, 401);
    static Result Err(int status, string error) => Result.OfJson(new { success = false, error }, status);
    static void Any(Router r, string name, Func<Ctx, Task<Result>> h) => r.Add(["*"], $"/api/{name}.php", h);
    static void Any(Router r, string name, Func<Ctx, Result> h) => r.Add(["*"], $"/api/{name}.php", h);

    const long MaxAttachment = 50 * 1024 * 1024;
    const string Broadcast = "255.255.255.255";
    public const string ChatColumns = "id, from_steam_id, from_name, to_steam_id, message, timestamp, is_outgoing, attachment_type, attachment_name";

    static string[] Ips(string? s) => System.Text.RegularExpressions.Regex.Split(s ?? "", @"[\s,;]+").Select(x => x.Trim()).Where(x => x != "").ToArray();

    // Legacy local attachments are only removed when they live under the data directory.
    static void RemoveContained(string p)
    {
        try { if (File.Exists(p) && Fs.SameOrInside(Fs.Canonical(p), Fs.Canonical(Paths.DataDir))) File.Delete(p); } catch { }
    }

    public static void DeleteChatMessage(Db db, Action<string, object?> push, long id)
    {
        var r = db.One("SELECT attachment_path FROM chat_messages WHERE id = ?", id);
        if (r != null && (r.SN("attachment_path") ?? "") != "") RemoveContained(r.S("attachment_path"));
        db.Run("DELETE FROM chat_messages WHERE id = ?", id);
        push("chat_delete", new Dictionary<string, object?> { ["id"] = id });
    }

    // Admin delete pushed by the server: only the sender's own outgoing row may go.
    public static void DeleteOwnChatMessage(Db db, Action<string, object?> push, long id, string fromSteamId)
    {
        var user = Auth.CurrentUser(db);
        if (user == null || fromSteamId == "" || fromSteamId != user.S("steam_id")) return;
        if (db.Any("SELECT 1 FROM chat_messages WHERE id = ? AND is_outgoing = 1 AND from_steam_id = ?", id, fromSteamId)) DeleteChatMessage(db, push, id);
    }

    static async Task<Dictionary<string, string>?> ChatAuth(Ctx c) => c.Svc.Remote != null && await c.Svc.Remote.ChatNeedsSignIn() ? c.Svc.Account?.AuthHeaders() : null;

    public static void Register(Router r)
    {
        Any(r, "chat_send", async c =>
        {
            if (c.Method != "POST") return Err(405, "POST required");
            var user = c.User; if (user == null) return NotAuth();
            var msg = c.Field("message").Trim(); var toSid = c.Field("to_steam_id").Trim();
            var steamId = user.S("steam_id"); var fromName = Identity.DisplayName(user);
            string? attachPath = null, attachType = null, attachName = null;
            if (c.Files.TryGetValue("attachment", out var file))
            {
                if (file.Data.Length > MaxAttachment) return Err(400, "File too large (max 50 MB)");
                var orig = Path.GetFileName(file.Name.Replace('\\', '/'));
                var mime = file.Type != "" ? file.Type : "application/octet-stream";
                JsonObject? rd = null;
                try { rd = c.Svc.Remote == null ? null : await c.Svc.Remote.Upload("/api/attachment", new() { ["uploader"] = steamId }, orig, mime, file.Data, 30000, await ChatAuth(c)); } catch { }
                if (rd == null || !GameUtil.Truthy(rd["success"])) { Log.Error("chat_send: server upload failed: " + (GameUtil.Str(rd?["error"]) is { Length: > 0 } e ? e : "unknown")); return Err(500, "Attachment upload to server failed"); }
                attachPath = (c.Svc.Remote?.Url ?? "") + GameUtil.Str(rd["url"]); attachType = mime; attachName = orig;
                if (msg == "") msg = orig;
            }
            if (msg == "" && attachPath == null) return Err(400, "Empty message");
            try
            {
                var now = Util.Now();
                var msgId = c.Db.Run(@"INSERT INTO chat_messages (from_steam_id, from_name, to_steam_id, message, timestamp, is_read, is_outgoing, attachment_path, attachment_type, attachment_name)
                    VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?)", steamId, fromName, toSid, msg, now, attachPath, attachType, attachName);
                if (attachPath == null && c.Svc.Beacon != null)
                {
                    var targets = new List<string>();
                    if (toSid != "") { var ip = c.Db.One("SELECT ip_address FROM lan_players WHERE steam_id = ? LIMIT 1", toSid)?.S("ip_address") ?? ""; targets.Add(ip != "" ? ip : Broadcast); }
                    else targets.Add(Broadcast);
                    targets.AddRange(Ips(user.SN("vpn_ips")));
                    try
                    {
                        c.Svc.Beacon.SendChat(int.TryParse(c.Db.Get("beacon_port", "47585"), out var bp) ? bp : 47585, targets,
                            new Dictionary<string, object?> { ["type"] = "fume_chat", ["from_steam_id"] = steamId, ["from_name"] = fromName, ["to_steam_id"] = toSid, ["message"] = msg, ["ts"] = now });
                    }
                    catch { }
                }
                try
                {
                    if (c.Svc.Remote != null)
                        await c.Svc.Remote.PostJson("/api/chat_message", new Dictionary<string, object?>
                        { ["client_id"] = msgId, ["from_steam_id"] = steamId, ["from_name"] = fromName, ["to_steam_id"] = toSid, ["message"] = msg, ["attachment_url"] = attachPath ?? "", ["attachment_name"] = attachName ?? "" },
                            3000, await ChatAuth(c));
                }
                catch { }
                c.Svc.Push("chat", c.Db.One($"SELECT {ChatColumns} FROM chat_messages WHERE id = ?", msgId));
                return Result.OfJson(new { success = true, id = msgId, timestamp = now, from_name = fromName });
            }
            catch (Exception e) { Log.Error("api/chat_send: " + e.Message); return Err(500, e.Message); }
        });

        Any(r, "chat_stream", c =>
        {
            if (c.User == null) return new Result { Status = 401 };
            long.TryParse(c.Query.GetValueOrDefault("since", ""), out var since); if (!c.Query.ContainsKey("since")) since = Util.Now() - 3600;
            var withSid = c.Query.GetValueOrDefault("with", "").Trim();
            var sql = "SELECT id, from_steam_id, from_name, to_steam_id, message, timestamp, is_outgoing, attachment_type, attachment_name FROM chat_messages WHERE timestamp > ?";
            var ps = new List<object?> { since };
            if (withSid != "") { sql += " AND (from_steam_id = ? OR to_steam_id = ?)"; ps.Add(withSid); ps.Add(withSid); }
            else sql += " AND (to_steam_id = '' OR to_steam_id = 'gbe_broadcast')";
            // The newest 100, oldest first.
            sql += " ORDER BY timestamp DESC, id DESC LIMIT 100";
            var rows = c.Db.All(sql, [.. ps]);
            rows.Reverse();
            return Result.OfJson(new { messages = rows, since = rows.Count > 0 ? rows[^1].L("timestamp") : since });
        });

        Any(r, "chat_delete", c =>
        {
            long.TryParse(c.Query.GetValueOrDefault("id", "0"), out var id);
            if (id <= 0) return Result.OfJson(new { ok = false });
            DeleteChatMessage(c.Db, c.Svc.Push, id);
            return Result.OfJson(new { ok = true });
        });

        Any(r, "chat_attachment", c =>
        {
            if (c.User == null) return new Result { Status = 401 };
            long.TryParse(c.Query.GetValueOrDefault("id", "0"), out var id);
            if (id <= 0) return new Result { Status = 400 };
            var row = c.Db.One("SELECT attachment_path, attachment_type, attachment_name FROM chat_messages WHERE id = ?", id);
            var ap = row?.SN("attachment_path") ?? "";
            if (row == null || ap == "") return new Result { Status = 404 };
            if (ap.StartsWith("http://") || ap.StartsWith("https://")) return Result.Redirect(ap);
            byte[] data;
            try
            {
                if (!File.Exists(ap) || !Fs.SameOrInside(Fs.Canonical(ap), Fs.Canonical(Paths.DataDir))) return new Result { Status = 404 };
                data = File.ReadAllBytes(ap);
            }
            catch { return new Result { Status = 404 }; }
            var name = row.SN("attachment_name") is { Length: > 0 } n ? n : Path.GetFileName(ap);
            return new Result
            {
                Bytes = data, ContentType = row.SN("attachment_type") is { Length: > 0 } t ? t : "application/octet-stream",
                Headers = new() { ["Content-Disposition"] = $"inline; filename=\"{name.Replace("\"", "")}\"", ["Cache-Control"] = "private, max-age=86400" },
            };
        });

        Any(r, "server_account", async c =>
        {
            if (c.User == null) return NotAuth();
            var account = c.Svc.Account; if (account == null) return Err(503, "Server accounts are not available");
            Dictionary<string, object?> Reply(bool pending = false)
            {
                var s = account.GetStatus();
                var o = new Dictionary<string, object?> { ["success"] = true, ["url"] = s.Url, ["signedIn"] = s.SignedIn, ["username"] = s.Username, ["role"] = s.Role };
                if (pending) o["pending"] = true;
                return o;
            }
            if (c.Method == "GET" && c.Query.GetValueOrDefault("check") == "name")
            {
                // Is the local username someone's account on a server this player has never signed in to?
                var at = account.GetStatus(); var name = c.User.S("username");
                if (at.Url == "" || at.SignedIn || ReadOnly.On(c.Db) || account.IsMine(name) || account.List().Any(x => (string?)x["url"] == at.Url)) return Result.OfJson(new { success = true, taken = false });
                return Result.OfJson(new { success = true, taken = await account.NameTaken(name, cached: true), url = at.Url, name });
            }
            if (c.Method == "GET") { await account.Refresh(); return Result.OfJson(Reply()); }
            if (c.Method != "POST") return Err(405, "Method not allowed");
            var action = c.Field("action");
            if (action == "logout") { await account.SignOut(); return Result.OfJson(Reply()); }
            if (action is not ("login" or "register")) return Err(400, "Unknown action");
            var username = c.Field("username").Trim(); var password = c.Field("password");
            if (action == "login") { var (ok, error) = await account.SignIn(username, password, c.Field("remember") is not ("" or "false" or "False" or "0")); if (ok) { c.Db.Set("read_only", "0"); _ = c.Svc.Profile?.Sync(restore: true); } return ok ? Result.OfJson(Reply()) : Result.OfJson(new { success = false, error }); }
            var rr = await account.Register(username, password, c.Field("remember") is not ("" or "false" or "False" or "0"));
            if (rr.ok && !rr.pending) { c.Db.Set("read_only", "0"); _ = c.Svc.Profile?.Sync(restore: true); }
            return rr.ok ? Result.OfJson(Reply(rr.pending)) : Result.OfJson(new { success = false, error = rr.error });
        });

        Any(r, "users", async c =>
        {
            if (Players(c) is { } refused) return refused;
            var id = PlayerId(c);
            var res = await c.Svc.Account!.Call(id != "" ? $"/api/users/{id}" : "/api/users?q=" + Uri.EscapeDataString(c.Query.GetValueOrDefault("q", "").Trim()));
            if (res == null) return Result.OfJson(new { success = false, error = "Server is not reachable" });
            // Only the list itself: a 404 for one player is the server saying it does not know them.
            if (id == "" && res.Status == 404) return Result.OfJson(new { success = false, error = "This server is too old for the player list. Update the server." });
            if (!GameUtil.Truthy(res.Data["success"]))
                return Result.OfJson(new { success = false, error = GameUtil.Str(res.Data["error"]) is { Length: > 0 } m ? m : $"Server error {res.Status}" });
            return Result.OfJson(res.Data);
        });
        Any(r, "user_avatar", async c =>
        {
            if (Players(c) is { } refused) return refused;
            using var res = await c.Svc.Account!.Download($"/api/users/{PlayerId(c)}/avatar");
            if (res is not { IsSuccessStatusCode: true }) return Err(404, "No avatar");
            var type = res.Content.Headers.ContentType?.MediaType ?? "";
            var result = new Result { Bytes = await res.Content.ReadAsByteArrayAsync(), ContentType = type is "image/png" or "image/jpeg" or "image/gif" or "image/webp" ? type : "application/octet-stream" };
            result.Headers["X-Content-Type-Options"] = "nosniff";
            return result;
        });

        Any(r, "server_switch", c =>
        {
            if (c.User == null) return NotAuth();
            var account = c.Svc.Account; if (account == null) return Err(503, "Server accounts are not available");
            if (c.Method == "GET") return Result.OfJson(new { success = true, servers = account.List() });
            if (c.Method != "POST") return Err(405, "Method not allowed");
            return account.SwitchTo(c.Field("url")) ? Result.OfJson(new { success = true }) : Err(400, "Unknown server");
        });

        Any(r, "discover", async c =>
        {
            if (c.User == null) return NotAuth();
            var targets = Ips(c.User.SN("vpn_ips")).Distinct().ToList();
            return Result.OfJson(new { success = true, servers = await Discover.Run(targets) });
        });

        r.Add(["POST"], "/api/ping.php", async c =>
        {
            if (c.User == null) return NotAuth();
            var target = c.Field("target").Trim();
            var ip = IsIPv4(target) ? target
                : c.Db.One("SELECT ip_address FROM lan_players WHERE persona_name = ? OR username = ? ORDER BY last_seen DESC", target, target)?.S("ip_address") ?? "";
            if (!IsIPv4(ip)) return Err(400, "Unknown target");
            try
            {
                var times = new List<long>();
                using var ping = new System.Net.NetworkInformation.Ping();
                for (var i = 0; i < 4; i++)
                {
                    var reply = await ping.SendPingAsync(System.Net.IPAddress.Parse(ip), 1000);
                    if (reply.Status == System.Net.NetworkInformation.IPStatus.Success) times.Add(reply.RoundtripTime);
                }
                var n = times.Count;
                return Result.OfJson(new
                {
                    success = true, ip, sent = 4, received = n,
                    min = n > 0 ? times.Min() : (long?)null, avg = n > 0 ? (long?)Math.Round(times.Average()) : null, max = n > 0 ? times.Max() : (long?)null,
                });
            }
            catch (Exception e) { Log.Error("api/ping: " + e.Message); return Err(500, e.Message); }
        });

        r.Add(["GET"], "/api/netdiag.php", async c =>
        {
            if (c.User == null) return NotAuth();
            var url = c.Svc.Remote?.Url ?? "";
            var t0 = Environment.TickCount64;
            var online = url != "" && await GameSync.RemoteGet(c.Svc, "/api.php?action=ping", 3000) != null;
            var latency = Environment.TickCount64 - t0;
            var targets = Ips(c.User.SN("vpn_ips")).Distinct().ToList();
            var addresses = System.Net.NetworkInformation.NetworkInterface.GetAllNetworkInterfaces()
                .Where(i => i.OperationalStatus == System.Net.NetworkInformation.OperationalStatus.Up && i.NetworkInterfaceType != System.Net.NetworkInformation.NetworkInterfaceType.Loopback)
                .SelectMany(i => i.GetIPProperties().UnicastAddresses)
                .Where(a => a.Address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
                .Select(a => a.Address.ToString()).ToList();
            var players = c.Db.All("SELECT 1 FROM lan_players WHERE last_seen >= ?", Util.Now() - 30).Count;
            return Result.OfJson(new { success = true, addresses, server = new { url, online, latency_ms = latency }, discovered = await Discover.Run(targets), players });
        });

        // Four numbers only: IPAddress.TryParse also takes "1" and "0x7f.1".
        static bool IsIPv4(string s) => System.Text.RegularExpressions.Regex.IsMatch(s, @"^((25[0-5]|2[0-4]\d|1?\d?\d)(\.|$)){4}(?<!\.)$");

        Any(r, "gbe_event", c =>
        {
            if (c.Method != "POST") return new Result { Status = 405 };
            var evt = c.Json is { } j ? JsonNode.Parse(j.GetRawText()) as JsonObject : null;
            return Result.OfJson(GbeEvents.Handle(c.Db, evt ?? [], c.Svc.Push));
        });
    }
}
