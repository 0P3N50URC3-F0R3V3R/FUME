using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using ZstdSharp;

namespace Fume;

// ───────────────────────────── config ─────────────────────────────

public sealed class Config
{
    public string LogLevel = "info";
    public string Maintenance = "";
    public string Anonymous = "lan";
    public string[] TrustedProxy = [];
    public string Registration = "open";
    public bool LanChat = true;
    public int DiscoveryPort = 47586;
    public string? ServerName;
    public long AttachmentMaxTotalMb = 2048;
    public string ServerId = "";
    public long SaveMaxUploadMb = 256, SaveMaxAccountMb = 1024, SaveMaxTotalMb = 20480;

    public const int DefaultDiscoveryPort = 47586;
    public static readonly string[] RegistrationModes = ["open", "approval", "closed"];
    static long? NumOf(JsonNode? n) => n is JsonValue && long.TryParse(n.ToJsonString(), System.Globalization.NumberStyles.AllowLeadingSign, System.Globalization.CultureInfo.InvariantCulture, out var l) ? l : null;
    static bool ValidPort(JsonNode? n) => NumOf(n) is >= 0 and <= 65535;

    static Exception Fail(string file, string why) => new InvalidDataException($"{file} {why}; fix or remove it");

    public static JsonObject? ReadFile(string file)
    {
        string text;
        try { text = File.ReadAllText(file); }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
        catch (IOException) { throw Fail(file, "cannot be read"); }
        JsonNode? n;
        try { n = JsonNode.Parse(text.TrimStart('﻿')); } catch { throw Fail(file, "is not valid JSON"); }
        return n as JsonObject ?? throw Fail(file, "is not a JSON object");
    }

    static void WriteFile(string file, JsonObject cfg)
    {
        var tmp = file + ".tmp";
        try
        {
            File.WriteAllText(tmp, cfg.ToJsonString(J.Pretty));
            File.Move(tmp, file, true);
        }
        finally { try { File.Delete(tmp); } catch { } }
    }

    public static int DiscoveryPortSetting(string dir, string? env)
    {
        if (env != null && Regex.IsMatch(env, @"^\d+$") && long.TryParse(env, out var e) && e <= 65535) return (int)e;
        try
        {
            var stored = ReadFile(Path.Combine(dir, "config.json"))?["discovery_port"];
            if (ValidPort(stored)) return (int)NumOf(stored)!.Value;
        }
        catch { }
        return DefaultDiscoveryPort;
    }

    public static int LogFilesSetting(string dir)
    {
        try { if (ReadFile(Path.Combine(dir, "config.json"))?["log_max_files"] is JsonValue v && v.TryGetValue<int>(out var n) && n is >= 1 and <= 100) return n; } catch { }
        return 5;
    }

    public static string LogLevelSetting(string dir)
    {
        try
        {
            var s = ReadFile(Path.Combine(dir, "config.json"))?["log_level"]?.GetValue<string>();
            if (s != null && Log.Levels.Contains(s)) return s;
        }
        catch { }
        return "info";
    }

