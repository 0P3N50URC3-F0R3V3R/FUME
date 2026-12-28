using System.Security.Cryptography;
using System.Text;
using System.Text.Unicode;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

// Files FUME writes into an install: the admin's saved settings files, the player's identity for the emulators.
public static class Overrides
{
    internal const int MaxFiles = 30, MaxPath = 260, MaxBytes = 262144;
    static readonly Regex Extensions = new(@"\.(ini|json|txt|cfg|bat|cmd)$", RegexOptions.IgnoreCase);
    static readonly HashSet<string> MergedIni = ["configs.main.ini", "configs.user.ini", "configs.overlay.ini"];
    const string Broadcasts = "custom_broadcasts.txt";

    // ASCII only: merged text is latin1-decoded UTF-8, where Trim()/ToLower() would hit continuation bytes.
    static readonly char[] Ws = [' ', '\t', '\r', '\n', '\f', '\v'];
    static string Trim(string s) => s.Trim(Ws);
    static string Lower(string s) => string.Create(s.Length, s, (span, src) => { for (int i = 0; i < src.Length; i++) span[i] = src[i] is >= 'A' and <= 'Z' ? (char)(src[i] + 32) : src[i]; });

    static (string bom, string body) SplitBom(string s)
    {
        if (s.StartsWith('﻿')) return ("﻿", s[1..]);
        if (s.StartsWith("ï»¿")) return (s[..3], s[3..]);
        return ("", s);
    }

    static string? SectionName(string line)
    {
        var m = Regex.Match(Trim(line), @"^\[(.*?)\][ \t]*(?:[;#].*)?$");
        return m.Success ? Lower(Trim(m.Groups[1].Value)) : null;
    }

    static string? KeyName(string line)
    {
        var s = Trim(line);
        var eq = s.IndexOf('=');
        if (eq < 1 || s[0] == ';' || s[0] == '#') return null;
        return Lower(Trim(s[..eq]));
    }

    internal sealed class Section(string? header) { public string? Header = header; public List<(string key, string line)> Keys = []; }

    internal static Dictionary<string, Section> ParseIni(string text)
    {
        var sections = new Dictionary<string, Section>();
        var current = ""; string? header = null;
        foreach (var line in Regex.Split(SplitBom(text).body, "\r?\n"))
        {
            var name = SectionName(line);
            if (name != null) { current = name; header = Trim(line); continue; }
            var key = KeyName(line);
            if (key == null) continue;
            if (!sections.TryGetValue(current, out var sec)) sections[current] = sec = new Section(header);
            var i = sec.Keys.FindIndex(k => k.key == key);
            if (i >= 0) sec.Keys[i] = (key, line); else sec.Keys.Add((key, line));
        }
        return sections;
    }

    public static string MergeIni(string baseText, string over)
    {
        var wanted = ParseIni(over);
        var (bom, body) = SplitBom(baseText);
        var eol = body.Contains("\r\n") ? "\r\n" : "\n";
        var lines = new List<string>();
        for (int p = 0; p < body.Length;)
        {
            var n = body.IndexOf('\n', p);
            if (n < 0) { lines.Add(body[p..]); break; }
            lines.Add(body[p..(n + 1)]); p = n + 1;
        }
        var found = new HashSet<string>();
        var insertAt = new Dictionary<string, int> { [""] = 0 };
        var current = "";
        for (int i = 0; i < lines.Count; i++)
        {
            var line = lines[i];
            var text = Regex.Replace(line, "\r?\n$", "");
            var name = SectionName(text);
            if (name != null) { current = name; insertAt[current] = i + 1; continue; }
            var key = KeyName(text);
            if (key == null) continue;
            insertAt[current] = i + 1;
            if (!wanted.TryGetValue(current, out var section)) continue;
            var hit = section.Keys.FindIndex(k => k.key == key);
            if (hit < 0) continue;
            lines[i] = section.Keys[hit].line + line[text.Length..];
            found.Add(current + "\n" + key);
        }
        var inserts = new Dictionary<int, List<string>>(); var appended = new List<string>();
        foreach (var (name, section) in wanted)
        {
            var missing = section.Keys.Where(k => !found.Contains(name + "\n" + k.key)).Select(k => k.line + eol).ToList();
            if (missing.Count == 0) continue;
            if (insertAt.TryGetValue(name, out var at)) inserts[at] = missing;
            else { appended.Add(section.Header + eol); appended.AddRange(missing); }
        }
        var outp = new StringBuilder();
        void Add(List<string> chunks)
        {
            if (outp.Length > 0 && outp[^1] != '\n') outp.Append(eol);
            foreach (var c in chunks) outp.Append(c);
        }
        for (int i = 0; i <= lines.Count; i++)
        {
            if (inserts.TryGetValue(i, out var ins)) Add(ins);
            if (i < lines.Count) outp.Append(lines[i]);
        }
        if (appended.Count > 0) Add(appended);
        return bom + outp;
    }

