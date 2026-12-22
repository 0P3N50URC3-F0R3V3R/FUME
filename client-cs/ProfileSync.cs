using System.Text.Json.Nodes;

namespace Fume;

// Keeps the active local user's profile on the server account: texts, emulator IDs, playtime and the avatar
// (port of core/profilesync.js).
public sealed class ProfileSync(Db db, ServerAccount account)
{
    const long MaxAvatar = 5 * 1024 * 1024;

    public static string AvatarFile(string username) => Path.Combine(Paths.DataDir, "users", GameUtil.SafeFilename(username), "avatar.png");

    // What players see of this user, and what the profile page lists.
    public static List<Row> PlayedGames(Db db) => db.All(@"SELECT appid, name, playtime_minutes AS minutes, COALESCE(last_played, 0) AS last FROM games
        WHERE playtime_minutes > 0 AND COALESCE(hidden, 0) = 0 ORDER BY playtime_minutes DESC, name LIMIT 500");

    Row? ActiveUser() => db.One("SELECT * FROM users WHERE id = ?", db.Get("session_user_id", ""));

    // A new PC or a fresh install gets back what the account already has.
    async Task Restore(Row user, bool adopt)
    {
        var r = await account.Call("/api/profile");
        if (r?.Data["profile"] is not JsonObject profile) return;
        var file = AvatarFile(user.S("username"));
        if (GameUtil.Truthy(profile["avatar"]) && !File.Exists(file))
        {
            using var res = await account.Download($"/api/users/{(long)profile["id"]!}/avatar");
            if (res is { IsSuccessStatusCode: true })
            {
                var bytes = await res.Content.ReadAsByteArrayAsync();
                if (bytes.Length > 0 && bytes.Length <= MaxAvatar)
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(file)!);
                    await File.WriteAllBytesAsync(file, bytes);
                    db.Run("UPDATE users SET avatar_path = ? WHERE id = ?", file, user["id"]);
                }
            }
        }
        // A user made just now from the server account keeps being the same player.
        if (adopt)
        {
            void Set(string column, string value) { if (value != "") db.Run($"UPDATE users SET {column} = ? WHERE id = ?", value, user["id"]); }
            Set("persona_name", GameUtil.Str(profile["persona"]));
            var steam = GameUtil.Str(profile["steam_id"]);
            if (System.Text.RegularExpressions.Regex.IsMatch(steam, @"^\d{17}$") && !db.Any("SELECT 1 FROM users WHERE steam_id = ? AND id != ?", steam, user["id"])) Set("steam_id", steam);
            Set("emu_epic_id", GameUtil.Str(profile["epic_id"]));
            Set("emu_epic_uid", GameUtil.Str(profile["epic_uid"]));
        }
        var bio = GameUtil.Str(profile["bio"]);
        if (user.S("custom_note") == "" && bio != "") db.Run("UPDATE users SET custom_note = ? WHERE id = ?", bio, user["id"]);
    }

    // Never throws: the server may be away, or older than this client.
    public async Task Sync(bool restore = false, bool avatar = false, bool adopt = false)
    {
        try
        {
            if (!account.GetStatus().SignedIn) return;
            var user = ActiveUser();
            if (user == null) return;
            if (restore)
            {
                await Restore(user, adopt);
                if ((user = ActiveUser()) == null) return;
            }
            var games = PlayedGames(db);
            await account.Call("/api/profile", HttpMethod.Put, json: new
            {
                persona = Identity.DisplayName(user),
                bio = user.S("custom_note"),
                steam_id = user.S("steam_id"),
                epic_id = user.S("emu_epic_id"),
                epic_uid = user.S("emu_epic_uid"),
                games = games.Select(g => new { appid = g.S("appid"), name = g.S("name"), minutes = g.L("minutes"), last = g.L("last") }).ToArray(),
                total = games.Sum(g => g.L("minutes")),
                hidden = db.All("SELECT appid FROM games WHERE hidden = 1").Select(g => g.S("appid")).ToArray(),
            });
            var file = AvatarFile(user.S("username"));
            if ((restore || avatar) && File.Exists(file) && new FileInfo(file).Length <= MaxAvatar)
            {
                var body = new ByteArrayContent(await File.ReadAllBytesAsync(file));
                body.Headers.ContentType = new("application/octet-stream");
                await account.Call("/api/profile/avatar", HttpMethod.Put, body: body);
            }
        }
        catch (Exception e) { Log.Warn("profile sync: " + e.Message); }
    }
}
