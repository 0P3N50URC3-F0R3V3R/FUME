using System.Collections.Concurrent;
using System.Net.NetworkInformation;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.AspNetCore.StaticFiles;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Net.Http.Headers;
using Microsoft.Extensions.Primitives;

namespace Fume;

public static class Program
{
    public static async Task<int> Main(string[] args)
    {
        var dataDir = Environment.GetEnvironmentVariable("DATA_DIR");
        if (string.IsNullOrEmpty(dataDir))
            dataDir = Path.Combine(Path.GetDirectoryName(Environment.ProcessPath) is { } d && !Path.GetFileNameWithoutExtension(Environment.ProcessPath)!.Equals("dotnet", StringComparison.OrdinalIgnoreCase) ? d : AppContext.BaseDirectory, "data");
        dataDir = Storage.FullPath(dataDir);

        try
        {
            if (args.Length > 0 && args[0] == "--make-admin") return await MakeAdmin(dataDir, args);
            return await Serve(dataDir, args);
        }
        catch (Exception e) when (e is InvalidDataException || e is ExpectedError)
        {
            Log.Error($"Server error: {e.Message}");
            return 1;
        }
        catch (Exception e)
        {
            Log.Error("Server error:", e);
            return 1;
        }
    }

    sealed class ExpectedError(string m) : Exception(m);

    static async Task<int> MakeAdmin(string dataDir, string[] args)
    {
        if (args.Length < 2) throw new ExpectedError("Usage: --make-admin <username> [new-password]");
        var file = Path.Combine(dataDir, "fume.db");
        if (!File.Exists(file)) throw new ExpectedError($"unable to open database file {file}");
        using var db = new Db(file, mustExist: true);
        db.Exec("PRAGMA busy_timeout = 5000");
        Db.InitSchema(db);
        Db.RunMigrations(db);
        var users = new Users(db, new LiveSettings(), _ => { });
        var r = await users.MakeAdmin(args[1], args.Length > 2 ? args[2] : null);
        if (!r.success) throw new ExpectedError(r.error!);
        static string Day(long? ts) => ts is { } t ? DateTimeOffset.FromUnixTimeSeconds(t).ToString("yyyy-MM-dd") : "never";
        Console.WriteLine(r.created
            ? $"Created account {args[1]}."
            : $"Account {args[1]}: registered {Day(r.registered)}, last sign-in {Day(r.lastLogin)}.");
        Console.WriteLine($"{args[1]} is now an admin{(args.Length > 2 ? " with the new password" : "")}.");
        return 0;
    }

    static async Task<int> Serve(string dataDir, string[] args)
    {
        var portText = Environment.GetEnvironmentVariable("PORT") ?? (args.Length > 0 ? args[0] : "7070");
        int port = int.TryParse(portText, out var pp) ? pp : 7070;
        var discoveryPort = Config.DiscoveryPortSetting(dataDir, Environment.GetEnvironmentVariable("DISCOVERY_PORT"));
        Log.Configure(Config.LogLevelSetting(dataDir), Path.Combine(dataDir, "logs", "server.log"));
        Log.MaxFiles = Config.LogFilesSetting(dataDir);

        var done = new TaskCompletionSource();
        int stopping = 0;
        FumeApp? running = null;
        async void Stop()
        {
            if (Interlocked.Exchange(ref stopping, 1) == 1) Environment.Exit(1);
            try { if (running != null) await running.Close(); Log.Info("Server stopped"); }
            catch (Exception e) { Log.Error("Shutdown failed:", e); }
            done.TrySetResult();
        }
        var exe = Environment.ProcessPath!;
        // Read once: the mode and the pre-release switch apply from the next start.
        var updates = Config.Updates(dataDir);
        var updater = new UpdateManager(new UpdateManager.Options
        {
            Product = "server-dotnet",
            Version = typeof(Program).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "0.0.0",
            AppDir = Path.GetDirectoryName(exe)!,
            Api = Environment.GetEnvironmentVariable("FUME_UPDATE_API"),
            Settings = () => updates.Settings,
            Exit = Stop,
            RelaunchArgs = () => args,
            Log = (level, message) => { if (level == "warn") Log.Warn(message); else Log.Info(message); },
        });
        if (updates.Settings.Mode == "auto" && await updater.Startup()) { await done.Task; return 0; }

        FumeApp app;
        try { app = running = await FumeApp.Create(dataDir, port, discoveryPort); app.Updater = updater; app.UpdateSources = (updates.ModeSource, updates.PrereleaseSource); }
        catch (IOException e) when (e.Message.Contains("address already in use", StringComparison.OrdinalIgnoreCase) || e.InnerException is SocketException { SocketErrorCode: SocketError.AddressAlreadyInUse })
        {
            throw new ExpectedError($"Port {port} in use. Try another one: FumeServer.exe {port + 1}");
        }

        Console.WriteLine($"FUME Server running on http://0.0.0.0:{app.Port}");
        Console.WriteLine($"WebSocket:  ws://0.0.0.0:{app.Port}/ws");
        Console.WriteLine(app.Users.NeedsConsoleAdmin()
            ? "Admin:      NONE. Run: FumeServer.exe --make-admin <username> <password>"
            : "Admin:      use the Server page of the FUME client; on a new server the first account created is the admin");
        if (app.DiscoveryPort != null) Console.WriteLine($"Discovery:  UDP {app.DiscoveryPort}");
        Console.WriteLine($"Data dir:   {dataDir}");
        Log.Info($"Server started on port {app.Port}");

        _ = Task.Run(async () =>
        {
            try { await updater.Startup(_ => { Log.Info("Install the update from the Server page of the FUME client."); return Task.CompletedTask; }); }
            catch (Exception e) { Log.Warn("Update check failed: " + e.Message); }
        });
        Console.CancelKeyPress += (_, e) => { e.Cancel = true; Stop(); };
        AppDomain.CurrentDomain.ProcessExit += (_, _) => { if (Interlocked.Exchange(ref stopping, 1) == 0) try { app.Close().Wait(3000); } catch { } };

        app.OnStop = Stop;
        Console.WriteLine("Type \"help\" for the console commands.");
        _ = Task.Run(async () =>
        {
            try
            {
                string? line;
                while ((line = await Console.In.ReadLineAsync()) != null)
                {
                    if (Volatile.Read(ref stopping) == 1) continue;
                    try { var reply = await app.Cli.Run(line); if (!string.IsNullOrEmpty(reply)) Console.WriteLine(reply); }
                    catch (Exception e) { Log.Error("Command failed:", e); }
                }
            }
            catch { }
        });
        await done.Task;
        return 0;
    }
}

// ───────────────────────────── console commands ─────────────────────────────

// A line that came over HTTP: who sent it, and how to run something once the reply is out.
public sealed record Source(string Admin, Action<Action> After);

public sealed class Commands(FumeApp srv, Action stop)
{
    // Typed and remote lines take turns.
    readonly SemaphoreSlim turn = new(1, 1);
    static readonly string Help = $@"Commands:
  help                      this list
  status                    port, games, users, connected clients
  games                     list the games
  users                     list the accounts
  list games|users|players  the same, under one word
  depots                    every game with kind, size and state
  info <appid>              one game
  hide <appid>              take a game out of the store
  show <appid>              put it back
  passwd <name> <password>  set a password and sign the account out (quote a name with spaces)
  news [add <title> | <text>] [del <id>]
  update [check|install]    show, look for or install a server update
  netdiag                   what the server listens on
  players                   connected clients
  kick <name>               sign an account out and disconnect it
  maintenance [on [message]|off]  pause game downloads
  verify <appid|all> [quick]  check the depot files in the background
  verify status|stop        how far it is, or end it
  depth <appid|all> [force]  make depth pictures from the covers
  depth status|stop         how far it is, or end it
  approve <name>            approve a pending registration
  reject <name>             reject a pending registration
  ban <name>                ban an account
  unban <name>              lift a ban
  admin <name> [password]   make an account an admin; a password sets it, or creates the account
  delete <appid> [yes]      delete a game and its files
  import                    add the games whose depot folder was copied in
  storage                   depot locations and their free space
  storage add <path>        add a depot folder on another drive
  storage remove <id>       forget an unused location
  storage check             check the drives now
  say <message>             send a message to every connected client
  loglevel [level]          show or set: {string.Join(", ", Log.Levels)}
  stop                      shut the server down (remote: stop yes)".ReplaceLineEndings("\n");

    static string Table(List<string[]> rows)
    {
        // Names come from players and admins: they must not add rows or steer the terminal.
        rows = rows.Select(r => r.Select(c => Regex.Replace(c, @"[\x00-\x1f\x7f-\x9f]", " ")).ToArray()).ToList();
        var w = new int[rows.Max(r => r.Length)];
        foreach (var r in rows) for (int i = 0; i < r.Length; i++) w[i] = Math.Max(w[i], r[i].Length);
        return string.Join("\n", rows.Select(r => string.Join("  ", r.Select((c, i) => c.PadRight(w[i]))).TrimEnd()));
    }

    string OnUser(string name, string done, Func<Row, string?> action)
    {
        if (string.IsNullOrEmpty(name)) return "Give a user name.";
        var user = srv.Db.One("SELECT id,username,status FROM users WHERE username=?", name);
        if (user == null) return $"No such user: {name}";
        var refusal = action(user);
        if (refusal != null) return refusal;
        Log.Info($"Console: {user.S("username")} is {done}");
        return $"{user.S("username")} is {done}.";
    }

    static string State(Dictionary<string, object?> g) => (bool)g["is_active"]! ? "active" : "hidden";

    string OnGame(string word, string appid, Func<Dictionary<string, object?>, string> action)
    {
        if (appid.Length == 0) return $"Usage: {word} <appid>";
        var game = srv.AllDepots().FirstOrDefault(d => (string)d["appid"]! == appid);
        return game == null ? $"No such game: {appid}" : action(game);
    }

    string Visibility(string word, string appid, bool on) => OnGame(word, appid, g =>
    {
        srv.SetActive(appid, on);
        return $"{g["name"]} is {(on ? "shown" : "hidden")}.";
    });

    string News(string rest)
    {
        var m = Regex.Match(rest, @"^(\S*)(?:\s+(.*))?$");
        var word = m.Groups[1].Value; var arg = m.Groups[2].Value;
        if (word.Length == 0)
        {
            var rows = srv.Db.All("SELECT id,title,created_at,is_published FROM news ORDER BY created_at DESC, id DESC");
            return rows.Count > 0 ? Table(rows.Select(n => new[] { $"{n.L("id")}", DateTimeOffset.FromUnixTimeSeconds(n.L("created_at")).ToString("yyyy-MM-dd"),
                n.S("title"), n.L("is_published") != 0 ? "published" : "draft" }).ToList()) : "No news.";
        }
        if (word == "add")
        {
            var bar = arg.IndexOf('|');
            var title = bar < 0 ? "" : arg[..bar].Trim(); var body = bar < 0 ? "" : arg[(bar + 1)..].Trim();
            if (title.Length == 0 || body.Length == 0) return "Usage: news add <title> | <text>";
            var id = srv.Db.Run("INSERT INTO news (title,body,created_at,is_published) VALUES (?,?,?,1)", title, body, Util.Now());
            srv.PushNews();
            return $"Added news {id}.";
        }
        if (word == "del" && arg.Length > 0)
        {
            if (srv.Db.One("SELECT 1 FROM news WHERE id=?", arg) == null) return $"No such news: {arg}";
            srv.Db.Run("DELETE FROM news WHERE id=?", arg);
            srv.PushNews();
            return "Deleted.";
        }
        return "Usage: news | news add <title> | <text> | news del <id>";
    }

    string VersionLine()
    {
        var s = srv.Updater!.Status();
        var available = s["available"] is Dictionary<string, object?> a ? $"{a["version"]}" : "none";
        return $"Version {s["current"]}. Available: {available}.{(s["error"] is string e ? $"\nLast error: {e}" : "")}";
    }

    async Task<string> Update(string rest, Source? source)
    {
        if (rest.Length == 0) return VersionLine();
        if (rest == "check") { await srv.Updater!.Check(); return VersionLine(); }
        if (rest is not ("install" or "install yes")) return "Usage: update [check|install]";
        if (source != null && rest != "install yes") return "This restarts the server. To confirm: update install yes";
        var target = srv.Updater!.Status()["available"] is Dictionary<string, object?> a ? $"{a["version"]}" : "";
        try { _ = srv.Updater!.Install().ContinueWith(t => t.Exception, TaskContinuationOptions.OnlyOnFaulted); }
        catch (UpdateException e) { return e.Message; }
        return $"Installing {target}.";
    }

    static string NetDiag(FumeApp srv)
    {
        var addresses = NetworkInterface.GetAllNetworkInterfaces()
            .Where(n => n.OperationalStatus == OperationalStatus.Up && n.NetworkInterfaceType != NetworkInterfaceType.Loopback)
            .SelectMany(n => n.GetIPProperties().UnicastAddresses)
            .Where(a => a.Address.AddressFamily == AddressFamily.InterNetwork)
            .Select(a => a.Address.ToString()).ToList();
        return Table([["HTTP", $"0.0.0.0:{srv.Port}"], ["Addresses", addresses.Count > 0 ? string.Join(", ", addresses) : "none"],
            ["Discovery", srv.DiscoveryPort != null ? $"UDP {srv.DiscoveryPort}" : "off"], ["Connected", srv.ClientCount.ToString()]]);
    }

    string Verify(string rest)
    {
        var parts = rest.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        if (parts is ["status"]) return srv.Verify.Status();
        if (parts is ["stop"]) return srv.Verify.Stop();
        if (parts is not ([_] or [_, "quick"])) return "Usage: verify <appid|all> [quick] | status | stop";
        if (parts[0] != "all" && srv.AllDepots().All(d => (string)d["appid"]! != parts[0])) return $"No such game: {parts[0]}";
        return srv.Verify.Start(parts[0] == "all" ? null : parts[0], parts.Length == 2);
    }

    string Depth(string rest)
    {
        var parts = rest.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        if (parts is ["status"]) return srv.Depth.Status();
        if (parts is ["stop"]) return srv.Depth.Stop();
        if (parts is [] or ["status" or "stop", ..] or not ([_] or [_, "force"])) return "Usage: depth <appid|all> [force] | status | stop";
        return srv.MakeDepth(parts[0] == "all" ? null : parts[0], parts.Length == 2);
    }

