using System.Net.Http.Headers;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

// Link to the FUME server: HTTP helpers for the handlers plus the /ws push client with reconnect and polling fallback.
// An empty server_url means offline, with no network activity at all.
public sealed class Remote : IDisposable
{
    const int ReconnectMs = 5000, StoreMs = 30_000, NewsMs = 180_000, IdentityMs = 10_000, DefaultTimeoutMs = 8000;
    const long MaxBufferBytes = 20 * 1024 * 1024;

    public sealed record Mismatch(string Url, string Pinned, string Seen);
    public sealed record Snap(string RemoteUrl, JsonArray StoreCache, JsonArray NewsCache, bool LastOnline);

    readonly Db db;
    readonly Action<string, object?> push;
    readonly HttpClient http = new(new SocketsHttpHandler { AllowAutoRedirect = false, ConnectTimeout = TimeSpan.FromSeconds(8) }) { Timeout = Timeout.InfiniteTimeSpan };
    readonly object gate = new();
    readonly HashSet<Action> onlineListeners = [];

    string baseUrl;
    JsonArray storeCache = [], newsCache = [];
    volatile bool lastOnline, wsConnected, stopped, wasOnline, chatOpen = true;
    // The server says so to callers it does not take to be on the LAN.
    volatile bool signInNeeded;
    long checkedAt;
    int gen;
    Mismatch? mismatch;
    Task<bool>? checking;
    CancellationTokenSource cts = new();
    // The socket alone, linked to cts: a new sign-in replaces it without restarting the rest.
    CancellationTokenSource? wsCts;
    // Who the socket is for: set by the server account.
    Func<Dictionary<string, string>> auth = () => [];
    // Signs in again when the server has ended the session; `renewing` is shared by everyone who noticed.
    Func<Task> renew = () => Task.CompletedTask;
    Task? renewing;
    System.Threading.Timer? storeTimer, newsTimer;

    public Remote(Db db, Action<string, object?> push)
    {
        this.db = db;
        this.push = push;
        baseUrl = Clean(db.Get("server_url", ""));
        if (baseUrl != "") Start();
    }

    // Backslashes typed for slashes are what was meant.
    public static string TidyUrl(string? u) => (u ?? "").Trim().Replace('\\', '/').TrimEnd('/');
    public static bool IsServerUrl(string? u) { var s = (u ?? "").Trim().Replace('\\', '/'); return s == "" || Regex.IsMatch(s, "^https?://", RegexOptions.IgnoreCase); }
    static string Clean(string? u) => IsServerUrl(u) ? TidyUrl(u) : "";
    static long NowMs => Environment.TickCount64;

    public string Url => baseUrl;
    public bool Online => lastOnline;
    public Mismatch? Identity => mismatch;
    public Snap Snapshot() => new(baseUrl, storeCache, newsCache, lastOnline);

    public IDisposable OnOnline(Action cb)
    {
        lock (onlineListeners) onlineListeners.Add(cb);
        return new Off(() => { lock (onlineListeners) onlineListeners.Remove(cb); });
    }
    sealed class Off(Action a) : IDisposable { public void Dispose() => a(); }

    void Emit(string type, object? data)
    {
        if (type == "status" && data is IDictionary<string, object?> d)
        {
            if (d.TryGetValue("online", out var off) && off is false && NeedsSignIn) d["sign_in"] = true;
            var on = d.TryGetValue("online", out var o) ? o is true : true;
            if (on && !wasOnline) { Action[] l; lock (onlineListeners) l = [.. onlineListeners]; foreach (var cb in l) try { cb(); } catch { } }
            wasOnline = on;
        }
        try { push(type, data); } catch { }
    }
    void EmitStatus(bool online) => Emit("status", new Dictionary<string, object?> { ["online"] = online });

    // ── identity (trust on first use of the server_id) ──

    static bool IsServerId(string? v) => v != null && Regex.IsMatch(v, "^[0-9a-f]{32}$");
    string Pinned(string url) => db.Get("server_id_url", "") == url ? db.Get("server_id", "") : "";
    void Pin(string url, string id) { db.Set("server_id", id); db.Set("server_id_url", url); }
    void ClearPin() => Pin("", "");

