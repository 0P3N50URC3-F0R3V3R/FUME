using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Numerics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

// Everything a LAN peer sends is unauthenticated: shape, size and rate limits for it.
public static class Peers
{
    public const int MaxMessage = 2000, MaxName = 64, MaxGameName = 128, MoveGuardS = 30;

    public static bool IsSteamId(string? v) => v != null && Regex.IsMatch(v, @"^\d{1,20}$");
    // A person's SteamID64. A running game also announces game server ids of its own.
    public static bool IsPlayerId(string? v) => IsSteamId(v) && BigInteger.Parse(v!) >> 32 == 0x01100001;

    // By code points, so a surrogate pair is never split.
    public static string Clip(string s, int max)
    {
        if (s.Length <= max) return s;
        var sb = new StringBuilder(); var n = 0;
        foreach (var r in s.EnumerateRunes()) { if (n++ >= max) break; sb.Append(r.ToString()); }
        return sb.ToString();
    }

    public sealed class Limiter
    {
        readonly (double burst, double perSec) perIp, global;
        readonly int maxSources;
        readonly Dictionary<string, (double tokens, long at)> sources = [];
        (double tokens, long at) total;
        public Limiter((double, double)? perIp = null, (double, double)? global = null, int maxSources = 1024)
        {
            this.perIp = perIp ?? (20, 2); this.global = global ?? (60, 10); this.maxSources = maxSources;
            total = (this.global.burst, Environment.TickCount64);
        }

        static (double, long) Refill((double tokens, long at) b, (double burst, double perSec) rule, long t) =>
            (Math.Min(rule.burst, b.tokens + Math.Max(0, t - b.at) / 1000.0 * rule.perSec), t);

        public bool Allow(string ip)
        {
            lock (sources)
            {
                var t = Environment.TickCount64;
                if (!sources.TryGetValue(ip, out var b))
                {
                    if (sources.Count >= maxSources) sources.Clear();
                    b = (perIp.burst, t);
                }
                b = Refill(b, perIp, t);
                total = Refill(total, global, t);
                if (b.tokens < 1 || total.tokens < 1) { sources[ip] = b; return false; }
                b.tokens--; total.tokens--;
                sources[ip] = b;
                return true;
            }
        }
    }

    static readonly Dictionary<string, long> warned = [];

    // True when this sighting would move a friend who was just seen elsewhere. It is then ignored as a whole
    // (last_seen included), so DMs stay on the old address and a real move is accepted once that goes quiet.
    public static bool IsHijack(Db db, string steamId, string ip, long nowS)
    {
        var row = db.One("SELECT l.ip_address AS ip, l.last_seen AS seen FROM lan_players l JOIN friends f ON f.steam_id = l.steam_id WHERE l.steam_id = ?", steamId);
        if (row == null || (row.SN("ip") ?? "") == "" || row.S("ip") == ip || Math.Abs(nowS - row.L("seen")) >= MoveGuardS) return false;
        var key = $"{steamId} {ip}";
        lock (warned)
        {
            if (!(warned.TryGetValue(key, out var w) && nowS - w < MoveGuardS))
            {
                if (warned.Count >= 256) warned.Clear();
                warned[key] = nowS;
                Log.Warn($"friend {steamId} also announced from {ip}; keeping {row.S("ip")}");
            }
        }
        return true;
    }
}

public static class PlayerProfile
{
    const int MaxBio = 2000, MaxGames = 5;

    static long Count(JsonNode? n) => n is JsonValue v && (v.TryGetValue<long>(out var l) ? true : false) ? Math.Max(0, v.GetValue<long>()) : n is JsonValue d && d.TryGetValue<double>(out var x) ? Math.Max(0, (long)x) : 0;

    public sealed record Profile(string Bio, List<(string name, long minutes)> Games, long Total)
    {
        public JsonObject ToJson() => new()
        {
            ["bio"] = Bio,
            ["games"] = new JsonArray(Games.Select(g => (JsonNode)new JsonObject { ["name"] = g.name, ["minutes"] = g.minutes }).ToArray()),
            ["total"] = Total,
        };
    }

