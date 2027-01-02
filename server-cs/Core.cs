using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;

namespace Fume;

public sealed class HttpError(int status, string message) : Exception(message)
{
    public int Status { get; } = status;
}

public static class Log
{
    public static readonly string[] Levels = ["error", "warn", "info", "debug"];
    static string level = "warn";
    static string? file;
    static long maxBytes = 10 * 1024 * 1024;
    static readonly object gate = new();
    public static int MaxFiles = 5;

    // server.log -> .1 -> .2 ...; MaxFiles counts the current file too.
    static void Rotate()
    {
        var last = MaxFiles - 1;
        for (var i = last + 1; File.Exists($"{file}.{i}"); i++) File.Delete($"{file}.{i}");
        if (last == 0) { File.Delete(file!); return; }
        File.Delete($"{file}.{last}");
        for (var i = last - 1; i > 0; i--) if (File.Exists($"{file}.{i}")) File.Move($"{file}.{i}", $"{file}.{i + 1}");
        File.Move(file!, file + ".1", true);
    }

    public static string Level => level;
    public static bool SetLevel(string l)
    {
        if (!Levels.Contains(l)) return false;
        level = l;
        return true;
    }
    public static void Configure(string? lvl, string? path)
    {
        if (lvl != null) SetLevel(lvl);
        if (path != null) file = path;
    }

    static void Write(string lvl, string msg)
    {
        if (Array.IndexOf(Levels, lvl) > Array.IndexOf(Levels, level)) return;
        var line = $"{DateTime.Now:yyyy-MM-dd HH:mm:ss} {lvl.ToUpperInvariant(),-5} {msg}";
        lock (gate)
        {
            if (lvl == "error" || lvl == "warn") Console.Error.WriteLine(line); else Console.WriteLine(line);
            if (file == null) return;
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(file)!);
                var fi = new FileInfo(file);
                if (fi.Exists && fi.Length > 0 && fi.Length + line.Length > maxBytes) Rotate();
                File.AppendAllText(file, line + "\n");
            }
            catch { }
        }
    }
    public static void Error(string m) => Write("error", m);
    public static void Error(string m, Exception e) => Write("error", $"{m} {e}");
    public static void Warn(string m) => Write("warn", m);
    public static void Info(string m) => Write("info", m);
    public static void Debug(string m) => Write("debug", m);
}

public static class J
{
    public static readonly JsonSerializerOptions Opts = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        WriteIndented = false,
    };
    public static readonly JsonSerializerOptions Pretty = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        WriteIndented = true,
    };
    public static string Str(object? o) => JsonSerializer.Serialize(o, Opts);

    public static bool IsObj(JsonElement? e) => e is { ValueKind: JsonValueKind.Object };
    public static JsonElement? Get(JsonElement? obj, string name)
    {
        if (obj is { ValueKind: JsonValueKind.Object } o && o.TryGetProperty(name, out var v)) return v;
        return null;
    }
    // JS truthiness of a JSON value; undefined (null here) is falsy.
    public static bool Truthy(JsonElement? e)
    {
        if (e == null) return false;
        var v = e.Value;
        return v.ValueKind switch
        {
            JsonValueKind.Null or JsonValueKind.False or JsonValueKind.Undefined => false,
            JsonValueKind.True => true,
            JsonValueKind.String => v.GetString()!.Length > 0,
            JsonValueKind.Number => v.TryGetDouble(out var d) && d != 0 && !double.IsNaN(d),
            _ => true,
        };
    }
    public static string? AsString(JsonElement? e) => e is { ValueKind: JsonValueKind.String } v ? v.GetString() : null;
    public static string StrOr(JsonElement? e) => AsString(e) ?? "";
    public static bool IsSafeInt(JsonElement e)
    {
        if (e.ValueKind != JsonValueKind.Number) return false;
        if (e.TryGetInt64(out var l)) return Math.Abs(l) <= 9007199254740991L;
        return e.TryGetDouble(out var d) && d == Math.Floor(d) && Math.Abs(d) <= 9007199254740991.0;
    }
    public static long AsLong(JsonElement e) => e.TryGetInt64(out var l) ? l : (long)e.GetDouble();

    // JS parseInt on a number or string; null for NaN.
    public static long? ParseInt(JsonElement e)
    {
        if (e.ValueKind == JsonValueKind.Number) return (long)Math.Truncate(e.GetDouble());
        if (e.ValueKind != JsonValueKind.String) return null;
        var s = e.GetString()!.TrimStart();
        int i = 0;
        if (i < s.Length && (s[i] == '-' || s[i] == '+')) i++;
        int digits = i;
        while (i < s.Length && char.IsAsciiDigit(s[i])) i++;
        if (i == digits) return null;
        return long.TryParse(s.AsSpan(0, i), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var r) ? r : null;
    }

    // A JSON value as something SQLite can bind. Objects and arrays have no binding.
    public static object? Bind(JsonElement e) => e.ValueKind switch
    {
        JsonValueKind.Null => null,
        JsonValueKind.String => e.GetString(),
        JsonValueKind.True => 1L,
        JsonValueKind.False => 0L,
        JsonValueKind.Number => e.TryGetInt64(out var l) ? l : e.GetDouble(),
        _ => throw new HttpError(400, "Bad value"),
    };
}

