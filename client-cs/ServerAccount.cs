using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Fume;

// The signed-in account on the FUME server. A session belongs to one local user, one server URL and one server
// identity: the token is never sent anywhere else. It is stored sealed with DPAPI (readable by this Windows
// account only).
public sealed class ServerAccount
{
    const string Setting = "server_account", Known = "server_accounts";
    const int TimeoutMs = 15_000;

    public sealed record Session(string LocalUser, string Url, string ServerId, string Token, string Username, string Role, string Password = "");
    public sealed record Status(string Url, bool SignedIn, string? Username, string? Role);
    public sealed record CallResult(int Status, JsonObject Data);

    readonly Db db; readonly Remote remote;
    Session? session;
    readonly Dictionary<string, Session> known = [];

    public ServerAccount(Db db, Remote remote)
    {
        this.db = db; this.remote = remote;
        session = Load();
        LoadKnown();
        if (session != null && !known.ContainsKey(session.Url)) known[session.Url] = session;
        remote.SetAuth(AuthHeaders, () => Call("/api.php?action=session"));
    }

    static string Seal(string s) => Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(s), null, DataProtectionScope.CurrentUser));
    static string Unseal(string s) => Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(s), null, DataProtectionScope.CurrentUser));

    static JsonObject ToJson(Session s)
    {
        var o = new JsonObject { ["localUser"] = s.LocalUser, ["url"] = s.Url, ["serverId"] = s.ServerId, ["secret"] = Seal(s.Token), ["username"] = s.Username, ["role"] = s.Role };
        if (s.Password != "") o["pass"] = Seal(s.Password);
        return o;
    }
    static Session? FromJson(JsonNode? n)
    {
        if (n is not JsonObject o) return null;
        return new(GameUtil.Str(o["localUser"]), GameUtil.Str(o["url"]), GameUtil.Str(o["serverId"]), Unseal(GameUtil.Str(o["secret"])), GameUtil.Str(o["username"]), GameUtil.Str(o["role"]), GameUtil.Str(o["pass"]) is { Length: > 0 } pass ? Unseal(pass) : "");
    }

    void LoadKnown()
    {
        try { foreach (var n in JsonNode.Parse(db.Get(Known, "") is { Length: > 0 } t ? t : "[]") as JsonArray ?? []) if (FromJson(n) is { } s) known[s.Url] = s; }
        catch (Exception e) { Log.Warn("server account: stored server list unreadable: " + e.Message); }
    }

    Session? Load()
    {
        try { return FromJson(JsonNode.Parse(db.Get(Setting, "") is { Length: > 0 } t ? t : "null")); }
        catch (Exception e) { Log.Warn("server account: stored sign-in unreadable: " + e.Message); return null; }
    }

    void Save(Session? next)
    {
        if (next != null) known[next.Url] = next; else if (session != null) known.Remove(session.Url);
        var changed = session?.Token != next?.Token;
        session = next;
        db.Set(Setting, next != null ? ToJson(next).ToJsonString() : "");
        db.Set(Known, new JsonArray(known.Values.Select(s => (JsonNode)ToJson(s)).ToArray()).ToJsonString());
        if (changed) remote.Reconnect();
    }

    string LocalUserId() => db.Get("session_user_id", "");
    string PinnedId(string url) => db.Get("server_id_url", "") == url ? db.Get("server_id", "") : "";

    Session? Current()
    {
        var url = remote.Url;
        if (session?.Url != url && known.TryGetValue(url, out var k)) session = k;
        if (session == null) return null;
        return session.LocalUser == LocalUserId() && session.Url == url && session.ServerId == PinnedId(url) ? session : null;
    }

    public Dictionary<string, string> AuthHeaders() => Current() is { } s ? new() { ["Authorization"] = "Bearer " + s.Token } : [];

    // null when the server cannot be reached.
    public async Task<CallResult?> Call(string path, HttpMethod? method = null, object? json = null, HttpContent? body = null, Dictionary<string, string>? headers = null, int timeout = TimeoutMs, bool fresh = false, bool retried = false)
    {
        var auth = AuthHeaders();
        var h = new Dictionary<string, string>(headers ?? []);
        foreach (var (k, v) in auth) h[k] = v;
        HttpContent? content = body;
        if (json != null) content = new StringContent(JsonSerializer.Serialize(json), Encoding.UTF8, "application/json");
        using var limit = new CancellationTokenSource(timeout);
        using var r = await remote.Request(path, method ?? HttpMethod.Get, h, content, limit.Token, timeout, fresh);
        if (r == null) return null;
        JsonObject? data = null;
        try { data = JsonNode.Parse(await r.Content.ReadAsStringAsync(limit.Token)) as JsonObject; }
        catch { if (limit.IsCancellationRequested) return null; }
        if ((int)r.StatusCode == 401 && auth.ContainsKey("Authorization") && Current() is { } ended && !path.StartsWith("/api.php?action=login"))
        {
            // A session ends after some days: a remembered password starts the next one. It is forgotten only when the
            // server refuses it, not when the server cannot answer.
            (bool ok, string? error)? again = ended.Password != "" && !retried ? await SignIn(ended.Username, ended.Password, true) : null;
            if (again is not { } a || a.error is "Invalid credentials" or "Banned") Save(null);
            // A stream is already used up.
            else if (a.ok && body == null) return await Call(path, method, json, null, headers, timeout, fresh, true);
        }
        return new((int)r.StatusCode, data ?? []);
    }

    public Task<HttpResponseMessage?> Download(string path, CancellationToken ct = default) => remote.Request(path, null, AuthHeaders(), null, ct, TimeoutMs);

    static (bool ok, string? error) Failure(CallResult? r) => (false, r == null ? "Server is not reachable" : GameUtil.Str(r.Data["error"]) is { Length: > 0 } e ? e : $"Server error {r.Status}");

    public async Task<(bool ok, string? error)> SignIn(string username, string password, bool remember = false)
    {
        var localUser = LocalUserId(); var url = remote.Url;
        var r = await Call("/api.php?action=login", HttpMethod.Post, new { username, password }, fresh: true);
        if (r == null || !GameUtil.Truthy(r.Data["success"])) return Failure(r);
        if (url != remote.Url || localUser != LocalUserId()) return (false, "The server address changed. Try again.");
        var user = r.Data["user"] as JsonObject;
        MarkMine(url, username);
        Save(new(localUser, url, PinnedId(url), GameUtil.Str(r.Data["token"]), GameUtil.Str(user?["username"]), GameUtil.Str(user?["role"]), remember ? password : ""));
        return (true, null);
    }

    public async Task<(bool ok, string? error, bool pending)> Register(string username, string password, bool remember = false)
    {
        var r = await Call("/api.php?action=register", HttpMethod.Post, new { username, password }, fresh: true);
        if (r == null || !GameUtil.Truthy(r.Data["success"])) { var f = Failure(r); return (false, f.error, false); }
        if (GameUtil.Truthy(r.Data["pending"])) { MarkMine(remote.Url, username); return (true, null, true); }
        var s = await SignIn(username, password, remember);
        return (s.ok, s.error, false);
    }

    public async Task SignOut()
    {
        if (Current() == null) return;
        await Call("/api.php?action=logout", HttpMethod.Post, new { });
        Save(null);
    }

    public async Task Refresh()
    {
        if (Current() == null) return;
        var r = await Call("/api.php?action=session", timeout: 4000);
        var s = Current();
        var role = GameUtil.Str((r?.Data["user"] as JsonObject)?["role"]);
        if (r is { Status: 200 } && s != null && s.Role != role) Save(s with { Role = role });
    }

    // Only a clear yes counts: an unreachable or older server says nothing about the name.
    // Answers are kept a while: a caller from outside the LAN may only ask a few times an hour.
    readonly System.Collections.Concurrent.ConcurrentDictionary<string, (bool taken, DateTime at)> answers = new();
    public async Task<bool> NameTaken(string username, bool cached = false)
    {
        var key = $"{remote.Url}|{username}";
        if (cached && answers.TryGetValue(key, out var known) && DateTime.UtcNow - known.at < TimeSpan.FromMinutes(10)) return known.taken;
        var r = await Call("/api.php?action=username_check", HttpMethod.Post, new { username }, timeout: 4000, fresh: true);
        if (r == null || !GameUtil.Truthy(r.Data["success"])) return false;
        var taken = GameUtil.Truthy(r.Data["taken"]);
        answers[key] = (taken, DateTime.UtcNow);
        return taken;
    }

    // Names this player has made or used on a server: their own account is never reported as taken,
    // also while it waits for approval or after signing out.
    HashSet<string> OwnNames() => System.Text.Json.JsonSerializer.Deserialize<HashSet<string>>(db.Get("server_names", "") is { Length: > 0 } json ? json : "[]") ?? new();
    void MarkMine(string url, string username)
    {
        var names = OwnNames();
        var local = db.One("SELECT username FROM users WHERE id = ?", LocalUserId())?.S("username");
        foreach (var n in new[] { username, local }) if (!string.IsNullOrEmpty(n)) names.Add($"{url}|{n}");
        db.Set("server_names", System.Text.Json.JsonSerializer.Serialize(names));
    }
    public bool IsMine(string username) => OwnNames().Contains($"{remote.Url}|{username}");

    public Status GetStatus() { var s = Current(); return new(remote.Url, s != null, s?.Username, s?.Role); }

    List<Session> Mine() => known.Values.Where(s => s.LocalUser == LocalUserId()).ToList();
    public List<Dictionary<string, object?>> List() => Mine().Select(s => new Dictionary<string, object?> { ["url"] = s.Url, ["username"] = s.Username, ["active"] = s.Url == remote.Url }).ToList();

    public bool SwitchTo(string url)
    {
        var s = Mine().FirstOrDefault(x => x.Url == url);
        if (s == null) return false;
        db.Set("server_url", url);
        remote.SetUrl(url);
        if (s.ServerId != "") { db.Set("server_id", s.ServerId); db.Set("server_id_url", url); }
        return true;
    }
}