    void SetMismatch(Mismatch? next)
    {
        var had = mismatch;
        mismatch = next;
        if (next != null && (had == null || had.Seen != next.Seen))
        {
            Log.Warn($"server identity changed at {next.Url}: pinned {next.Pinned}, got {(next.Seen == "" ? "none" : next.Seen)}");
            storeCache = []; newsCache = []; lastOnline = false;
            Emit("remote_url", "");
            Emit("store", storeCache);
            Emit("news", newsCache);
            EmitStatus(false);
            Emit("server_identity", new Dictionary<string, object?> { ["mismatch"] = true, ["url"] = next.Url, ["pinned"] = next.Pinned, ["seen"] = next.Seen });
        }
        else if (had != null && next == null) Emit("server_identity", new Dictionary<string, object?> { ["mismatch"] = false });
    }

    async Task<bool> CheckIdentity()
    {
        var g = gen; var url = baseUrl;
        var ping = await RequestJson(url + "/api.php?action=ping", DefaultTimeoutMs, trusted: true);
        if (stopped || g != gen) return false;
        var pinned = Pinned(url);
        if (ping == null || ping["success"]?.GetValue<bool>() != true) return pinned == "";
        Interlocked.Exchange(ref checkedAt, NowMs);
        chatOpen = ping["lan_chat"]?.GetValue<bool>() != false;
        signInNeeded = ping["sign_in"]?.GetValue<bool>() == true;
        var seenRaw = ping["server_id"] is JsonValue sv && sv.TryGetValue<string>(out var s0) ? s0 : null;
        var seen = IsServerId(seenRaw) ? seenRaw! : "";
        if (pinned != "" && seen != pinned) { SetMismatch(new Mismatch(url, pinned, seen)); return false; }
        if (pinned == "" && seen != "") Pin(url, seen);
        SetMismatch(null);
        return true;
    }

    Task<bool> Verify(bool fresh = false)
    {
        lock (gate)
        {
            var at = Interlocked.Read(ref checkedAt);
            if (!fresh && at != 0 && NowMs - at < IdentityMs) return Task.FromResult(mismatch == null);
            if (checking == null)
            {
                var run = CheckIdentity();
                checking = run;
                _ = run.ContinueWith(_ => { lock (gate) { if (checking == run) checking = null; } });
            }
            return checking;
        }
    }

    public bool NeedsSignIn => signInNeeded && !auth().ContainsKey("Authorization");
    // Asks the server now whether it wants callers from here to sign in.
    public async Task<bool> DemandsSignIn() => await Verify(fresh: true) && signInNeeded;

    // ── HTTP helpers for handlers ──

    Task RenewSession()
    {
        lock (gate)
        {
            if (renewing == null)
            {
                var run = Task.Run(async () => { try { await renew(); } catch { } });
                renewing = run;
                _ = run.ContinueWith(_ => { lock (gate) { if (renewing == run) renewing = null; } });
            }
            return renewing;
        }
    }

    // `make` builds the request anew: a sent one cannot be sent again.
    async Task<JsonObject?> RequestJson(string url, int timeoutMs, bool trusted = false, Func<HttpRequestMessage>? make = null)
    {
        if (stopped) return null;
        if (!trusted && !await Verify()) return null;
        if (stopped) return null;
        using var ctl = CancellationTokenSource.CreateLinkedTokenSource(cts.Token);
        ctl.CancelAfter(timeoutMs);
        try
        {
            async Task<(HttpResponseMessage, bool)> Send()
            {
                using var r = make?.Invoke() ?? new HttpRequestMessage(HttpMethod.Get, url);
                var added = !trusted && Sign(r);
                return (await http.SendAsync(r, HttpCompletionOption.ResponseHeadersRead, ctl.Token), added);
            }
            var (resp, signedNow) = await Send();
            if (resp.StatusCode == System.Net.HttpStatusCode.Unauthorized && signedNow)
            {
                resp.Dispose();
                await RenewSession();
                (resp, _) = await Send();
            }
            using var done = resp;
            if (!resp.IsSuccessStatusCode) return null;
            var text = await resp.Content.ReadAsStringAsync(ctl.Token);
            return JsonNode.Parse(text) as JsonObject;
        }
        catch { Interlocked.Exchange(ref checkedAt, 0); return null; }
    }