    public static Profile OwnProfile(Db db, Row user)
    {
        var games = db.All($"SELECT name, playtime_minutes AS minutes FROM games WHERE playtime_minutes > 0 AND COALESCE(hidden, 0) = 0 ORDER BY last_played DESC LIMIT {MaxGames}");
        var total = db.One("SELECT COALESCE(SUM(playtime_minutes), 0) AS n FROM games WHERE COALESCE(hidden, 0) = 0")?.L("n") ?? 0;
        return new(Peers.Clip(user.SN("custom_note") ?? "", MaxBio), games.Select(g => (Peers.Clip(g.S("name"), Peers.MaxGameName), Math.Max(0, g.L("minutes")))).ToList(), total);
    }

    // A peer's profile is untrusted: only the known fields, clipped.
    public static Profile? Clean(JsonNode? p)
    {
        if (p is not JsonObject o) return null;
        var games = (o["games"] as JsonArray ?? []).Take(MaxGames).OfType<JsonObject>().Select(g => (Peers.Clip(GameUtil.Str(g["name"]), Peers.MaxGameName), Count(g["minutes"]))).ToList();
        return new(Peers.Clip(GameUtil.Str(o["bio"]), MaxBio), games, Count(o["total"]));
    }

    public static void Save(Db db, string sid, string name, JsonNode? profile, long now)
    {
        var clean = Clean(profile);
        if (clean == null) return;
        db.Run(@"INSERT INTO player_profiles (steam_id, name, profile, seen) VALUES (?, ?, ?, ?)
            ON CONFLICT(steam_id) DO UPDATE SET name = excluded.name, profile = excluded.profile, seen = excluded.seen", sid, name, clean.ToJson().ToJsonString(), now);
    }

    public static (string name, long seen, Profile profile)? Load(Db db, string sid)
    {
        var row = db.One("SELECT * FROM player_profiles WHERE steam_id = ?", sid);
        if (row == null) return null;
        try { var p = Clean(JsonNode.Parse(row.S("profile"))); return p == null ? null : (row.S("name"), row.L("seen"), p); } catch { return null; }
    }
}

// Port of core/gbe_events.js.
public static class GbeEvents
{
    const int DedupWindowS = 5;
    const string ChatColumns = "id, from_steam_id, from_name, to_steam_id, message, timestamp, is_outgoing, attachment_type, attachment_name";

    static string Preview(string s, int n) => string.Concat(s.EnumerateRunes().Take(n).Select(r => r.ToString()));

    static string SenderName(Db db, string steamId) => db.One("SELECT persona_name FROM lan_players WHERE steam_id = ?", steamId)?.S("persona_name") ?? "Player " + (steamId.Length > 4 ? steamId[^4..] : steamId);

    public static void PushNotification(Db db, Action<string, object?> push, string type, object data, long ts)
    {
        var id = db.Run("INSERT INTO notifications (type, data_json, timestamp, is_read) VALUES (?,?,?,0)", type, JsonSerializer.Serialize(data), ts);
        push("notification", new Dictionary<string, object?> { ["id"] = id, ["type"] = type, ["data"] = data, ["timestamp"] = ts });
    }

    static long InsertChat(Db db, Action<string, object?> push, string from, string fromName, string message, long ts, string to = "gbe_broadcast")
    {
        var id = db.Run("INSERT INTO chat_messages (from_steam_id, from_name, to_steam_id, message, timestamp, is_read, is_outgoing) VALUES (?, ?, ?, ?, ?, 0, 0)", from, fromName, to, message, ts);
        push("chat", db.One($"SELECT {ChatColumns} FROM chat_messages WHERE id = ?", id));
        return id;
    }

    static string S(JsonNode? n) => GameUtil.Str(n);
    static long I(JsonNode? n) => n is JsonValue v && v.TryGetValue<long>(out var l) ? l : long.TryParse(S(n), out var p) ? p : 0;