public sealed class Row : Dictionary<string, object?>
{
    public string S(string k) => this[k] as string ?? "";
    public string? SN(string k) => this[k] as string;
    public long L(string k) => this[k] is long l ? l : 0;
    public long? LN(string k) => this[k] as long?;
}

public sealed class Db : IDisposable
{
    readonly SqliteConnection c;
    public readonly object Gate = new();

    public Db(string file, bool mustExist = false)
    {
        var cs = new SqliteConnectionStringBuilder
        {
            DataSource = file,
            Mode = mustExist ? SqliteOpenMode.ReadWrite : SqliteOpenMode.ReadWriteCreate,
            Pooling = false,
        }.ToString();
        c = new SqliteConnection(cs);
        c.Open();
    }

    SqliteCommand Cmd(string sql, object?[] p)
    {
        var cmd = c.CreateCommand();
        var sb = new StringBuilder();
        int n = 0;
        foreach (var ch in sql)
        {
            if (ch == '?') { sb.Append("@p").Append(n++); } else sb.Append(ch);
        }
        cmd.CommandText = sb.ToString();
        for (int i = 0; i < p.Length; i++) cmd.Parameters.AddWithValue("@p" + i, p[i] ?? DBNull.Value);
        return cmd;
    }

    public void Exec(string sql)
    {
        lock (Gate) { using var cmd = c.CreateCommand(); cmd.CommandText = sql; cmd.ExecuteNonQuery(); }
    }

    public List<Row> All(string sql, params object?[] p)
    {
        lock (Gate)
        {
            using var cmd = Cmd(sql, p);
            using var r = cmd.ExecuteReader();
            var list = new List<Row>();
            while (r.Read())
            {
                var row = new Row();
                for (int i = 0; i < r.FieldCount; i++) row[r.GetName(i)] = r.IsDBNull(i) ? null : r.GetValue(i);
                list.Add(row);
            }
            return list;
        }
    }

    public Row? One(string sql, params object?[] p) => All(sql, p).FirstOrDefault();
    public bool Any(string sql, params object?[] p) => One(sql, p) != null;
    public long Count(string sql, params object?[] p) => One(sql, p)?.Values.FirstOrDefault() is long l ? l : 0;

    public long Run(string sql, params object?[] p)
    {
        lock (Gate)
        {
            using (var cmd = Cmd(sql, p)) cmd.ExecuteNonQuery();
            using var q = c.CreateCommand();
            q.CommandText = "SELECT last_insert_rowid()";
            return (long)q.ExecuteScalar()!;
        }
    }

    public int Changes(string sql, params object?[] p)
    {
        lock (Gate) { using var cmd = Cmd(sql, p); return cmd.ExecuteNonQuery(); }
    }

    public void Tx(Action a)
    {
        lock (Gate)
        {
            using var t = c.BeginTransaction();
            try { a(); t.Commit(); } catch { t.Rollback(); throw; }
        }
    }

    public long UserVersion() => Convert.ToInt64(Scalar("PRAGMA user_version"));
    public void SetUserVersion(long v) => Exec($"PRAGMA user_version = {v}");
    public object? Scalar(string sql)
    {
        lock (Gate) { using var cmd = c.CreateCommand(); cmd.CommandText = sql; return cmd.ExecuteScalar(); }
    }