    static IEnumerable<string> ImportLines(List<DepotMeta.Imported> imported, List<DepotMeta.Skipped> skipped) =>
        imported.Select(g => $"Imported {g.appid} ({g.name}){(g.notes.Count > 0 ? ": " + string.Join("; ", g.notes) : "")}")
            .Concat(skipped.Select(s => $"Skipped {s.folder}: {s.reason}"));

    string LocationTable() => Table(srv.Locations.List().Select(l => new[] { l.id, l.path, l.free is { } free ? $"{Util.FmtBytes(free)} free" : "-",
        l.available ? "available" : "unavailable", $"{l.games} game{(l.games == 1 ? "" : "s")}" }).ToList());

    Func<Dictionary<string, object?>, Storage.Location> Locator()
    {
        var locations = srv.Locations.List().ToDictionary(l => l.id);
        return g => locations[srv.Locations.LocationOf((string)g["appid"]!)];
    }

    string StorageCommand(string rest)
    {
        var m = Regex.Match(rest, @"^(\S*)(?:\s+(.*))?$");
        var word = m.Groups[1].Value; var arg = m.Groups[2].Value;
        if (word.Length == 0) return LocationTable();
        if (word == "add" && arg.Length > 0)
        {
            var (error, location, imported, skipped) = srv.AddLocation(arg);
            return error ?? string.Join("\n", ImportLines(imported, skipped).Prepend($"Added {location!.path} ({location.id})."));
        }
        if (word == "remove" && arg.Length > 0)
            return !srv.Locations.Exists(arg) ? $"No such location: {arg}" : srv.RemoveLocation(arg) ?? $"Removed {arg}.";
        if (word == "check" && arg.Length == 0)
        {
            srv.CheckStorage();
            return LocationTable();
        }
        return "Usage: storage [add <path> | remove <id> | check]";
    }

    string? Pending(Row u, Action<object> a)
    {
        if (u.SN("status") != "pending") return $"{u.S("username")} is not pending.";
        a(u["id"]!);
        return null;
    }

    public async Task<string> Run(string line, Source? source = null)
    {
        await turn.WaitAsync();
        try { return await Dispatch(line, source) is { } reply ? Regex.Replace(reply, @"[\x00-\x09\x0b-\x1f\x7f-\x9f]", " ") : null!; }
        finally { turn.Release(); }
    }

    async Task<string> Dispatch(string line, Source? source)
    {
        var m = Regex.Match(line, @"^\s*(\S*)(?:\s+(.*?))?\s*$", RegexOptions.Singleline);
        var name = m.Groups[1].Value; var rest = m.Groups[2].Success ? m.Groups[2].Value : "";
        if (name.Length == 0) return "";
        var db = srv.Db;
        var key = name.ToLowerInvariant();
        // A client asks for a job's status every few seconds until it ends.
        if (source != null && !(key is "depth" or "verify" && rest == "status"))
            Log.Info($"Console: {source.Admin} ran {string.Join(" ", new[] { key, Regex.Split(rest, @"\s+")[0] }.Where(p => p.Length > 0))}");
        switch (key)
        {
            case "help": return Help;
            case "verify": return Verify(rest);
            case "depth": return Depth(rest);
            case "maintenance":
            {
                var mm = Regex.Match(rest, @"^(\S*)(?:\s+(.*))?$");
                var word = mm.Groups[1].Value; var message = mm.Groups[2].Value;
                if (word == "on") srv.SetMaintenance(message.Length > 0 ? message : "Downloads are paused for maintenance.");
                else if (word == "off" && message.Length == 0) srv.SetMaintenance("");
                else if (word.Length > 0) return "Usage: maintenance [on [message]|off]";
                return srv.Maintenance.Length > 0 ? $"Maintenance is on: {srv.Maintenance}" : "Maintenance is off.";
            }
            case "news": return News(rest);
            case "update": return await Update(rest, source);
            case "storage": return StorageCommand(rest);
            case "netdiag": return NetDiag(srv);
            case "list":
                return rest is "games" or "users" or "players" ? await Dispatch(rest, null) : "Usage: list games|users|players";
            case "players":
            {
                var rows = srv.Players();
                return rows.Count > 0 ? Table(rows.OrderBy(p => p.Since).Select(p => new[] { p.Ip, p.Name ?? "-", p.Since.ToString("HH:mm", System.Globalization.CultureInfo.InvariantCulture) }).ToList()) : "No players.";
            }
            case "kick":
            {
                if (rest.Length == 0) return "Usage: kick <name>";
                var user = db.One("SELECT id,username FROM users WHERE username=?", rest);
                if (user == null) return $"No such user: {rest}";
                db.Run("DELETE FROM sessions WHERE user_id=?", user["id"]);
                var count = srv.Disconnect(user.L("id"));
                Log.Info($"Console: {user.S("username")} is kicked");
                return $"Kicked {user.S("username")} ({count} connections).";
            }
            case "depots":
            {
                var rows = srv.AllDepots();
                var locate = Locator();
                return rows.Count > 0 ? Table(rows.Select(g =>
                {
                    var at = locate(g);
                    return new[] { $"{g["appid"]}", $"{g["kind"]}", $"{g["size_formatted"]}", at.path, State(g), at.available ? "" : "unavailable" };
                }).ToList()) : "No games.";
            }
            case "info":
                return OnGame("info", rest, g =>
                {
                    var at = Locator()(g);
                    return Table([["App ID", $"{g["appid"]}"], ["Name", $"{g["name"]}"], ["Version", $"{g["version"]}"],
                        ["Kind", $"{g["kind"]}"], ["Size", $"{g["size_formatted"]}"], ["Location", at.path],
                        ["State", at.available ? State(g) : $"{State(g)}, unavailable"]]);
                });
            case "hide": return Visibility("hide", rest, false);
            case "show": return Visibility("show", rest, true);
            case "passwd":
            {
                var mm = Regex.Match(rest, @"^(?:""([^""]+)""|(\S*))(?:\s+(.+))?$");
                var uname = mm.Groups[1].Success ? mm.Groups[1].Value : mm.Groups[2].Value;
                if (uname.Length == 0 || !mm.Groups[3].Success) return "Usage: passwd <name> <password>";
                var r = await srv.Users.SetPassword(uname, mm.Groups[3].Value);
                if (!r.success) return r.error!;
                Log.Info($"Console: {uname} has a new password");
                return $"{uname} has a new password.";
            }
            case "status":
                return Table([["Port", srv.Port.ToString()], ["Games", db.Count("SELECT COUNT(*) AS n FROM depots").ToString()],
                    ["Users", db.Count("SELECT COUNT(*) AS n FROM users").ToString()], ["Connected", srv.ClientCount.ToString()],
                    ["Uptime", $"{(int)(DateTime.Now - System.Diagnostics.Process.GetCurrentProcess().StartTime).TotalMinutes} min"],
                    ["Log level", Log.Level], ["Maintenance", srv.Maintenance.Length > 0 ? "on" : "off"], ["Data dir", srv.DataDir]]);
            case "games":
            {
                var rows = db.All("SELECT appid,name,version,is_active FROM depots ORDER BY name COLLATE NOCASE");
                return rows.Count > 0 ? Table(rows.Select(g => new[] { g.S("appid"), g.S("name"), g.S("version"), g.L("is_active") != 0 ? "" : "hidden" }).ToList()) : "No games.";
            }
            case "users":
            {
                var rows = db.All("SELECT username,role,status,is_banned FROM users ORDER BY username COLLATE NOCASE");
                return rows.Count > 0 ? Table(rows.Select(u => new[] { u.S("username"), u.S("role"), u.S("status"), u.L("is_banned") != 0 ? "banned" : "" }).ToList()) : "No accounts.";
            }
            case "approve": return OnUser(rest, "approved", u => Pending(u, srv.Users.Approve));
            case "reject": return OnUser(rest, "rejected", u => Pending(u, srv.Users.Reject));
            case "ban": return OnUser(rest, "banned", u => { if (srv.Users.IsLastAdmin(u["id"]!)) return "The server needs at least one active admin."; srv.Users.Ban(u["id"]!); return null; });
            case "unban": return OnUser(rest, "unbanned", u => { srv.Users.Unban(u["id"]!); return null; });
            case "admin":
            {
                var mm = Regex.Match(rest, @"^(\S*)(?:\s+(.+))?$");
                var uname = mm.Groups[1].Value;
                if (uname.Length == 0) return "Usage: admin <name> [password]";
                var r = await srv.Users.MakeAdmin(uname, mm.Groups[2].Success ? mm.Groups[2].Value : null);
                if (!r.success) return r.error!;
                Log.Info($"Console: {uname} is now an admin");
                return $"{uname} is now an admin.";
            }
            case "delete":
            {
                var parts = rest.Split(' ', StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length == 0) return "Usage: delete <appid> [yes]";
                var game = db.One("SELECT name FROM depots WHERE appid=?", parts[0]);
                if (game == null) return $"No such game: {parts[0]}";
                if (parts.Length < 2 || parts[1] != "yes") return $"This deletes {game.S("name")} and its files. To confirm: delete {parts[0]} yes";
                try { return await srv.DeleteDepot(parts[0]) ?? $"Deleted {game.S("name")}."; }
                catch (StorageUnavailable e) { return e.Message; }
            }
            case "import":
            {
                var (imported, skipped) = srv.ImportDepots();
                var text = string.Join("\n", ImportLines(imported, skipped));
                return text.Length > 0 ? text : "Nothing to import.";
            }
            case "say":
            {
                if (rest.Length == 0) return "Usage: say <message>";
                var sent = srv.Broadcast(rest);
                return $"Sent to {sent} client{(sent == 1 ? "" : "s")}.";
            }
            case "loglevel":
                if (rest.Length > 0)
                {
                    if (!Log.SetLevel(rest)) return $"Levels: {string.Join(", ", Log.Levels)}";
                    Config.SaveSettings(srv.DataDir, new() { ["log_level"] = rest });
                }
                return $"Log level: {Log.Level}";
            case "stop":
            case "exit":
                if (source == null) { stop(); return ""; }
                if (rest != "yes") return $"This shuts the server down. To confirm: {key} yes";
                // Closing cuts every connection, so the reply leaves first.
                source.After(stop);
                return "Server is stopping.";
            default: return $"Unknown command \"{name}\". Type help.";
        }
    }
}

// ───────────────────────────── the server ─────────────────────────────

public sealed class FumeApp
{
    const int ChatLogRows = 10000;
    static readonly Dictionary<string, string> InertHeaders = new() { ["X-Content-Type-Options"] = "nosniff", ["Content-Security-Policy"] = "sandbox" };

    public readonly string DataDir;
    public readonly Db Db;
    public readonly Users Users;
    public UpdateManager? Updater;
    public Commands Cli { get; private set; } = null!;
    public Action? OnStop;
    public (string Mode, string Prerelease) UpdateSources;
    public int Port { get; private set; }
    public int? DiscoveryPort { get; private set; }
    public int ClientCount => sockets.Count;
    // Archives being sent: maintenance cuts them.
    readonly ConcurrentDictionary<HttpContext, byte> archives = new();
    public string Maintenance => settings.Maintenance;
    public VerifyJob Verify { get; private set; } = null!;
    public DepthJob Depth { get; private set; } = null!;
    public void SetMaintenance(string message)
    {
        Config.SaveSettings(DataDir, new() { ["maintenance"] = message });
        settings.Maintenance = message;
        if (message.Length == 0) return;
        Broadcast(message);
        foreach (var c in archives.Keys) { try { c.Abort(); } catch { } }
    }
    public sealed record Player(long? UserId, string? Name, string Ip, DateTime Since);
    readonly ConcurrentDictionary<WebSocket, Player> players = new();
    public List<Player> Players() => players.Values.ToList();
    public int Disconnect(long userId)
    {
        var theirs = players.Where(p => p.Value.UserId == userId).Select(p => p.Key).ToList();
        foreach (var ws in theirs) ws.Abort();
        return theirs.Count;
    }

    readonly Config config;
    readonly LiveSettings settings = new();
    readonly Storage storage;
    public Storage Locations => storage;
    readonly Depots depots;
    readonly string attachmentsDir;
    readonly UserSaves saves;
    readonly Profiles profiles;
    readonly RateLimiter profileLimit = new(600, 60_000);
    readonly DepotMeta depotMeta;
    readonly WebApplication web;
    readonly ConcurrentDictionary<WebSocket, SemaphoreSlim> sockets = new();
    readonly Timer sessionSweep;
    Task storageWatch = Task.CompletedTask;
    UdpClient? udp;
    readonly CancellationTokenSource cts = new();

    readonly Dictionary<string, RateLimiter> authLimits = new() { ["login"] = new(30, 60_000), ["register"] = new(30, 60_000), ["name"] = new(30, 60_000) };
    readonly LoginGuard loginGuard = new();
    // Each registration from outside waits for an admin, so an outsider gets few.
    readonly RateLimiter outsideNameChecks = new(20, 60 * 60_000);
    readonly RateLimiter outsideRegistrations = new(5, 60 * 60_000), imageLimit = new(600, 60_000);
    readonly RateLimiter chatLimit = new(120, 60_000), attachLimit = new(20, 60_000), savesLimit = new(120, 60_000);

