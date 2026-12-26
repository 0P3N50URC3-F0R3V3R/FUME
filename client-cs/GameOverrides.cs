using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

// What one game sets differently from Settings. Mirrors client-electron/core/gameoverrides.js.
public static class GameOverrides
{
    static bool Flag(string v) => v is "0" or "1";
    static bool Range(string v, int min, int max) => Regex.IsMatch(v, @"^\d{1,9}$") && int.Parse(v) >= min && int.Parse(v) <= max;
    static bool Name(string v) => v.Length <= 64 && !Regex.IsMatch(v, @"[\x00-\x1f]");
    static bool EpicId(string v) => Regex.IsMatch(v, "^[0-9a-fA-F]{32}\\z");

    public static readonly Dictionary<string, Func<string, bool>> Settings = new(
        new[]
        {
            "gbe_offline", "gbe_disable_networking", "gbe_disable_lobby_creation", "gbe_disable_lan_only",
            "gbe_enable_account_avatar", "gbe_new_app_ticket", "gbe_gc_token", "gbe_record_playtime", "gbe_enable_voice_chat",
            "gbe_disable_overlay", "gbe_overlay_achievement_notif", "gbe_overlay_friend_notif", "gbe_show_console",
        }.Select(k => KeyValuePair.Create(k, (Func<string, bool>)Flag)))
    {
        ["language"] = v => Regex.IsMatch(v, "^[a-z]{1,20}\\z"),
        ["gbe_listen_port"] = v => Range(v, 1024, 65535),
        ["gbe_overlay_hook_delay"] = v => Range(v, 1, 30),
    };

    // What a setting that was never stored means (Gbe.WriteSettings); the other flags are off.
    public static readonly Dictionary<string, string> Defaults = new()
    {
        ["language"] = "english", ["gbe_listen_port"] = "47584", ["gbe_overlay_hook_delay"] = "3",
        ["gbe_enable_account_avatar"] = "1", ["gbe_new_app_ticket"] = "1", ["gbe_gc_token"] = "1", ["gbe_record_playtime"] = "1",
        ["gbe_overlay_achievement_notif"] = "1", ["gbe_overlay_friend_notif"] = "1",
    };

    // Fields of the player's profile.
    static readonly Dictionary<string, Func<string, bool>> Persona = new()
    {
        ["gbe_name"] = Name,
        ["steam_id"] = v => Regex.IsMatch(v, "^[0-9]{17}\\z"),
        ["epic_name"] = Name,
        ["emu_epic_id"] = EpicId,
        ["emu_epic_uid"] = EpicId,
        ["vpn_ips"] = v => v.Length <= 2000,
    };

    static bool Valid(string key, string value) => (Settings.GetValueOrDefault(key) ?? Persona.GetValueOrDefault(key))?.Invoke(value) == true;

    // The first key that cannot be saved, or null.
    public static string? Invalid(JsonObject overrides) =>
        overrides.FirstOrDefault(p => !(p.Value is JsonValue v && v.TryGetValue<string>(out var s) && Valid(p.Key, s))).Key;

    // Rows saved before overrides_json carry three settings in columns of their own.
    public static Dictionary<string, string> For(Db db, string appid)
    {
        var result = new Dictionary<string, string>();
        if (db.One("SELECT * FROM game_gbe_settings WHERE appid = ?", appid) is not { } row) return result;
        if (row.L("gbe_listen_port") > 0) result["gbe_listen_port"] = row.L("gbe_listen_port").ToString();
        if (row.L("gbe_offline") != 0) result["gbe_offline"] = "1";
        var overlay = row.TryGetValue("disable_overlay", out var o) && o != null ? Convert.ToInt64(o) : -1;
        if (overlay != -1) result["gbe_disable_overlay"] = overlay == 0 ? "1" : "0";
        try
        {
            if (JsonNode.Parse(row.SN("overrides_json") ?? "") is JsonObject saved)
                foreach (var (k, v) in saved)
                    if (v is JsonValue jv && jv.TryGetValue<string>(out var s) && Valid(k, s)) result[k] = s;
        }
        catch (System.Text.Json.JsonException) { }
        return result;
    }

    // Every id this player may be heard under: a game with its own Steam ID is still the player.
    public static HashSet<string> SteamIds(Db db)
    {
        var ids = new HashSet<string>();
        foreach (var row in db.All("SELECT overrides_json FROM game_gbe_settings WHERE overrides_json LIKE '%steam_id%'"))
            try
            {
                if (JsonNode.Parse(row.S("overrides_json"))?["steam_id"] is JsonValue v && v.TryGetValue<string>(out var id) && Persona["steam_id"](id)) ids.Add(id);
            }
            catch (System.Text.Json.JsonException) { }
        return ids;
    }

    // Settings an admin's saved file may also name; what the player set for this game wins over it.
    static readonly Dictionary<string, (string file, string section, string key, bool inverted)> IniKeys = new()
    {
        ["gbe_enable_account_avatar"] = ("main", "general", "enable_account_avatar", false),
        ["gbe_new_app_ticket"] = ("main", "general", "new_app_ticket", false),
        ["gbe_gc_token"] = ("main", "general", "gc_token", false),
        ["gbe_enable_voice_chat"] = ("main", "general", "enable_voice_chat", false),
        ["gbe_show_console"] = ("main", "general", "show_console", false),
        ["gbe_listen_port"] = ("main", "connectivity", "listen_port", false),
        ["gbe_disable_lan_only"] = ("main", "connectivity", "disable_lan_only", false),
        ["gbe_offline"] = ("main", "connectivity", "offline", false),
        ["gbe_disable_networking"] = ("main", "connectivity", "disable_networking", false),
        ["gbe_disable_lobby_creation"] = ("main", "connectivity", "disable_lobby_creation", false),
        ["gbe_record_playtime"] = ("main", "stats", "record_playtime", false),
        ["gbe_disable_overlay"] = ("overlay", "general", "enable_experimental_overlay", true),
        ["gbe_overlay_hook_delay"] = ("overlay", "general", "hook_delay_sec", false),
        ["gbe_overlay_achievement_notif"] = ("overlay", "general", "disable_achievement_notification", true),
        ["gbe_overlay_friend_notif"] = ("overlay", "general", "disable_friend_notification", true),
        ["language"] = ("user", "general", "language", false),
    };

    // (file name, ini text holding only the overridden keys)
    public static IEnumerable<(string name, string ini)> Inis(Dictionary<string, string> overrides) =>
        overrides.Where(p => IniKeys.ContainsKey(p.Key))
            .Select(p => { var k = IniKeys[p.Key]; return (k.file, text: $"[{k.file}::{k.section}]\n{k.key}={(k.inverted ? (p.Value == "1" ? "0" : "1") : p.Value)}\n"); })
            .GroupBy(x => x.file, x => x.text)
            .Select(g => ($"configs.{g.Key}.ini", string.Concat(g)));

    // The user as this game sees them.
    public static Row WithPersona(Row user, Dictionary<string, string> overrides)
    {
        var player = new Row();
        foreach (var (k, v) in user) player[k] = v;
        foreach (var (k, v) in overrides)
            if (Persona.ContainsKey(k)) player[k] = v;
        return player;
    }
}
