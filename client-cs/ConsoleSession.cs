using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

// The Console page's commands run here, so that leaving the page does not stop them or lose their output.
// The same commands as client-electron/core/consolesession.js.
public sealed class ConsoleSession(Func<string, object?, Task<JsonNode>> call, Func<string> user, Func<string> server)
{
    const int MaxLines = 10000;
    const int MaxHistory = 15;
    public sealed record Line(long id, string cls, string text);

    static readonly string[] Help =
    [
        "  help                - this list",
        "  status              - client status + server connection",
        "  scan                - trigger LAN scan refresh",
        "  games               - list installed games",
        "  launch [appid]      - launch a game",
        "  server [url]        - set server URL",
        "  list games|store|players|lan",
        "  verify <appid|all>  - check installed files, fetch what is damaged",
        "  downloads [pause|resume|cancel|retry <id>]",
        "  friends             - friends and their status",
        "  logs [lines]        - tail of the client log",
        "  update [check|install]",
        "  ping <player|ip>    - 4 ICMP echoes",
        "  netdiag             - addresses, server, LAN discovery",
        "  remote <command>    - run a server command (admin), try: remote help",
        "  storage [add <path>|remove <id>|check] - depot locations of the server (admin)",
        "  version             - show client version",
        "  clear               - clear console",
    ];

    // What `<job> status` says while the server's background job still runs.
    static readonly Dictionary<string, Regex> Running = new()
    {
        ["depth"] = new(@"^Depth (\d+/\d+:|is starting)"),
        ["verify"] = new(@"^(Checking \d+/|Verify is starting)"),
    };

    sealed class Stale : Exception;

    readonly Func<string, object?, Task<JsonNode>> call = call;
    readonly Func<string> server = server;
    readonly object gate = new();
    readonly List<Line> lines = [];
    readonly List<string> history = [];
    long nextId = 1;
    int view = 1;        // bumped when the page has to empty what it shows
    int generation = 1;  // bumped when running commands have to be dropped
    string owner = user();

    // A password typed for a server account is not kept.
    static string Masked(string cmd) => Regex.Replace(cmd, "^(\\s*(?:remote\\s+)?(?:passwd|admin)\\s+(?:\"[^\"]*\"|\\S+))\\s+.+$", "$1 ***", RegexOptions.IgnoreCase);

    void Empty() { lines.Clear(); view++; }

    void Sync()
    {
        var now = user();
        if (now == owner) return;
        owner = now;
        generation++;
        history.Clear();
        Empty();
    }

    public (int view, List<Line> lines, List<string> history) Read(long since)
    {
        lock (gate) { Sync(); return (view, lines.Where(l => l.id > since).ToList(), history.ToList()); }
    }

    // A command with a password is left out: recalled in its masked form, it would set the password to ***.
    void Remember(string cmd)
    {
        if (cmd.Trim() == "" || cmd == history.LastOrDefault() || Masked(cmd) != cmd) return;
        history.Add(cmd);
        if (history.Count > MaxHistory) history.RemoveAt(0);
    }

    public void Clear() { lock (gate) { Sync(); Empty(); } }

    public void Stop() { lock (gate) generation++; }

    // Commands run side by side.
    public async Task Run(string cmd)
    {
        int gen;
        lock (gate) { Sync(); Remember(cmd); gen = generation; }
        try { await new Command(this, gen).Execute(cmd); }
        catch (Stale) { }
        catch (Exception e)
        {
            try { new Command(this, gen).Write("Error: " + e.Message, "error"); }
            catch (Stale) { }
        }
    }

    static string Str(JsonNode? n) => n?.ToString() ?? "";
    static bool Truthy(JsonNode? n) => n switch
    {
        null => false,
        JsonValue v when v.TryGetValue<bool>(out var b) => b,
        JsonValue v => v.ToString() is not ("" or "0"),
        _ => true,
    };
    static List<JsonNode> Items(JsonNode? n) => n is JsonArray a ? a.Where(x => x != null).Select(x => x!).ToList() : [];