    // Sent only when the server demands it, and only to the server. A caller with its own sign-in handles its own 401.
    bool Sign(HttpRequestMessage req)
    {
        if (!signInNeeded || req.Headers.Contains("Authorization") || Origin(req.RequestUri?.ToString() ?? "") != Origin(baseUrl)) return false;
        var headers = auth();
        foreach (var (k, v) in headers) req.Headers.TryAddWithoutValidation(k, v);
        return headers.Count > 0;
    }

    public Task<JsonObject?> Get(string path, int timeoutMs = DefaultTimeoutMs)
        => baseUrl == "" ? Task.FromResult<JsonObject?>(null) : RequestJson(baseUrl + path, timeoutMs);

    public Task<JsonObject?> PostJson(string path, object body, int timeoutMs = DefaultTimeoutMs, Dictionary<string, string>? headers = null)
    {
        if (baseUrl == "") return Task.FromResult<JsonObject?>(null);
        var url = baseUrl + path;
        var json = JsonSerializer.Serialize(body);
        return RequestJson(url, timeoutMs, make: () =>
        {
            var req = new HttpRequestMessage(HttpMethod.Post, url) { Content = new StringContent(json, Encoding.UTF8, "application/json") };
            if (headers != null) foreach (var (k, v) in headers) req.Headers.TryAddWithoutValidation(k, v);
            return req;
        });
    }

    static string Origin(string u) { try { var x = new Uri(u); return x.GetLeftPart(UriPartial.Authority).ToLowerInvariant(); } catch { return ""; } }

    // Only the server itself is ever fetched, whatever URL the server names.
    public async Task<byte[]?> GetBuffer(string absoluteUrl, int timeoutMs = 15_000, long maxBytes = MaxBufferBytes)
    {
        if (baseUrl == "" || !Regex.IsMatch(absoluteUrl ?? "", "^https?://", RegexOptions.IgnoreCase) || Origin(absoluteUrl!) != Origin(baseUrl)) return null;
        if (stopped || !await Verify() || stopped) return null;
        using var ctl = CancellationTokenSource.CreateLinkedTokenSource(cts.Token);
        ctl.CancelAfter(timeoutMs);
        try
        {
            using var get = new HttpRequestMessage(HttpMethod.Get, absoluteUrl);
            Sign(get);
            using var resp = await http.SendAsync(get, HttpCompletionOption.ResponseHeadersRead, ctl.Token);
            if (!resp.IsSuccessStatusCode) return null;
            if (resp.Content.Headers.ContentLength > maxBytes) return null;
            await using var s = await resp.Content.ReadAsStreamAsync(ctl.Token);
            using var ms = new MemoryStream();
            var buf = new byte[81920]; int n;
            while ((n = await s.ReadAsync(buf, ctl.Token)) > 0) { ms.Write(buf, 0, n); if (ms.Length > maxBytes) return null; }
            return ms.ToArray();
        }
        catch { Interlocked.Exchange(ref checkedAt, 0); return null; }
    }