    public void Dispose()
    {
        try { Exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { }
        c.Dispose();
        SqliteConnection.ClearAllPools();
    }

    public static void InitSchema(Db db) => db.Exec(@"
CREATE TABLE IF NOT EXISTS depots (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    appid                TEXT UNIQUE NOT NULL,
    name                 TEXT NOT NULL,
    version              TEXT DEFAULT '',
    description          TEXT DEFAULT '',
    file_size            INTEGER DEFAULT 0,
    rar_filename         TEXT DEFAULT '',
    upload_date          INTEGER DEFAULT 0,
    is_active            INTEGER DEFAULT 1,
    dev                  TEXT DEFAULT '',
    genre                TEXT DEFAULT '',
    release_year         INTEGER,
    launch_commands_json TEXT DEFAULT '[]',
    gbe_settings_path    TEXT DEFAULT '',
    gbe_listen_port      INTEGER DEFAULT 47584,
    gbe_offline          INTEGER DEFAULT 0,
    multiplayer          INTEGER DEFAULT 0,
    multiplayer_type     TEXT DEFAULT '',
    creators             TEXT DEFAULT '',
    collection           TEXT DEFAULT '',
    engine               TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS depot_images (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    appid    TEXT NOT NULL,
    type     TEXT NOT NULL,
    filename TEXT NOT NULL,
    UNIQUE(appid, type)
);
CREATE TABLE IF NOT EXISTS news (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    title        TEXT NOT NULL,
    body         TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    is_published INTEGER DEFAULT 1
);
CREATE TABLE IF NOT EXISTS server_meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS depot_locations (id TEXT PRIMARY KEY, path TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    email         TEXT DEFAULT '',
    steam_id      TEXT UNIQUE,
    is_banned     INTEGER DEFAULT 0,
    register_date INTEGER NOT NULL,
    last_login    INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS user_profiles (
    user_id INTEGER PRIMARY KEY, persona TEXT DEFAULT '', bio TEXT DEFAULT '', steam_id TEXT DEFAULT '', epic_id TEXT DEFAULT '',
    epic_uid TEXT DEFAULT '', games_json TEXT DEFAULT '[]', total INTEGER DEFAULT 0, updated INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS user_saves (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL,
    appid      TEXT NOT NULL,
    file       TEXT NOT NULL,
    size       INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_attachments (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    filename      TEXT NOT NULL,
    original_name TEXT,
    mime_type     TEXT DEFAULT '',
    size          INTEGER DEFAULT 0,
    uploader      TEXT DEFAULT '',
    timestamp     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_messages (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id     INTEGER DEFAULT 0,
    from_steam_id TEXT DEFAULT '',
    from_name     TEXT DEFAULT '',
    to_steam_id   TEXT DEFAULT '',
    message       TEXT NOT NULL,
    attachment_url TEXT DEFAULT '',
    attachment_name TEXT DEFAULT '',
    timestamp     INTEGER NOT NULL
);
");

    static void AddColumn(Db db, string table, string column, string ddl)
    {
        if (!db.All($"PRAGMA table_info({table})").Any(r => r.S("name") == column))
            db.Exec($"ALTER TABLE {table} ADD COLUMN {column} {ddl}");
    }

    public static void RunMigrations(Db db, bool fresh = false)
    {
        var migrations = new List<Action>
        {
            () =>
            {
                AddColumn(db, "depots", "sha256", "TEXT");
                AddColumn(db, "depots", "install_steps_json", "TEXT DEFAULT '[]'");
                AddColumn(db, "depots", "save_paths_json", "TEXT DEFAULT '[]'");
            },
            () =>
            {
                AddColumn(db, "users", "role", "TEXT DEFAULT 'user'");
                AddColumn(db, "users", "status", "TEXT DEFAULT 'active'");
            },
            () =>
            {
                db.Exec("CREATE TABLE IF NOT EXISTS server_meta (key TEXT PRIMARY KEY, value TEXT)");
                if (!fresh) db.Exec("INSERT OR IGNORE INTO server_meta (key, value) VALUES ('console_admin', '1')");
            },
            () =>
            {
                db.Exec(@"CREATE TABLE IF NOT EXISTS depot_files (
                    appid TEXT NOT NULL, path TEXT NOT NULL COLLATE NOCASE, content TEXT NOT NULL, PRIMARY KEY(appid, path))");
                AddColumn(db, "depots", "nemir_settings_path", "TEXT DEFAULT ''");
            },
            () =>
            {
                AddColumn(db, "depots", "build_id", "TEXT");
                AddColumn(db, "depots", "install_size", "INTEGER DEFAULT 0");
            },
            // Tools (dedicated servers, modding tools) are listed apart from games.
            () => AddColumn(db, "depots", "kind", "TEXT DEFAULT 'game'"),
            // Depot folders on other drives; a NULL location_id is the main folder.
            () =>
            {
                db.Exec("CREATE TABLE IF NOT EXISTS depot_locations (id TEXT PRIMARY KEY, path TEXT NOT NULL)");
                AddColumn(db, "depots", "location_id", "TEXT");
            },
        };
        var v = db.UserVersion();
        while (v < migrations.Count)
        {
            db.Tx(() => { migrations[(int)v](); });
            v++;
            db.SetUserVersion(v);
        }
    }
}

public sealed class RateLimiter(int max, long windowMs, int maxKeys = 10000)
{
    readonly Dictionary<string, List<long>> hits = new();
    readonly object gate = new();
    static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    List<long> Recent(string key)
    {
        var since = Now() - windowMs;
        hits.TryGetValue(key, out var raw);
        var list = (raw ?? []).Where(t => t > since).ToList();
        if (list.Count > 0) hits[key] = list; else hits.Remove(key);
        return list;
    }

    int RetryAfterLocked(string key)
    {
        var list = Recent(key);
        return list.Count < max ? 0 : (int)Math.Ceiling((list[0] + windowMs - Now()) / 1000.0);
    }
    public int RetryAfter(string key) { lock (gate) return RetryAfterLocked(key); }

    void AddLocked(string key)
    {
        var list = Recent(key);
        if (list.Count == 0 && hits.Count >= maxKeys) hits.Remove(hits.Keys.First());
        list.Add(Now());
        hits[key] = list;
    }
    public void Add(string key) { lock (gate) AddLocked(key); }
    public int Take(string key)
    {
        lock (gate)
        {
            var wait = RetryAfterLocked(key);
            if (wait == 0) AddLocked(key);
            return wait;
        }
    }
}

// Who counts as "on the LAN". Everyone else has to sign in.
public static class NetGuard
{
    // 25/8 and 26/8 are what Hamachi and Radmin VPN hand out; 100.64/10 is Tailscale.
    static readonly System.Net.IPNetwork[] Lan =
    [.. new[] { "127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10", "25.0.0.0/8", "26.0.0.0/8", "::1/128", "fc00::/7", "fe80::/10" }
        .Select(n => System.Net.IPNetwork.Parse(n))];

    public static bool IsLanAddress(System.Net.IPAddress? a)
    {
        if (a == null) return false;
        if (a.IsIPv4MappedToIPv6) a = a.MapToIPv4();
        if (IsTestOutsider(a)) return false;
        return Lan.Any(n => n.BaseAddress.AddressFamily == a.AddressFamily && n.Contains(a));
    }

    // Test hook: lets one loopback address stand in for a stranger. It can only take trust away.
    static bool IsTestOutsider(System.Net.IPAddress a) => a.ToString() == Environment.GetEnvironmentVariable("FUME_WAN_ADDRESS");

    // A proxy on this machine needs no configuring.
    public static bool IsProxy(System.Net.IPAddress? a, string[] listed)
    {
        if (a == null) return false;
        if (a.IsIPv4MappedToIPv6) a = a.MapToIPv4();
        return (System.Net.IPAddress.IsLoopback(a) && !IsTestOutsider(a)) || listed.Contains(a.ToString());
    }

    // Who is really calling: behind a proxy, the entry that proxy added. Only for limits and logs, never for trust.
    public static System.Net.IPAddress? ProxiedAddress(Microsoft.AspNetCore.Http.HttpContext c, string[] listed)
    {
        var last = c.Request.Headers["X-Forwarded-For"].ToString().Split(',')[^1].Trim();
        return IsProxy(c.Connection.RemoteIpAddress, listed) && System.Net.IPAddress.TryParse(last, out var a) ? a : null;
    }

    // A proxy or tunnel on this machine makes everyone look local, so a forwarded request never does.
    public static bool Forwarded(Microsoft.AspNetCore.Http.HttpContext c)
        => c.Request.Headers["X-Forwarded-For"].ToString() != "" || c.Request.Headers["Forwarded"].ToString() != "";

    public static bool Trusted(Microsoft.AspNetCore.Http.HttpContext c, string mode)
        => mode == "all" || (mode == "lan" && !Forwarded(c) && IsLanAddress(c.Connection.RemoteIpAddress));
}

// How many of something each address, and everyone together, may hold at once.
public sealed class AddressCap(int perAddress, int total)
{
    readonly Dictionary<string, int> held = [];
    int all;

    public bool Take(string ip)
    {
        lock (held)
        {
            var mine = held.GetValueOrDefault(ip);
            if (all >= total || mine >= perAddress) return false;
            held[ip] = mine + 1;
            all++;
            return true;
        }
    }

    public void Free(string ip)
    {
        lock (held)
        {
            all--;
            if (--held[ip] == 0) held.Remove(ip);
        }
    }
}

// Neither account lock applies to the LAN, and one outside range alone cannot reach the account-wide one:
// strangers must not be able to lock an owner out.
public sealed class LoginGuard
{
    readonly RateLimiter addresses = new(10, 60_000);
    readonly RateLimiter ranges = new(30, 15 * 60_000), accounts = new(300, 15 * 60_000);
    static string Name(string? u) { var s = (u ?? "").Trim().ToLowerInvariant(); return s.Length > 64 ? s[..64] : s; }
    public int RetryAfter(string ip, string? user, bool local)
    {
        var a = addresses.RetryAfter(ip);
        if (a != 0 || local) return a;
        var r = ranges.RetryAfter($"{Range(ip)} {Name(user)}");
        return r != 0 ? r : accounts.RetryAfter(Name(user));
    }
    public void Fail(string ip, string? user, bool local)
    {
        addresses.Add(ip);
        if (local) return;
        ranges.Add($"{Range(ip)} {Name(user)}");
        accounts.Add(Name(user));
    }
    // The /24 or /64 an address is in: what one guesser can usually change at will.
    static string Range(string ip) => System.Net.IPAddress.TryParse(ip, out var a)
        ? Convert.ToHexString(a.GetAddressBytes(), 0, a.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork ? 3 : 8) : ip;
}

public static class Util
{
    public static readonly bool AnyAppid = Environment.GetEnvironmentVariable("FUME_ANY_APPID") == "1";
    public static long Now() => DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    public static string Sha256Hex(byte[] b) => Convert.ToHexString(SHA256.HashData(b)).ToLowerInvariant();
    public static string RandHex(int bytes) => Convert.ToHexString(RandomNumberGenerator.GetBytes(bytes)).ToLowerInvariant();

    public static bool IsHash(string? s) => s != null && s.Length == 64 && s.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));
    public static bool SafeAppid(string? s) => !string.IsNullOrEmpty(s) && s.All(c => char.IsAsciiLetterOrDigit(c) || c == '_' || c == '-');
    public static bool CatalogAppid(string? s)
    {
        if (AnyAppid) return SafeAppid(s);
        if (s == null) return false;
        return System.Text.RegularExpressions.Regex.IsMatch(s, @"^(\d{1,12}|[A-Za-z]{2,12}_\d{1,12})$");
    }

    // A game has up to five videos.
    public static readonly string[] VideoTypes = ["trailer", "trailer2", "trailer3", "trailer4", "trailer5"];
    public static readonly string[] ImageTypes = ["icon", "cover", "background", "logo", "banner", "depth",
        "screenshot1", "screenshot2", "screenshot3", "screenshot4", "screenshot5", "screenshot6", .. VideoTypes];
    public static readonly string[] ImageExts = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico"];
    public static bool SafeImageType(string? s) => s != null && ImageTypes.Contains(s);
    public static string ImageExt(string name)
    {
        var n = Path.GetFileName(name.Replace('\\', '/'));
        return n.LastIndexOf('.') <= 0 ? "" : Path.GetExtension(n).ToLowerInvariant();
    }
    public static bool SafeImageName(string? s) => s != null && s.IndexOfAny(['\\', '/', ':', '\0']) < 0 && (ImageExts.Contains(ImageExt(s)) || System.Text.RegularExpressions.Regex.IsMatch(s, @"^trailer[2-5]?\.mp4$"));

    public static string FmtBytes(long b)
    {
        if (b == 0) return "0 B";
        string[] u = ["B", "KB", "MB", "GB", "TB"];
        double v = b; int i = 0;
        while (v >= 1024 && i < u.Length - 1) { v /= 1024; i++; }
        return v.ToString("0.00", CultureInfo.InvariantCulture) + " " + u[i];
    }

    public static string Trunc(string? s, int max) => s == null ? "" : s.Length > max ? s[..max] : s;
}