    public static Dictionary<string, object?> Handle(Db db, JsonObject evt, Action<string, object?> push)
    {
        var now = Util.Now();
        var type = S(evt["type"]);
        switch (type)
        {
            case "peer_update":
            {
                var steamId = S(evt["steam_id"]); var appid = I(evt["appid"]); var ip = S(evt["ip"]);
                var name = S(evt["name"]) != "" ? S(evt["name"]) : null;
                if (steamId == "" || Peers.IsHijack(db, steamId, ip, now)) return new() { ["ok"] = false };
                var ex = db.One("SELECT persona_name, current_appid, current_game FROM lan_players WHERE steam_id = ?", steamId);
                var gameName = "";
                if (appid > 0)
                {
                    var g = db.One("SELECT name FROM games WHERE appid = ?", appid.ToString());
                    var announced = ex != null && ex.S("current_appid") == appid.ToString() ? ex.S("current_game") : "";
                    gameName = g != null ? g.S("name") : announced != "" ? announced : "App " + appid;
                }
                var persona = name ?? ex?.S("persona_name") ?? "Player";
                db.Run(@"INSERT INTO lan_players (steam_id, persona_name, status, current_appid, current_game, ip_address, last_seen)
                    VALUES (?, ?, 'online', ?, ?, ?, ?)
                    ON CONFLICT(steam_id) DO UPDATE SET persona_name = COALESCE(?, persona_name), current_appid = ?, current_game = ?, ip_address = ?, last_seen = ?",
                    steamId, persona, appid.ToString(), gameName, ip, now, name, appid.ToString(), gameName, ip, now);
                push("gbe_peer_update", new Dictionary<string, object?> { ["steam_id"] = steamId, ["appid"] = appid, ["ip"] = ip });
                return new() { ["ok"] = true };
            }
            case "chat":
            {
                var from = S(evt["from_steam_id"]);
                var message = S(evt["message"]);
                if (from == "" || message == "") return new() { ["ok"] = false };
                var dup = db.One("SELECT id FROM chat_messages WHERE from_steam_id = ? AND timestamp BETWEEN ? AND ? AND message = ? ORDER BY id LIMIT 1", from, now - DedupWindowS, now + DedupWindowS, message);
                if (dup != null) return new() { ["ok"] = true, ["id"] = dup["id"] };
                var verbatim = evt["from_name"] != null; var peerChat = evt["to_steam_id"] != null;
                var to = peerChat ? S(evt["to_steam_id"]) : "gbe_broadcast";
                var fromName = verbatim ? S(evt["from_name"]) : SenderName(db, from);
                var id = InsertChat(db, push, from, verbatim || peerChat ? fromName : fromName + " (in-game)", message, now, to);
                PushNotification(db, push, "message", new Dictionary<string, object?> { ["from"] = fromName, ["preview"] = Preview(message, 40) }, now);
                push("gbe_chat", new Dictionary<string, object?> { ["from_steam_id"] = from, ["message"] = message, ["timestamp"] = now, ["db_id"] = id });
                return new() { ["ok"] = true, ["id"] = id };
            }
            case "invite":
            {
                var from = S(evt["from_steam_id"]);
                var inviteType = evt["invite_type"] == null ? "lobby" : S(evt["invite_type"]);
                var lobbyId = S(evt["lobby_id"]); var connect = S(evt["connect_str"]); var fromIp = S(evt["from_ip"]);
                if (from == "") return new() { ["ok"] = false };
                var fromName = SenderName(db, from);
                PushNotification(db, push, "invite", new Dictionary<string, object?>
                { ["from"] = fromName, ["from_steam_id"] = from, ["from_ip"] = fromIp, ["invite_type"] = inviteType, ["lobby_id"] = lobbyId, ["connect_str"] = connect }, now);
                var text = inviteType == "lobby" ? $"[LOBBY INVITE] Join lobby: {lobbyId}" : $"[GAME INVITE] Connect: {connect}";
                InsertChat(db, push, from, fromName + " (invite)", text, now);
                push("gbe_invite", new Dictionary<string, object?>
                { ["from"] = fromName, ["from_steam_id"] = from, ["type"] = inviteType, ["lobby_id"] = lobbyId, ["connect_str"] = connect, ["timestamp"] = now });
                return new() { ["ok"] = true };
            }
            case "my_game":
                db.Set("current_game_appid", I(evt["appid"]).ToString());
                db.Set("current_game_name", S(evt["name"]));
                return new() { ["ok"] = true };
            default: return new() { ["ok"] = false, ["error"] = "Unknown type: " + type };
        }
    }
}

// LAN presence over UDP JSON datagrams (port of net/beacon.js).
public sealed class Beacon : IDisposable
{
    const string BroadcastIp = "255.255.255.255";
    const int StaleAfterS = 30;