// Keeping saves on the FUME server, for the signed-in server account (port of game/savesync.js).
public sealed class SaveSync
{
    static readonly string[] Modes = ["local", "server", "both"];
    const int TransferMs = 10 * 60_000, Keep = 5;

    readonly Db db; readonly ServerAccount account; readonly Action<string, object?> push;
    readonly SaveOptions options = new();

    public SaveSync(Db db, ServerAccount account, Action<string, object?> push) { this.db = db; this.account = account; this.push = push; }

    public string Mode() { if (ReadOnly.On(db)) return "local"; var m = db.Get("save_sync", "local"); return Modes.Contains(m) ? m : "local"; }

    static SaveException Fail(string m, int status = 0) => new(m, status);
    static string ApiPath(string appid) => "/api/saves/" + Uri.EscapeDataString(appid);
    static string ErrorOf(ServerAccount.CallResult? r) => r == null ? "Server is not reachable" : GameUtil.Str(r.Data["error"]) is { Length: > 0 } e ? e : $"Server error {r.Status}";

    ServerAccount.Status SignedIn()
    {
        var s = account.GetStatus();
        if (!s.SignedIn) throw Fail("Sign in to your server account to keep saves on the server", 401);
        return s;
    }

    async Task<(JsonNode? current, JsonNode? previous)> RemoteInfo(string appid)
    {
        var r = await account.Call(ApiPath(appid));
        if (r == null || r.Status != 200 || !GameUtil.Truthy(r.Data["success"])) throw Fail(ErrorOf(r), 502);
        return (r.Data["current"]?.DeepClone(), r.Data["previous"]?.DeepClone());
    }