    sealed class Command(ConsoleSession s, int gen)
    {
        void Check()
        {
            // Looked at first: after Stop() the database is gone.
            if (gen != s.generation) throw new Stale();
            s.Sync();
            if (gen != s.generation) throw new Stale();
        }

        public void Write(string line, string cls = "info")
        {
            lock (s.gate)
            {
                Check();
                s.lines.Add(new Line(s.nextId++, cls, DateTime.Now.ToString("'['HH':'mm':'ss'] '") + line));
                if (s.lines.Count > MaxLines) s.lines.RemoveAt(0);
            }
        }

        async Task<JsonNode> Ask(string path, object? body = null)
        {
            lock (s.gate) Check();
            var j = await s.call(path, body);
            lock (s.gate) Check();
            return j;
        }

        // A refusal is printed and comes back as null.
        async Task<JsonNode?> Api(string path, object? body = null)
        {
            var j = await Ask(path, body);
            if (j["success"] is JsonValue v && v.TryGetValue<bool>(out var ok) && !ok)
            {
                Write(j["error"] is { } e ? e.ToString() : j["message"]?.ToString() ?? "Request failed", "error");
                return null;
            }
            return j;
        }

        // Signed in to the server as an admin: unknown commands are the server's. The server checks again.
        async Task<bool> IsAdmin()
        {
            var a = await Ask("/api/server_account.php");
            return Truthy(a["signedIn"]) && Str(a["role"]) == "admin";
        }

        Task<JsonNode?> ServerLine(string line) => Api("/api/admin.php", new { method = "POST", path = "console", body = new { line } });

        async Task Remote(string line)
        {
            var output = Str((await ServerLine(line))?["output"]);
            if (output == "") return;
            Write(output);
            var job = Regex.Match(line, @"^(depth|verify)\s", RegexOptions.IgnoreCase);
            if (job.Success && Regex.IsMatch(output, "^(Depth|Verify) started")) await Follow(job.Groups[1].Value.ToLowerInvariant());
        }

        // The server only answers that the job started, so its end has to be asked for.
        async Task Follow(string job)
        {
            var at = s.server();
            var last = "";
            do
            {
                await Task.Delay(3000);
                lock (s.gate) Check();
                if (s.server() != at) { Write("Server changed, no longer following the job.", "warn"); return; }
                var output = Str((await ServerLine(job + " status"))?["output"]);
                if (output == "") return;
                if (output != last) Write(last = output);
            } while (Running[job].IsMatch(last));
        }

        void PlayerLine(JsonNode p) => Write($"  {Str(p["persona_name"])} @ {Str(p["ip_address"])} [{Str(p["status"])}]");

        async Task ListGames(string url)
        {
            if (await Api(url) is not { } g) return;
            var games = Items(g["games"]);
            foreach (var x in games) Write($"  [{Str(x["appid"])}] {Str(x["name"])}{(Truthy(x["hidden"]) ? " (hidden)" : "")}");
            Write("Total: " + games.Count);
        }

        async Task ListPlayers()
        {
            if (await Api("/api/players.php") is not { } p) return;
            var players = Items(p["players"]);
            players.ForEach(PlayerLine);
            Write($"Found {players.Count} player(s)");
        }

        async Task List(string what)
        {
            if (what == "games") { await ListGames("/api/games.php?show_hidden=1"); return; }
            if (what == "store") { await ListGames("/api/store_list.php"); return; }
            if (what == "players") { await ListPlayers(); return; }
            if (what != "lan") { Write("Usage: list games|store|players|lan", "warn"); return; }
            var servers = Items((await Api("/api/discover.php"))?["servers"]);
            foreach (var x in servers) Write($"  server {Str(x["name"])} @ {Str(x["url"])}");
            var players = Items((await Api("/api/players.php"))?["players"]);
            players.ForEach(PlayerLine);
            Write($"Found {servers.Count} server(s), {players.Count} player(s)");
        }