    public static string UnionLines(string a, string b)
    {
        var lines = new[] { a, b }.SelectMany(s => SplitBom(s).body.Split('\n').Select(Trim));
        return string.Join("\n", lines.Where(s => s != "" && s[0] != '#').Distinct());
    }

    static string? Invalid(JsonNode? entry)
    {
        if (entry is not JsonObject o) return "entry is not an object";
        var rel = o["path"] is JsonValue pv && pv.TryGetValue<string>(out var ps) ? ps : null;
        var reason = Fs.UnsafeRelative(rel);
        if (reason != null) return reason;
        if (rel!.Length > MaxPath) return "path is too long";
        if (!Extensions.IsMatch(rel)) return "file type is not allowed";
        if (!(o["content"] is JsonValue cv && cv.TryGetValue<string>(out var content)) || content.Contains('\0')) return "content is not text";
        if (Encoding.UTF8.GetByteCount(content) > MaxBytes) return "content is too large";
        return null;
    }

    // What a file on disk is written in (games ship ANSI and UTF-16 ones too); null for a binary file.
    public static Encoding? EncodingOf(byte[] bytes)
    {
        if (bytes is [0xFF, 0xFE, ..]) return Encoding.Unicode;
        if (bytes.Contains((byte)0)) return null;
        return Utf8.IsValid(bytes) ? Encoding.UTF8 : Encoding.Latin1;
    }

    static string Utf8Bytes(string s) => Encoding.Latin1.GetString(Encoding.UTF8.GetBytes(s));

    // An ANSI file was read as latin1, so its bytes go back unchanged. Anything latin1
    // cannot hold, and every placeholder value, goes in as UTF-8.
    static byte[] Encode(string content, Encoding encoding, Dictionary<string, string>? vars)
    {
        string Expand(string text, Dictionary<string, string>? values) => values == null ? text : Placeholders.Expand(text, values);
        if (encoding == Encoding.Latin1)
            return Encoding.Latin1.GetBytes(Expand(Regex.Replace(content, @"[^\x00-\xff]+", m => Utf8Bytes(m.Value)), vars?.ToDictionary(k => k.Key, k => Utf8Bytes(k.Value))));
        if (encoding == Encoding.Unicode) return Encoding.Unicode.GetBytes('\uFEFF' + Expand(content, vars).TrimStart('\uFEFF'));
        return Encoding.UTF8.GetBytes(Expand(content, vars));
    }

    static byte[] ContentFor(string root, string rel, string content, string? generatedDir, Dictionary<string, string>? vars)
    {
        var (target, stat) = Fs.ResolveContained(root, rel);
        if (generatedDir != null && stat is FileInfo)
        {
            var real = Fs.Canonical(target);
            var name = Path.GetFileName(real).ToLowerInvariant();
            Func<string, string, string>? merge = MergedIni.Contains(name) ? MergeIni : name == Broadcasts ? UnionLines : null;
            // The emulator's own files are UTF-8.
            if (merge != null && Path.GetDirectoryName(real) == Fs.Canonical(generatedDir))
                return Encoding.Latin1.GetBytes(merge(File.ReadAllText(target, Encoding.Latin1), Encoding.Latin1.GetString(Encode(content, Encoding.UTF8, vars))));
        }
        var encoding = stat is FileInfo file && file.Length <= MaxBytes ? EncodingOf(File.ReadAllBytes(target)) : null;
        return Encode(content, encoding ?? Encoding.UTF8, vars);
    }