    readonly Db db; readonly Action<string, object?> push;
    readonly int port; readonly int interval;
    readonly UdpClient sock;
    readonly Peers.Limiter limiter = new(), presence = new((20, 5), (300, 100));
    readonly System.Threading.Timer bTimer, pTimer;
    readonly CancellationTokenSource cts = new();
    (string appid, string name) running = ("0", "");
    volatile bool closed;

    static string[] SplitIps(string s) => Regex.Split(s ?? "", @"[\s,;]+").Select(x => x.Trim()).Where(x => x != "").ToArray();

    public Beacon(Db db, Action<string, object?> push)
    {
        this.db = db; this.push = push;
        port = int.TryParse(db.Get("beacon_port", "47585"), out var p) ? p : 47585;
        interval = Math.Max(1, int.TryParse(db.Get("beacon_interval", "3"), out var i) ? i : 3);
        var s = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
        s.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.ReuseAddress, true);
        try { s.Bind(new IPEndPoint(IPAddress.Any, port)); s.EnableBroadcast = true; }
        catch (Exception e) { Log.Warn("beacon bind: " + e.Message); }
        sock = new UdpClient { Client = s };
        _ = Receive();
        Prune();
        bTimer = new System.Threading.Timer(_ => Broadcast(), null, 0, interval * 1000);
        pTimer = new System.Threading.Timer(_ => Prune(), null, 10000, 10000);
    }

    Row? ActiveUser() => db.One("SELECT * FROM users WHERE is_active = 1 LIMIT 1");

    void Send(byte[] buf, int targetPort, string ip)
    {
        if (closed) return;
        try { sock.Client.SendTo(buf, new IPEndPoint(IPAddress.Parse(ip), targetPort)); }
        catch (Exception e) { if (!closed) Log.Warn($"beacon send to {ip}:{targetPort}: {e.Message}"); }
    }

