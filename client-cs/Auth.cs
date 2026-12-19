using System.Security.Cryptography;

namespace Fume;

public static class Auth
{
    const string SessionKey = "session_user_id";

    public static string GenerateSteamId() => (76561197960265728L + RandomNumberGenerator.GetInt32(1, int.MaxValue)).ToString();

    static string PhpTrim(string s) => s.Trim(' ', '\t', '\n', '\r', '\0', '\v');

    public static (bool ok, string? error, long userId) Register(Db db, string username, string password, string? email)
    {
        username = PhpTrim(username);
        if (username.Length == 0 || System.Text.Encoding.UTF8.GetByteCount(username) < 3) return (false, "Username must be at least 3 characters.", 0);
        if (System.Text.Encoding.UTF8.GetByteCount(password) < 4) return (false, "Password must be at least 4 characters.", 0);
        if (db.Any("SELECT id FROM users WHERE username = ? LIMIT 1", username)) return (false, "Username already exists.", 0);
        var steamId = GenerateSteamId();
        var hash = BCrypt.Net.BCrypt.HashPassword(password, 10).Replace("$2a$", "$2y$");
        try { Directory.CreateDirectory(Path.Combine(Paths.DataDir, "users", SafeFilename(username))); } catch { }
        var id = db.Run("INSERT INTO users (username, password_hash, steam_id, persona_name, status, email, vpn_ips) VALUES (?, ?, ?, ?, 'online', ?, '')",
            username, hash, steamId, username, email);
        Log.Info($"Registered user: {username} (steam_id={steamId})");
        return (true, null, id);
    }

    public static string SafeFilename(string s) => System.Text.RegularExpressions.Regex.Replace(s, @"[^A-Za-z0-9_\-.]", "_");

    public static bool Login(Db db, string username, string password)
    {
        var user = db.One("SELECT * FROM users WHERE username = ? LIMIT 1", username);
        bool ok = false;
        try { ok = user != null && BCrypt.Net.BCrypt.Verify(password, user.S("password_hash")); } catch { }
        if (!ok) { Log.Warn($"Failed login attempt for: {username}"); return false; }
        db.Tx(() =>
        {
            db.Exec("UPDATE users SET is_active = 0");
            db.Run("UPDATE users SET is_active = 1 WHERE id = ?", user!["id"]);
            db.Set(SessionKey, user["id"]!.ToString()!);
        });
        Log.Info($"Login: {username}");
        return true;
    }

    public static void Logout(Db db)
    {
        db.Exec("UPDATE users SET is_active = 0");
        db.Run("DELETE FROM app_settings WHERE key = ?", SessionKey);
    }

    public static Row? CurrentUser(Db db)
    {
        if (!long.TryParse(db.Get(SessionKey), out var id) || id == 0) return null;
        return db.One("SELECT * FROM users WHERE id = ? LIMIT 1", id);
    }

    public static bool AnyUserExists(Db db) => db.Count("SELECT COUNT(*) AS n FROM users") > 0;
}

public static class Paths
{
    public static string DataDir = "";
}