    public static (List<string> written, List<(string path, string reason)> skipped) Apply(string root, JsonNode? overrides, string? generatedDir = null, Dictionary<string, string>? vars = null)
    {
        var written = new List<string>(); var skipped = new List<(string, string)>();
        if (overrides == null) return (written, skipped);
        if (overrides is not JsonArray arr) { skipped.Add(("", "overrides is not a list")); return (written, skipped); }
        var seen = new HashSet<string>();
        for (int i = 0; i < arr.Count; i++)
        {
            var entry = arr[i];
            var rel = entry is JsonObject eo && eo["path"] is JsonValue pv && pv.TryGetValue<string>(out var ps) ? ps : "";
            try
            {
                var reason = i >= MaxFiles ? "too many files" : Invalid(entry);
                var id = rel.Replace('\\', '/').ToLowerInvariant();
                if (reason == null && seen.Contains(id)) reason = "duplicate path";
                if (reason != null) { skipped.Add((rel, reason)); continue; }
                seen.Add(id);
                var content = (string)((JsonObject)entry!)["content"]!.GetValue<string>();
                Fs.WriteContained(root, rel, ContentFor(root, rel, content, generatedDir, vars));
                written.Add(rel);
            }
            catch (Exception e) { skipped.Add((rel, e.Message)); }
        }
        return (written, skipped);
    }
}

public static class Placeholders
{
    static string UbiId(string steamId)
    {
        var h = Convert.ToHexStringLower(SHA1.HashData(Encoding.UTF8.GetBytes("fume-ubi:" + steamId)));
        return $"{h[..8]}-{h[8..12]}-4{h[13..16]}-a{h[17..20]}-{h[20..32]}";
    }

    public static Dictionary<string, string> Values(string playerName, string steamId, Row? epic) => new()
    {
        ["PlayerName"] = playerName, ["PlayerSteamID"] = steamId, ["UBIID"] = steamId != "" ? UbiId(steamId) : "",
        ["EpicUID"] = epic?.SN("epic_id") ?? "", ["EpicPID"] = epic?.SN("epic_product_id") ?? "",
    };

    public static string Expand(string text, Dictionary<string, string> values) =>
        Regex.Replace(text, @"\{(PlayerName|PlayerSteamID|UBIID|EpicUID|EpicPID)\}", m => values.GetValueOrDefault(m.Groups[1].Value, ""));
}

public static class Identity
{
    static readonly Regex Hex32 = new("^[0-9a-fA-F]{32}$"), SteamIdRe = new(@"^[1-9]\d{0,19}$");
    const string NemirJson = "nepice_settings/NemirtingasEpicEmu.json";