    void Broadcast()
    {
        if (closed) return;
        try
        {
            var u = ActiveUser(); if (u == null) return;
            var msg = JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object?>
            {
                ["type"] = "fume_beacon", ["version"] = "1", ["steam_id"] = u.S("steam_id"), ["username"] = u.S("username"),
                ["persona_name"] = Identity.DisplayName(u), ["status"] = u.SN("status") ?? "online",
                ["current_appid"] = running.appid, ["current_game"] = running.name,
                ["profile"] = JsonNode.Parse(PlayerProfile.OwnProfile(db, u).ToJson().ToJsonString()), ["ts"] = Util.Now(),
            });
            Send(msg, port, BroadcastIp);
            foreach (var ip in SplitIps(u.SN("vpn_ips") ?? "")) if (IPAddress.TryParse(ip, out _)) Send(msg, port, ip);
        }
        catch (Exception e) { Log.Warn("beacon broadcast: " + e.Message); }
    }

    void Prune() { try { db.Run("DELETE FROM lan_players WHERE last_seen < ?", Util.Now() - StaleAfterS); } catch (Exception e) { Log.Warn("beacon cleanup: " + e.Message); } }

    async Task Receive()
    {
        while (!closed)
        {
            UdpReceiveResult r;
            try { r = await sock.ReceiveAsync(cts.Token); }
            catch (OperationCanceledException) { return; }
            catch (ObjectDisposedException) { return; }
            catch (SocketException) { await Task.Delay(200); continue; }
            catch { return; }
            try { Handle(r.Buffer, r.RemoteEndPoint.Address.ToString()); }
            catch (JsonException) { }
            catch (Exception e) { Log.Warn("beacon handle: " + e.Message); }
        }
    }

    void Handle(byte[] data, string ip)
    {
        if (JsonNode.Parse(data) is not JsonObject p) return;
        var type = GameUtil.Str(p["type"]);
        if (type == "fume_beacon") { if (presence.Allow(ip)) HandleBeacon(p, ip); }
        else if (type == "fume_chat" && !ReadOnly.On(db) && limiter.Allow(ip)) HandleChat(p);
    }

    void HandleBeacon(JsonObject p, string fromIp)
    {
        var sid = GameUtil.Str(p["steam_id"]).Trim();
        if (!Peers.IsSteamId(sid)) return;
        var u = ActiveUser();
        if (u != null && u.S("steam_id") == sid) return;
        var now = Util.Now();
        if (Peers.IsHijack(db, sid, fromIp, now)) return;
        string Text(JsonNode? v, int max) => Peers.Clip(GameUtil.Str(v), max);
        db.Run(@"INSERT INTO lan_players (steam_id, username, persona_name, status, current_appid, current_game, ip_address, last_seen)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(steam_id) DO UPDATE SET username = excluded.username, persona_name = excluded.persona_name, status = excluded.status,
              current_appid = excluded.current_appid, current_game = excluded.current_game, ip_address = excluded.ip_address, last_seen = excluded.last_seen",
            sid, Text(p["username"], Peers.MaxName), Text(p["persona_name"], Peers.MaxName), p["status"] == null ? "online" : Text(p["status"], 16),
            p["current_appid"] == null ? "0" : Text(p["current_appid"], 20), Text(p["current_game"], Peers.MaxGameName), fromIp, now);
        PlayerProfile.Save(db, sid, Text(p["persona_name"], Peers.MaxName), p["profile"], now);
    }

    void HandleChat(JsonObject p)
    {
        var from = GameUtil.Str(p["from_steam_id"]).Trim();
        var message = Peers.Clip(GameUtil.Str(p["message"]), Peers.MaxMessage);
        if (!Peers.IsSteamId(from) || message == "") return;
        var u = ActiveUser();
        if (u != null && u.S("steam_id") == from) return;
        var to = GameUtil.Str(p["to_steam_id"]).Trim();
        if (to != "" && to != "gbe_broadcast" && (u == null || to != u.S("steam_id"))) return;
        var fn = Peers.Clip(GameUtil.Str(p["from_name"]).Trim(), Peers.MaxName);
        GbeEvents.Handle(db, new JsonObject { ["type"] = "chat", ["from_steam_id"] = from, ["message"] = message, ["to_steam_id"] = to, ["from_name"] = fn == "" ? null : fn }, push);
    }

    public void SetRunningGame(string? appid, string? name)
    {
        var id = appid ?? "";
        running = id != "" && id != "0" ? (id, name ?? "") : ("0", "");
        Broadcast();
    }

    public void SendChat(int targetPort, IEnumerable<string> targets, object payload)
    {
        var buf = JsonSerializer.SerializeToUtf8Bytes(payload);
        foreach (var ip in targets) if (IPAddress.TryParse(ip, out _)) Send(buf, targetPort, ip);
    }

    public void Dispose()
    {
        if (closed) return;
        closed = true;
        bTimer.Dispose(); pTimer.Dispose(); cts.Cancel();
        try { sock.Close(); } catch { }
    }
}

// Goldberg Emulator listener on UDP 47584 (port of net/gbe.js): Common_Message wire format, hand decoded.
public sealed class GbeNet : IDisposable
{
    public const int GbePort = 47584;
    const int DedupMs = 3000;

    readonly Db db; readonly Action<string, object?> push;
    readonly UdpClient? sock;
    readonly Peers.Limiter limiter = new(), presence = new((40, 10), (300, 100));
    readonly Dictionary<string, long> seen = [];
    volatile bool closed;