    // Raw response for streaming downloads: only the headers phase is time-limited.
    public async Task<HttpResponseMessage?> Request(string path, HttpMethod? method = null, Dictionary<string, string>? headers = null, HttpContent? body = null, CancellationToken ct = default, int timeoutMs = DefaultTimeoutMs, bool fresh = false)
    {
        if (stopped || baseUrl == "") return null;
        var url = baseUrl;
        if (!await Verify(fresh) || stopped || url != baseUrl) return null;
        using var connect = CancellationTokenSource.CreateLinkedTokenSource(ct);
        connect.CancelAfter(timeoutMs);
        try
        {
            var added = false;
            Task<HttpResponseMessage> Send()
            {
                var req = new HttpRequestMessage(method ?? HttpMethod.Get, url + path) { Content = body };
                if (headers != null) foreach (var (k, v) in headers) req.Headers.TryAddWithoutValidation(k, v);
                added = Sign(req);
                return http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, connect.Token);
            }
            var resp = await Send();
            // A body is used up by the first try.
            if (resp.StatusCode != System.Net.HttpStatusCode.Unauthorized || !added || body != null) return resp;
            resp.Dispose();
            await RenewSession();
            return await Send();
        }
        catch { Interlocked.Exchange(ref checkedAt, 0); return null; }
    }

    public async Task<JsonObject?> Upload(string path, Dictionary<string, string> fields, string fileName, string mime, byte[] data, int timeoutMs = 30000, Dictionary<string, string>? headers = null)
    {
        if (baseUrl == "") return null;
        var url = baseUrl + path;
        return await RequestJson(url, timeoutMs, make: () =>
        {
            var form = new MultipartFormDataContent();
            foreach (var (k, v) in fields) form.Add(new StringContent(v), k);
            var file = new ByteArrayContent(data); file.Headers.ContentType = System.Net.Http.Headers.MediaTypeHeaderValue.Parse(mime);
            form.Add(file, "file", fileName);
            var req = new HttpRequestMessage(HttpMethod.Post, url) { Content = form };
            if (headers != null) foreach (var (k, v) in headers) req.Headers.TryAddWithoutValidation(k, v);
            return req;
        });
    }

    public async Task<bool> ChatNeedsSignIn() => baseUrl != "" && await Verify() && !chatOpen;

    // ── store / news ──

    async Task FetchStore()
    {
        var g = gen;
        var data = await Get("/api.php?action=depot_list");
        if (stopped || g != gen) return;
        if (data?["success"]?.GetValue<bool>() == true)
        {
            GameUtil.RememberUnavailable(db, data["unavailable"]);
            storeCache = (data["games"] ?? data["depots"]) as JsonArray ?? [];
            lastOnline = true;
            Emit("remote_url", baseUrl);
            Emit("store", storeCache);
            EmitStatus(true);
        }
        else { lastOnline = false; EmitStatus(false); }
    }

    async Task FetchNews()
    {
        var g = gen;
        var data = await Get("/api.php?action=news&limit=20");
        if (stopped || g != gen) return;
        if (data?["success"]?.GetValue<bool>() == true) { newsCache = data["news"] as JsonArray ?? []; Emit("news", newsCache); }
    }

    public async Task RefreshStore(bool force = false) { if (baseUrl != "" && (!wsConnected || force)) await FetchStore(); }
    public async Task RefreshNews(bool force = false) { if (baseUrl != "" && (!wsConnected || force)) await FetchNews(); }

    void OnMessage(string raw)
    {
        JsonObject? m;
        try { m = JsonNode.Parse(raw) as JsonObject; } catch { return; }
        if (m == null) return;
        switch (m["type"]?.GetValue<string>())
        {
            case "store":
                GameUtil.RememberUnavailable(db, m["unavailable"]);
                storeCache = m["data"] as JsonArray ?? [];
                Emit("remote_url", baseUrl);
                Emit("store", storeCache);
                break;
            case "news": newsCache = m["data"] as JsonArray ?? []; Emit("news", newsCache); break;
            case "status":
                lastOnline = (m["data"] as JsonObject)?["online"]?.GetValue<bool>() ?? true;
                Emit("status", new Dictionary<string, object?> { ["online"] = lastOnline });
                break;
            case "server_broadcast": Emit("server_broadcast", m["data"]?.DeepClone()); break;
            case "chat_delete": ChatDelete?.Invoke(m["data"] as JsonObject); break;
        }
    }
    public Action<JsonObject?>? ChatDelete;

    // ── websocket ──

    void Start()
    {
        StartPolling();
        StartSocket();
    }

    void StartSocket()
    {
        CancellationTokenSource next;
        lock (gate)
        {
            var old = wsCts;
            wsCts = next = CancellationTokenSource.CreateLinkedTokenSource(cts.Token);
            old?.Cancel();
        }
        _ = RunSocket(next.Token, gen);
    }

    public void SetAuth(Func<Dictionary<string, string>> fn, Func<Task> again)
    {
        auth = fn;
        renew = again;
        if (fn().ContainsKey("Authorization")) Reconnect();
    }

    public void Reconnect()
    {
        if (stopped || baseUrl == "") return;
        wsConnected = false;
        StartSocket();
    }

    async Task RunSocket(CancellationToken ct, int g)
    {
        while (!ct.IsCancellationRequested && !stopped && g == gen && baseUrl != "")
        {
            using var ws = new ClientWebSocket();
            var signedIn = false;
            ws.Options.CollectHttpResponseDetails = true;
            ws.Options.KeepAliveInterval = db.Get("keepalive", "1") == "1" ? TimeSpan.FromSeconds(20) : TimeSpan.Zero;
            try
            {
                using var hs = CancellationTokenSource.CreateLinkedTokenSource(ct);
                hs.CancelAfter(5000);
                var headers = auth();
                if (headers.ContainsKey("Authorization"))
                {
                    // The sign-in leaves with the handshake, so the server has to prove who it is first.
                    if (!await Verify(fresh: true) || g != gen) throw new InvalidOperationException("identity");
                    ct.ThrowIfCancellationRequested();
                    foreach (var (k, v) in auth()) ws.Options.SetRequestHeader(k, v);
                    signedIn = true;
                }
                await ws.ConnectAsync(new Uri(Regex.Replace(baseUrl, "^http", "ws", RegexOptions.IgnoreCase) + "/ws"), hs.Token);
                // Nothing the socket says counts until the server behind it passed the identity check.
                if (!await Verify(fresh: true) || g != gen) { ws.Abort(); }
                else
                {
                    wsConnected = true; lastOnline = true; EmitStatus(true);
                    var buf = new byte[64 * 1024];
                    var sb = new StringBuilder();
                    while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
                    {
                        var r = await ws.ReceiveAsync(buf, ct);
                        if (r.MessageType == WebSocketMessageType.Close) break;
                        sb.Append(Encoding.UTF8.GetString(buf, 0, r.Count));
                        if (r.EndOfMessage) { var text = sb.ToString(); sb.Clear(); if (g == gen) OnMessage(text); }
                    }
                }
            }
            catch
            {
                if (ws.HttpStatusCode == System.Net.HttpStatusCode.Unauthorized)
                {
                    if (signedIn) _ = RenewSession();
                    // A server that wants a sign-in refuses the socket: the ping says whether that is why.
                    else if (await Verify(fresh: true) && g == gen && NeedsSignIn) EmitStatus(false);
                }
            }
            if (ct.IsCancellationRequested || g != gen) return;
            if (wsConnected) { wsConnected = false; lastOnline = false; Interlocked.Exchange(ref checkedAt, 0); EmitStatus(false); }
            try { await Task.Delay(ReconnectMs, ct); } catch { return; }
        }
    }

    void StartPolling()
    {
        StopPolling();
        if (stopped || baseUrl == "") return;
        storeTimer = new System.Threading.Timer(_ => { if (!wsConnected) _ = FetchStore(); }, null, StoreMs, StoreMs);
        newsTimer = new System.Threading.Timer(_ => { if (!wsConnected) _ = FetchNews(); }, null, NewsMs, NewsMs);
    }
    void StopPolling() { storeTimer?.Dispose(); newsTimer?.Dispose(); storeTimer = newsTimer = null; }

    public bool SetUrl(string? u)
    {
        if (!IsServerUrl(u)) return false;
        if (stopped) return true;
        var next = Clean(u);
        if (next == baseUrl) return true;
        baseUrl = next;
        ClearPin();
        GameUtil.RememberUnavailable(db, null);
        Restart();
        return true;
    }

    void Restart()
    {
        gen++;
        Interlocked.Exchange(ref checkedAt, 0);
        chatOpen = true;
        signInNeeded = false;
        lock (gate) checking = null;
        SetMismatch(null);
        cts.Cancel(); cts.Dispose(); cts = new CancellationTokenSource();
        wsConnected = false;
        StopPolling();
        storeCache = []; newsCache = []; lastOnline = false;
        Emit("store", storeCache); Emit("news", newsCache); EmitStatus(false); Emit("remote_url", baseUrl);
        if (baseUrl == "") return;
        Start();
        _ = FetchStore(); _ = FetchNews();
    }

    // The user's decision to accept the server that is there now; only the id they were shown gets pinned.
    public bool TrustIdentity(string seen)
    {
        if (stopped || mismatch == null || mismatch.Seen != seen) return false;
        if (seen != "") Pin(baseUrl, seen); else ClearPin();
        Restart();
        return true;
    }

    public void Dispose()
    {
        if (stopped) return;
        stopped = true;
        lastOnline = false;
        StopPolling();
        try { cts.Cancel(); } catch { }
        http.Dispose();
    }
}