    static string SeenKey(string appid) => "save_server_" + appid;
    JsonObject? Seen(string appid, ServerAccount.Status who)
    {
        try { var v = JsonNode.Parse(db.Get(SeenKey(appid), "") is { Length: > 0 } t ? t : "null") as JsonObject; return v != null && GameUtil.Str(v["url"]) == who.Url && GameUtil.Str(v["username"]) == who.Username ? v : null; } catch { return null; }
    }
    void Remember(string appid, ServerAccount.Status who, string id, string content) =>
        db.Set(SeenKey(appid), new JsonObject { ["url"] = who.Url, ["username"] = who.Username, ["id"] = id, ["content"] = content }.ToJsonString());

    static string ContentOf(string file) => Saves.ContentHash(file);

    void Notify(string type, object data) => GbeEvents.PushNotification(db, push, type, data, Util.Now());

    // true when sent, false when the server already holds this. Without force a save the server got from somewhere else is not replaced.
    async Task<bool> Upload(string appid, string file, bool force)
    {
        var who = SignedIn();
        var (current, _) = await RemoteInfo(appid);
        var content = ContentOf(file); var known = Seen(appid, who);
        var curId = GameUtil.Str(current?["id"]);
        if (current != null && GameUtil.Str(known?["id"]) == curId && GameUtil.Str(known?["content"]) == content) return false;
        if (current != null && !force && GameUtil.Str(known?["id"]) != curId)
        {
            long.TryParse(GameUtil.Str(current["created_at"]), out var created);
            throw Fail($"The server holds a save this PC has not seen ({DateTimeOffset.FromUnixTimeSeconds(created).ToLocalTime():g}). Restore it on the game page, or press Upload now to replace it.", 409);
        }
        await using var fs = File.OpenRead(file);
        var body = new StreamContent(fs); body.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        var r = await account.Call(ApiPath(appid), HttpMethod.Put, body: body, timeout: TransferMs);
        if (r == null || !GameUtil.Truthy(r.Data["success"])) throw Fail(ErrorOf(r), 502);
        Remember(appid, who, GameUtil.Str((r.Data["save"] as JsonObject)?["id"]), content);
        return true;
    }