    public GbeNet(Db db, Action<string, object?> push, int port = GbePort)
    {
        this.db = db; this.push = push;
        try
        {
            var s = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
            s.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.ReuseAddress, true);
            s.Bind(new IPEndPoint(IPAddress.Any, port));
            s.EnableBroadcast = true;
            sock = new UdpClient { Client = s };
            Log.Info($"[GBE] listening on UDP {port}");
            _ = Receive();
        }
        catch (Exception e) { Log.Warn("[GBE] bind: " + e.Message); }
    }

    // ── protobuf wire subset ──

    sealed class Reader(byte[] b, int start, int end)
    {
        public int Pos = start;
        public bool More => Pos < end;
        public ulong Varint() { ulong r = 0; var s = 0; while (true) { if (Pos >= end) throw new FormatException(); var x = b[Pos++]; r |= (ulong)(x & 0x7f) << s; if ((x & 0x80) == 0) return r; s += 7; if (s > 63) throw new FormatException(); } }
        public (int field, int wire) Tag() { var t = (int)Varint(); return (t >> 3, t & 7); }
        public ReadOnlySpan<byte> Bytes() { var n = (int)Varint(); if (n < 0 || Pos + n > end) throw new FormatException(); var s = new ReadOnlySpan<byte>(b, Pos, n); Pos += n; return s; }
        public (int s, int e) Range() { var n = (int)Varint(); if (n < 0 || Pos + n > end) throw new FormatException(); var r = (Pos, Pos + n); Pos += n; return r; }
        public void Skip(int wire)
        {
            switch (wire) { case 0: Varint(); break; case 1: Pos += 8; break; case 2: Bytes(); break; case 5: Pos += 4; break; default: throw new FormatException(); }
            if (Pos > end) throw new FormatException();
        }
    }

    sealed class Common
    {
        public ulong Source, Dest;
        public (ulong appid, bool has)? Announce;
        public (ulong appid, ulong lobby, string? name)? Friend;
        public (ulong type, string? message)? SteamMessages;
        public (ulong type, ulong lobby, string? connect)? FriendMessages;
    }

    static Common Decode(byte[] b)
    {
        var c = new Common(); var r = new Reader(b, 0, b.Length);
        while (r.More)
        {
            var (f, w) = r.Tag();
            switch (f)
            {
                case 1 when w == 0: c.Source = r.Varint(); break;
                case 2 when w == 0: c.Dest = r.Varint(); break;
                case 3 when w == 2:
                {
                    var (s, e) = r.Range(); var rr = new Reader(b, s, e); ulong appid = 0;
                    while (rr.More) { var (ff, ww) = rr.Tag(); if (ff == 5 && ww == 0) appid = rr.Varint(); else rr.Skip(ww); }
                    c.Announce = (appid, true); break;
                }
                case 9 when w == 2:
                {
                    var (s, e) = r.Range(); var rr = new Reader(b, s, e); ulong appid = 0, lobby = 0; string? name = null;
                    while (rr.More)
                    {
                        var (ff, ww) = rr.Tag();
                        if (ff == 2 && ww == 2) name = Encoding.UTF8.GetString(rr.Bytes());
                        else if (ff == 4 && ww == 0) appid = rr.Varint();
                        else if (ff == 5 && ww == 0) lobby = rr.Varint();
                        else rr.Skip(ww);
                    }
                    c.Friend = (appid, lobby, name); break;
                }
                case 11 when w == 2:
                {
                    var (s, e) = r.Range(); var rr = new Reader(b, s, e); ulong type = 0, lobby = 0; string? connect = null;
                    while (rr.More)
                    {
                        var (ff, ww) = rr.Tag();
                        if (ff == 1 && ww == 0) type = rr.Varint();
                        else if (ff == 2 && ww == 0) lobby = rr.Varint();
                        else if (ff == 3 && ww == 2) connect = Encoding.UTF8.GetString(rr.Bytes());
                        else rr.Skip(ww);
                    }
                    c.FriendMessages = (type, lobby, connect); break;
                }
                case 14 when w == 2:
                {
                    var (s, e) = r.Range(); var rr = new Reader(b, s, e); ulong type = 0; string? msg = null;
                    while (rr.More)
                    {
                        var (ff, ww) = rr.Tag();
                        if (ff == 1 && ww == 0) type = rr.Varint();
                        else if (ff == 2 && ww == 2) msg = Encoding.UTF8.GetString(rr.Bytes());
                        else rr.Skip(ww);
                    }
                    c.SteamMessages = (type, msg); break;
                }
                default: r.Skip(w); break;
            }
        }
        return c;
    }

    static void PutVarint(List<byte> o, ulong v) { while (v >= 0x80) { o.Add((byte)(v | 0x80)); v >>= 7; } o.Add((byte)v); }
    static void PutTag(List<byte> o, int f, int w) => PutVarint(o, (ulong)((f << 3) | w));
    static void PutBytes(List<byte> o, int f, byte[] data) { PutTag(o, f, 2); PutVarint(o, (ulong)data.Length); o.AddRange(data); }

    async Task Receive()
    {
        while (!closed && sock != null)
        {
            UdpReceiveResult r;
            try { r = await sock.ReceiveAsync(); }
            catch (ObjectDisposedException) { return; }
            catch (SocketException) { await Task.Delay(200); continue; }
            catch { return; }
            Common cm;
            try { cm = Decode(r.Buffer); } catch { continue; }
            try { HandleMsg(cm, r.RemoteEndPoint.Address.ToString()); } catch (Exception e) { Log.Warn("[GBE] handle: " + e.Message); }
        }
    }

    bool IsDup(string key)
    {
        var now = Environment.TickCount64;
        lock (seen)
        {
            if (seen.TryGetValue(key, out var t) && now - t < DedupMs) return true;
            seen[key] = now;
            foreach (var k in seen.Where(x => now - x.Value > 5000).Select(x => x.Key).ToList()) seen.Remove(k);
            return false;
        }
    }

    string MySteamId() => db.One("SELECT steam_id FROM users WHERE is_active = 1 LIMIT 1") is { } u && u.S("steam_id") != "" ? u.S("steam_id") : "0";

    void HandleMsg(Common cm, string fromIp)
    {
        var src = cm.Source.ToString(); var my = MySteamId();
        var aliases = GameOverrides.SteamIds(db);
        bool Mine(string id) => id == my || aliases.Contains(id);
        if (Mine(src) || !Peers.IsSteamId(src)) return;
        if ((cm.Announce != null || cm.Friend != null) && !presence.Allow(fromIp)) return;

        if (cm.Announce is { } a && Peers.IsPlayerId(src) && a.appid > 0)
            GbeEvents.Handle(db, new JsonObject { ["type"] = "peer_update", ["steam_id"] = src, ["appid"] = (long)a.appid, ["ip"] = fromIp }, push);

        if (cm.Friend is { } f && Peers.IsPlayerId(src))
        {
            var name = string.IsNullOrEmpty(f.name) ? null : Peers.Clip(f.name, Peers.MaxName);
            push("gbe_friend", new Dictionary<string, object?> { ["steam_id"] = src, ["appid"] = (long)f.appid, ["lobby_id"] = f.lobby != 0 ? f.lobby.ToString() : null, ["name"] = name, ["ip"] = fromIp });
            if (f.appid > 0) GbeEvents.Handle(db, new JsonObject { ["type"] = "peer_update", ["steam_id"] = src, ["appid"] = (long)f.appid, ["ip"] = fromIp, ["name"] = name }, push);
        }

        // Read-only keeps the peers' addresses (LAN play) and drops what they say.
        if (ReadOnly.On(db)) return;

        if (cm.SteamMessages is { type: 0 } sm && !string.IsNullOrEmpty(sm.message))
        {
            var text = Peers.Clip(sm.message, Peers.MaxMessage);
            var dest = cm.Dest.ToString();
            if ((Mine(dest) || dest == "0") && limiter.Allow(fromIp) && !IsDup($"chat:{src}:{text}"))
                GbeEvents.Handle(db, new JsonObject { ["type"] = "chat", ["from_steam_id"] = src, ["message"] = text, ["from_ip"] = fromIp }, push);
        }

        if (cm.FriendMessages is { } fm && Mine(cm.Dest.ToString()))
        {
            var lobby = fm.lobby != 0 ? fm.lobby.ToString() : null;
            if (limiter.Allow(fromIp) && !IsDup($"invite:{src}:{fm.type}:{lobby}"))
                GbeEvents.Handle(db, new JsonObject
                {
                    ["type"] = "invite", ["invite_type"] = fm.type == 0 ? "lobby" : "game", ["from_steam_id"] = src, ["lobby_id"] = lobby,
                    ["connect_str"] = string.IsNullOrEmpty(fm.connect) ? null : Peers.Clip(fm.connect, Peers.MaxMessage), ["from_ip"] = fromIp,
                }, push);
        }
    }

    static bool ValidU64(string? v) => v != null && Regex.IsMatch(v, @"^\d{1,20}$") && ulong.TryParse(v, out _);

    bool SendMessage(ulong dest, Action<List<byte>> body, string ip)
    {
        if (closed || sock == null) return false;
        if (!IPAddress.TryParse(ip, out var addr) || addr.AddressFamily != AddressFamily.InterNetwork) { Log.Warn("[GBE] send rejected: invalid ip"); return false; }
        var my = MySteamId(); if (my == "0") return false;
        var o = new List<byte>();
        PutTag(o, 1, 0); PutVarint(o, ulong.Parse(my));
        PutTag(o, 2, 0); PutVarint(o, dest);
        body(o);
        try { sock.Client.SendTo(o.ToArray(), new IPEndPoint(addr, GbePort)); return true; }
        catch (Exception e) { Log.Warn("[GBE] send error: " + e.Message); return false; }
    }

    public bool SendChat(string to, string text, string ip)
    {
        if (!ValidU64(to) || text == "") { Log.Warn("[GBE] sendChat rejected: invalid arguments"); return false; }
        return SendMessage(ulong.Parse(to), o =>
        {
            var inner = new List<byte>(); PutTag(inner, 1, 0); PutVarint(inner, 0); PutBytes(inner, 2, Encoding.UTF8.GetBytes(text));
            PutBytes(o, 14, inner.ToArray());
        }, ip);
    }

    public bool SendInvite(string to, string lobby, string ip)
    {
        if (!ValidU64(to) || !ValidU64(lobby)) { Log.Warn("[GBE] sendInvite rejected: invalid arguments"); return false; }
        return SendMessage(ulong.Parse(to), o =>
        {
            var inner = new List<byte>(); PutTag(inner, 1, 0); PutVarint(inner, 0); PutTag(inner, 2, 0); PutVarint(inner, ulong.Parse(lobby));
            PutBytes(o, 11, inner.ToArray());
        }, ip);
    }

    public void Dispose() { if (closed) return; closed = true; try { sock?.Close(); } catch { } }
}

