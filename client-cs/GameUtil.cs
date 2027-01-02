using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

public static class GameUtil
{
    // The server's words when it refuses a request for maintenance, a missing drive or want of a sign-in; "" for any other answer.
    public static async Task<string> RefusalMessage(HttpResponseMessage res)
    {
        var status = (int)res.StatusCode;
        if (status is not (503 or 401)) return "";
        try
        {
            var body = System.Text.Json.Nodes.JsonNode.Parse(await res.Content.ReadAsStringAsync());
            return status == 401 || Truthy(body?["maintenance"]) || Truthy(body?["unavailable"]) ? body?["error"]?.ToString() ?? "" : "";
        }
        catch { return ""; }
    }

    // The games on a missing drive of the server, as its last reply named them. An old server names none.
    public static void RememberUnavailable(Db db, JsonNode? list) =>
        db.Set("unavailable_appids", JsonSerializer.Serialize(((list as JsonArray) ?? []).Select(Str)));
    public static HashSet<string> UnavailableSet(Db db) => JsonSerializer.Deserialize<HashSet<string>>(db.Get("unavailable_appids", "[]"))!;

    public static readonly string[] Screenshots = ["screenshot1", "screenshot2", "screenshot3", "screenshot4", "screenshot5", "screenshot6"];
    public static readonly string[] Videos = ["trailer", "trailer2", "trailer3", "trailer4", "trailer5"];

    public static string SafeFilename(string s) => Regex.Replace(s, @"[^A-Za-z0-9_\-.]", "_");
    public static string FormatMinutes(long m) => m < 60 ? $"{m}m" : $"{m / 60}h {m % 60}m";
    public static bool IsAppId(string? s) => s != null && Regex.IsMatch(s, "^[A-Za-z0-9_-]{1,64}$");
    public static string UrlEncode(string s) => System.Net.WebUtility.UrlEncode(s);

    public static JsonObject? CachedManifest(Row game)
    {
        var j = game.SN("manifest_json");
        if (string.IsNullOrEmpty(j)) return null;
        try { return JsonNode.Parse(j) as JsonObject; } catch { return null; }
    }

    public static string CommandKey(JsonObject c) => JsonSerializer.Serialize(new[] { Str(c["exe_path"]), Str(c["exe_name"]), Str(c["command_line"]) });

    public static string Str(JsonNode? n) => n switch
    {
        null => "",
        JsonValue v when v.TryGetValue<string>(out var s) => s,
        JsonValue v when v.TryGetValue<bool>(out var b) => b ? "1" : "",
        _ => n.ToJsonString().Trim('"'),
    };
    public static bool Truthy(JsonNode? n)
    {
        if (n == null) return false;
        if (n is JsonValue v)
        {
            if (v.TryGetValue<bool>(out var b)) return b;
            if (v.TryGetValue<double>(out var d)) return d != 0;
            if (v.TryGetValue<string>(out var s)) return s != "" && s != "0";
        }
        return true;
    }

    // launch.php "resolve launch command + exe path": (exe, args, primary, installPath)
    public static (string exe, string args, bool primary, string installPath) ResolveCommand(Row game, JsonObject? manifest, int commandIndex, string extraArgs, string preset = "")
    {
        var cmds = (manifest?["launch_commands"] as JsonArray)?.ToList() ?? [];
        JsonObject? selected = null;
        if (cmds.Count > 0)
        {
            if (commandIndex >= 0 && commandIndex < cmds.Count && cmds[commandIndex] is JsonObject ci) selected = ci;
            else if (commandIndex < 0 && preset != "") selected = cmds.OfType<JsonObject>().FirstOrDefault(c => CommandKey(c) == preset);
            selected ??= cmds.OfType<JsonObject>().FirstOrDefault(c => Truthy(c["primary"]));
            selected ??= cmds[0] as JsonObject;
        }
        var installPath = (game.SN("install_path") ?? "").TrimEnd('\\', '/');
        string exe, args; bool primary = true;
        if (selected != null)
        {
            var relDir = Str(selected["exe_path"]).Trim('\\', '/');
            var exeName = Str(selected["exe_name"]);
            args = Str(selected["command_line"]).Trim();
            exe = installPath + (relDir != "" ? "\\" + relDir : "") + (exeName != "" ? "\\" + exeName : "");
            primary = Truthy(selected["primary"]);
        }
        else { exe = game.SN("exe_path") ?? ""; args = (game.SN("exe_args") ?? "").Trim(); }
        if (extraArgs != "") args = (args + " " + extraArgs).Trim();
        return (exe, args, primary, installPath);
    }