    FumeApp(string dataDir, Config cfg)
    {
        DataDir = dataDir;
        config = cfg;
        attachmentsDir = Path.Combine(dataDir, "attachments");
        Directory.CreateDirectory(Path.Combine(dataDir, "depots"));
        Directory.CreateDirectory(attachmentsDir);

        var file = Path.Combine(dataDir, "fume.db");
        bool fresh = !File.Exists(file);
        Db = new Db(file);
        Db.Exec("PRAGMA journal_mode = WAL");
        Db.Exec("PRAGMA foreign_keys = ON");
        Db.Exec("PRAGMA busy_timeout = 5000");
        fresh = Db.One("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('users','depots')") == null;
        Db.InitSchema(Db);
        Db.RunMigrations(Db, fresh);

        storage = new Storage(Db, dataDir);
        depots = new Depots(storage);
        foreach (var location in storage.AvailableRoots()) Builds.SweepTrash(location.Path);

        settings.Registration = cfg.Registration;
        settings.LanChat = cfg.LanChat;
        settings.Maintenance = cfg.Maintenance;
        saves = new UserSaves(Db, dataDir, cfg.SaveMaxUploadMb, cfg.SaveMaxAccountMb, cfg.SaveMaxTotalMb);
        profiles = new Profiles(Db, dataDir);
        Users = new Users(Db, settings, id => { saves.RemoveUser(id); profiles.RemoveUser(id); });

        if (fresh)
            Db.Run("INSERT INTO news (title, body, created_at) VALUES (?,?,?)", "Welcome to FUME",
                "FUME LAN gaming platform. Admins add games from the Server page of the FUME client.", Util.Now());

        depotMeta = new DepotMeta(Db, storage);
        depotMeta.WriteAll();
        ImportDepots();

        sessionSweep = new Timer(_ => { try { Users.PurgeExpiredSessions(); } catch { } }, null, TimeSpan.FromHours(1), TimeSpan.FromHours(1));

        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(k =>
        {
            k.AddServerHeader = false;
            k.Limits.MaxRequestBodySize = null;
            k.Limits.MaxConcurrentConnections = 1000;
            k.Limits.KeepAliveTimeout = TimeSpan.FromSeconds(120);
            k.Limits.RequestHeadersTimeout = TimeSpan.FromSeconds(15);
            // Strangers share what the LAN leaves, and no one of them takes much of it.
            k.ConfigureEndpointDefaults(o => o.Use(next => async connection =>
            {
                var peer = (connection.RemoteEndPoint as IPEndPoint)?.Address;
                if (NetGuard.IsLanAddress(peer) || NetGuard.IsProxy(peer, cfg.TrustedProxy)) { await next(connection); return; }
                var ip = peer?.ToString() ?? "unknown";
                if (!strangerCap.Take(ip)) return;
                try { await next(connection); }
                finally { strangerCap.Free(ip); }
            }));
            k.RequestHeaderEncodingSelector = _ => Encoding.UTF8;
        });
        web = builder.Build();
    }

    public static async Task<FumeApp> Create(string dataDir, int port, int discoveryPort)
    {
        var cfg = Config.Load(dataDir);
        Log.SetLevel(cfg.LogLevel);
        var app = new FumeApp(dataDir, cfg);
        app.Cli = new Commands(app, () => app.OnStop?.Invoke());
        app.Verify = new VerifyJob(app.DataDir, Console.WriteLine);
        // One push for the whole run: each one resends the list and redraws the store.
        app.Depth = new DepthJob(Console.WriteLine, app.StoreDepth, app.PushStoreUpdate);
        await app.Start(port, discoveryPort);
        return app;
    }

    // ── infrastructure ──

    static string Ip(HttpContext c) => c.Connection.RemoteIpAddress is { } a ? (a.IsIPv4MappedToIPv6 ? a.MapToIPv4() : a).ToString() : "unknown";

    static async Task Reply(HttpContext c, int status, object body)
    {
        c.Response.StatusCode = status;
        c.Response.ContentType = "application/json; charset=utf-8";
        await c.Response.WriteAsync(J.Str(body));
    }
    static Task Fail(HttpContext c, int status, string error) => Reply(c, status, new Dictionary<string, object?> { ["success"] = false, ["error"] = error });
    static Task Ok(HttpContext c, Dictionary<string, object?>? extra = null)
    {
        var d = new Dictionary<string, object?> { ["success"] = true };
        if (extra != null) foreach (var (k, v) in extra) d[k] = v;
        return Reply(c, 200, d);
    }
    static Task TooMany(HttpContext c, int wait)
    {
        c.Response.Headers["Retry-After"] = wait.ToString();
        return Fail(c, 429, "Too many requests, try again later");
    }

    // Reads and parses a JSON or urlencoded body like express.json / express.urlencoded.
    static async Task<JsonElement?> Body(HttpContext c, int limit)
    {
        if (c.Items.TryGetValue("body", out var cached)) return (JsonElement?)cached;
        JsonElement? result = null;
        var ct = c.Request.ContentType ?? "";
        bool isJson = ct.StartsWith("application/json", StringComparison.OrdinalIgnoreCase);
        bool isForm = ct.StartsWith("application/x-www-form-urlencoded", StringComparison.OrdinalIgnoreCase);
        if ((isJson || isForm) && (c.Request.ContentLength ?? 1) != 0)
        {
            var bytes = await ReadLimited(c.Request, limit);
            var text = Encoding.UTF8.GetString(bytes);
            if (isJson)
            {
                if (text.Trim().Length > 0)
                {
                    JsonDocument doc;
                    try { doc = JsonDocument.Parse(text); } catch (JsonException) { throw new HttpError(400, "Bad request"); }
                    if (doc.RootElement.ValueKind is not (JsonValueKind.Object or JsonValueKind.Array)) throw new HttpError(400, "Bad request");
                    result = doc.RootElement.Clone();
                }
            }
            else
            {
                var q = QueryHelpers.ParseQuery(text);
                var d = q.ToDictionary(kv => kv.Key, kv => kv.Value.Count > 1 ? (object)kv.Value.ToArray() : kv.Value.ToString());
                result = JsonSerializer.SerializeToElement(d);
            }
        }
        c.Items["body"] = result;
        return result;
    }

    static async Task<byte[]> ReadLimited(HttpRequest r, long limit)
    {
        if (r.ContentLength > limit) { await Drain(r); throw new HttpError(413, "request entity too large"); }
        using var ms = new MemoryStream();
        var buf = new byte[81920];
        int n;
        while ((n = await r.Body.ReadAsync(buf)) > 0)
        {
            ms.Write(buf, 0, n);
            if (ms.Length > limit) throw new HttpError(413, "request entity too large");
        }
        return ms.ToArray();
    }
    static async Task Drain(HttpRequest r)
    {
        var buf = new byte[81920];
        try { while (await r.Body.ReadAsync(buf) > 0) { } } catch { }
    }

    string? Bearer(HttpContext c)
    {
        var m = Regex.Match(c.Request.Headers.Authorization.ToString(), @"^Bearer (\S+)$", RegexOptions.IgnoreCase);
        return m.Success ? m.Groups[1].Value : null;
    }
    bool Trusted(HttpContext c) => NetGuard.Trusted(c, config.Anonymous);

    Users.SessionUser? SessionOf(HttpContext c)
    {
        var t = Bearer(c);
        return t == null ? null : Users.SessionUserOf(t);
    }

    Row? DepotOf(string appid) => Db.One("SELECT * FROM depots WHERE appid=?", appid);

    Dictionary<string, object?> DepotImages(string appid)
    {
        var rows = Db.All("SELECT type, filename FROM depot_images WHERE appid=?", appid);
        var b = $"/data/depots/{appid}/images/";
        var o = new Dictionary<string, object?> { ["icon"] = null, ["cover"] = null, ["background"] = null, ["logo"] = null, ["banner"] = null };
        foreach (var r in rows)
        {
            o[r.S("type")] = b + r.S("filename");
            o[r.S("type") + "_url"] = b + r.S("filename");
        }
        return o;
    }

    Dictionary<string, object?> DepotRow(Row d)
    {
        var appid = d.S("appid");
        var imgs = DepotImages(appid);
        var o = new Dictionary<string, object?>
        {
            ["appid"] = appid, ["name"] = d["name"], ["version"] = d["version"], ["description"] = d["description"],
            ["file_size"] = d["file_size"], ["rar_filename"] = d["rar_filename"], ["dev"] = d["dev"], ["genre"] = d["genre"],
            ["release_year"] = d["release_year"], ["kind"] = d.SN("kind") == "tool" ? "tool" : "game", ["is_active"] = d.L("is_active") == 1, ["upload_date"] = d["upload_date"],
            ["multiplayer"] = d.L("multiplayer") == 1, ["multiplayer_type"] = d["multiplayer_type"], ["creators"] = d["creators"],
            ["collection"] = d["collection"], ["engine"] = d["engine"],
            ["launch_commands"] = Manifest.ParseJsonArray(d.SN("launch_commands_json")),
            ["install_steps"] = Manifest.ParseJsonArray(d.SN("install_steps_json")),
            ["save_paths"] = Manifest.ParseJsonArray(d.SN("save_paths_json")),
            ["sha256"] = string.IsNullOrEmpty(d.SN("sha256")) ? null : d["sha256"],
            ["build"] = string.IsNullOrEmpty(d.SN("build_id")) ? null : d["build_id"],
            ["install_size"] = d["install_size"],
            ["gbe_settings_path"] = d["gbe_settings_path"], ["gbe_listen_port"] = d["gbe_listen_port"],
            ["gbe_offline"] = d.L("gbe_offline") == 1, ["nemir_settings_path"] = d["nemir_settings_path"],
            ["images"] = imgs,
        };
        foreach (var (k, v) in imgs) o[k] = v;
        o["size_formatted"] = Util.FmtBytes(d.L("file_size"));
        return o;
    }

    // Games on a missing drive are left out and listed, so clients can hide what they have not installed.
    (List<Dictionary<string, object?>> Games, List<string> Unavailable) StoreList(bool nocase = false)
    {
        var unavailable = storage.UnavailableAppids();
        var off = unavailable.ToHashSet();
        var games = Db.All(nocase ? "SELECT * FROM depots WHERE is_active=1 ORDER BY name COLLATE NOCASE" : "SELECT * FROM depots WHERE is_active=1 ORDER BY name")
            .Where(d => !off.Contains(d.S("appid"))).Select(DepotRow).ToList();
        return (games, unavailable);
    }

    public List<Dictionary<string, object?>> AllDepots() =>
        Db.All("SELECT * FROM depots ORDER BY name COLLATE NOCASE").Select(DepotRow).ToList();

    public void SetActive(string appid, bool on)
    {
        Db.Run("UPDATE depots SET is_active=? WHERE appid=?", on ? 1 : 0, appid);
        Log.Info($"Game changed: {appid}");
        GameChanged(appid);
    }

    // Pictures for the covers: a game that has one is left alone unless forced, also one uploaded while the job ran.
    Row? ImageRow(string appid, string type) => Db.One("SELECT filename FROM depot_images WHERE appid=? AND type=?", appid, type);

    public string MakeDepth(string? appid, bool force)
    {
        if (Depth.Running) return "A depth run is already running.";
        if (DepthJob.Missing() is { } missing) return missing;
        var games = Db.All("SELECT appid,name FROM depots ORDER BY name COLLATE NOCASE").Where(g => appid == null || g.S("appid") == appid).ToList();
        if (appid != null && games.Count == 0) return $"No such game: {appid}";
        var jobs = new List<DepthGame>();
        // Its own name each run: a stopped run cleans up after the next one has started.
        var temp = $"depth.{DateTime.UtcNow.Ticks:x}.tmp.png";
        foreach (var g in games)
        {
            var id = g.S("appid");
            string root;
            try { root = storage.RootOf(id); }
            catch (StorageUnavailable e)
            {
                if (appid != null) return $"{g.S("name")}: {e.Message}.";
                continue;
            }
            var row = ImageRow(id, "cover");
            var cover = row == null ? null : Depots.PathIn(root, id, "images", System.IO.Path.GetFileName(row.S("filename")));
            if (cover == null || !File.Exists(cover))
            {
                if (appid != null) return $"{g.S("name")} has no cover.";
            }
            else if (!force && ImageRow(id, "depth") != null)
            {
                if (appid != null) return $"{g.S("name")} already has a depth picture. To redo it: depth {appid} force";
            }
            else jobs.Add(new DepthGame(id, g.S("name"), cover, Depots.PathIn(root, id, "images", temp), force));
        }
        return jobs.Count > 0 ? Depth.Start(jobs) : "Nothing to do.";
    }

    bool StoreDepth(DepthGame job)
    {
        lock (Db.Gate)
        {
            if (!Db.Any("SELECT 1 FROM depots WHERE appid=?", job.AppId)) return false;
            var old = ImageRow(job.AppId, "depth");
            if (old != null && !job.Force) return false;
            var root = storage.RootOf(job.AppId);
            File.Move(job.Out, Depots.PathIn(root, job.AppId, "images", "depth.png"), true);
            if (old != null && old.S("filename") != "depth.png") Builds.Delete(Depots.PathIn(root, job.AppId, "images", System.IO.Path.GetFileName(old.S("filename"))));
            Db.Run("INSERT OR REPLACE INTO depot_images (appid,type,filename) VALUES (?,?,?)", job.AppId, "depth", "depth.png");
        }
        depotMeta.Write(job.AppId);
        return true;
    }

    // ── websocket ──

    static byte[] Msg(string type, object? data, bool ts = true, List<string>? unavailable = null)
    {
        var d = new Dictionary<string, object?> { ["type"] = type, ["data"] = data };
        if (unavailable != null) d["unavailable"] = unavailable;
        if (ts) d["ts"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        return Encoding.UTF8.GetBytes(J.Str(d));
    }

    async Task SendTo(WebSocket ws, byte[] msg)
    {
        if (!sockets.TryGetValue(ws, out var gate)) return;
        try
        {
            await gate.WaitAsync();
            try { if (ws.State == WebSocketState.Open) await ws.SendAsync(msg, WebSocketMessageType.Text, true, cts.Token); }
            finally { gate.Release(); }
        }
        catch { sockets.TryRemove(ws, out _); }
    }

    int Send(byte[] msg)
    {
        int n = 0;
        foreach (var ws in sockets.Keys)
            if (ws.State == WebSocketState.Open) { n++; _ = SendTo(ws, msg); }
        return n;
    }
    void WsBroadcast(string type, object? data) => Send(Msg(type, data));

    // Requests and the storage check push at the same time: a list read earlier must not be sent later.
    // Taken before the database lock, never inside it.
    readonly object pushing = new();
    byte[] StoreMsg()
    {
        var (games, unavailable) = StoreList();
        return Msg("store", games, unavailable: unavailable);
    }
    void PushStoreUpdate() { lock (pushing) Send(StoreMsg()); }
    public void PushNews() => WsBroadcast("news", PublishedNews());
    List<Row> PublishedNews() => Db.All("SELECT * FROM news WHERE is_published=1 ORDER BY created_at DESC LIMIT 20");

    public int Broadcast(string message) =>
        Send(Msg("server_broadcast", new Dictionary<string, object?> { ["message"] = message, ["timestamp"] = Util.Now() }, ts: false));

    async Task HandleWs(HttpContext c)
    {
        var origin = c.Request.Headers.Origin.ToString();
        if (origin.Length > 0)
        {
            bool same = Uri.TryCreate(origin, UriKind.Absolute, out var u) && string.Equals(u.Authority, c.Request.Host.ToString(), StringComparison.OrdinalIgnoreCase)
                || (Uri.TryCreate(origin, UriKind.Absolute, out var u2) && u2.IsDefaultPort && u2.Host == c.Request.Host.Host && !c.Request.Host.Port.HasValue);
            if (!same) { c.Response.StatusCode = 401; return; }
        }
        // A token that does not check out leaves the socket anonymous.
        var user = SessionOf(c);
        if (user == null && !Trusted(c)) { c.Response.StatusCode = 401; return; }
        var ip = Ip(c);
        if (!socketCap.Take(ip)) { c.Response.StatusCode = 401; return; }
        try
        {
            await Serve(c, user, ip);
        }
        finally { socketCap.Free(ip); }
    }

    readonly AddressCap socketCap = new(32, 500), strangerCap = new(64, 800);
    // Signed-in sockets by token, rechecked so a ban, sign-out or expiry also ends them.
    readonly ConcurrentDictionary<WebSocket, string> socketTokens = new();
    Timer? sessionRecheck;

    async Task Serve(HttpContext c, Users.SessionUser? user, string ip)
    {
        using var ws = await c.WebSockets.AcceptWebSocketAsync();
        players[ws] = new Player(user?.Id, user?.Username, ip, DateTime.Now);
        if (user != null && Bearer(c) is { } token) socketTokens[ws] = token;
        sockets[ws] = new SemaphoreSlim(1, 1);
        try
        {
            try
            {
                Task greeting;
                lock (pushing) greeting = SendTo(ws, StoreMsg());
                await greeting;
                await SendTo(ws, Msg("news", PublishedNews()));
            }
            catch (Exception e) { Log.Error($"WebSocket greeting failed: {e}"); }
            var buf = new byte[4096];
            while (ws.State == WebSocketState.Open)
            {
                var r = await ws.ReceiveAsync(buf, cts.Token);
                if (r.MessageType == WebSocketMessageType.Close) break;
            }
        }
        catch { }
        finally
        {
            sockets.TryRemove(ws, out _);
            players.TryRemove(ws, out _);
            socketTokens.TryRemove(ws, out _);
            try { if (ws.State is WebSocketState.Open or WebSocketState.CloseReceived) await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, null, CancellationToken.None); } catch { }
        }
    }