// Finds FUME servers on the LAN (port of net/discover.js).
public static class Discover
{
    public const int Port = 47586;

    static List<string> DirectedBroadcasts()
    {
        var o = new HashSet<string>();
        foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (ni.OperationalStatus != OperationalStatus.Up || ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
            foreach (var a in ni.GetIPProperties().UnicastAddresses)
            {
                if (a.Address.AddressFamily != AddressFamily.InterNetwork || a.IPv4Mask == null) continue;
                var ip = a.Address.GetAddressBytes(); var m = a.IPv4Mask.GetAddressBytes();
                if (m.All(x => x == 255)) continue;
                o.Add(string.Join('.', ip.Select((x, i) => (byte)(x | ~m[i]))));
            }
        }
        return [.. o];
    }

    public static async Task<List<Dictionary<string, object?>>> Run(IEnumerable<string> targets, int timeoutMs = 2000, int port = Port)
    {
        var found = new Dictionary<string, Dictionary<string, object?>>();
        using var sock = new UdpClient(new IPEndPoint(IPAddress.Any, 0)) { EnableBroadcast = true };
        var probe = Encoding.UTF8.GetBytes("{\"type\":\"fume_probe\",\"v\":1}");
        var ips = new HashSet<string> { "255.255.255.255" };
        foreach (var d in DirectedBroadcasts()) ips.Add(d);
        foreach (var t in targets) if (IPAddress.TryParse(t, out var a) && a.AddressFamily == AddressFamily.InterNetwork) ips.Add(t);
        foreach (var ip in ips) { try { await sock.SendAsync(probe, probe.Length, new IPEndPoint(IPAddress.Parse(ip), port)); } catch { } }
        using var cts = new CancellationTokenSource(timeoutMs);
        try
        {
            while (true)
            {
                var r = await sock.ReceiveAsync(cts.Token);
                if (r.Buffer.Length > 1024) continue;
                try
                {
                    if (JsonNode.Parse(r.Buffer) is not JsonObject p || GameUtil.Str(p["type"]) != "fume_server" || GameUtil.Str(p["v"]) != "1") continue;
                    if (p["port"] is not JsonValue pv || !pv.TryGetValue<int>(out var pp) || pp < 1 || pp > 65535 || p["name"] is not JsonValue nv || !nv.TryGetValue<string>(out var name)) continue;
                    var url = $"http://{r.RemoteEndPoint.Address}:{pp}";
                    if (!found.ContainsKey(url)) found[url] = new() { ["url"] = url, ["name"] = name.Length > 64 ? name[..64] : name };
                }
                catch { }
            }
        }
        catch (OperationCanceledException) { }
        catch (SocketException) { }
        return [.. found.Values];
    }
}