    static string NewId() => Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(16));
    static bool IsId(string? v) => v != null && Hex32.IsMatch(v);
    static string OneLine(string v) => Regex.Replace(v, "[\r\n]+", " ");

    public static string DisplayName(Row u) => (u.SN("persona_name") ?? "").Trim() is { Length: > 0 } p ? p : (u.SN("username") is { Length: > 0 } n ? n : "Player");

    public static (string gbe, string epic) PlayerNames(Row u)
    {
        string Own(string k) => (u.SN(k) ?? "").Trim();
        return (Own("gbe_name") is { Length: > 0 } g ? g : DisplayName(u), Own("epic_name") is { Length: > 0 } e ? e : DisplayName(u));
    }

    static Row? IdRow(Db db, string appid) => db.One("SELECT epic_id, epic_product_id FROM game_identity WHERE appid = ?", appid);

    static void Store(Db db, string appid, string id, string pid) =>
        db.Run("INSERT INTO game_identity (appid, epic_id, epic_product_id) VALUES (?, ?, ?) ON CONFLICT(appid) DO UPDATE SET epic_id = excluded.epic_id, epic_product_id = excluded.epic_product_id", appid, id, pid);

    static (string text, string bom, JsonNode? doc) ReadNemir(string file)
    {
        var text = File.ReadAllText(file, new UTF8Encoding(false));
        var bom = text.StartsWith('﻿') ? "﻿" : "";
        return (text, bom, JsonNode.Parse(text[bom.Length..]));
    }

    static JsonObject NemirUser(string file)
    {
        try { return ((ReadNemir(file).doc as JsonObject)?["EOSEmu"] as JsonObject)?["User"] as JsonObject ?? []; } catch { return []; }
    }

    // The player's own IDs from the profile win over the per-game pair.
    public static Row OwnIds(Row user, Row pair)
    {
        var row = new Row();
        row["epic_id"] = IsId(user.SN("emu_epic_id")) ? user.S("emu_epic_id") : pair.S("epic_id");
        row["epic_product_id"] = IsId(user.SN("emu_epic_uid")) ? user.S("emu_epic_uid") : pair.S("epic_product_id");
        return row;
    }

    public static Row EnsureGameIdentity(Db db, string appid, string? adoptFrom = null)
    {
        var row = IdRow(db, appid);
        if (row != null) return row;
        var user = adoptFrom != null ? NemirUser(adoptFrom) : [];
        string Pick(string k) { var v = user[k] is JsonValue jv && jv.TryGetValue<string>(out var s) ? s : null; return IsId(v) ? v! : NewId(); }
        db.Run("INSERT OR IGNORE INTO game_identity (appid, epic_id, epic_product_id) VALUES (?, ?, ?)", appid, Pick("EpicId"), Pick("ProductUserId"));
        return IdRow(db, appid)!;
    }

    public static Row ResetGameIdentity(Db db, string appid) { var a = NewId(); var b = NewId(); Store(db, appid, a, b); return new Row { ["epic_id"] = a, ["epic_product_id"] = b }; }

    public static bool SetGameIdentity(Db db, string appid, string id, string pid)
    {
        if (!IsId(id) || !IsId(pid)) return false;
        Store(db, appid, id, pid);
        return true;
    }

    public static void ApplyGbeIdentity(string targetDir, string name, string steamId, bool legacy)
    {
        var accountName = OneLine(name);
        var validId = SteamIdRe.IsMatch(steamId);
        const string iniRel = "steam_settings/configs.user.ini";
        var (ini, _) = Fs.ResolveContained(targetDir, iniRel);
        var baseText = ""; try { baseText = File.ReadAllText(ini, Encoding.Latin1); } catch { }
        var wanted = $"[user::general]\naccount_name={accountName}\n" + (validId ? $"account_steamid={steamId}\n" : "");
        Fs.WriteContained(targetDir, iniRel, Encoding.Latin1.GetBytes(Overrides.MergeIni(baseText, Encoding.Latin1.GetString(Encoding.UTF8.GetBytes(wanted)))));
        Fs.WriteContained(targetDir, "steam_settings/account_name.txt", Encoding.UTF8.GetBytes(accountName));
        if (validId) Fs.WriteContained(targetDir, "steam_settings/user_steam_id.txt", Encoding.UTF8.GetBytes(steamId));
        if (!legacy) return;
        Fs.WriteContained(targetDir, "steam_settings/force_account_name.txt", Encoding.UTF8.GetBytes(accountName));
        if (validId) Fs.WriteContained(targetDir, "steam_settings/force_steamid.txt", Encoding.UTF8.GetBytes(steamId));
        var (_, stat) = Fs.ResolveContained(targetDir, "steam_settings/settings");
        if (stat is not DirectoryInfo) return;
        Fs.WriteContained(targetDir, "steam_settings/settings/account_name.txt", Encoding.UTF8.GetBytes(accountName));
        if (validId) Fs.WriteContained(targetDir, "steam_settings/settings/user_steam_id.txt", Encoding.UTF8.GetBytes(steamId));
    }

    public static string? NemirFile(string installRoot, string? rel)
    {
        if (rel == null) return null;
        var dir = Regex.Replace(rel, @"^[\\/]+|[\\/]+$", "");
        if (dir == "") return null;
        try
        {
            var (target, stat) = Fs.ResolveContained(installRoot, dir == "." ? NemirJson : $"{dir}/{NemirJson}");
            return stat is FileInfo ? target : null;
        }
        catch { return null; }
    }

    public static bool ApplyNemirIdentity(string file, string userName, string epicId, string productId)
    {
        string text, bom; JsonNode? docN;
        try { (text, bom, docN) = ReadNemir(file); } catch { return false; }
        if (docN is not JsonObject doc) return false;
        if (doc["EOSEmu"] == null) doc["EOSEmu"] = new JsonObject();
        if (doc["EOSEmu"] is not JsonObject emu) return false;
        if (emu["User"] == null) emu["User"] = new JsonObject();
        if (emu["User"] is not JsonObject user) return false;
        user["UserName"] = userName; user["EpicId"] = epicId; user["ProductUserId"] = productId;
        var indent = Regex.Match(text, "\n([ \t]+)\"") is { Success: true } im ? im.Groups[1].Value : "  ";
        var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms, new JsonWriterOptions { Indented = true, IndentCharacter = indent.StartsWith('\t') ? '\t' : ' ', IndentSize = indent.StartsWith('\t') ? 1 : Math.Max(1, indent.Length), Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }))
            doc.WriteTo(w);
        var outp = Encoding.UTF8.GetString(ms.ToArray()).Replace("\r\n", "\n") + (text.EndsWith('\n') ? "\n" : "");
        if (text.Contains("\r\n")) outp = outp.Replace("\n", "\r\n");
        Fs.WriteContained(Path.GetDirectoryName(file)!, Path.GetFileName(file), Encoding.UTF8.GetBytes(bom + outp));
        return true;
    }

    // ── SmartSteamEmu ──

    public static string? FindSseIni(string installRoot)
    {
        string? Walk(string dir, int depth)
        {
            List<FileSystemInfo> names;
            try { names = new DirectoryInfo(dir).EnumerateFileSystemInfos().ToList(); } catch { return null; }
            var hit = names.OfType<FileInfo>().FirstOrDefault(e => e.Name.Equals("SmartSteamEmu.ini", StringComparison.OrdinalIgnoreCase));
            if (hit != null && names.OfType<FileInfo>().Any(e => Regex.IsMatch(e.Name, @"^smartsteamloader.*\.exe$", RegexOptions.IgnoreCase))) return hit.FullName;
            if (depth >= 2) return null;
            foreach (var d in names.OfType<DirectoryInfo>()) { if (Fs.IsLink(d)) continue; var f = Walk(d.FullName, depth + 1); if (f != null) return f; }
            return null;
        }
        return Walk(installRoot, 0);
    }

    public static bool ApplySseIdentity(string file, string name, string steamId, string appid)
    {
        var raw = File.ReadAllText(file, Encoding.Latin1);
        var current = Regex.Match(raw, @"^\s*AppId\s*=\s*(\S*)", RegexOptions.IgnoreCase | RegexOptions.Multiline) is { Success: true } cm ? cm.Groups[1].Value : "";
        var id = Regex.Match(appid, @"(\d+)$") is { Success: true } im ? im.Groups[1].Value : null;
        var lines = new List<string> { "[SmartSteamEmu]", $"PersonaName={Regex.Replace(name, "[\r\n]+", " ").Trim()}" };
        if (SteamIdRe.IsMatch(steamId)) { lines.Add("SteamIdGeneration=Manual"); lines.Add($"ManualSteamId={steamId}"); }
        if ((current == "" || current == "0") && id != null) lines.Add($"AppId={id}");
        var outp = Overrides.MergeIni(raw, string.Join("\r\n", lines) + "\r\n");
        if (outp == raw) return false;
        var attrs = File.GetAttributes(file);
        if ((attrs & FileAttributes.ReadOnly) != 0) File.SetAttributes(file, attrs & ~FileAttributes.ReadOnly);
        File.WriteAllText(file, outp, Encoding.Latin1);
        if ((attrs & FileAttributes.ReadOnly) != 0) File.SetAttributes(file, attrs);
        return true;
    }
}