    // ── depot lifecycle ──

    void GameChanged(string appid) { depotMeta.Write(appid); PushStoreUpdate(); }

    public (List<DepotMeta.Imported> imported, List<DepotMeta.Skipped> skipped) ImportDepots()
    {
        var r = depotMeta.ImportAll();
        if (r.imported.Count > 0 && web != null && sockets != null) PushStoreUpdate();
        return r;
    }

    public async Task<string?> DeleteDepot(string appid)
    {
        string location, root;
        // One step, so that no change can write the metadata file again before the row is gone.
        lock (Db.Gate)
        {
            // Another delete may have been first, and without the row the game would count as one of the main folder.
            if (DepotOf(appid) == null) throw new HttpError(404, "Game not found");
            location = storage.LocationOf(appid);
            root = storage.RootFor(location);
            // First, so that whatever else fails, an import cannot bring the game back.
            Builds.Delete(Builds.MetaFile(root, appid));
            Db.Tx(() =>
            {
                foreach (var t in new[] { "depot_images", "depot_files", "depots" }) Db.Run($"DELETE FROM {t} WHERE appid=?", appid);
            });
        }
        Log.Info($"Game deleted: {appid}");
        PushStoreUpdate();
        string LeftBehind(string reason)
        {
            var warning = $"The game is removed, but its files could not be deleted ({reason}). Delete {Path.Join(root, appid)} by hand.";
            Log.Error(warning);
            return warning;
        }
        try
        {
            await Builds.RemoveDepotFiles(Db, root, appid);
            // A drive that went away looks like files already deleted.
            if (!storage.IsAvailable(location)) return LeftBehind(new StorageUnavailable().Message);
        }
        catch (Exception e) { return LeftBehind(e.GetType().Name); }
        finally
        {
            foreach (var other in Db.All("SELECT appid FROM depots WHERE appid=? COLLATE NOCASE", appid)) depotMeta.Write(other.S("appid"));
        }
        return null;
    }

    // ── depot locations ──

    // One check at a time; never entered while the database lock is held.
    readonly object storageCheck = new();

    public void CheckStorage()
    {
        lock (storageCheck)
        {
            var (gone, back) = storage.Check();
            foreach (var (id, root) in back.Count > 0 ? storage.AvailableRoots() : [])
            {
                if (!back.Contains(id)) continue;
                Builds.SweepTrash(root);
                depotMeta.WriteAll(id);
            }
            if (gone.Count > 0 || back.Count > 0) PushStoreUpdate();
        }
    }

    public (string? error, Storage.Location? location, List<DepotMeta.Imported> imported, List<DepotMeta.Skipped> skipped) AddLocation(string? path)
    {
        var (error, added) = storage.Add(path);
        if (added == null) return (error, null, [], []);
        // A repointed location is back: the same order as at start, backups written before the import.
        CheckStorage();
        // A repoint that no check saw leaves the new folder with the backups it was copied with.
        depotMeta.WriteAll(added.id);
        Log.Info($"Depot location set: {added.id} {J.Str(added.path)}");
        var (imported, skipped) = ImportDepots();
        return (null, storage.List().FirstOrDefault(l => l.id == added.id), imported, skipped);
    }

    public string? RemoveLocation(string id)
    {
        var known = storage.List().FirstOrDefault(l => l.id == id);
        var error = storage.Remove(id);
        if (error == null && known != null) Log.Info($"Depot location removed: {id} {J.Str(known.path)}");
        return error;
    }

    async Task WatchStorage(TimeSpan every)
    {
        using var timer = new PeriodicTimer(every);
        try
        {
            while (await timer.WaitForNextTickAsync(cts.Token))
                try { CheckStorage(); } catch (Exception e) { Log.Error("Storage check failed:", e); }
        }
        catch (OperationCanceledException) { }
    }

    // A failed file call may only mean that the game's drive has just gone.
    async Task OnGameFiles(HttpContext c, string appid, Func<Task> work)
    {
        try { await work(); }
        catch (Exception e) when (e is IOException and not Microsoft.AspNetCore.Http.BadHttpRequestException or UnauthorizedAccessException
            && !c.Response.HasStarted && Util.SafeAppid(appid))
        {
            storage.RootOf(appid);
            throw;
        }
    }

    // ── startup / shutdown ──

    async Task Start(int port, int discoveryPort)
    {
        // A client that vanished without closing is only found by asking.
        var beat = TimeSpan.FromMilliseconds(int.TryParse(Environment.GetEnvironmentVariable("FUME_WS_BEAT_MS"), out var ms) && ms > 0 ? ms : 30_000);
        sessionRecheck = new Timer(_ =>
        {
            foreach (var (ws, token) in socketTokens)
                try { if (Users.SessionUserOf(token) == null) ws.Abort(); } catch { }
        }, null, beat, beat);
        storageWatch = WatchStorage(TimeSpan.FromMilliseconds(int.TryParse(Environment.GetEnvironmentVariable("FUME_STORAGE_CHECK_MS"), out var check) && check > 0 ? check : 30_000));
        web.UseWebSockets(new WebSocketOptions { KeepAliveInterval = beat, KeepAliveTimeout = beat });
        web.Use(async (c, next) =>
        {
            if (NetGuard.ProxiedAddress(c, config.TrustedProxy) is { } real) c.Connection.RemoteIpAddress = real;
            var method = c.Request.Method; var url = c.Request.Path + c.Request.QueryString; var ip = Ip(c);
            try { await next(); }
            catch (HttpError e) when (!c.Response.HasStarted) { await Fail(c, e.Status, e.Message); }
            catch (StorageUnavailable e) when (!c.Response.HasStarted)
            {
                // The headers may already describe the file that could not be sent.
                c.Response.Clear();
                await Reply(c, 503, new Dictionary<string, object?> { ["success"] = false, ["unavailable"] = true, ["error"] = e.Message });
            }
            catch (Microsoft.AspNetCore.Http.BadHttpRequestException e) when (!c.Response.HasStarted) { await Fail(c, e.StatusCode, "Bad request"); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                Log.Error(e.ToString());
                if (!c.Response.HasStarted) await Fail(c, 500, $"Server error ({(e is UnauthorizedAccessException ? "EACCES" : "EIO")})");
            }
            catch (Exception e) when (!c.Response.HasStarted && e is not OperationCanceledException)
            {
                Log.Error(e.ToString());
                await Fail(c, 400, "Bad request");
            }
            Log.Debug($"{method} {url} {c.Response.StatusCode} {ip}");
        });
        MapRoutes();

        web.Urls.Clear();
        web.Urls.Add($"http://0.0.0.0:{port}");
        await web.StartAsync();
        var addr = web.Services.GetRequiredService<Microsoft.AspNetCore.Hosting.Server.IServer>()
            .Features.Get<Microsoft.AspNetCore.Hosting.Server.Features.IServerAddressesFeature>()!.Addresses.First();
        Port = new Uri(addr.Replace("0.0.0.0", "localhost")).Port;

        if (discoveryPort > 0) DiscoveryPort = StartDiscovery(discoveryPort);
    }

    int? StartDiscovery(int port)
    {
        try
        {
            udp = new UdpClient(new IPEndPoint(IPAddress.Any, port));
        }
        catch (Exception e) { Log.Warn($"LAN discovery (UDP {port}): {e.Message}"); return null; }
        var name = string.IsNullOrEmpty(config.ServerName) ? Environment.MachineName : config.ServerName!;
        var reply = Encoding.UTF8.GetBytes(J.Str(new Dictionary<string, object?>
        { ["type"] = "fume_server", ["v"] = 1, ["port"] = Port, ["name"] = Util.Trunc(name, 64), ["server_id"] = config.ServerId }));
        var replies = new RateLimiter(5, 1000);
        var sock = udp;
        _ = Task.Run(async () =>
        {
            while (true)
            {
                UdpReceiveResult r;
                try { r = await sock.ReceiveAsync(cts.Token); }
                catch (OperationCanceledException) { return; }
                catch (ObjectDisposedException) { return; }
                catch { continue; }
                if (!NetGuard.IsLanAddress(r.RemoteEndPoint.Address) || r.Buffer.Length > 512 || !IsProbe(r.Buffer) || replies.Take(r.RemoteEndPoint.Address.ToString()) != 0) continue;
                try { await sock.SendAsync(reply, r.RemoteEndPoint); } catch (Exception e) { Log.Warn($"LAN discovery (UDP {port}): {e.Message}"); }
            }
        });
        return port;
    }

    static bool IsProbe(byte[] msg)
    {
        try
        {
            using var d = JsonDocument.Parse(msg);
            return J.AsString(J.Get(d.RootElement, "type")) == "fume_probe" && J.Get(d.RootElement, "v") is { ValueKind: JsonValueKind.Number } v && v.TryGetInt64(out var n) && n == 1;
        }
        catch { return false; }
    }

    public async Task Close()
    {
        Verify?.Kill();
        Depth?.Kill();
        sessionSweep.Dispose();
        sessionRecheck?.Dispose();
        cts.Cancel();
        udp?.Dispose();
        foreach (var ws in sockets.Keys) { try { ws.Abort(); } catch { } }
        sockets.Clear();
        try { await web.StopAsync(TimeSpan.FromSeconds(2)); } catch { }
        await storageWatch;
        Db.Dispose();
    }

    // ── routes ──

    static string Q(HttpContext c, string key) => c.Request.Query[key].ToString();
    static string RV(HttpContext c, string key) => Convert.ToString(c.Request.RouteValues[key], System.Globalization.CultureInfo.InvariantCulture) ?? "";

    static readonly FileExtensionContentTypeProvider Mime = new();

    void MapRoutes()
    {
        web.MapGet("/", async c => await Reply(c, 200, new Dictionary<string, object?>
        { ["app"] = "FUME Server", ["version"] = "2.0.0", ["node"] = true, ["port"] = Port, ["ws"] = $"ws://localhost:{Port}/ws" }));

        web.Map("/ws", async c =>
        {
            if (!c.WebSockets.IsWebSocketRequest) { c.Response.StatusCode = 426; return; }
            await HandleWs(c);
        });

        web.MapGet("/data/depots/{appid}/images/{file}", c => OnGameFiles(c, RV(c, "appid"), async () =>
        {
            if (!Trusted(c) && imageLimit.Take(Ip(c)) is var wait && wait != 0) { await TooMany(c, wait); return; }
            var appid = RV(c, "appid"); var file = RV(c, "file");
            if (!Util.SafeAppid(appid) || !Util.SafeImageName(file) || file.StartsWith('.')
                || !Db.Any("SELECT 1 FROM depots WHERE appid=? AND is_active=1", appid)) { await NotFound(c); return; }
            var path = depots.Path(appid, "images", file);
            if (!File.Exists(path)) { storage.RootOf(appid); await NotFound(c); return; }
            foreach (var (k, v) in InertHeaders) c.Response.Headers[k] = v;
            c.Response.Headers["Access-Control-Allow-Origin"] = "*";
            c.Response.Headers.CacheControl = "public, max-age=300";
            Mime.TryGetContentType(path, out var ct);
            await Results.File(path, ct ?? "application/octet-stream", enableRangeProcessing: true, lastModified: File.GetLastWriteTimeUtc(path)).ExecuteAsync(c);
        }));
        web.Map("/data/depots/{**rest}", async c => await NotFound(c));
        web.Map("/data/depots", async c => await NotFound(c));

        Func<HttpContext, Task> api = c => OnGameFiles(c, Q(c, "appid"), () => HandleAction(c));
        web.MapGet("/api.php", api.Invoke);
        web.MapPost("/api.php", api.Invoke);
        web.MapGet("/api/{action}", c => OnGameFiles(c, Q(c, "appid"), () => HandleAction(c, RV(c, "action"))));

        MapSaves();
        MapProfiles();
        MapChat();
        MapAdmin();
    }

    static async Task NotFound(HttpContext c)
    {
        c.Response.StatusCode = 404;
        c.Response.ContentType = "text/html; charset=utf-8";
        await c.Response.WriteAsync("Not found");
    }