        async Task Verify(string appid)
        {
            if (appid == "") { Write("Usage: verify <appid|all>", "warn"); return; }
            var games = new List<(string appid, string name)> { (appid, "") };
            if (appid == "all")
            {
                if (await Api("/api/installed_games.php") is not { } installed) return;
                games = Items(installed["games"]).Select(g => (Str(g["appid"]), Str(g["name"]))).ToList();
                if (games.Count == 0) Write("No installed games.");
            }
            foreach (var g in games)
                if (await Api("/api/download.php", new { appid = g.appid, verify = 1 }) != null) Write("Verify queued: " + (g.name != "" ? g.name : g.appid));
        }

        async Task Downloads(string[] args)
        {
            var action = args.ElementAtOrDefault(0); var id = args.ElementAtOrDefault(1);
            if (action == null)
            {
                if (await Api("/api/download_progress.php") is not { } d) return;
                var downloads = Items(d["downloads"]);
                if (downloads.Count == 0) Write("No downloads.");
                foreach (var x in downloads) Write("  " + string.Join("  ", Str(x["id"]), Str(x["name"]), Str(x["status"]), Str(x["pct"]) + "%"));
                return;
            }
            if (action is not ("pause" or "resume" or "cancel" or "retry") || id == null) { Write("Usage: downloads [pause|resume|cancel|retry <id>]", "warn"); return; }
            if (await Api("/api/download_control.php", new { id, action }) != null) Write($"Download {id}: {action}");
        }

        async Task Ping(string target)
        {
            if (target == "") { Write("Usage: ping <player|ip>", "warn"); return; }
            if (await Api("/api/ping.php", new { target }) is not { } r) return;
            if (Truthy(r["received"])) Write($"{Str(r["ip"])}: {Str(r["sent"])} sent, {Str(r["received"])} received, min/avg/max {Str(r["min"])}/{Str(r["avg"])}/{Str(r["max"])} ms");
            else Write("No reply (a firewall may block ICMP).", "warn");
        }

        async Task Netdiag()
        {
            if (await Api("/api/netdiag.php") is not { } d) return;
            var addresses = string.Join(", ", Items(d["addresses"]).Select(Str));
            Write("Addresses: " + (addresses != "" ? addresses : "none"));
            var srv = d["server"];
            var url = Str(srv?["url"]);
            Write("Server: " + (url == "" ? "none set" : url + (Truthy(srv!["online"]) ? $" online ({Str(srv["latency_ms"])}ms)" : " offline")));
            var found = string.Join(", ", Items(d["discovered"]).Select(x => $"{Str(x["name"])} @ {Str(x["url"])}"));
            Write("Discovered servers: " + (found != "" ? found : "none"));
            Write("LAN players seen: " + Str(d["players"]));
        }

        async Task Update(string what)
        {
            if (what == "install")
            {
                if (await Api("/api/update_install.php", new { }) != null) Write("Installing the update.");
                return;
            }
            if (what is not ("" or "check")) { Write("Usage: update [check|install]", "warn"); return; }
            if (await (what != "" ? Api("/api/update_check.php", new { }) : Api("/api/update_status.php")) is not { } u) return;
            Write($"Version {Str(u["current"])}. Available: {u["available"]?["version"]?.ToString() ?? "none"}.");
            if (Truthy(u["error"])) Write("Last error: " + Str(u["error"]), "warn");
        }