    public static bool ValidSettings(JsonElement? patch)
    {
        if (patch is not { ValueKind: JsonValueKind.Object } o) return false;
        int n = 0;
        foreach (var p in o.EnumerateObject())
        {
            n++;
            if (p.Name == "registration") { if (p.Value.ValueKind != JsonValueKind.String || !RegistrationModes.Contains(p.Value.GetString())) return false; }
            else if (p.Name == "lanChat") { if (p.Value.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return false; }
            else if (p.Name == "update_mode") { if (p.Value.ValueKind != JsonValueKind.String || !UpdateModes.Contains(p.Value.GetString())) return false; }
            else if (p.Name == "update_prerelease") { if (p.Value.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return false; }
            else return false;
        }
        return n > 0;
    }

    static readonly string[] UpdateModes = ["auto", "ask", "ignore", "off"];

    // The environment wins over config.json. Must not write config.json.
    public static (UpdateSettings Settings, string ModeSource, string PrereleaseSource) Updates(string dir)
    {
        JsonObject stored;
        try { stored = ReadFile(Path.Combine(dir, "config.json")) ?? new JsonObject(); } catch { stored = new JsonObject(); }
        static bool? Flag(string? v) => v is "0" or "false" ? false : v is "1" or "true" ? true : null;
        var envMode = Environment.GetEnvironmentVariable("FUME_UPDATE_MODE");
        var cfgMode = stored["update_mode"] is JsonValue mv && mv.TryGetValue<string>(out var ms) ? ms : null;
        var (mode, modeSource) = UpdateModes.Contains(envMode) ? (envMode!, "env") : UpdateModes.Contains(cfgMode) ? (cfgMode!, "config") : ("ask", "default");
        var envPre = Flag(Environment.GetEnvironmentVariable("FUME_UPDATE_PRERELEASE"));
        var cfgPre = Flag(stored["update_prerelease"]?.ToString().ToLowerInvariant());
        var (pre, preSource) = envPre is { } e ? (e, "env") : cfgPre is { } c ? (c, "config") : (false, "default");
        return (new UpdateSettings(mode, pre), modeSource, preSource);
    }

    public static void SaveSettings(string dir, Dictionary<string, object?> patch)
    {
        var file = Path.Combine(dir, "config.json");
        var cfg = ReadFile(file) ?? throw new InvalidOperationException($"{file} is missing; settings not saved");
        foreach (var (k, v) in patch) cfg[k] = v switch { null => null, JsonNode n => n.DeepClone(), string s => s, bool b => b, long l => l, int i => i, _ => v.ToString() };
        WriteFile(file, cfg);
    }

    public static Config Load(string dir)
    {
        Directory.CreateDirectory(dir);
        var file = Path.Combine(dir, "config.json");
        var cfg = ReadFile(file) ?? new JsonObject();
        bool dirty = false;
        if (cfg.Remove("adminPass")) dirty = true;
        if (!cfg.ContainsKey("registration")) { cfg["registration"] = "open"; dirty = true; }
        if (!cfg.ContainsKey("lanChat")) { cfg["lanChat"] = true; dirty = true; }
        if (!ValidPort(cfg["discovery_port"])) { cfg["discovery_port"] = DefaultDiscoveryPort; dirty = true; }
        if (!cfg.ContainsKey("attachment_max_total_mb")) { cfg["attachment_max_total_mb"] = 2048; dirty = true; }
        if (!cfg.ContainsKey("log_level")) { cfg["log_level"] = "info"; dirty = true; }
        foreach (var (key, mb) in new[] { ("save_max_upload_mb", 256), ("save_max_account_mb", 1024), ("save_max_total_mb", 20480) })
            if (!cfg.ContainsKey(key)) { cfg[key] = mb; dirty = true; }
        var sid = cfg["server_id"] is JsonValue sv && sv.TryGetValue<string>(out var s0) ? s0 : null;
        if (sid == null || !Regex.IsMatch(sid, "^[0-9a-f]{32}$"))
        {
            cfg["server_id"] = Util.RandHex(16);
            dirty = true;
        }
        if (dirty) WriteFile(file, cfg);

        long Mb(string key, long def)
        {
            if (NumOf(cfg[key]) is { } l && l >= 0) return l;
            Log.Warn($"config.json: {key} must be a whole number of megabytes; using {def}");
            return def;
        }
        var c = new Config
        {
            AttachmentMaxTotalMb = Mb("attachment_max_total_mb", 2048),
            SaveMaxUploadMb = Mb("save_max_upload_mb", 256),
            SaveMaxAccountMb = Mb("save_max_account_mb", 1024),
            SaveMaxTotalMb = Mb("save_max_total_mb", 20480),
            ServerId = cfg["server_id"]!.GetValue<string>(),
            DiscoveryPort = (int)NumOf(cfg["discovery_port"])!.Value,
            ServerName = cfg["server_name"] is JsonValue nv && nv.TryGetValue<string>(out var nm) ? nm : null,
            LanChat = cfg["lanChat"] is JsonValue lv && lv.TryGetValue<bool>(out var lb) && lb,
        };
        var reg = cfg["registration"] is JsonValue rv && rv.TryGetValue<string>(out var rs) ? rs : null;
        if (reg == null || !RegistrationModes.Contains(reg))
        {
            Log.Warn($"config.json: unknown registration value {cfg["registration"]?.ToJsonString() ?? "undefined"}; registration is closed");
            reg = "closed";
        }
        c.Registration = reg;
        c.TrustedProxy = (cfg["trusted_proxy"] is JsonArray list ? list.ToArray() : [cfg["trusted_proxy"]])
            .Select(n => n is JsonValue v && v.TryGetValue<string>(out var ip) ? ip : null).OfType<string>().ToArray();
        // An unknown value asks everyone to sign in.
        c.Anonymous = !cfg.ContainsKey("anonymous") ? "lan" : cfg["anonymous"] is JsonValue av && av.TryGetValue<string>(out var mode) && mode is "lan" or "all" ? mode : "none";
        var ll = cfg["log_level"] is JsonValue llv && llv.TryGetValue<string>(out var lls) ? lls : null;
        if (ll == null || !Log.Levels.Contains(ll))
        {
            Log.Warn($"config.json: log_level must be one of {string.Join(", ", Log.Levels)}; using info");
            ll = "info";
        }
        c.LogLevel = ll;
        c.Maintenance = cfg["maintenance"] is JsonValue m && m.TryGetValue<string>(out var text) ? text : "";
        return c;
    }
}

// ───────────────────────────── manifest ─────────────────────────────

public static class Manifest
{
    public static JsonArray ParseJsonArray(string? s)
    {
        try { return JsonNode.Parse(string.IsNullOrEmpty(s) ? "[]" : s) as JsonArray ?? []; } catch { return []; }
    }

    static readonly string[] SavePrefixes = ["{install}", "%userprofile%", "%appdata%", "%localappdata%", "%documents%", "%savedgames%"];

    static string? InstallStepError(JsonElement step)
    {
        if (step.ValueKind != JsonValueKind.Object) return "must be an object";
        var exe = J.Get(step, "exe"); var args = J.Get(step, "args");
        var optional = J.Get(step, "optional"); var elevate = J.Get(step, "elevate"); var when = J.Get(step, "when");
        var exeS = J.AsString(exe);
        if (exeS == null || exeS.Trim().Length == 0) return "\"exe\" must be a non-empty string";
        if (Regex.IsMatch(exeS, @"^[\\/]") || exeS.Contains(':') || Regex.Split(exeS, @"[\\/]").Any(s => Regex.IsMatch(s, @"^\.\.[ .]*$")))
            return "\"exe\" must be a path relative to the install folder, without \"..\"";
        if (args != null && args.Value.ValueKind != JsonValueKind.String) return "\"args\" must be a string";
        if (Regex.IsMatch(Regex.Replace(exeS.Trim(), "[ .]+$", ""), @"\.(bat|cmd)$", RegexOptions.IgnoreCase)
            && Regex.IsMatch(J.StrOr(args), @"[&|<>^%\r\n]"))
            return "\"args\" of a .bat/.cmd step must not contain & | < > ^ % or line breaks";
        if (optional != null && optional.Value.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return "\"optional\" must be true or false";
        if (elevate != null && elevate.Value.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return "\"elevate\" must be true or false";
        if (when != null && J.AsString(when) != "after_extract") return "\"when\" must be \"after_extract\" or absent";
        return null;
    }

    static string? SavePathError(JsonElement e)
    {
        var p = J.AsString(e);
        if (string.IsNullOrEmpty(p)) return "must be a non-empty string";
        var prefix = SavePrefixes.FirstOrDefault(x => p.StartsWith(x, StringComparison.OrdinalIgnoreCase));
        if (prefix == null) return "must start with {install}, %USERPROFILE%, %APPDATA%, %LOCALAPPDATA%, %DOCUMENTS% or %SAVEDGAMES%";
        if (!Regex.IsMatch(p[prefix.Length..], @"^[\\/][^\\/]"))
            return "needs \\ or / right after the token, then a file or folder name, e.g. \"{install}/saves\" or \"%APPDATA%\\Game\"";
        return null;
    }

    static string? LaunchCommandError(JsonElement cmd)
    {
        if (cmd.ValueKind != JsonValueKind.Object) return "must be an object";
        foreach (var key in new[] { "exe_name", "exe_path", "command_line" })
            if (J.Get(cmd, key) is { } v && v.ValueKind != JsonValueKind.String) return $"\"{key}\" must be a string";
        if (J.Get(cmd, "primary") is { } pr)
        {
            var ok = pr.ValueKind is JsonValueKind.True or JsonValueKind.False
                || (pr.ValueKind == JsonValueKind.Number && pr.TryGetInt64(out var n) && (n == 0 || n == 1));
            if (!ok) return "\"primary\" must be true or false";
        }
        return null;
    }

    static readonly Dictionary<string, Func<JsonElement, string?>> JsonFields = new()
    {
        ["launch_commands_json"] = LaunchCommandError,
        ["install_steps_json"] = InstallStepError,
        ["save_paths_json"] = SavePathError,
    };

    // {value} to store, or {error}. Fields without a validator pass through unchanged.
    public static (object? value, string? error) NormalizeJsonField(string field, JsonElement raw)
    {
        if (!JsonFields.TryGetValue(field, out var check)) return (J.Bind(raw), null);
        (object?, string?) Bad(string m) => (null, $"{field}: {m}");
        if (raw.ValueKind != JsonValueKind.String) return Bad("must be a JSON string");
        var s = raw.GetString()!;
        if (s.Trim().Length == 0) return ("[]", null);
        JsonDocument doc;
        try { doc = JsonDocument.Parse(s); } catch (JsonException e) { return Bad($"invalid JSON ({e.Message})"); }
        using (doc)
        {
            if (doc.RootElement.ValueKind != JsonValueKind.Array) return Bad("must be a JSON array");
            int n = doc.RootElement.GetArrayLength();
            if (n > 50) return Bad("at most 50 entries");
            int i = 0;
            foreach (var item in doc.RootElement.EnumerateArray())
            {
                var err = check(item);
                i++;
                if (err != null) return Bad($"entry #{i} {err}");
            }
        }
        return (s, null);
    }

    public static Dictionary<string, object?> Build(Row d, Dictionary<string, object?> images, List<Row> files) => new()
    {
        ["success"] = true,
        ["appid"] = d["appid"],
        ["name"] = d["name"],
        ["version"] = d["version"],
        ["size"] = d["file_size"],
        ["sha256"] = d.SN("sha256") is { Length: > 0 } sh ? sh : null,
        ["build"] = d.SN("build_id") is { Length: > 0 } b ? b : null,
        ["install_size"] = d["install_size"],
        ["launch_commands"] = ParseJsonArray(d.SN("launch_commands_json")),
        ["install_steps"] = ParseJsonArray(d.SN("install_steps_json")),
        ["save_paths"] = ParseJsonArray(d.SN("save_paths_json")),
        ["gbe_settings_path"] = d["gbe_settings_path"],
        ["gbe_listen_port"] = d["gbe_listen_port"],
        ["gbe_offline"] = d.L("gbe_offline") == 1,
        ["nemir_settings_path"] = d["nemir_settings_path"],
        ["file_overrides"] = files.Select(f => new Dictionary<string, object?> { ["path"] = f["path"], ["content"] = f["content"] }).ToList(),
        ["images"] = images,
    };
}

// ───────────────────────────── depot files ─────────────────────────────

public static class DepotFiles
{
    public const int MaxFiles = 30;
    const int MaxBytes = 262144;
    const int MaxPath = 260;
    static readonly Regex Extensions = new(@"\.(ini|json|txt|cfg|bat|cmd)$", RegexOptions.IgnoreCase);
    static readonly Regex Device = new(@"^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9¹²³]) *(\.|$)", RegexOptions.IgnoreCase);
    static readonly Regex Ctrl = new(@"[:\p{Cc}]");
    static readonly Regex Sep = new(@"[\\/]");

    public static bool BadSegments(string p) =>
        Ctrl.IsMatch(p) || Sep.Split(p).Any(s => s.Length == 0 || s[^1] == '.' || s[^1] == ' ' || Device.IsMatch(s));

    public static string? PathError(string? p)
    {
        if (string.IsNullOrEmpty(p) || p.Length > MaxPath) return $"\"path\" must be a string of 1 to {MaxPath} characters";
        if (BadSegments(p)) return "\"path\" must be a relative file path, without \":\", \"..\", empty names, device names or names ending in a dot or space";
        if (!Extensions.IsMatch(p)) return "\"path\" must end in .ini, .json, .txt, .cfg, .bat or .cmd";
        return null;
    }

    public static string? FileError(string? path, string? content)
    {
        var bad = PathError(path);
        if (bad != null) return bad;
        if (content == null || content.Contains('\0') || content.Any(char.IsSurrogate) && !IsWellFormed(content)) return "\"content\" must be UTF-8 text without NUL";
        if (Encoding.UTF8.GetByteCount(content) > MaxBytes) return $"\"content\" must be at most {MaxBytes} bytes";
        return null;
    }
    static bool IsWellFormed(string s)
    {
        for (int i = 0; i < s.Length; i++)
        {
            if (char.IsHighSurrogate(s[i])) { if (i + 1 < s.Length && char.IsLowSurrogate(s[i + 1])) { i++; continue; } return false; }
            if (char.IsLowSurrogate(s[i])) return false;
        }
        return true;
    }

    public static string? DirError(string? p)
    {
        if (p == "" || p == "." || (p != null && p.Length <= MaxPath && !BadSegments(p))) return null;
        return "nemir_settings_path: must be a folder relative to the install folder, without \"..\", \":\", empty names, device names or names ending in a dot or space, or empty";
    }

    public static List<Row> List(Db db, string appid) => db.All("SELECT path, content FROM depot_files WHERE appid=? ORDER BY path", appid);
}

// ───────────────────────────── builds ─────────────────────────────

public sealed record ChunkInfo(string File, long Size, int Zstd, long? Length);

public sealed class Depots(Storage storage)
{
    public static string PathIn(string root, params string[] parts)
    {
        // Both sides expanded: GetFullPath turns a short name (USER~1) in the root into the long one.
        var full = System.IO.Path.GetFullPath(root);
        var p = System.IO.Path.GetFullPath(System.IO.Path.Combine([full, .. parts]));
        if (p != full && !p.StartsWith(full + System.IO.Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("Path escapes depots dir");
        return p;
    }

    // The first part is the App ID: each game is in its own location.
    public string Path(params string[] parts) => PathIn(storage.RootOf(parts[0]), parts);
}

public static class Builds
{
    public const int ChunkSize = 8 * 1024 * 1024;
    const int MaxFiles = 200000;
    const int MaxDepth = 64;
    public const int MaxListBytes = 64 * 1024 * 1024;
    public const int MaxHashes = 5000;
    const string Trash = ".trash-";
    static readonly Regex OldList = new(@"^build\.[0-9a-f]{64}\.json(\.[0-9a-f]{12}\.tmp)?$");

    static bool IsObj(JsonElement e) => e.ValueKind == JsonValueKind.Object;

    public static string? ListError(JsonElement value)
    {
        if (!IsObj(value)) return "not an object";
        if (J.Get(value, "v") is not { } v || !J.IsSafeInt(v) || J.AsLong(v) != 1) return "unknown version";
        if (J.Get(value, "chunk_size") is not { } cs || !J.IsSafeInt(cs) || J.AsLong(cs) != ChunkSize) return "wrong chunk_size";
        if (J.Get(value, "dirs") is not { ValueKind: JsonValueKind.Array } dirs) return "dirs is not an array";
        if (J.Get(value, "files") is not { ValueKind: JsonValueKind.Array } files) return "files is not an array";
        if (dirs.GetArrayLength() > MaxFiles) return "too many dirs";
        if (files.GetArrayLength() > MaxFiles) return "too many files";

        var tree = new Dictionary<string, object?>();   // value: null = file, Dictionary = folder
        string? Add(JsonElement relEl, bool isFile)
        {
            if (relEl.ValueKind != JsonValueKind.String) return "path is not allowed";
            var rel = relEl.GetString()!;
            if (DepotFiles.BadSegments(rel) || rel.IndexOfAny(['\\', '<', '>', '"', '|', '?', '*']) >= 0) return "path is not allowed";
            var parts = rel.ToLowerInvariant().Split('/');
            if (parts.Length > MaxDepth) return "path is too deep";
            var name = parts[^1];
            var node = tree;
            for (int i = 0; i < parts.Length - 1; i++)
            {
                var part = parts[i];
                if (!node.ContainsKey(part)) node[part] = new Dictionary<string, object?>();
                if (node[part] is not Dictionary<string, object?> next) return $"path is both a file and a folder: {rel}";
                node = next;
            }
            node.TryGetValue(name, out var found);
            bool exists = node.ContainsKey(name);
            if (isFile)
            {
                if (exists && found == null) return $"duplicate path: {rel}";
                if (exists) return $"path is both a file and a folder: {rel}";
                node[name] = null;
            }
            else
            {
                if (exists && found == null) return $"path is both a file and a folder: {rel}";
                if (!exists) node[name] = new Dictionary<string, object?>();
            }
            return null;
        }

        foreach (var d in dirs.EnumerateArray())
        {
            var e = Add(d, false);
            if (e != null) return e;
        }
        foreach (var file in files.EnumerateArray())
        {
            if (!IsObj(file)) return "file is not an object";
            var rel = J.Get(file, "path");
            var relS = J.AsString(rel) ?? "";
            var err = Add(rel ?? default, true);
            if (rel == null) err = "path is not allowed";
            if (err != null) return err;
            var size = J.Get(file, "size");
            if (size is not { } sz || !J.IsSafeInt(sz) || J.AsLong(sz) < 0) return $"bad size: {relS}";
            long size0 = J.AsLong(sz);
            if (J.Get(file, "chunks") is not { ValueKind: JsonValueKind.Array } chunks) return $"chunks is not an array: {relS}";
            if (chunks.GetArrayLength() != (size0 + ChunkSize - 1) / ChunkSize) return $"wrong chunk count: {relS}";
            foreach (var chunk in chunks.EnumerateArray())
            {
                if (chunk.ValueKind != JsonValueKind.Array || chunk.GetArrayLength() != 3) return $"bad chunk: {relS}";
                var a = chunk.EnumerateArray().ToArray();
                if (a[0].ValueKind != JsonValueKind.String || !Util.IsHash(a[0].GetString())) return $"bad chunk hash: {relS}";
                if (!J.IsSafeInt(a[1]) || J.AsLong(a[1]) <= 0 || J.AsLong(a[1]) > ChunkSize) return $"bad chunk stored size: {relS}";
                if (!J.IsSafeInt(a[2]) || (J.AsLong(a[2]) != 0 && J.AsLong(a[2]) != 1)) return $"bad chunk zstd flag: {relS}";
            }
        }
        return null;
    }

    static string ChunkName(string hash, int zstd) => $"{hash}.{(zstd == 1 ? 'z' : 'r')}";
    static string ChunkFile(string depotRoot, string appid, string hash, int zstd) => Depots.PathIn(depotRoot, appid, "chunks", hash[..2], ChunkName(hash, zstd));
    static string LengthFile(string depotRoot, string appid, string hash) => Depots.PathIn(depotRoot, appid, "chunks", hash[..2], $"{hash}.n");
    static string ListFile(string depotRoot, string appid, string build) => Depots.PathIn(depotRoot, appid, $"build.{build}.json");
    public static string MetaFile(string depotRoot, string appid) => Depots.PathIn(depotRoot, appid, $"depot.{appid}.json");

    static long? RecordedLength(string file)
    {
        try
        {
            var t = File.ReadAllText(file);
            return Regex.IsMatch(t, @"^\d+$") && long.TryParse(t, out var n) ? n : null;
        }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
    }

    public static ChunkInfo? FindChunk(string depotRoot, string appid, string hash)
    {
        foreach (var zstd in new[] { 1, 0 })
        {
            var file = ChunkFile(depotRoot, appid, hash, zstd);
            var fi = new FileInfo(file);
            if (fi.Exists && fi.Length > 0)
                return new ChunkInfo(file, fi.Length, zstd, zstd == 1 ? RecordedLength(LengthFile(depotRoot, appid, hash)) : fi.Length);
        }
        return null;
    }

    public static byte[]? ReadBuild(string depotRoot, string appid, string build)
    {
        try { return File.ReadAllBytes(ListFile(depotRoot, appid, build)); }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
    }

    public static FileStream? OpenChunk(string depotRoot, string appid, string hash, out long length)
    {
        length = 0;
        var found = FindChunk(depotRoot, appid, hash);
        if (found == null) return null;
        try
        {
            length = found.Size;
            return new FileStream(found.File, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 81920, true);
        }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException) { return null; }
    }

    // File.Delete refuses a read-only file, and a backup may come back with the attribute set.
    public static void Delete(string file)
    {
        var f = new FileInfo(file);
        if (f is { Exists: true, IsReadOnly: true }) f.IsReadOnly = false;
        try { f.Delete(); } catch (DirectoryNotFoundException) { }
    }

    // `there` throws when the game's drive is gone: making its folders anew would put them on the drive below it.
    public static string WriteTemp(string target, byte[] data, Action there)
    {
        there();
        var temp = $"{target}.{Util.RandHex(6)}.tmp";
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(target)!);
        try { File.WriteAllBytes(temp, data); }
        catch { try { File.Delete(temp); } catch { } throw; }
        return temp;
    }

    static void Discard(string file)
    {
        try { Delete(file); } catch (Exception e) when (e is not FileNotFoundException) { Log.Error($"Could not delete {file} {e.Message}"); }
    }

    static string[] Entries(string dir)
    {
        try { return Directory.GetFileSystemEntries(dir).Select(System.IO.Path.GetFileName).ToArray()!; }
        catch (Exception e) when (e is DirectoryNotFoundException or FileNotFoundException) { return []; }
        catch (Exception e) { Log.Error($"Could not list {dir} {e.Message}"); return []; }
    }

    public sealed record CheckResult(Dictionary<string, ChunkInfo?> Used, HashSet<string> Missing, string? Uneven, long InstallSize, long FileSize);

    public static CheckResult CheckList(string depotRoot, string appid, JsonElement list)
    {
        var used = new Dictionary<string, ChunkInfo?>();
        var missing = new HashSet<string>();
        long installSize = 0;
        string? uneven = null;
        foreach (var file in list.GetProperty("files").EnumerateArray())
        {
            long size = J.AsLong(file.GetProperty("size"));
            installSize += size;
            int i = 0;
            foreach (var c in file.GetProperty("chunks").EnumerateArray())
            {
                var a = c.EnumerateArray().ToArray();
                var hash = a[0].GetString()!; var stored = J.AsLong(a[1]); var zstd = (int)J.AsLong(a[2]);
                if (!used.ContainsKey(hash)) used[hash] = FindChunk(depotRoot, appid, hash);
                var found = used[hash];
                if (found == null || found.Size != stored || found.Zstd != zstd || found.Length == null) missing.Add(hash);
                else if (found.Length != Math.Min(ChunkSize, size - (long)i * ChunkSize)) uneven = file.GetProperty("path").GetString();
                i++;
            }
        }
        long fileSize = used.Values.Sum(f => f?.Size ?? 0);
        return new CheckResult(used, missing, uneven, installSize, fileSize);
    }

    public static (string? error, long installSize, long fileSize) VerifyBuild(string depotRoot, string appid, string build)
    {
        var fi = new FileInfo(ListFile(depotRoot, appid, build));
        if (!fi.Exists) return ("the file list is missing", 0, 0);
        if (fi.Length > MaxListBytes) return ("the file list is too large", 0, 0);
        var data = ReadBuild(depotRoot, appid, build)!;
        if (Util.Sha256Hex(data) != build) return ("the file list does not match its name", 0, 0);
        JsonDocument doc;
        try { doc = JsonDocument.Parse(data); } catch { return ("the file list is not JSON", 0, 0); }
        using (doc)
        {
            var err = ListError(doc.RootElement);
            if (err != null) return ($"bad file list: {err}", 0, 0);
            var r = CheckList(depotRoot, appid, doc.RootElement);
            if (r.Missing.Count > 0) return ($"{r.Missing.Count} chunk(s) are missing or have the wrong size", 0, 0);
            if (r.Uneven != null) return ($"chunk sizes do not add up: {r.Uneven}", 0, 0);
            return (null, r.InstallSize, r.FileSize);
        }
    }

    sealed record Keep(HashSet<string> Chunks, HashSet<string> Lists);

    static Keep? SharedFolder(Db db, string depotRoot, string appid)
    {
        var keep = new Keep([], []);
        foreach (var other in db.All("SELECT appid, build_id FROM depots WHERE appid=? COLLATE NOCASE AND appid!=?", appid, appid))
        {
            var bid = other.SN("build_id");
            if (string.IsNullOrEmpty(bid)) continue;
            keep.Lists.Add(System.IO.Path.GetFileName(ListFile(depotRoot, other.S("appid"), bid)));
            try
            {
                using var doc = JsonDocument.Parse(ReadBuild(depotRoot, other.S("appid"), bid)!);
                foreach (var file in doc.RootElement.GetProperty("files").EnumerateArray())
                    foreach (var c in file.GetProperty("chunks").EnumerateArray())
                    {
                        var a = c.EnumerateArray().ToArray();
                        var zstd = (int)J.AsLong(a[2]);
                        keep.Chunks.Add(ChunkName(a[0].GetString()!, zstd));
                        if (zstd == 1) keep.Chunks.Add($"{a[0].GetString()}.n");
                    }
            }
            catch
            {
                Log.Error($"Keeping every chunk of {appid}: the build of {other.S("appid")} cannot be read");
                return null;
            }
        }
        return keep;
    }

    static void DropUnused(string depotRoot, string appid, string build, Dictionary<string, ChunkInfo?> used, Keep? shared)
    {
        if (shared == null) return;
        var current = System.IO.Path.GetFileName(ListFile(depotRoot, appid, build));
        foreach (var name in Entries(Depots.PathIn(depotRoot, appid)))
            if (name != current && OldList.IsMatch(name) && !shared.Lists.Contains(name)) Discard(Depots.PathIn(depotRoot, appid, name));
        var keep = new HashSet<string>(shared.Chunks);
        foreach (var (hash, info) in used)
        {
            if (info == null) continue;
            keep.Add(ChunkName(hash, info.Zstd));
            if (info.Zstd == 1) keep.Add($"{hash}.n");
        }
        var root = Depots.PathIn(depotRoot, appid, "chunks");
        foreach (var sub in Entries(root))
            foreach (var name in Entries(System.IO.Path.Combine(root, sub)))
                if (!keep.Contains(name)) Discard(System.IO.Path.Combine(root, sub, name));
    }

    public static async Task RemoveDepotFiles(Db db, string depotRoot, string appid)
    {
        if (db.Any("SELECT 1 FROM depots WHERE appid=? COLLATE NOCASE AND appid!=?", appid, appid))
        {
            DropUnused(depotRoot, appid, "", new(), SharedFolder(db, depotRoot, appid));
            return;
        }
        var dir = Depots.PathIn(depotRoot, appid);
        var aside = Depots.PathIn(depotRoot, $"{Trash}{appid}-{Util.RandHex(6)}");
        try { Directory.Move(dir, aside); }
        catch (DirectoryNotFoundException) { return; }
        catch (IOException)
        {
            await Task.Run(() => RmDir(dir));
            return;
        }
        _ = Task.Run(() => EmptyTrash(aside));
    }

    static void RmDir(string dir)
    {
        for (int i = 0; ; i++)
        {
            try
            {
                if (!Directory.Exists(dir)) return;
                if (i > 0) ClearReadOnly(dir);
                Directory.Delete(dir, true);
                return;
            }
            catch when (i < 3) { Thread.Sleep(100 * (i + 1)); }
        }
    }

    // Links are left alone: what they point to is not being deleted.
    static void ClearReadOnly(string dir)
    {
        var top = new DirectoryInfo(dir);
        var inside = new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = FileAttributes.ReparsePoint };
        var entries = top.Attributes.HasFlag(FileAttributes.ReparsePoint) ? [] : top.EnumerateFileSystemInfos("*", inside);
        foreach (var entry in entries.Prepend(top))
            if (entry.Attributes.HasFlag(FileAttributes.ReadOnly)) entry.Attributes &= ~FileAttributes.ReadOnly;
    }

    static void EmptyTrash(string dir)
    {
        try { RmDir(dir); }
        catch (Exception e) { Log.Error($"Could not delete {dir} ({e.GetType().Name}); it is tried again at the next start"); }
    }

    public static void SweepTrash(string depotRoot)
    {
        foreach (var name in Entries(depotRoot))
            if (name.StartsWith(Trash)) { var p = Depots.PathIn(depotRoot, name); _ = Task.Run(() => EmptyTrash(p)); }
    }

    public static byte[] Decompress(byte[] data, int maxLength)
    {
        using var src = new MemoryStream(data);
        using var z = new DecompressionStream(src);
        using var outp = new MemoryStream();
        var buf = new byte[81920];
        int n;
        while ((n = z.Read(buf, 0, buf.Length)) > 0)
        {
            outp.Write(buf, 0, n);
            if (outp.Length > maxLength) throw new InvalidDataException("too long");
        }
        return outp.ToArray();
    }

    public static string ChunkPathFor(string depotRoot, string appid, string hash, bool zstd) => ChunkFile(depotRoot, appid, hash, zstd ? 1 : 0);
    public static string LengthPathFor(string depotRoot, string appid, string hash) => LengthFile(depotRoot, appid, hash);
    public static string ListPathFor(string depotRoot, string appid, string build) => ListFile(depotRoot, appid, build);
    public static void DropUnusedPublic(Db db, string depotRoot, string appid, string build, Dictionary<string, ChunkInfo?> used) =>
        DropUnused(depotRoot, appid, build, used, SharedFolder(db, depotRoot, appid));
}

// ───────────────────────────── depot metadata ─────────────────────────────

public sealed class DepotMeta(Db db, Storage storage)
{
    const int Version = 1;
    const long MaxMetaBytes = 64L * 1024 * 1024;
    static readonly string[] Strict = ["gbe_settings_path", "nemir_settings_path", "rar_filename", "build_id",
        "launch_commands_json", "install_steps_json", "save_paths_json"];

    static bool Text(JsonElement v) => v.ValueKind == JsonValueKind.String;
    static bool Count(JsonElement v) => J.IsSafeInt(v) && J.AsLong(v) >= 0;
    static bool Flag(JsonElement v) => v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var l) && (l == 0 || l == 1);
    static bool Hash(JsonElement v) => Text(v) && Util.IsHash(v.GetString());

    static readonly Dictionary<string, Func<JsonElement, bool>> Columns = new()
    {
        ["version"] = Text, ["description"] = Text, ["dev"] = Text, ["genre"] = Text, ["multiplayer_type"] = Text, ["creators"] = Text,
        ["collection"] = Text, ["engine"] = Text, ["gbe_settings_path"] = Text, ["nemir_settings_path"] = Text, ["rar_filename"] = Text,
        ["launch_commands_json"] = Text, ["install_steps_json"] = Text, ["save_paths_json"] = Text,
        ["release_year"] = J.IsSafeInt, ["upload_date"] = Count, ["file_size"] = Count, ["install_size"] = Count,
        ["kind"] = v => v.ValueKind == JsonValueKind.String && v.GetString() is "game" or "tool",
        ["is_active"] = Flag, ["multiplayer"] = Flag, ["gbe_offline"] = Flag,
        ["gbe_listen_port"] = v => Count(v) && J.AsLong(v) <= 65535,
        ["sha256"] = Hash, ["build_id"] = Hash,
    };

    sealed class Refuse(string m) : Exception(m);
    static void Check(bool ok, string reason) { if (!ok) throw new Refuse(reason); }

    // A game being imported has no row yet, so its readers take the root being scanned.
    static bool IsFile(string root, params string[] parts) => File.Exists(Depots.PathIn(root, parts));

    public void Write(string appid)
    {
        try
        {
            // One step: after a delete the game would count as one of the main folder.
            lock (db.Gate)
            {
                var row = db.One("SELECT * FROM depots WHERE appid=?", appid);
                if (row == null || !Util.SafeAppid(appid)) return;
                var game = new Dictionary<string, object?>();
                foreach (var (k, v) in row) if (k is not ("id" or "location_id")) game[k] = v;
                var images = db.All("SELECT type, filename FROM depot_images WHERE appid=? ORDER BY type", appid);
                var files = DepotFiles.List(db, appid);
                var root = storage.RootFor(row.SN("location_id") ?? Storage.MainId);
                var target = Builds.MetaFile(root, appid);
                var json = JsonSerializer.Serialize(new Dictionary<string, object?> { ["v"] = Version, ["game"] = game, ["images"] = images, ["files"] = files }, J.Pretty);
                var temp = Builds.WriteTemp(target, Encoding.UTF8.GetBytes(json), () => storage.RootOf(appid));
                try { File.Move(temp, target, true); }
                catch { try { File.Delete(temp); } catch { } throw; }
            }
        }
        catch (Exception e) { Log.Warn($"Could not write the metadata file of {appid}: {e.Message}"); }
    }

    public void WriteAll(string? location = null)
    {
        var offline = storage.UnavailableAppids().ToHashSet();
        foreach (var r in db.All("SELECT appid, location_id FROM depots"))
            if (!offline.Contains(r.S("appid")) && (location == null || r.SN("location_id") == location)) Write(r.S("appid"));
    }

    static JsonDocument ReadMeta(string root, string folder)
    {
        var wanted = $"depot.{folder.ToLowerInvariant()}.json";
        var name = Directory.GetFileSystemEntries(Depots.PathIn(root, folder)).Select(Path.GetFileName).FirstOrDefault(n => n!.ToLowerInvariant() == wanted);
        Check(name != null, $"no depot.{folder}.json");
        var file = Depots.PathIn(root, folder, name!);
        Check(new FileInfo(file).Length <= MaxMetaBytes, $"{name} is too large");
        JsonDocument doc;
        try { doc = JsonDocument.Parse(File.ReadAllBytes(file)); }
        catch (JsonException) { throw new Refuse($"{name} is not valid JSON"); }
        var m = doc.RootElement;
        Check(m.ValueKind == JsonValueKind.Object && J.Get(m, "v") is { } v && J.IsSafeInt(v) && J.AsLong(v) == Version
              && J.Get(m, "game") is { ValueKind: JsonValueKind.Object }
              && J.Get(m, "images") is { ValueKind: JsonValueKind.Array } && J.Get(m, "files") is { ValueKind: JsonValueKind.Array },
            $"{name} is not a FUME depot file of version {Version}");
        return doc;
    }

    Dictionary<string, object?> ReadGame(string folder, JsonElement game, List<string> notes)
    {
        var appid = J.AsString(J.Get(game, "appid")); var name = J.AsString(J.Get(game, "name"));
        Check(Util.SafeAppid(appid) && appid!.Equals(folder, StringComparison.OrdinalIgnoreCase), "the App ID does not match the folder");
        Check(!string.IsNullOrEmpty(name), "the name is missing");
        var row = new Dictionary<string, object?> { ["appid"] = appid, ["name"] = name };
        foreach (var (column, valid) in Columns)
        {
            if (!game.TryGetProperty(column, out var value)) continue;
            object? bound;
            if (value.ValueKind != JsonValueKind.Null)
            {
                if (!valid(value))
                {
                    Check(!Strict.Contains(column), $"bad value for {column}");
                    notes.Add($"bad value for {column}: reset");
                    if (column == "is_active") row["is_active"] = 0L;
                    continue;
                }
                var (nv, err) = Manifest.NormalizeJsonField(column, value);
                Check(err == null, err ?? "");
                bound = nv;
            }
            else bound = null;
            row[column] = bound;
        }
        if (row.TryGetValue("nemir_settings_path", out var np) && np is string { Length: > 0 } nps)
        {
            var bad = DepotFiles.DirError(nps);
            Check(bad == null, bad ?? "");
        }
        return row;
    }

    List<(string type, string filename)> ReadImages(string root, string folder, JsonElement list, List<string> notes)
    {
        var types = new HashSet<string>();
        var result = new List<(string, string)>();
        foreach (var image in list.EnumerateArray())
        {
            var type = J.AsString(J.Get(image, "type")); var filename = J.AsString(J.Get(image, "filename"));
            Check(image.ValueKind == JsonValueKind.Object && Util.SafeImageType(type) && Util.SafeImageName(filename) && !types.Contains(type!), "bad image entry");
            types.Add(type!);
            if (IsFile(root, folder, "images", filename!)) result.Add((type!, filename!));
            else notes.Add($"the image {filename} is missing");
        }
        return result;
    }

    List<(string path, string content)> ReadFiles(JsonElement list)
    {
        Check(list.GetArrayLength() <= DepotFiles.MaxFiles, $"more than {DepotFiles.MaxFiles} settings files");
        var names = new HashSet<string>();
        var result = new List<(string, string)>();
        foreach (var file in list.EnumerateArray())
        {
            var rel = file.ValueKind == JsonValueKind.Object ? J.AsString(J.Get(file, "path")) : null;
            var content = file.ValueKind == JsonValueKind.Object ? J.AsString(J.Get(file, "content")) : null;
            var error = DepotFiles.FileError(rel, content);
            Check(error == null, $"settings file: {error}");
            var stored = rel!.Replace('\\', '/');
            Check(!names.Contains(stored.ToLowerInvariant()), $"settings file given twice: {stored}");
            names.Add(stored.ToLowerInvariant());
            result.Add((stored, content!));
        }
        return result;
    }

    void DropIncomplete(string root, string folder, Dictionary<string, object?> row, List<string> notes)
    {
        if (row.TryGetValue("rar_filename", out var rf) && rf is string { Length: > 0 } archive)
        {
            Check(Path.GetFileName(archive) == archive && archive.IndexOfAny(['\\', '/', ':', '\0']) < 0, "bad archive file name");
            if (!IsFile(root, folder, archive))
            {
                row["rar_filename"] = ""; row["sha256"] = null; row["file_size"] = 0L; row["is_active"] = 0L;
                notes.Add($"the archive {archive} is missing: imported hidden");
            }
        }
        if (!row.TryGetValue("build_id", out var bid) || bid is not string { Length: > 0 } build) return;
        var (error, installSize, fileSize) = Builds.VerifyBuild(root, folder, build);
        if (error != null)
        {
            row["build_id"] = null; row["install_size"] = 0L; row["file_size"] = 0L; row["is_active"] = 0L;
            notes.Add($"the build is incomplete ({error}): imported hidden, without a build");
        }
        else { row["install_size"] = installSize; row["file_size"] = fileSize; }
    }

    public sealed record Imported(string appid, string name, List<string> notes);
    public sealed record Skipped(string folder, string reason);

    static string Code(Exception e) => e switch
    {
        UnauthorizedAccessException => "EACCES",
        FileNotFoundException or DirectoryNotFoundException => "ENOENT",
        _ => "EIO",
    };

    Imported ImportOne(string root, string folder, string location)
    {
        using var meta = ReadMeta(root, folder);
        var notes = new List<string>();
        var row = ReadGame(folder, meta.RootElement.GetProperty("game"), notes);
        var images = ReadImages(root, folder, meta.RootElement.GetProperty("images"), notes);
        var files = ReadFiles(meta.RootElement.GetProperty("files"));
        DropIncomplete(root, folder, row, notes);
        row["location_id"] = location == Storage.MainId ? null : location;
        var appid = (string)row["appid"]!;
        var cols = row.Keys.ToList();
        db.Tx(() =>
        {
            // A drive that went away looks like missing files, which must not be recorded.
            if (!storage.IsAvailable(location)) throw new StorageUnavailable();
            db.Run($"INSERT INTO depots ({string.Join(",", cols)}) VALUES ({string.Join(",", cols.Select(_ => "?"))})", cols.Select(c => row[c]).ToArray());
            db.Run("DELETE FROM depot_images WHERE appid=?", appid);
            db.Run("DELETE FROM depot_files WHERE appid=?", appid);
            foreach (var (type, filename) in images) db.Run("INSERT INTO depot_images (appid,type,filename) VALUES (?,?,?)", appid, type, filename);
            foreach (var (p, c) in files) db.Run("INSERT INTO depot_files (appid,path,content) VALUES (?,?,?)", appid, p, c);
        });
        return new Imported(appid, (string)row["name"]!, notes);
    }

    public (List<Imported> imported, List<Skipped> skipped) ImportAll()
    {
        var imported = new List<Imported>();
        var skipped = new List<Skipped>();
        // A system error's message carries server paths.
        void Skip(string folder, Exception e) => skipped.Add(new Skipped(folder, e is IOException or UnauthorizedAccessException ? $"cannot be read ({Code(e)})" : e.Message));
        foreach (var (id, root) in storage.AvailableRoots())
        {
            string[] folders;
            try { folders = Directory.GetDirectories(root); }
            catch (Exception e) { Skip(root, e); continue; }
            foreach (var path in folders)
            {
                var folder = Path.GetFileName(path);
                // Dot names are what a delete moved aside.
                if (folder.StartsWith('.')) continue;
                try
                {
                    Check(Util.SafeAppid(folder), "not a valid App ID");
                    if (db.Any("SELECT 1 FROM depots WHERE appid=? COLLATE NOCASE", folder))
                    {
                        Check(storage.LocationOf(folder) == id, "the game is in another depot location");
                        continue;
                    }
                    imported.Add(ImportOne(root, folder, id));
                }
                catch (Exception e) { Skip(folder, e); }
            }
        }
        foreach (var g in imported) Log.Info($"Game imported: {g.appid} {J.Str(g.name)}{string.Concat(g.notes.Select(n => "; " + n))}");
        foreach (var s in skipped) Log.Warn($"Not imported: {s.folder}: {s.reason}");
        return (imported, skipped);
    }
}

// ───────────────────────────── users ─────────────────────────────

public sealed class LiveSettings
{
    public volatile string Registration = "open";
    public volatile bool LanChat = true;
    public volatile string Maintenance = "";
}

public sealed class Users(Db db, LiveSettings settings, Action<long> onRemove)
{
    static readonly string[] Roles = ["admin", "user"];
    const int MaxPending = 200;
    const int MinPassword = 8;

    public sealed record SessionUser(long Id, string Username, string Role);

    static async Task<string> Derive(string pass, string salt) =>
        Convert.ToHexString(await Task.Run(() => Rfc2898DeriveBytes.Pbkdf2(Encoding.UTF8.GetBytes(pass), Encoding.UTF8.GetBytes(salt), 100000, HashAlgorithmName.SHA512, 64))).ToLowerInvariant();

    static async Task<string> Hash(string pass)
    {
        var salt = Util.RandHex(16);
        return $"pbkdf2:{salt}:{await Derive(pass, salt)}";
    }

    static async Task<bool> Verify(string pass, string? stored)
    {
        if (string.IsNullOrEmpty(stored)) return false;
        var parts = stored.Split(':');
        if (parts.Length < 3 || parts[1].Length == 0 || parts[2].Length == 0) return false;
        var h = Encoding.UTF8.GetBytes(await Derive(pass, parts[1]));
        var s = Encoding.UTF8.GetBytes(parts[2]);
        return h.Length == s.Length && CryptographicOperations.FixedTimeEquals(h, s);
    }

    static string NewSteamId() => (76561197960265728L + Random.Shared.NextInt64(0, 0x7FFFFFFF)).ToString();
    static string Str(JsonElement? e) => J.AsString(e) ?? "";

    bool Claimable() => !db.Any("SELECT 1 FROM users LIMIT 1") && !db.Any("SELECT 1 FROM server_meta WHERE key='console_admin'");
    List<Row> ActiveAdmins() => db.All("SELECT id FROM users WHERE role='admin' AND status='active' AND is_banned=0");
    public bool IsLastAdmin(object id)
    {
        var a = ActiveAdmins();
        return a.Count == 1 && a[0].L("id").ToString() == Convert.ToString(id, System.Globalization.CultureInfo.InvariantCulture);
    }
    // Console only. Role and status stay as they are.
    public async Task<(bool success, string? error)> SetPassword(string username, string password)
    {
        var user = db.One("SELECT id FROM users WHERE username=?", username);
        if (user == null) return (false, $"No such user: {username}");
        if (password.Length < MinPassword) return (false, $"Password must be at least {MinPassword} characters");
        var hash = await Hash(password);
        db.Run("UPDATE users SET password_hash=? WHERE id=?", hash, user["id"]);
        db.Run("DELETE FROM sessions WHERE user_id=?", user["id"]);
        return (true, null);
    }

    public bool NeedsConsoleAdmin() => !Claimable() && ActiveAdmins().Count == 0;

    // For a client about to make an account: is the name in use? Closed registration tells a stranger nothing.
    public Dictionary<string, object?> NameTaken(JsonElement? body, bool trusted = true)
    {
        if (!trusted && !Claimable() && settings.Registration != "open" && settings.Registration != "approval")
            return new() { ["success"] = false, ["error"] = "Registration closed" };
        var username = Str(J.Get(body, "username")).Trim();
        return new() { ["success"] = true, ["taken"] = db.Any("SELECT id FROM users WHERE username=?", username) };
    }

    // trusted: the caller is on the LAN. Anyone else can never be the first account.
    public async Task<Dictionary<string, object?>> Register(JsonElement? body, bool trusted = true)
    {
        Dictionary<string, object?> Fail(string e) => new() { ["success"] = false, ["error"] = e };
        bool Closed() => Claimable() ? !trusted : settings.Registration != "open" && settings.Registration != "approval";
        if (Closed()) return Fail("Registration closed");
        var username = Str(J.Get(body, "username")).Trim();
        var password = Str(J.Get(body, "password"));
        if (username.Length < 3 || username.Length > 32 || username.Any(char.IsControl) || password.Length < MinPassword || password.Length > 128)
            return Fail($"The username needs 3-32 characters and the password {MinPassword}-128");
        bool NeedsApproval() => settings.Registration == "approval" && !Claimable();
        Dictionary<string, object?>? Refusal()
        {
            if (Closed()) return Fail("Registration closed");
            if (db.Any("SELECT id FROM users WHERE username=?", username)) return Fail("Username taken");
            if (NeedsApproval() && db.Count("SELECT COUNT(*) AS n FROM users WHERE status='pending'") >= (trusted ? MaxPending : MaxPending / 2)) return Fail("Too many pending registrations");
            return null;
        }
        var early = Refusal();
        if (early != null) return early;
        var hash = await Hash(password);
        bool first, pending;
        lock (db.Gate)
        {
            var late = Refusal();
            if (late != null) return late;
            first = Claimable();
            pending = NeedsApproval();
            db.Run("INSERT INTO users (username,password_hash,steam_id,register_date,status,role) VALUES (?,?,?,?,?,?)",
                username, hash, NewSteamId(), Util.Now(), pending ? "pending" : "active", first ? "admin" : "user");
        }
        Log.Info($"Registered {J.Str(username)}{(first ? " as admin" : pending ? ", waiting for approval" : "")}");
        if (first) return new() { ["success"] = true, ["role"] = "admin" };
        return pending ? new() { ["success"] = true, ["pending"] = true } : new() { ["success"] = true };
    }

    public async Task<Dictionary<string, object?>> Login(JsonElement? body, string ip)
    {
        Dictionary<string, object?> Fail(string e) => new() { ["success"] = false, ["error"] = e };
        var username = Str(J.Get(body, "username")).Trim();
        var password = Str(J.Get(body, "password"));
        if (username.Length == 0 || password.Length == 0) return Fail("Missing credentials");
        Row? Find() => db.One("SELECT * FROM users WHERE username=?", username);
        var found = Find();
        if (found == null || !await Verify(password, found.SN("password_hash")))
        {
            Log.Warn($"Failed sign-in for {J.Str(Util.Trunc(username, 32))} from {ip}");
            return Fail("Invalid credentials");
        }
        var user = Find();
        if (user == null) return Fail("Invalid credentials");
        if (user.L("is_banned") != 0) return Fail("Banned");
        if (user.SN("status") != "active") return Fail("Account pending approval");
        var token = Util.RandHex(32);
        db.Run("INSERT INTO sessions (token,user_id,expires_at) VALUES (?,?,?)", token, user["id"], Util.Now() + 86400 * 7);
        db.Run("UPDATE users SET last_login=? WHERE id=?", Util.Now(), user["id"]);
        Log.Info($"Signed in: {J.Str(user.S("username"))}");
        return new() { ["success"] = true, ["token"] = token, ["user"] = new Dictionary<string, object?> { ["id"] = user["id"], ["username"] = user["username"], ["role"] = user["role"] } };
    }

    public SessionUser? SessionUserOf(string token)
    {
        var r = db.One(@"SELECT u.id, u.username, u.role FROM sessions s JOIN users u ON u.id=s.user_id
                         WHERE s.token=? AND s.expires_at>? AND u.is_banned=0 AND u.status='active'", token, Util.Now());
        return r == null ? null : new SessionUser(r.L("id"), r.S("username"), r.S("role"));
    }

    public void EndSession(string token) => db.Run("DELETE FROM sessions WHERE token=?", token);

    public async Task<(bool success, string? error, bool created, long? registered, long? lastLogin)> MakeAdmin(string username, string? password)
    {
        Row? Find() => db.One("SELECT id, register_date, last_login FROM users WHERE username=?", username);
        var user = Find();
        if (user == null && password == null) return (false, "No such user. Give a password to create the account.", false, null, null);
        if (password != null && password.Length < MinPassword) return (false, $"Password must be at least {MinPassword} characters", false, null, null);
        bool created = false;
        if (user == null)
        {
            if (username != username.Trim() || username.Length < 3 || username.Length > 32) return (false, "The username needs 3-32 characters", false, null, null);
            db.Run("INSERT INTO users (username,password_hash,steam_id,register_date) VALUES (?,'',?,?)", username, NewSteamId(), Util.Now());
            user = Find();
            created = true;
        }
        var hash = password == null ? null : await Hash(password);
        var id = user!["id"];
        db.Tx(() =>
        {
            db.Run("UPDATE users SET role='admin', status='active', is_banned=0 WHERE id=?", id);
            if (hash != null)
            {
                db.Run("UPDATE users SET password_hash=? WHERE id=?", hash, id);
                db.Run("DELETE FROM sessions WHERE user_id=?", id);
            }
        });
        return (true, null, created, user.LN("register_date"), user.LN("last_login"));
    }

    public void PurgeExpiredSessions() => db.Run("DELETE FROM sessions WHERE expires_at<?", Util.Now());

    public void Ban(object id) => db.Tx(() =>
    {
        db.Run("UPDATE users SET is_banned=1 WHERE id=?", id);
        db.Run("DELETE FROM sessions WHERE user_id=?", id);
    });
    public void Approve(object id) => db.Run("UPDATE users SET status='active' WHERE id=?", id);
    public void Reject(object id)
    {
        onRemove(Convert.ToInt64(id));
        db.Run("DELETE FROM users WHERE id=?", id);
    }
    public void Unban(object id) => db.Run("UPDATE users SET is_banned=0 WHERE id=?", id);
}

// ───────────────────────────── saves ─────────────────────────────

public sealed class UserSaves
{
    const long MB = 1024 * 1024;
    readonly Db db;
    readonly string dir;
    public readonly long MaxUpload, Quota, TotalQuota, MaxUploadMb, MaxAccountMb;
    readonly HashSet<long> uploading = [];

    public UserSaves(Db db, string dataDir, long maxUploadMb, long maxAccountMb, long maxTotalMb)
    {
        this.db = db;
        dir = Path.Combine(dataDir, "saves");
        MaxUploadMb = maxUploadMb; MaxAccountMb = maxAccountMb;
        MaxUpload = maxUploadMb * MB; Quota = maxAccountMb * MB; TotalQuota = maxTotalMb * MB;
        Directory.CreateDirectory(dir);
        Sweep();
    }

    public string Dir => dir;
    public List<Row> Rows(long userId, string appid) =>
        db.All("SELECT * FROM user_saves WHERE user_id=? AND appid=? COLLATE NOCASE ORDER BY id DESC", userId, appid);

    void Drop(IEnumerable<Row> list)
    {
        foreach (var r in list)
        {
            db.Run("DELETE FROM user_saves WHERE id=?", r["id"]);
            try { File.Delete(Path.Combine(dir, Path.GetFileName(r.S("file")))); }
            catch (Exception e) { Log.Warn($"Could not delete an old save file ({e.GetType().Name})"); }
        }
    }

    public void RemoveUser(long userId) => Drop(db.All("SELECT * FROM user_saves WHERE user_id=?", userId));

    void Sweep()
    {
        Drop(db.All("SELECT * FROM user_saves WHERE user_id NOT IN (SELECT id FROM users)"));
        var known = db.All("SELECT file FROM user_saves").Select(r => r.S("file")).ToHashSet();
        foreach (var path in Directory.GetFiles(dir))
        {
            var name = Path.GetFileName(path);
            if ((name.EndsWith(".sav") || name.EndsWith(".part")) && !known.Contains(name)) try { File.Delete(path); } catch { }
        }
    }

    public static Dictionary<string, object?>? View(Row? r) =>
        r == null ? null : new() { ["id"] = r["id"], ["size"] = r["size"], ["created_at"] = r["created_at"] };

    string? Full(long userId, string appid, long size)
    {
        var replaced = Rows(userId, appid).Skip(1).Sum(r => r.L("size"));
        var used = db.Count(@"SELECT COALESCE(SUM(size), 0) AS n FROM user_saves WHERE user_id=?
            AND appid COLLATE NOCASE IN (SELECT appid FROM depots)", userId);
        if (used - replaced + size > Quota) return $"Your save storage on the server is full ({MaxAccountMb} MB)";
        var all = db.Count("SELECT COALESCE(SUM(size), 0) AS n FROM user_saves");
        return all - replaced + size > TotalQuota ? "The save storage of the server is full" : null;
    }

    // Returns (status, body).
    public async Task<(int, object)> Receive(HttpRequest req, long userId, string appid)
    {
        (int, object) Err(int s, string e) => (s, new Dictionary<string, object?> { ["success"] = false, ["error"] = e });
        long declared = req.ContentLength ?? 0;
        if (declared > MaxUpload) return Err(413, $"Save is larger than the server accepts ({MaxUploadMb} MB)");
        string? noRoom;
        noRoom = Full(userId, appid, declared);
        if (noRoom != null) return Err(413, noRoom);
        lock (uploading) { if (!uploading.Add(userId)) return Err(429, "Another save of yours is still uploading"); }
        var part = Path.Combine(dir, Util.RandHex(16) + ".part");
        long size = 0;
        try
        {
            bool over = false;
            await using (var fs = new FileStream(part, FileMode.CreateNew, FileAccess.Write))
            {
                var buf = new byte[81920];
                int n;
                while ((n = await req.Body.ReadAsync(buf)) > 0)
                {
                    size += n;
                    if (size > MaxUpload) { over = true; continue; }
                    await fs.WriteAsync(buf.AsMemory(0, n));
                }
            }
            if (over) return Err(413, $"Save is larger than the server accepts ({MaxUploadMb} MB)");
            if (size == 0) return Err(400, "Empty save");
            lock (db.Gate)
            {
                var error = Full(userId, appid, size);
                if (error != null) return Err(413, error);
                var replaced = Rows(userId, appid).Skip(1).ToList();
                var file = Util.RandHex(16) + ".sav";
                File.Move(part, Path.Combine(dir, file));
                db.Run("INSERT INTO user_saves (user_id,appid,file,size,created_at) VALUES (?,?,?,?,?)", userId, appid, file, size, Util.Now());
                Drop(replaced);
            }
            return (200, new Dictionary<string, object?> { ["success"] = true, ["save"] = View(Rows(userId, appid).FirstOrDefault()) });
        }
        finally
        {
            try { File.Delete(part); } catch { }
            lock (uploading) uploading.Remove(userId);
        }
    }
}