    async Task HandleAction(HttpContext c, string? fromRoute = null)
    {
        var body = c.Request.Method == "POST" ? await Body(c, 64 * 1024) : null;
        var action = fromRoute ?? Q(c, "action");
        if (action.Length == 0) action = J.AsString(J.Get(body, "action")) ?? "";
        var ip = Ip(c);

        if (action is not ("ping" or "login" or "register" or "username_check" or "session" or "logout") && !Trusted(c) && SessionOf(c) == null)
        {
            await Fail(c, 401, "Sign in required");
            return;
        }

        var paused = settings.Maintenance;
        if (paused.Length > 0 && action is "manifest" or "filelist" or "chunk" or "download")
        {
            await Reply(c, 503, new Dictionary<string, object?> { ["success"] = false, ["maintenance"] = true, ["error"] = paused });
            return;
        }

        switch (action)
        {
            case "ping":
            {
                var pong = new Dictionary<string, object?>
                {
                    ["success"] = true, ["status"] = "ok", ["app"] = "FUME", ["version"] = "2.0.0", ["time"] = Util.Now(),
                    ["node"] = true, ["server_id"] = config.ServerId, ["lan_chat"] = settings.LanChat && Trusted(c),
                };
                if (!Trusted(c)) pong["sign_in"] = true;
                await Reply(c, 200, pong);
                return;
            }

            case "store":
            case "depot_list":
            {
                var (games, unavailable) = StoreList(nocase: true);
                await Reply(c, 200, new Dictionary<string, object?> { ["success"] = true, ["games"] = games, ["depots"] = games, ["unavailable"] = unavailable });
                return;
            }

            case "depot_info":
            case "depot_settings":
            {
                var appid = Q(c, "appid");
                if (appid.Length == 0) { await Fail(c, 400, "Missing appid"); return; }
                var d = DepotOf(appid);
                if (d == null) { await Fail(c, 404, "Not found"); return; }
                if (action == "depot_info") { await Ok(c, new() { ["depot"] = DepotRow(d) }); return; }
                await Reply(c, 200, new Dictionary<string, object?>
                {
                    ["success"] = true, ["appid"] = d["appid"],
                    ["launch_commands"] = Manifest.ParseJsonArray(d.SN("launch_commands_json")),
                    ["gbe_settings_path"] = d["gbe_settings_path"], ["gbe_listen_port"] = d["gbe_listen_port"],
                    ["gbe_offline"] = d.L("gbe_offline") == 1, ["multiplayer"] = d.L("multiplayer") == 1,
                    ["multiplayer_type"] = d["multiplayer_type"], ["creators"] = d["creators"], ["collection"] = d["collection"],
                    ["engine"] = d["engine"], ["images"] = DepotImages(d.S("appid")),
                });
                return;
            }

            case "manifest":
            {
                var appid = Q(c, "appid");
                if (!Util.SafeAppid(appid)) { await Fail(c, 400, "Invalid appid"); return; }
                var d = Db.One("SELECT * FROM depots WHERE appid=? AND is_active=1", appid);
                if (d == null) { await Fail(c, 404, "Not found"); return; }
                await Reply(c, 200, Manifest.Build(d, DepotImages(appid), DepotFiles.List(Db, appid)));
                return;
            }

            case "download":
            {
                var appid = Q(c, "appid");
                void Plain(int s, string m) { c.Response.StatusCode = s; c.Response.ContentType = "text/plain; charset=utf-8"; }
                if (appid.Length == 0 || !Util.SafeAppid(appid)) { Plain(400, ""); await c.Response.WriteAsync("Invalid appid"); return; }
                var d = Db.One("SELECT * FROM depots WHERE appid=? AND is_active=1", appid);
                var root = d == null ? null : storage.RootOf(appid);
                if (string.IsNullOrEmpty(d?.SN("rar_filename"))) { Plain(404, ""); await c.Response.WriteAsync("Depot or file not found"); return; }
                string filePath;
                try { filePath = Depots.PathIn(root!, appid, Path.GetFileName(d.S("rar_filename"))); }
                catch { Plain(400, ""); await c.Response.WriteAsync("Invalid path"); return; }
                var fi = new FileInfo(filePath);
                if (!fi.Exists) { storage.RootOf(appid); Plain(404, ""); await c.Response.WriteAsync("File not on disk"); return; }
                long total = fi.Length;
                var h = c.Response.Headers;
                h["Accept-Ranges"] = "bytes";
                c.Response.ContentType = "application/octet-stream";
                h.ContentDisposition = $"attachment; filename=\"{Regex.Replace(Path.GetFileName(d.S("rar_filename")), "[\"\r\n]", "_")}\"";
                h.CacheControl = "no-store";
                if (!string.IsNullOrEmpty(d.SN("sha256"))) h.ETag = $"\"{d.S("sha256")}\"";
                var range = ParseRange(c.Request.Headers.Range.ToString(), total);
                if (range is "unsatisfiable") { c.Response.StatusCode = 416; h["Content-Range"] = $"bytes */{total}"; return; }
                long start = 0, count = total;
                if (range is ValueTuple<long, long> r)
                {
                    c.Response.StatusCode = 206;
                    h["Content-Range"] = $"bytes {r.Item1}-{r.Item2}/{total}";
                    start = r.Item1; count = r.Item2 - r.Item1 + 1;
                }
                c.Response.ContentLength = count;
                archives[c] = 0;
                try { await c.Response.SendFileAsync(filePath, start, count, c.RequestAborted); }
                catch
                {
                    if (!c.Response.HasStarted) storage.RootOf(appid);
                    c.Abort();
                }
                finally { archives.TryRemove(c, out _); }
                return;
            }

            case "filelist":
            case "chunk":
            {
                var appid = Q(c, "appid"); var hash = Q(c, "hash");
                if (!Util.SafeAppid(appid) || (action == "chunk" && !Util.IsHash(hash))) { await Fail(c, 400, "Invalid appid or hash"); return; }
                var d = Db.One("SELECT build_id FROM depots WHERE appid=? AND is_active=1", appid);
                if (d == null) { await Fail(c, 404, "Not found"); return; }
                var root = storage.RootOf(appid);
                var build = d.SN("build_id");
                if (string.IsNullOrEmpty(build)) { await Fail(c, 404, "Not found"); return; }
                c.Response.Headers.CacheControl = "no-store";
                if (action == "filelist")
                {
                    var data = Builds.ReadBuild(root, appid, build);
                    if (data == null) { storage.RootOf(appid); await Fail(c, 404, "Not found"); return; }
                    c.Response.ContentType = "application/json";
                    c.Response.ContentLength = data.Length;
                    await c.Response.Body.WriteAsync(data);
                    return;
                }
                var fs = Builds.OpenChunk(root, appid, hash, out var len);
                if (fs == null) { storage.RootOf(appid); await Fail(c, 404, "Not found"); return; }
                await using (fs)
                {
                    c.Response.ContentType = "application/octet-stream";
                    c.Response.ContentLength = len;
                    try { await fs.CopyToAsync(c.Response.Body, c.RequestAborted); } catch { c.Abort(); }
                }
                return;
            }

            case "news":
            {
                var limit = (int)Math.Min(100, ParseIntOr(Q(c, "limit"), 20) is var l && l != 0 ? l : 20);
                var offset = (int)ParseIntOr(Q(c, "offset"), 0);
                await Ok(c, new() { ["news"] = Db.All("SELECT * FROM news WHERE is_published=1 ORDER BY created_at DESC LIMIT ? OFFSET ?", limit, offset) });
                return;
            }

            case "login":
            case "register":
            {
                var user = J.AsString(J.Get(body, "username"));
                var local = Trusted(c);
                var wait = action == "login" ? loginGuard.RetryAfter(ip, user, local) : 0;
                if (wait == 0) wait = authLimits[action].Take(ip);
                if (wait != 0) { await TooMany(c, wait); return; }
                if (action == "register" && !local && outsideRegistrations.Take(ip) is var hold && hold != 0) { await TooMany(c, hold); return; }
                var result = action == "login" ? await Users.Login(body, ip) : await Users.Register(body, local);
                if (action == "login" && result.TryGetValue("error", out var err) && (string?)err == "Invalid credentials") loginGuard.Fail(ip, user, local);
                await Reply(c, 200, result);
                return;
            }

            case "username_check":
            {
                if (c.Request.Method != "POST") { await Fail(c, 405, "POST required"); return; }
                var local = Trusted(c);
                var wait = authLimits["name"].Take(ip);
                if (wait == 0 && !local) wait = outsideNameChecks.Take(ip);
                if (wait != 0) { await TooMany(c, wait); return; }
                await Reply(c, 200, Users.NameTaken(body, local));
                return;
            }

            case "session":
            {
                var user = SessionOf(c);
                if (user == null) { await Fail(c, 401, "Sign in required"); return; }
                await Ok(c, new() { ["user"] = new Dictionary<string, object?> { ["username"] = user.Username, ["role"] = user.Role } });
                return;
            }

            case "logout":
            {
                if (c.Request.Method != "POST") { await Fail(c, 405, "POST required"); return; }
                var token = Bearer(c);
                if (token != null) Users.EndSession(token);
                await Ok(c);
                return;
            }

            default:
                await Fail(c, 404, $"Unknown action: {action}");
                return;
        }
    }

    static long ParseIntOr(string s, long def)
    {
        var m = Regex.Match(s.TrimStart(), @"^[+-]?\d+");
        return m.Success && long.TryParse(m.Value, out var v) ? v : (s.Length == 0 ? def : 0);
    }

    // (start,end) | "unsatisfiable" | null
    static object? ParseRange(string header, long total)
    {
        var m = Regex.Match((header ?? "").Trim(), @"^bytes=(\d*)-(\d*)$");
        if (!m.Success || (m.Groups[1].Value == "" && m.Groups[2].Value == "")) return null;
        long start, end;
        if (m.Groups[1].Value == "")
        {
            var n = long.Parse(m.Groups[2].Value);
            if (n == 0 || total == 0) return "unsatisfiable";
            start = Math.Max(0, total - n); end = total - 1;
        }
        else
        {
            start = long.Parse(m.Groups[1].Value);
            end = m.Groups[2].Value == "" ? total - 1 : Math.Min(long.Parse(m.Groups[2].Value), total - 1);
            if (start >= total || start > end) return "unsatisfiable";
        }
        return (start, end);
    }

    // ── player saves ──

    void MapSaves()
    {
        // Returns null when the request may go on.
        async Task<Users.SessionUser?> Auth(HttpContext c, bool drain)
        {
            async Task Refuse(int s, string e) { if (drain) await Drain(c.Request); await Fail(c, s, e); }
            var wait = savesLimit.Take(Ip(c));
            if (wait != 0) { if (drain) await Drain(c.Request); await TooMany(c, wait); return null; }
            var user = SessionOf(c);
            if (user == null) { await Refuse(401, "Sign in required"); return null; }
            if (!Util.SafeAppid(RV(c, "appid"))) { await Refuse(400, "Invalid appid"); return null; }
            return user;
        }

        web.MapGet("/api/saves/{appid}", async c =>
        {
            var user = await Auth(c, false); if (user == null) return;
            var rows = saves.Rows(user.Id, RV(c, "appid"));
            await Ok(c, new() { ["current"] = UserSaves.View(rows.ElementAtOrDefault(0)), ["previous"] = UserSaves.View(rows.ElementAtOrDefault(1)) });
        });

        web.MapGet("/api/saves/{appid}/data", async c =>
        {
            var user = await Auth(c, false); if (user == null) return;
            var rows = saves.Rows(user.Id, RV(c, "appid"));
            var row = rows.ElementAtOrDefault(Q(c, "which") == "previous" ? 1 : 0);
            var path = row == null ? null : Path.Combine(saves.Dir, Path.GetFileName(row.S("file")));
            if (path == null || !File.Exists(path)) { await Fail(c, 404, "No save on the server"); return; }
            c.Response.Headers.CacheControl = "no-store";
            c.Response.Headers["X-Content-Type-Options"] = "nosniff";
            await Results.File(path, "application/octet-stream", enableRangeProcessing: true, lastModified: File.GetLastWriteTimeUtc(path)).ExecuteAsync(c);
        });

        web.MapPut("/api/saves/{appid}", async c =>
        {
            var user = await Auth(c, true); if (user == null) return;
            var appid = RV(c, "appid");
            if (!Db.Any("SELECT 1 FROM depots WHERE appid=?", appid)) { await Drain(c.Request); await Fail(c, 404, "Game not found"); return; }
            var (status, body) = await saves.Receive(c.Request, user.Id, appid);
            if (status != 200 && !c.Request.Body.CanSeek) { await Drain(c.Request); }
            await Reply(c, status, body);
        });
    }

    // ── player profiles ──

    void MapProfiles()
    {
        async Task<Users.SessionUser?> Auth(HttpContext c)
        {
            var wait = profileLimit.Take(Ip(c));
            if (wait != 0) { await Drain(c.Request); await TooMany(c, wait); return null; }
            var user = SessionOf(c);
            if (user == null) { await Drain(c.Request); await Fail(c, 401, "Sign in required"); }
            return user;
        }
        static long Id(HttpContext c) => long.TryParse(RV(c, "id"), out var id) ? id : 0;

        web.MapGet("/api/profile", async c =>
        {
            var user = await Auth(c); if (user == null) return;
            await Ok(c, new() { ["profile"] = profiles.Full(user.Id) });
        });
        web.MapPut("/api/profile", async c =>
        {
            var user = await Auth(c); if (user == null) return;
            var body = await Body(c, 512 * 1024); if (body == null) return;
            profiles.Save(user.Id, body);
            await Ok(c);
        });
        web.MapPut("/api/profile/avatar", async c =>
        {
            var user = await Auth(c); if (user == null) return;
            using var ms = new MemoryStream();
            var buffer = new byte[81920]; int n;
            while ((n = await c.Request.Body.ReadAsync(buffer)) > 0)
            {
                if (ms.Length + n > Profiles.MaxAvatar) { await Drain(c.Request); await Fail(c, 413, "request entity too large"); return; }
                ms.Write(buffer, 0, n);
            }
            var bytes = ms.ToArray();
            if (Profiles.ImageType(bytes) == null) { await Fail(c, 400, "Invalid image file"); return; }
            profiles.SaveAvatar(user.Id, bytes);
            await Ok(c);
        });
        web.MapGet("/api/users", async c =>
        {
            if (await Auth(c) == null) return;
            await Ok(c, new() { ["users"] = profiles.Search(Q(c, "q") ?? "") });
        });
        web.MapGet("/api/users/{id}", async c =>
        {
            if (await Auth(c) == null) return;
            if (profiles.Full(Id(c)) is { } found) await Ok(c, new() { ["user"] = found });
            else await Fail(c, 404, "Unknown player");
        });
        web.MapGet("/api/users/{id}/avatar", async c =>
        {
            if (await Auth(c) == null) return;
            var bytes = profiles.Avatar(Id(c));
            if (bytes == null) { await Fail(c, 404, "No avatar"); return; }
            c.Response.Headers.CacheControl = "no-store";
            c.Response.Headers["X-Content-Type-Options"] = "nosniff";
            c.Response.ContentType = Profiles.ImageType(bytes) ?? "application/octet-stream";
            await c.Response.Body.WriteAsync(bytes);
        });
    }

    // ── chat ──

    void MapChat()
    {
        async Task<bool> ChatAuth(HttpContext c)
        {
            if ((settings.LanChat && Trusted(c)) || SessionOf(c) != null) return true;
            await Fail(c, 401, "Unauthorized");
            return false;
        }
        async Task<bool> Limit(HttpContext c, RateLimiter l)
        {
            var wait = l.Take(Ip(c));
            if (wait == 0) return true;
            await TooMany(c, wait);
            return false;
        }

        web.MapPost("/api/chat_message", async c =>
        {
            if (!await Limit(c, chatLimit) || !await ChatAuth(c)) return;
            var body = await Body(c, 64 * 1024);
            var message = Util.Trunc(J.AsString(J.Get(body, "message")), 4000);
            if (message.Length == 0) { await Reply(c, 200, new Dictionary<string, object?> { ["success"] = false, ["error"] = "Empty message" }); return; }
            long clientId = 0;
            if (J.Get(body, "client_id") is { } cid)
            {
                double dv = double.NaN;
                if (cid.ValueKind == JsonValueKind.Number) dv = cid.GetDouble();
                else if (cid.ValueKind == JsonValueKind.String && double.TryParse(cid.GetString()!.Trim(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var pd)) dv = pd;
                else if (cid.ValueKind == JsonValueKind.String && cid.GetString()!.Trim().Length == 0) dv = 0;
                if (!double.IsNaN(dv) && dv == Math.Floor(dv) && Math.Abs(dv) <= 9007199254740991.0) clientId = (long)dv;
            }
            var id = Db.Run("INSERT INTO chat_messages (client_id, from_steam_id, from_name, to_steam_id, message, attachment_url, attachment_name, timestamp) VALUES (?,?,?,?,?,?,?,?)",
                clientId, Util.Trunc(J.AsString(J.Get(body, "from_steam_id")), 32), Util.Trunc(J.AsString(J.Get(body, "from_name")), 64),
                Util.Trunc(J.AsString(J.Get(body, "to_steam_id")), 32), message, Util.Trunc(J.AsString(J.Get(body, "attachment_url")), 1024),
                Util.Trunc(J.AsString(J.Get(body, "attachment_name")), 255), Util.Now());
            Db.Run("DELETE FROM chat_messages WHERE id<=?", id - ChatLogRows);
            await Ok(c, new() { ["id"] = id });
        });

        web.MapPost("/api/attachment", async c =>
        {
            if (!await Limit(c, attachLimit) || !await ChatAuth(c)) return;
            await Attachment(c);
        });

        web.MapGet("/attachments/{filename}", async c =>
        {
            var name = Path.GetFileName(RV(c, "filename"));
            var fp = Path.Combine(attachmentsDir, name);
            // Only uploaded names, which also keeps out Windows device names and streams.
            if (!Db.Any("SELECT 1 FROM chat_attachments WHERE filename=?", name) || !File.Exists(fp)) { await NotFound(c); return; }
            foreach (var (k, v) in InertHeaders) c.Response.Headers[k] = v;
            c.Response.Headers.ContentDisposition = "attachment";
            Mime.TryGetContentType(fp, out var ct);
            await Results.File(fp, ct ?? "application/octet-stream", enableRangeProcessing: true, lastModified: File.GetLastWriteTimeUtc(fp)).ExecuteAsync(c);
        });
    }

    sealed record Upload(string? FieldName, string? FileName, string? ContentType, string? TempPath, long Size, Dictionary<string, string> Fields, string? Error);

    // Streams the first file part to disk (never more than maxBytes); the text fields come with it.
    static async Task<Upload> ReadMultipart(HttpContext c, string fileField, Func<string> dirOf, string suffix, long maxBytes, Func<string, string?> fileFilter)
    {
        var fields = new Dictionary<string, string>();
        string? ct = c.Request.ContentType;
        if (ct == null || !ct.StartsWith("multipart/form-data", StringComparison.OrdinalIgnoreCase))
            return new Upload(null, null, null, null, 0, fields, null);
        var boundary = HeaderUtilities.RemoveQuotes(MediaTypeHeaderValue.Parse(ct).Boundary).Value;
        if (string.IsNullOrEmpty(boundary)) throw new HttpError(400, "Bad request");
        var reader = new MultipartReader(boundary, c.Request.Body) { BodyLengthLimit = long.MaxValue, HeadersLengthLimit = 64 * 1024 };
        string? fname = null, ftype = null, temp = null, error = null;
        long size = 0;
        MultipartSection? section;
        while ((section = await reader.ReadNextSectionAsync()) != null)
        {
            var cd = ContentDispositionHeaderValue.TryParse(section.ContentDisposition, out var h) ? h : null;
            if (cd == null) continue;
            var fieldName = HeaderUtilities.RemoveQuotes(cd.Name).Value ?? "";
            if (!StringSegment.IsNullOrEmpty(cd.FileName) || !StringSegment.IsNullOrEmpty(cd.FileNameStar))
            {
                if (fieldName != fileField || temp != null || error != null) { await section.Body.CopyToAsync(Stream.Null); continue; }
                fname = (StringSegment.IsNullOrEmpty(cd.FileNameStar) ? HeaderUtilities.RemoveQuotes(cd.FileName) : cd.FileNameStar).Value ?? "";
                ftype = section.ContentType;
                error = fileFilter(fname);
                if (error != null) { await section.Body.CopyToAsync(Stream.Null); continue; }
                var dir = dirOf();
                Directory.CreateDirectory(dir);
                temp = Path.Combine(dir, Util.RandHex(6) + suffix);
                await using var fs = new FileStream(temp, FileMode.CreateNew, FileAccess.Write);
                var buf = new byte[81920];
                int n;
                while ((n = await section.Body.ReadAsync(buf)) > 0)
                {
                    size += n;
                    if (size > maxBytes) { error = "File too large"; break; }
                    await fs.WriteAsync(buf.AsMemory(0, n));
                }
                if (error != null) { fs.Close(); File.Delete(temp); temp = null; await Drain(c.Request); }
            }
            else if (fields.Count < 5)
            {
                using var sr = new StreamReader(section.Body, Encoding.UTF8, leaveOpen: true);
                var text = await sr.ReadToEndAsync();
                if (text.Length <= 4096) fields[fieldName] = text;
            }
        }
        return new Upload(fileField, fname, ftype, temp, size, fields, error);
    }

    async Task Attachment(HttpContext c)
    {
        Upload up;
        try { up = await ReadMultipart(c, "file", () => attachmentsDir, ".upload", 50L * 1024 * 1024, _ => null); }
        catch (HttpError) { throw; }
        if (up.Error != null) { await Fail(c, 400, up.Error); return; }
        if (up.TempPath == null) { await Reply(c, 200, new Dictionary<string, object?> { ["success"] = false, ["error"] = "No file" }); return; }
        try
        {
            var original = up.FileName ?? "";
            var ext = Path.GetExtension(Path.GetFileName(original.Replace('\\', '/'))).ToLowerInvariant();
            var name = $"{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}_{Util.RandHex(4)}{(Regex.IsMatch(ext, @"^\.[a-z0-9]{1,15}$") ? ext : "")}";
            long id; bool full = false;
            lock (Db.Gate)
            {
                var used = Db.Count("SELECT COALESCE(SUM(size), 0) AS n FROM chat_attachments");
                if (used + up.Size > config.AttachmentMaxTotalMb * 1024 * 1024)
                {
                    File.Delete(up.TempPath);
                    full = true;
                    id = 0;
                }
                else
                {
                    File.Move(up.TempPath, Path.Combine(attachmentsDir, name));
                    id = Db.Run("INSERT INTO chat_attachments (filename, original_name, mime_type, size, uploader, timestamp) VALUES (?,?,?,?,?,?)",
                        name, Util.Trunc(original, 255), Util.Trunc(up.ContentType ?? "text/plain", 128), up.Size,
                        Util.Trunc(up.Fields.GetValueOrDefault("uploader"), 64), Util.Now());
                }
            }
            if (full) { await Fail(c, 413, "Attachment storage is full"); return; }
            await Ok(c, new() { ["id"] = id, ["url"] = $"/attachments/{name}" });
        }
        finally { try { if (File.Exists(up.TempPath)) File.Delete(up.TempPath); } catch { } }
    }

    // ── admin ──

    readonly System.Collections.Concurrent.ConcurrentDictionary<string, bool> trailersBusy = new();

    void MapAdmin()
    {
        var g = web.MapGroup("/admin/api");
        g.AddEndpointFilter(async (ctx, next) =>
        {
            var c = ctx.HttpContext;
            var user = SessionOf(c);
            if (user == null) { await Fail(c, 401, "Sign in required"); return null; }
            if (user.Role != "admin") { await Fail(c, 403, "Admin rights required"); return null; }
            return await next(ctx);
        });

        // Parameters are validated after the body is read, like the Express router did.
        Func<HttpContext, int, Task<JsonElement?>> bodyOf = (c, limit) => Body(c, limit);
        async Task<bool> Params(HttpContext c)
        {
            if (c.Request.RouteValues.TryGetValue("appid", out var a) && !Util.SafeAppid(a?.ToString())) { await Fail(c, 400, "Invalid appid"); return false; }
            if (c.Request.RouteValues.TryGetValue("type", out var t) && !Util.SafeImageType(t?.ToString())) { await Fail(c, 400, "Invalid image type"); return false; }
            return true;
        }
        void Route(string method, string pattern, int limit, Func<HttpContext, JsonElement?, Task> h)
        {
            RequestDelegate d = async c =>
            {
                JsonElement? body = null;
                if (limit > 0) body = await Body(c, limit);
                if (!await Params(c)) return;
                await OnGameFiles(c, RV(c, "appid"), () => h(c, body));
            };
            g.MapMethods(pattern, [method], d);
        }
        const int Json10 = 10 * 1024 * 1024;

        Route("GET", "/depots", Json10, async (c, b) =>
        {
            var up = storage.AvailableRoots().Select(l => l.Id).ToHashSet();
            await Ok(c, new()
            {
                ["depots"] = Db.All("SELECT * FROM depots ORDER BY appid").Select(d =>
                {
                    var location = d.SN("location_id") ?? Storage.MainId;
                    return new Dictionary<string, object?>(DepotRow(d)) { ["location_id"] = location, ["available"] = up.Contains(location) };
                }).ToList(),
            });
        });

        Route("POST", "/depots", Json10, async (c, b) =>
        {
            var appid = J.Get(b, "appid"); var name = J.Get(b, "name");
            var appidS = J.AsString(appid);
            if (!J.Truthy(appid) || !J.Truthy(name) || !Util.CatalogAppid(appidS))
            { await Fail(c, 400, "appid and name required (appid: a number, or PREFIX_number such as noid_1, GOG_123)"); return; }
            var isActive = J.Get(b, "is_active");
            long active = 1;
            if (isActive is { } ia)
            {
                if (ia.ValueKind != JsonValueKind.Number || !ia.TryGetInt64(out active) || (active != 0 && active != 1)) { await Fail(c, 400, "is_active must be 0 or 1"); return; }
            }
            var kind = J.Get(b, "kind") is { } k ? J.AsString(k) : "game";
            if (kind is not ("game" or "tool")) { await Fail(c, 400, "kind must be game or tool"); return; }
            var taken = Db.One("SELECT appid FROM depots WHERE appid=? COLLATE NOCASE", appidS);
            if (taken != null) { await Reply(c, 200, new Dictionary<string, object?> { ["success"] = false, ["error"] = taken.S("appid") == appidS ? "appid exists" : $"appid exists as {taken.S("appid")}" }); return; }
            object? Or(string k) => J.Truthy(J.Get(b, k)) ? J.Bind(J.Get(b, k)!.Value) : "";
            var ry = J.Get(b, "release_year");
            object? year = J.Truthy(ry) ? J.ParseInt(ry!.Value) : null;
            var location = J.Get(b, "location_id") is { ValueKind: not JsonValueKind.Null } l ? J.AsString(l) : Storage.MainId;
            string? root = null;
            // One step, so that the location cannot be removed before the game is in it.
            lock (Db.Gate)
            {
                if (storage.Exists(location))
                {
                    root = storage.RootFor(location!);
                    Db.Run(@"INSERT INTO depots (appid,name,version,description,dev,genre,release_year,upload_date,is_active,kind,location_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                        appidS, J.Bind(name!.Value), Or("version"), Or("description"), Or("dev"), Or("genre"), year, Util.Now(), active, kind,
                        location == Storage.MainId ? null : location);
                }
            }
            if (root == null) { await Fail(c, 400, "Unknown depot location"); return; }
            Directory.CreateDirectory(Depots.PathIn(root, appidS!, "images"));
            Log.Info($"Game added: {appidS} {J.Str(J.Bind(name!.Value))}");
            GameChanged(appidS!);
            await Ok(c);
        });

        Route("PUT", "/depots/{appid}", Json10, async (c, b) =>
        {
            var appid = RV(c, "appid");
            string[] fields = ["name", "version", "description", "dev", "genre", "release_year", "launch_commands_json", "gbe_settings_path",
                "gbe_listen_port", "gbe_offline", "multiplayer", "multiplayer_type", "creators", "collection", "engine", "is_active", "kind",
                "install_steps_json", "save_paths_json", "nemir_settings_path"];
            if (J.Get(b, "nemir_settings_path") is { } nemir)
            {
                var badDir = nemir.ValueKind == JsonValueKind.String ? DepotFiles.DirError(nemir.GetString()) : DepotFiles.DirError(null);
                if (badDir != null) { await Fail(c, 400, badDir); return; }
            }
            if (J.Get(b, "kind") is { } kv && J.AsString(kv) is not ("game" or "tool")) { await Fail(c, 400, "kind must be game or tool"); return; }
            var updates = new List<string>(); var vals = new List<object?>();
            foreach (var f in fields)
            {
                if (J.Get(b, f) is not { } v) continue;
                var (value, error) = Manifest.NormalizeJsonField(f, v);
                if (error != null) { await Fail(c, 400, error); return; }
                updates.Add($"{f}=?"); vals.Add(value);
            }
            if (updates.Count == 0) { await Ok(c, new() { ["message"] = "nothing to update" }); return; }
            vals.Add(appid);
            Db.Run($"UPDATE depots SET {string.Join(",", updates)} WHERE appid=?", vals.ToArray());
            Log.Info($"Game changed: {appid}");
            GameChanged(appid);
            await Ok(c);
        });

        Route("POST", "/depots/import", Json10, async (c, b) =>
        {
            var (imported, skipped) = ImportDepots();
            await Ok(c, new() { ["imported"] = imported, ["skipped"] = skipped });
        });

        Route("DELETE", "/depots/{appid}", Json10, async (c, b) =>
        {
            var appid = RV(c, "appid");
            if (!Db.Any("SELECT 1 FROM depots WHERE appid=?", appid)) { await Fail(c, 404, "Game not found"); return; }
            var warning = await DeleteDepot(appid);
            await Ok(c, warning == null ? null : new() { ["warning"] = warning });
        });

        Route("GET", "/storage", Json10, async (c, b) => await Ok(c, new() { ["locations"] = storage.List() }));
        Route("POST", "/storage/browse", Json10, async (c, b) =>
        {
            var (error, path, entries) = storage.Browse(J.Get(b, "path")?.ToString());
            if (error != null) { await Fail(c, 200, error); return; }
            await Ok(c, new() { ["path"] = path, ["entries"] = entries });
        });
        Route("POST", "/storage", Json10, async (c, b) =>
        {
            var (error, location, imported, skipped) = AddLocation(J.Get(b, "path")?.ToString());
            if (error != null) { await Fail(c, 200, error); return; }
            await Ok(c, new() { ["location"] = location, ["imported"] = imported, ["skipped"] = skipped });
        });
        Route("DELETE", "/storage/{id}", Json10, async (c, b) =>
        {
            if (RemoveLocation(RV(c, "id")) is { } error) { await Fail(c, 200, error); return; }
            await Ok(c);
        });

        // upload ignore lists
        // One step: once the row is gone, the folder would be one of the main location.
        Task OnLists(HttpContext c, Func<string, string?> change)
        {
            var appid = RV(c, "appid");
            var (status, error) = (404, (string?)"Depot not found");
            lock (Db.Gate)
            {
                if (DepotOf(appid) != null)
                {
                    (status, error) = (400, change(depots.Path(appid, "ignorelist")));
                    // Lists on a drive that just went look like none.
                    storage.RootOf(appid);
                }
            }
            return error == null ? Ok(c) : Fail(c, status, error);
        }
        Route("GET", "/depots/{appid}/ignorelists", Json10, async (c, b) =>
        {
            var appid = RV(c, "appid");
            if (!Db.Any("SELECT 1 FROM depots WHERE appid=?", appid)) { await Fail(c, 404, "Depot not found"); return; }
            var lists = IgnoreLists.Read(depots.Path(appid, "ignorelist"));
            storage.RootOf(appid);
            await Ok(c, new() { ["lists"] = lists });
        });
        Route("PUT", "/depots/{appid}/ignorelists", Json10, (c, b) => OnLists(c, folder =>
        {
            var name = J.AsString(J.Get(b, "name")); var rules = IgnoreLists.Rules(J.Get(b, "rules"));
            return !IgnoreLists.NameOk(name) ? "Bad list name" : rules == null ? IgnoreLists.RulesRefusal : IgnoreLists.Save(folder, name!, rules);
        }));
        Route("DELETE", "/depots/{appid}/ignorelists", Json10, (c, b) => OnLists(c, folder =>
        {
            var name = J.AsString(J.Get(b, "name"));
            if (!IgnoreLists.NameOk(name)) return "Bad list name";
            IgnoreLists.Delete(folder, name!);
            return null;
        }));

        // depot settings files
        Route("GET", "/depots/{appid}/files", Json10, async (c, b) =>
        {
            if (!Db.Any("SELECT 1 FROM depots WHERE appid=?", RV(c, "appid"))) { await Fail(c, 404, "Depot not found"); return; }
            await Ok(c, new() { ["files"] = DepotFiles.List(Db, RV(c, "appid")) });
        });
        Route("PUT", "/depots/{appid}/files", Json10, async (c, b) =>
        {
            var appid = RV(c, "appid");
            if (!Db.Any("SELECT 1 FROM depots WHERE appid=?", appid)) { await Fail(c, 404, "Depot not found"); return; }
            var path = J.AsString(J.Get(b, "path")); var content = J.AsString(J.Get(b, "content"));
            var error = DepotFiles.FileError(path, content);
            if (error != null) { await Fail(c, 400, error); return; }
            var stored = path!.Replace('\\', '/');
            lock (Db.Gate)
            {
                var files = DepotFiles.List(Db, appid);
                var old = files.FirstOrDefault(f => f.S("path").ToLowerInvariant() == stored.ToLowerInvariant());
                if (old == null && files.Count >= DepotFiles.MaxFiles) { error = $"At most {DepotFiles.MaxFiles} files per game"; }
                else Db.Tx(() =>
                {
                    if (old != null) Db.Run("DELETE FROM depot_files WHERE appid=? AND path=?", appid, old["path"]);
                    Db.Run("INSERT INTO depot_files (appid,path,content) VALUES (?,?,?)", appid, stored, content);
                });
            }
            if (error != null) { await Fail(c, 400, error); return; }
            GameChanged(appid);
            await Ok(c);
        });
        Route("DELETE", "/depots/{appid}/files", Json10, async (c, b) =>
        {
            var appid = RV(c, "appid");
            if (!Db.Any("SELECT 1 FROM depots WHERE appid=?", appid)) { await Fail(c, 404, "Depot not found"); return; }
            var path = J.AsString(J.Get(b, "path"));
            var error = DepotFiles.PathError(path);
            if (error != null) { await Fail(c, 400, error); return; }
            var stored = path!.Replace('\\', '/');
            var old = DepotFiles.List(Db, appid).FirstOrDefault(f => f.S("path").ToLowerInvariant() == stored.ToLowerInvariant());
            if (old != null) Db.Run("DELETE FROM depot_files WHERE appid=? AND path=?", appid, old["path"]);
            GameChanged(appid);
            await Ok(c);
        });

        MapBuilds(Route);

        // images
        bool Known(string appid) => Db.Any("SELECT 1 FROM depots WHERE appid=?", appid);
        Route("POST", "/depots/{appid}/images/{type}", 0, async (c, _) =>
        {
            var appid = RV(c, "appid"); var type = RV(c, "type");
            var up = await ReadMultipart(c, "image", () => depots.Path(appid, "images"), ".tmp", long.MaxValue,
                n => Util.VideoTypes.Contains(type) ? (Util.ImageExt(n) == ".mp4" ? null : "The video must be an .mp4 file")
                    : Util.ImageExts.Contains(Util.ImageExt(n)) ? null : "Image must be png, jpg, jpeg, gif, webp, bmp or ico");
            if (up.Error != null) { await Fail(c, 400, up.Error); return; }
            if (up.TempPath == null) { await Fail(c, 400, "No file"); return; }
            try
            {
                var imgDir = Path.GetDirectoryName(up.TempPath)!;
                var filename = type + Util.ImageExt(up.FileName!);
                bool known;
                lock (Db.Gate)
                {
                    if (known = Known(appid))
                    {
                        File.Move(up.TempPath, Path.Combine(imgDir, filename), true);
                        Db.Run("INSERT OR REPLACE INTO depot_images (appid,type,filename) VALUES (?,?,?)", appid, type, filename);
                    }
                }
                if (!known) { Builds.Delete(up.TempPath); TryRmdir(imgDir); TryRmdir(Path.GetDirectoryName(imgDir)!); await Fail(c, 404, "Game not found"); return; }
                GameChanged(appid);
                await Ok(c, new() { ["filename"] = filename, ["url"] = $"/data/depots/{appid}/images/{filename}" });
            }
            finally { try { if (File.Exists(up.TempPath)) File.Delete(up.TempPath); } catch { } }
        });
        // For saving a copy: also serves a hidden game's files, which /data does not.
        Route("GET", "/depots/{appid}/images/{type}", 0, async (c, b) =>
        {
            var appid = RV(c, "appid");
            var row = Db.One("SELECT filename FROM depot_images WHERE appid=? AND type=?", appid, RV(c, "type"));
            var path = row == null ? null : depots.Path(appid, "images", Path.GetFileName(row.S("filename")));
            if (path == null || !File.Exists(path))
            {
                if (row != null) storage.RootOf(appid);
                await Fail(c, 404, "No such file");
                return;
            }
            foreach (var (k, v) in InertHeaders) c.Response.Headers[k] = v;
            Mime.TryGetContentType(path, out var ct);
            await Results.File(path, ct ?? "application/octet-stream").ExecuteAsync(c);
        });
        Route("DELETE", "/depots/{appid}/images/{type}", Json10, async (c, b) =>
        {
            var appid = RV(c, "appid"); var type = RV(c, "type");
            var row = Db.One("SELECT filename FROM depot_images WHERE appid=? AND type=?", appid, type);
            if (row != null)
            {
                var file = depots.Path(appid, "images", Path.GetFileName(row.S("filename")));
                // A client may be reading it: then the file stays, but the game no longer has it.
                try { Builds.Delete(file); } catch (IOException) { }
                // A drive that just went looks like a file already removed.
                storage.RootOf(appid);
                Db.Run("DELETE FROM depot_images WHERE appid=? AND type=?", appid, type);
                GameChanged(appid);
            }
            await Ok(c);
        });

        Route("POST", "/depots/{appid}/trailer", Json10, async (c, b) =>
        {
            var appid = RV(c, "appid");
            Task Refuse(int status, string error) => Fail(c, status, error);
            if (!Known(appid)) { await Refuse(404, "Game not found"); return; }
            var slot = J.Truthy(J.Get(b, "slot")) ? J.AsString(J.Get(b, "slot"))! : "trailer";
            if (!Util.VideoTypes.Contains(slot)) { await Refuse(400, "Invalid image type"); return; }
            if (!trailersBusy.TryAdd(appid, true)) { await Refuse(409, "A trailer for this game is already downloading"); return; }
            string? temp = null;
            try
            {
                var dir = "";
                // One step: once the row is gone, the folder would be one of the main location.
                lock (Db.Gate)
                {
                    if (Known(appid))
                    {
                        dir = depots.Path(appid, "images");
                        Directory.CreateDirectory(dir);
                        temp = Path.Combine(dir, $"trailer.{Guid.NewGuid():N}.tmp");
                    }
                }
                if (temp == null) { await Refuse(404, "Game not found"); return; }
                await Trailer.Save(J.Truthy(J.Get(b, "url")) ? J.AsString(J.Get(b, "url"))! : "", temp);
                bool known;
                lock (Db.Gate)
                {
                    if (known = Known(appid))
                    {
                        File.Move(temp, Path.Combine(dir, slot + ".mp4"), true);
                        Db.Run("INSERT OR REPLACE INTO depot_images (appid,type,filename) VALUES (?,?,?)", appid, slot, slot + ".mp4");
                    }
                }
                if (!known) { await Refuse(404, "Game not found"); return; }
                Log.Info($"Trailer saved: {appid}");
                GameChanged(appid);
                await Ok(c, new() { ["url"] = $"/data/depots/{appid}/images/{slot}.mp4" });
            }
            catch (Trailer.Failure e)
            {
                if (e.Status >= 500) storage.RootOf(appid);
                await Refuse(e.Status, e.Message);
            }
            finally
            {
                if (temp != null) try { File.Delete(temp); } catch { }
                trailersBusy.TryRemove(appid, out _);
            }
        });

        // news
        Route("GET", "/news", Json10, async (c, b) => await Ok(c, new() { ["news"] = Db.All("SELECT * FROM news ORDER BY created_at DESC") }));
        Route("POST", "/news", Json10, async (c, b) =>
        {
            var title = J.Get(b, "title"); var body = J.Get(b, "body");
            if (!J.Truthy(title) || !J.Truthy(body)) { await Reply(c, 200, new Dictionary<string, object?> { ["success"] = false, ["error"] = "title and body required" }); return; }
            var id = Db.Run("INSERT INTO news (title,body,created_at,is_published) VALUES (?,?,?,?)", J.Bind(title!.Value), J.Bind(body!.Value), Util.Now(), J.Truthy(J.Get(b, "is_published")) ? 1 : 0);
            PushNews();
            await Ok(c, new() { ["id"] = id });
        });
        Route("PUT", "/news/{id}", Json10, async (c, b) =>
        {
            object? Nz(string k) => J.Get(b, k) is { } v && J.Truthy(v) ? J.Bind(v) : null;
            object? pub = null;
            if (J.Get(b, "is_published") is { } ip) pub = ip.ValueKind switch { JsonValueKind.True => 1L, JsonValueKind.False => 0L, JsonValueKind.Number => J.Bind(ip), JsonValueKind.String => double.TryParse(ip.GetString(), out var d) ? (long)d : 0L, _ => null };
            Db.Run("UPDATE news SET title=COALESCE(?,title), body=COALESCE(?,body), is_published=COALESCE(?,is_published) WHERE id=?", Nz("title"), Nz("body"), pub, RV(c, "id"));
            PushNews();
            await Ok(c);
        });
        Route("DELETE", "/news/{id}", Json10, async (c, b) =>
        {
            Db.Run("DELETE FROM news WHERE id=?", RV(c, "id"));
            PushNews();
            await Ok(c);
        });

        MapUsers(Route);

        Route("GET", "/uploadrules", Json10, async (c, b) => await Reply(c, 200, UploadRules.Reply(DataDir)));
        Route("PUT", "/uploadrules", Json10, async (c, b) =>
        {
            var reset = J.Get(b, "reset") is { ValueKind: JsonValueKind.True };
            var rules = reset ? null : UploadRules.Clean(b);
            if (!reset && rules == null) { await Fail(c, 400, UploadRules.Refusal); return; }
            Config.SaveSettings(DataDir, new() { [UploadRules.Key] = rules });
            await Reply(c, 200, UploadRules.Reply(DataDir));
        });

        Route("GET", "/settings", Json10, async (c, b) => await Reply(c, 200, SettingsReply()));
        Route("PUT", "/settings", Json10, async (c, b) =>
        {
            if (!Config.ValidSettings(b)) { await Fail(c, 400, "Accepted: registration (open, approval, closed), lanChat (boolean)"); return; }
            var patch = new Dictionary<string, object?>();
            foreach (var p in b!.Value.EnumerateObject()) patch[p.Name] = p.Value.ValueKind == JsonValueKind.String ? p.Value.GetString() : p.Value.GetBoolean();
            Config.SaveSettings(DataDir, patch);
            if (patch.TryGetValue("registration", out var rg)) settings.Registration = (string)rg!;
            if (patch.TryGetValue("lanChat", out var lc)) settings.LanChat = (bool)lc!;
            await Reply(c, 200, SettingsReply());
        });

        Dictionary<string, object?> UpdateReply()
        {
            var o = Updater!.Status();
            o["success"] = true; o["modeSource"] = UpdateSources.Mode; o["prereleaseSource"] = UpdateSources.Prerelease;
            return o;
        }
        Route("GET", "/update", Json10, async (c, b) => await Reply(c, 200, UpdateReply()));
        Route("POST", "/update/check", Json10, async (c, b) => { await Updater!.Check(); await Reply(c, 200, UpdateReply()); });
        // Answers at once: the server leaves when it has staged the update, and the page polls GET /update.
        Route("POST", "/update/install", Json10, async (c, b) =>
        {
            try { _ = Updater!.Install().ContinueWith(t => t.Exception, TaskContinuationOptions.OnlyOnFaulted); }
            catch (UpdateException e) { await Fail(c, 400, e.Message); return; }
            await Ok(c);
        });

        // chat management
        Route("GET", "/messages", Json10, async (c, b) =>
            await Ok(c, new() { ["messages"] = Db.All("SELECT * FROM chat_messages ORDER BY timestamp DESC LIMIT 500") }));
        Route("PUT", "/messages/{id}", Json10, async (c, b) =>
        {
            var m = J.Get(b, "message");
            if (!J.Truthy(m)) { await Reply(c, 200, new Dictionary<string, object?> { ["success"] = false, ["error"] = "Empty message" }); return; }
            Db.Run("UPDATE chat_messages SET message=? WHERE id=?", J.Bind(m!.Value), RV(c, "id"));
            await Ok(c);
        });
        Route("DELETE", "/messages/{id}", Json10, async (c, b) =>
        {
            var row = Db.One("SELECT client_id, from_steam_id FROM chat_messages WHERE id=?", RV(c, "id"));
            Db.Run("DELETE FROM chat_messages WHERE id=?", RV(c, "id"));
            if (row != null && row.L("client_id") != 0)
                Send(Msg("chat_delete", new Dictionary<string, object?> { ["client_id"] = row["client_id"], ["from_steam_id"] = row["from_steam_id"] }, ts: false));
            await Ok(c);
        });
        Route("DELETE", "/messages", Json10, async (c, b) =>
        {
            var count = Db.Count("SELECT COUNT(*) AS n FROM chat_messages");
            Db.Run("DELETE FROM chat_messages");
            await Ok(c, new() { ["count"] = count });
        });

        Route("GET", "/attachments", Json10, async (c, b) =>
            await Ok(c, new() { ["attachments"] = Db.All("SELECT * FROM chat_attachments ORDER BY timestamp DESC LIMIT 500") }));
        Route("DELETE", "/attachments/{id}", Json10, async (c, b) =>
        {
            var row = Db.One("SELECT filename FROM chat_attachments WHERE id=?", RV(c, "id"));
            if (row != null)
            {
                try { File.Delete(Path.Combine(attachmentsDir, Path.GetFileName(row.S("filename")))); } catch { }
                Db.Run("DELETE FROM chat_attachments WHERE id=?", RV(c, "id"));
            }
            await Ok(c);
        });
        Route("DELETE", "/attachments", Json10, async (c, b) =>
        {
            var rows = Db.All("SELECT filename FROM chat_attachments");
            foreach (var r in rows) try { File.Delete(Path.Combine(attachmentsDir, Path.GetFileName(r.S("filename")))); } catch { }
            Db.Run("DELETE FROM chat_attachments");
            await Ok(c, new() { ["count"] = rows.Count });
        });

        Route("POST", "/console", Json10, async (c, b) =>
        {
            var v = J.Get(b, "line");
            var line = v is { ValueKind: JsonValueKind.String } s ? s.GetString()! : null;
            if (line == null || line.IndexOfAny(['\r', '\n']) >= 0) { await Fail(c, 400, "line must be one line of text"); return; }
            var source = new Source(SessionOf(c)!.Username, run => c.Response.OnCompleted(() => { _ = Task.Run(run); return Task.CompletedTask; }));
            await Ok(c, new() { ["output"] = await Cli.Run(line, source) });
        });

        Route("POST", "/broadcast", Json10, async (c, b) =>
        {
            var message = (J.AsString(J.Get(b, "message")) ?? "").Trim();
            if (message.Length == 0) { await Reply(c, 200, new Dictionary<string, object?> { ["success"] = false, ["error"] = "Empty message" }); return; }
            await Ok(c, new() { ["sent"] = Broadcast(message) });
        });
    }

    static void TryRmdir(string d) { try { Directory.Delete(d); } catch { } }

    Dictionary<string, object?> SettingsReply() => new() { ["success"] = true, ["registration"] = settings.Registration, ["lanChat"] = settings.LanChat };

    void MapUsers(Action<string, string, int, Func<HttpContext, JsonElement?, Task>> Route)
    {
        const int L = 10 * 1024 * 1024;
        Row? Find(string id) => Db.One("SELECT id,status FROM users WHERE id=?", id);
        Task KeepAnAdmin(HttpContext c) => Fail(c, 409, "The server needs at least one active admin");

        Route("GET", "/users", L, async (c, b) => await Ok(c, new()
        {
            ["users"] = Db.All("SELECT id,username,email,steam_id,is_banned,register_date,last_login,role,status FROM users"),
        }));

        Func<HttpContext, JsonElement?, Task> OnPending(Action<object> action) => async (c, b) =>
        {
            var user = Find(RV(c, "id"));
            if (user == null) { await Fail(c, 404, "User not found"); return; }
            if (user.SN("status") != "pending") { await Fail(c, 400, "User is not pending"); return; }
            action(user["id"]!);
            await Ok(c);
        };
        Route("POST", "/users/{id}/approve", L, OnPending(Users.Approve));
        Route("POST", "/users/{id}/reject", L, OnPending(Users.Reject));

        Route("PUT", "/users/{id}/role", L, async (c, b) =>
        {
            var role = J.AsString(J.Get(b, "role"));
            if (role != "admin" && role != "user") { await Fail(c, 400, "role must be 'admin' or 'user'"); return; }
            var user = Find(RV(c, "id"));
            if (user == null) { await Fail(c, 404, "User not found"); return; }
            if (role != "admin" && Users.IsLastAdmin(user["id"]!)) { await KeepAnAdmin(c); return; }
            Db.Run("UPDATE users SET role=? WHERE id=?", role, user["id"]);
            await Ok(c);
        });
        Route("POST", "/users/{id}/ban", L, async (c, b) =>
        {
            var found = Find(RV(c, "id"))?["id"];
            if (found != null && Users.IsLastAdmin(found)) { await KeepAnAdmin(c); return; }
            Users.Ban(found ?? RV(c, "id"));
            await Ok(c);
        });
        Route("POST", "/users/{id}/unban", L, async (c, b) =>
        {
            Users.Unban(RV(c, "id"));
            await Ok(c);
        });
    }

    // ── chunked builds ──

    void MapBuilds(Action<string, string, int, Func<HttpContext, JsonElement?, Task>> Route)
    {
        // Raw-body routes read the bytes themselves.
        void Raw(string method, string pattern, Func<HttpContext, Task> h)
        {
            g2.MapMethods(pattern, [method], async c =>
            {
                if (!await ParamsOk(c)) return;
                await OnGameFiles(c, RV(c, "appid"), () => h(c));
            });
        }

        Route("POST", "/depots/{appid}/chunks/missing", 10 * 1024 * 1024, async (c, b) =>
        {
            var appid = RV(c, "appid");
            var hashes = J.Get(b, "hashes");
            if (hashes is not { ValueKind: JsonValueKind.Array } arr || arr.GetArrayLength() > Builds.MaxHashes
                || !arr.EnumerateArray().All(h => h.ValueKind == JsonValueKind.String && Util.IsHash(h.GetString())))
            { await Fail(c, 400, $"\"hashes\" must be at most {Builds.MaxHashes} chunk hashes"); return; }
            if (DepotOf(appid) == null) { await Fail(c, 404, "Depot not found"); return; }
            var root = storage.RootOf(appid);
            var missing = new List<string>(); var have = new Dictionary<string, object?>();
            foreach (var hash in arr.EnumerateArray().Select(h => h.GetString()!).Distinct())
            {
                var found = Builds.FindChunk(root, appid, hash);
                if (found is { Length: not null }) have[hash] = new object[] { found.Size, found.Zstd };
                else missing.Add(hash);
            }
            // Chunks of a drive that just went away are not missing.
            if (missing.Count > 0) storage.RootOf(appid);
            await Ok(c, new() { ["missing"] = missing, ["have"] = have });
        });

        Raw("PUT", "/depots/{appid}/chunks/{hash}", async c =>
        {
            var appid = RV(c, "appid"); var hash = RV(c, "hash"); var zstd = Q(c, "zstd");
            byte[] data;
            try { data = await ReadLimited(c.Request, Builds.ChunkSize); }
            catch (HttpError e) { await Fail(c, e.Status, e.Message); return; }
            if (!Util.IsHash(hash)) { await Fail(c, 400, "Invalid hash"); return; }
            if (zstd != "0" && zstd != "1") { await Fail(c, 400, "Invalid zstd flag"); return; }
            if (data.Length == 0) { await Fail(c, 400, "Empty chunk"); return; }
            if (DepotOf(appid) == null) { await Fail(c, 404, "Depot not found"); return; }
            byte[] plain = data;
            if (zstd == "1")
            {
                try { plain = await Task.Run(() => Builds.Decompress(data, Builds.ChunkSize)); }
                catch { await Fail(c, 422, "The chunk does not match its name"); return; }
            }
            if (Util.Sha256Hex(plain) != hash) { await Fail(c, 422, "The chunk does not match its name"); return; }
            ChunkInfo? found = null;
            lock (Db.Gate)
            {
                if (DepotOf(appid) != null)
                {
                    var root = storage.RootOf(appid);
                    found = Builds.FindChunk(root, appid, hash);
                    if (found == null)
                    {
                        var target = Builds.ChunkPathFor(root, appid, hash, zstd == "1");
                        File.Move(Builds.WriteTemp(target, data, () => storage.RootOf(appid)), target, true);
                        found = new ChunkInfo(target, data.Length, int.Parse(zstd), zstd == "1" ? null : data.Length);
                    }
                    if (found.Length == null)
                    {
                        var record = Builds.LengthPathFor(root, appid, hash);
                        File.Move(Builds.WriteTemp(record, Encoding.UTF8.GetBytes(plain.Length.ToString()), () => storage.RootOf(appid)), record, true);
                    }
                }
            }
            if (found == null) { await Fail(c, 404, "Depot not found"); return; }
            await Ok(c, new() { ["stored"] = new object[] { found.Size, found.Zstd } });
        });

        Raw("POST", "/depots/{appid}/build", async c =>
        {
            var appid = RV(c, "appid");
            var depot = DepotOf(appid);
            if (depot == null) { await Drain(c.Request); await Fail(c, 404, "Depot not found"); return; }
            byte[] raw;
            try { raw = await ReadLimited(c.Request, Builds.MaxListBytes); }
            catch (HttpError e) { await Fail(c, e.Status, e.Message); return; }
            JsonDocument doc;
            try { doc = JsonDocument.Parse(raw); } catch { await Fail(c, 400, "Bad file list: not JSON"); return; }
            using (doc)
            {
                var error = Builds.ListError(doc.RootElement);
                if (error != null) { await Fail(c, 400, $"Bad file list: {error}"); return; }
                string build = "";
                Builds.CheckResult? r = null;
                lock (Db.Gate)
                {
                    depot = DepotOf(appid);
                    if (depot != null)
                    {
                        var root = storage.RootOf(appid);
                        r = Builds.CheckList(root, appid, doc.RootElement);
                        if (r.Uneven == null && r.Missing.Count == 0)
                        {
                            build = Util.Sha256Hex(raw);
                            var target = Builds.ListPathFor(root, appid, build);
                            File.Move(Builds.WriteTemp(target, raw, () => storage.RootOf(appid)), target, true);
                            Db.Run("UPDATE depots SET build_id=?, install_size=?, file_size=?, rar_filename='', sha256=NULL, upload_date=? WHERE appid=?",
                                build, r.InstallSize, r.FileSize, Util.Now(), appid);
                            Log.Info($"New build of {appid}: {doc.RootElement.GetProperty("files").GetArrayLength()} files, {r.InstallSize} bytes ({r.FileSize} stored)");
                            Builds.DropUnusedPublic(Db, root, appid, build, r.Used);
                            var oldArchive = depot.SN("rar_filename");
                            if (!string.IsNullOrEmpty(oldArchive)) try { Builds.Delete(Depots.PathIn(root, appid, Path.GetFileName(oldArchive))); } catch { }
                        }
                        else storage.RootOf(appid);
                    }
                }
                if (r == null) { await Fail(c, 404, "Depot not found"); return; }
                if (r.Uneven != null) { await Fail(c, 400, $"Bad file list: chunk sizes do not add up: {r.Uneven}"); return; }
                if (r.Missing.Count > 0)
                {
                    await Reply(c, 409, new Dictionary<string, object?> { ["success"] = false, ["error"] = "Chunks are missing", ["missing"] = r.Missing.ToList() });
                    return;
                }
                GameChanged(appid);
                await Ok(c, new() { ["build"] = build });
            }
        });
    }

    RouteGroupBuilder? g2Cache;
    RouteGroupBuilder g2 => g2Cache ??= GroupFor();
    RouteGroupBuilder GroupFor()
    {
        // Same filter as the JSON admin routes.
        var g = web.MapGroup("/admin/api");
        g.AddEndpointFilter(async (ctx, next) =>
        {
            var c = ctx.HttpContext;
            var user = SessionOf(c);
            if (user == null) { await Fail(c, 401, "Sign in required"); return null; }
            if (user.Role != "admin") { await Fail(c, 403, "Admin rights required"); return null; }
            return await next(ctx);
        });
        return g;
    }
    async Task<bool> ParamsOk(HttpContext c)
    {
        if (c.Request.RouteValues.TryGetValue("appid", out var a) && !Util.SafeAppid(a?.ToString())) { await Fail(c, 400, "Invalid appid"); return false; }
        return true;
    }
}
