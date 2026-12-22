using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

// What players of this server see of each other (port of server-node/src/profiles.js).
public sealed class Profiles
{
    public const int MaxAvatar = 5 * 1024 * 1024;
    const int MaxGames = 500;

    readonly Db db;
    readonly string dir;

    public Profiles(Db db, string dataDir)
    {
        this.db = db;
        dir = Path.Combine(dataDir, "avatars");
        Directory.CreateDirectory(dir);
    }

    string AvatarFile(long id) => Path.Combine(dir, $"{id}.img");
    long Stamp(long id) => File.Exists(AvatarFile(id)) ? new DateTimeOffset(File.GetLastWriteTimeUtc(AvatarFile(id))).ToUnixTimeMilliseconds() : 0;

    public static string? ImageType(byte[] b)
    {
        if (b.Length < 12) return null;
        if (b[0] == 0x89 && b[1] == 'P' && b[2] == 'N' && b[3] == 'G') return "image/png";
        if (b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff) return "image/jpeg";
        if (b[0] == 'G' && b[1] == 'I' && b[2] == 'F') return "image/gif";
        if (b[0] == 'R' && b[1] == 'I' && b[2] == 'F' && b[3] == 'F' && b[8] == 'W' && b[9] == 'E' && b[10] == 'B' && b[11] == 'P') return "image/webp";
        return null;
    }

    const string Select = @"SELECT u.id, u.username, u.role, u.register_date, u.last_login, p.persona, p.bio, p.steam_id, p.epic_id,
        p.epic_uid, p.games_json, p.total, p.updated FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id
        WHERE u.status = 'active' AND u.is_banned = 0";

    Dictionary<string, object?> Summary(Row r) => new()
    {
        ["id"] = r.L("id"), ["username"] = r.S("username"), ["persona"] = r.S("persona") is { Length: > 0 } p ? p : r.S("username"),
        ["steam_id"] = r.S("steam_id"), ["total"] = r.L("total"), ["avatar"] = Stamp(r.L("id")),
    };

    public Dictionary<string, object?>? Full(long id)
    {
        var r = db.One(Select + " AND u.id = ?", id);
        if (r == null) return null;
        var o = Summary(r);
        JsonNode? games = null;
        try { games = JsonNode.Parse(r.S("games_json") is { Length: > 0 } t ? t : "[]"); } catch (JsonException) { }
        o["role"] = r.S("role"); o["registered"] = r["register_date"]; o["last_login"] = r["last_login"];
        o["bio"] = r.S("bio"); o["epic_id"] = r.S("epic_id"); o["epic_uid"] = r.S("epic_uid"); o["games"] = games ?? new JsonArray();
        return o;
    }

    public List<Dictionary<string, object?>> Search(string q)
    {
        var like = "%" + Regex.Replace(q.Length > 64 ? q[..64] : q, @"[\\%_]", @"\$0") + "%";
        return db.All(Select + @" AND (u.username LIKE ? ESCAPE '\' OR p.persona LIKE ? ESCAPE '\' OR p.steam_id LIKE ? ESCAPE '\')
            ORDER BY u.username COLLATE NOCASE LIMIT 200", like, like, like).Select(Summary).ToList();
    }

    static string Str(JsonElement o, string key, int max)
    {
        var s = o.ValueKind == JsonValueKind.Object && o.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()!.Replace("\0", "") : "";
        return s.Length > max ? s[..max] : s;
    }
    static long Count(JsonElement o, string key) => o.ValueKind == JsonValueKind.Object && o.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var n) && n > 0 ? n : 0;
    static string Hex32(string v) => Regex.IsMatch(v, "^[0-9a-fA-F]{32}$") ? v.ToLowerInvariant() : "";

    static long Num(JsonNode? n) => n != null && long.TryParse(n.ToString(), out var v) ? v : 0;

    public void Save(long userId, JsonElement? body)
    {
        var b = body ?? default;
        var games = new JsonArray();
        if (b.ValueKind == JsonValueKind.Object && b.TryGetProperty("games", out var list) && list.ValueKind == JsonValueKind.Array)
            foreach (var g in list.EnumerateArray().Take(MaxGames).Where(g => g.ValueKind == JsonValueKind.Object))
                games.Add((JsonNode)new JsonObject { ["appid"] = Str(g, "appid", 64), ["name"] = Str(g, "name", 120), ["minutes"] = Count(g, "minutes"), ["last"] = Count(g, "last") });
        // Another PC of the same player reports only what was played there.
        foreach (var old in (Full(userId)?["games"] as JsonArray ?? []).OfType<JsonObject>())
        {
            var now = games.OfType<JsonObject>().FirstOrDefault(g => (string?)g["appid"] == (string?)old["appid"]);
            if (now == null) games.Add((JsonNode)old.DeepClone());
            else foreach (var k in new[] { "minutes", "last" }) now[k] = Math.Max(Num(now[k]), Num(old[k]));
        }
        // A game hidden after it was published goes away too.
        var hidden = b.ValueKind == JsonValueKind.Object && b.TryGetProperty("hidden", out var h) && h.ValueKind == JsonValueKind.Array
            ? h.EnumerateArray().Where(v => v.ValueKind == JsonValueKind.String).Select(v => v.GetString()).ToHashSet() : [];
        var merged = new JsonArray(games.OfType<JsonObject>().Where(g => !hidden.Contains((string?)g["appid"])).OrderByDescending(g => Num(g["minutes"])).Take(MaxGames).Select(g => (JsonNode)g.DeepClone()).ToArray());
        var steam = Str(b, "steam_id", 32);
        db.Run(@"INSERT INTO user_profiles (user_id, persona, bio, steam_id, epic_id, epic_uid, games_json, total, updated)
            VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET persona = excluded.persona, bio = excluded.bio,
            steam_id = excluded.steam_id, epic_id = excluded.epic_id, epic_uid = excluded.epic_uid,
            games_json = excluded.games_json, total = excluded.total, updated = excluded.updated",
            userId, Str(b, "persona", 64), Str(b, "bio", 2000), Regex.IsMatch(steam, "^[0-9]{1,20}$") ? steam : "",
            Hex32(Str(b, "epic_id", 32)), Hex32(Str(b, "epic_uid", 32)), merged.ToJsonString(), merged.Sum(g => Num(g!["minutes"])), Util.Now());
    }

    public void SaveAvatar(long userId, byte[] bytes) => File.WriteAllBytes(AvatarFile(userId), bytes);

    public byte[]? Avatar(long id) => File.Exists(AvatarFile(id)) ? File.ReadAllBytes(AvatarFile(id)) : null;

    public void RemoveUser(long id)
    {
        db.Run("DELETE FROM user_profiles WHERE user_id = ?", id);
        try { File.Delete(AvatarFile(id)); } catch { }
    }
}