    sealed record Shot(string Name, bool Created, string File, string Game);

    async Task<Shot?> Snapshot(string appid)
    {
        var info = Saves.GameInfo(db, appid);
        if (info == null || (await Saves.SaveFiles(info.InstallPath, info.SavePaths, options)).Count == 0) return null;
        var created = await Saves.BackupSaves(db, appid, new SaveOptions { Keep = int.MaxValue });
        var name = created ?? Saves.ListBackups(appid).FirstOrDefault(b => !b.Name.EndsWith("-prerestore.zip"))?.Name;
        return name == null ? null : new(name, created != null, Path.Combine(Saves.BackupDir(appid), name), info.Game!.S("name"));
    }

    async Task<bool> Send(string appid, Shot shot, bool force)
    {
        var dir = Saves.BackupDir(appid);
        bool sent;
        try { sent = await Upload(appid, shot.File, force); }
        catch { if (shot.Created) Saves.Prune(dir, false, Keep, shot.Name); throw; }
        if (Mode() == "server" && shot.Created) { try { File.Delete(shot.File); } catch { } }
        else if (shot.Created) Saves.Prune(dir, false, Keep, shot.Name);
        return sent;
    }

    // After a play session. Never throws and shows a failure.
    public async Task AfterExit(string appid)
    {
        var name = appid;
        try
        {
            var shot = await Snapshot(appid);
            if (shot == null) return;
            name = shot.Game;
            var sent = await Send(appid, shot, false);
            if (shot.Created && Mode() != "server") Notify("save_backup", new Dictionary<string, object?> { ["name"] = name, ["appid"] = appid, ["file"] = shot.Name });
            if (sent) Notify("save_uploaded", new Dictionary<string, object?> { ["name"] = name, ["appid"] = appid });
        }
        catch (Exception e)
        {
            Log.Warn($"saves: upload of {appid} failed: {e.Message}");
            try { Notify("save_upload_failed", new Dictionary<string, object?> { ["name"] = name, ["appid"] = appid, ["error"] = e.Message }); } catch (Exception err) { Log.Error("saves: " + err.Message); }
        }
    }

    public async Task<bool> UploadNow(string appid)
    {
        SignedIn();
        var shot = await Snapshot(appid) ?? throw Fail("There are no save files to upload", 404);
        return await Send(appid, shot, true);
    }

    public async Task<Dictionary<string, object?>> GetStatus(string appid)
    {
        var s = account.GetStatus();
        var o = new Dictionary<string, object?> { ["mode"] = Mode(), ["signedIn"] = s.SignedIn, ["current"] = null, ["previous"] = null };
        if (!s.SignedIn) return o;
        try { var (c, p) = await RemoteInfo(appid); o["current"] = c; o["previous"] = p; }
        catch (Exception e) { o["error"] = e.Message; }
        return o;
    }

    public async Task<int> Restore(string appid, string which)
    {
        var who = SignedIn();
        var info = await RemoteInfo(appid);
        var pick = which == "previous" ? info.previous : info.current;
        if (pick == null) throw Fail("No save on the server", 404);
        using var cts = new CancellationTokenSource(TransferMs);
        using var res = await account.Download($"{ApiPath(appid)}/data?which={which}", cts.Token);
        if (res == null || (int)res.StatusCode != 200) throw Fail(res != null ? $"Server error {(int)res.StatusCode}" : "Server is not reachable", 502);
        var tmp = Path.Combine(Paths.DataDir, "tmp"); Directory.CreateDirectory(tmp);
        var file = Path.Combine(tmp, $"server-save-{Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(8))}.zip");
        try
        {
            long size = 0;
            await using (var src = await res.Content.ReadAsStreamAsync(cts.Token))
            await using (var dst = new FileStream(file, FileMode.CreateNew, FileAccess.Write))
            {
                var buf = new byte[81920]; int n;
                while ((n = await src.ReadAsync(buf, cts.Token)) > 0)
                {
                    size += n; if (size > options.MaxBytes) throw Fail("Backup is too large");
                    await dst.WriteAsync(buf.AsMemory(0, n), cts.Token);
                }
            }
            var done = await Saves.ImportSaves(db, appid, file, options);
            string content = ""; if (which == "current") { try { content = ContentOf(file); } catch { } }
            Remember(appid, who, GameUtil.Str(info.current?["id"]), content);
            return done;
        }
        finally { try { File.Delete(file); } catch { } }
    }
}