        public async Task Execute(string cmd)
        {
            Write("> " + Masked(cmd), "prompt");
            var parts = Regex.Split(cmd.Trim(), @"\s+");
            var head = parts[0].ToLowerInvariant();
            var args = parts[1..];
            var first = args.ElementAtOrDefault(0) ?? "";
            var rest = Regex.Replace(cmd.Trim(), @"^\S+\s*", "");
            switch (head)
            {
                case "": return;
                case "clear": s.Clear(); return;
                case "help":
                    Write("Commands:");
                    foreach (var line in Help) Write(line);
                    if (await IsAdmin())
                    {
                        Write("Server commands (admin): type them as they are; put remote before a name listed above.");
                        await Remote("help");
                    }
                    return;
                case "version": Write("FUME " + PagesStatic.Version); return;
                case "status":
                {
                    if (await Api("/api/server_status.php") is { } st)
                    {
                        var online = Truthy(st["online"]);
                        Write("Server: " + (online ? $"ONLINE ({Str(st["latency_ms"])}ms)" : "offline"), online ? "info" : "warn");
                    }
                    if (await Api("/api/players.php") is { } p) Write("LAN players: " + Items(p["players"]).Count);
                    if (await Api("/api/games.php") is { } g) Write("Installed games: " + Items(g["games"]).Count);
                    return;
                }
                case "scan": Write("Refreshing LAN players..."); await ListPlayers(); return;
                case "games": await ListGames("/api/games.php?show_hidden=1"); return;
                case "list": await List(first.ToLowerInvariant()); return;
                case "verify": await Verify(first); return;
                case "downloads": await Downloads(args); return;
                case "friends":
                {
                    if (await Api("/api/friends_list.php") is not { } f) return;
                    var friends = Items(f["friends"]);
                    if (friends.Count == 0) Write("No friends yet.");
                    foreach (var x in friends) Write($"  {Str(x["display_name"])} [{Str(x["status"])}]{(Truthy(x["current_game"]) ? " " + Str(x["current_game"]) : "")}");
                    return;
                }
                case "logs":
                {
                    var n = Math.Max(1, int.TryParse(first, out var asked) && asked != 0 ? asked : 50);
                    // The endpoint gives 50 lines at least.
                    if (await Api("/api/logs_tail.php?lines=" + Math.Max(50, n)) is { } l)
                        foreach (var line in Items(l["lines"]).TakeLast(n)) Write(Str(line));
                    return;
                }
                case "update": await Update(first.ToLowerInvariant()); return;
                case "ping": await Ping(rest); return;
                case "netdiag": await Netdiag(); return;
                case "launch":
                {
                    if (args.Length == 0) { Write("Usage: launch [appid]", "warn"); return; }
                    var j = await Ask("/api/launch.php", new { appid = first });
                    if (Truthy(j["success"])) Write("Launched: " + Str(j["message"]));
                    else Write("Launch failed: " + (j["error"] ?? j["message"])?.ToString(), "error");
                    return;
                }
                case "server":
                {
                    if (args.Length == 0) { Write("Usage: server [url]", "warn"); return; }
                    var j = await Ask("/api/settings_save.php", new { server_url = first });
                    if (Truthy(j["success"])) Write("Server URL saved.");
                    else Write("Save failed: " + (j["error"]?.ToString() ?? "unknown error"), "error");
                    return;
                }
                case "storage": await Remote(cmd.Trim()); return;
                case "remote":
                    if (rest == "") { Write("Usage: remote <command>  (try: remote help)", "warn"); return; }
                    await Remote(rest);
                    return;
                default:
                    if (await IsAdmin())
                    {
                        // Nothing starts the server again from here, so it takes the longer form.
                        if (head is "stop" or "exit") { Write("This stops the server. Type: remote stop", "warn"); return; }
                        await Remote(cmd.Trim());
                        return;
                    }
                    Write($"Unknown command: {head} (type \"help\")", "warn");
                    return;
            }
        }
    }

    public static void Register(Router r, Services svc)
    {
        async Task<JsonNode> Call(string path, object? body)
        {
            var res = await r.Dispatch(body == null ? "GET" : "POST", new Uri("https://fume.app" + path),
                new() { ["Content-Type"] = "application/json" }, body == null ? [] : JsonSerializer.SerializeToUtf8Bytes(body));
            return JsonSerializer.SerializeToNode(res.Json) ?? new JsonObject();
        }

        r.Add(["GET", "POST"], "/api/console.php", c =>
        {
            if (c.User == null) return Result.OfJson(new { success = false, error = "Not authenticated" }, 401);
            var db = c.Db;
            var session = svc.Console ??= new ConsoleSession(Call, () => db.Get("session_user_id", ""), () => db.Get("server_url", ""));
            if (c.Method == "GET")
            {
                var (view, lines, history) = session.Read(long.TryParse(c.Query.GetValueOrDefault("since"), out var since) ? since : 0);
                return Result.OfJson(new { success = true, view, lines, history });
            }
            if (c.Field("action") == "clear") session.Clear();
            else _ = session.Run(c.Field("line"));
            return Result.OfJson(new { success = true });
        });
    }
}