    static string Canon(string p)
    {
        var full = Path.GetFullPath(p.Replace('/', '\\'));
        try { var t = new FileInfo(full).ResolveLinkTarget(true); if (t != null) full = t.FullName; } catch { }
        return full.TrimEnd('\\').ToLowerInvariant();
    }
    public static bool SameOrInside(string child, string parent) => child == parent || child.StartsWith(parent + "\\");

    // Whether Play would be refused for want of the executable. A drive that does not answer in time counts as present.
    public static async Task<bool> ExeMissing(Db db, string appid, int timeoutMs = 1500)
    {
        var game = db.One("SELECT * FROM games WHERE appid = ?", appid);
        if (game == null) return true;
        var preset = db.One("SELECT launch_preset FROM game_gbe_settings WHERE appid = ?", appid)?.SN("launch_preset") ?? "";
        var (exe, _, _, installPath) = ResolveCommand(game, CachedManifest(game), -1, "", preset);
        if (exe == "" || installPath == "") return true;
        var check = Task.Run(() =>
        {
            try { return !File.Exists(exe) || !SameOrInside(Canon(exe), Canon(installPath)); } catch { return true; }
        });
        var done = await Task.WhenAny(check, Task.Delay(timeoutMs));
        return done == check ? await check : false;
    }

    // ── cached art ──

    static readonly string[] Exts = ["jpg", "jpeg", "png", "webp", "gif", "bmp", "ico"];

    static bool Contained(string baseDir, string candidate)
    {
        if (!File.Exists(candidate)) return false;
        try
        {
            var b = Path.GetFullPath(baseDir).TrimEnd('\\') + "\\";
            var f = new FileInfo(candidate);
            var real = f.ResolveLinkTarget(true)?.FullName ?? f.FullName;
            return real.StartsWith(b, StringComparison.OrdinalIgnoreCase);
        }
        catch { return false; }
    }

    public static string? GameImage(string appid, string name)
    {
        var b = Path.Combine(Paths.DataDir, "games");
        foreach (var ext in Exts)
        {
            var c = Path.Combine(b, SafeFilename(appid), "images", $"{name}.{ext}");
            if (Contained(b, c)) return c;
        }
        return null;
    }

    static readonly Dictionary<string, string> Basenames = new()
    {
        ["cover"] = "cover", ["icon"] = "icon", ["bg"] = "background", ["background"] = "background", ["logo"] = "logo", ["banner"] = "banner", ["depth"] = "depth",
        ["screenshot1"] = "screenshot1", ["screenshot2"] = "screenshot2", ["screenshot3"] = "screenshot3", ["screenshot4"] = "screenshot4", ["screenshot5"] = "screenshot5", ["screenshot6"] = "screenshot6",
    };

    public static Result ServeData(Ctx c, Func<string, byte[]?> embedded)
    {
        var type = c.Query.GetValueOrDefault("type", "");
        string? file = null;
        if (type == "avatar")
        {
            var u = SafeFilename(c.Query.GetValueOrDefault("u", ""));
            if (u == "") return new Result { Status = 404 };
            var b = Path.Combine(Paths.DataDir, "users");
            var cand = Path.Combine(b, u, "avatar.png");
            if (Contained(b, cand)) file = cand;
        }
        else if (Basenames.TryGetValue(type, out var bn))
        {
            var a = SafeFilename(c.Query.GetValueOrDefault("appid", ""));
            if (a == "") return new Result { Status = 404 };
            file = GameImage(a, bn);
            if (file == null && (type == "depth" || Screenshots.Contains(type))) return new Result { Status = 404 };
        }
        else return new Result { Status = 400 };

        byte[]? bytes; string ext;
        if (file != null) { bytes = File.ReadAllBytes(file); ext = Path.GetExtension(file).TrimStart('.').ToLowerInvariant(); }
        else
        {
            bytes = embedded(type == "avatar" ? "default_avatar.png" : "default_cover.png");
            ext = "png";
            if (bytes == null) return new Result { Status = 404 };
        }
        var ct = ext switch { "png" => "image/png", "jpg" or "jpeg" => "image/jpeg", "gif" => "image/gif", "webp" => "image/webp", "bmp" => "image/bmp", "ico" => "image/x-icon", _ => "application/octet-stream" };
        return new Result { Bytes = bytes, ContentType = ct, Headers = { ["Cache-Control"] = "private, max-age=300" } };
    }
}
