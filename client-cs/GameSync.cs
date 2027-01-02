using System.Text.Json.Nodes;

namespace Fume;

// games.manifest_json cache, game art/metadata cache and the library Refresh.
public static class GameSync
{
    const int ManifestConcurrency = 4, ManifestTimeoutMs = 5000;
    static readonly string[] ImageTypes = ["cover", "icon", "background", "logo", "banner", "depth", .. GameUtil.Screenshots];
    static readonly string[] Settings = ["launch_commands", "save_paths", "file_overrides", "gbe_settings_path", "gbe_listen_port", "gbe_offline", "nemir_settings_path"];

    static string Str(JsonNode? n) => GameUtil.Str(n);

    public static async Task<JsonObject?> RemoteGet(Services s, string path, int timeoutMs)
    {
        if (s.Remote == null) return null;
        try { return await s.Remote.Get(path, timeoutMs); } catch { return null; }
    }

    // Stores the manifest and decides update_available. Returns true when flagged.
    public static bool ApplyManifest(Db db, string appid, JsonObject m)
    {
        var row = db.One("SELECT version, build_id FROM games WHERE appid = ?", appid);
        if (row == null || Str(m["appid"]) != appid) return false;
        string? mv = m["version"] != null ? Str(m["version"]) : null;
        var local = row.SN("version") ?? "";
        bool adopt = row["version"] == null && !string.IsNullOrEmpty(mv);
        var buildId = row.SN("build_id");
        var mbuild = m["build"] is JsonValue bv && bv.TryGetValue<string>(out var bs) ? bs : null;
        bool newBuild = !string.IsNullOrEmpty(buildId) && mbuild != null && mbuild != buildId;
        bool differs = (!adopt && mv != null && mv != local) || newBuild;
        bool keep = differs && mbuild != null && mbuild != buildId;
        var json = m.ToJsonString();
        db.Run("UPDATE games SET manifest_json = CASE WHEN ? THEN COALESCE(manifest_json, ?) ELSE ? END, update_available = ? WHERE appid = ?",
            keep ? 1 : 0, json, json, differs ? 1 : 0, appid);
        if (adopt) db.Run("UPDATE games SET version = ? WHERE appid = ?", mv, appid);
        return differs;
    }

    static bool ManifestOk(JsonObject? m, string appid) => m != null && GameUtil.Truthy(m["success"]) && Str(m["appid"]) == appid;

    public static async Task<List<string>> RefreshManifests(Services s, string? only = null, bool onlyMissing = false, HashSet<string>? retry = null)
    {
        var db = s.Db;
        var all = db.All("SELECT appid, manifest_json FROM games ORDER BY id");
        var wanted = only == null ? all : all.Where(g => g.S("appid") == only).ToList();
        var rows = onlyMissing ? wanted.Where(g => g.SN("manifest_json") == null || (retry?.Contains(g.S("appid")) ?? false)).ToList() : wanted;
        var flagged = new HashSet<string>();
        object gate = new();

        if (onlyMissing)
            foreach (var g in rows)
            {
                var d = db.One("SELECT manifest_json FROM downloads WHERE appid = ? AND manifest_json IS NOT NULL ORDER BY id DESC LIMIT 1", g.S("appid"));
                JsonObject? m = null;
                try { m = d?.SN("manifest_json") is { } j ? JsonNode.Parse(j) as JsonObject : null; } catch { }
                if (g.SN("manifest_json") == null && ManifestOk(m, g.S("appid")) && ApplyManifest(db, g.S("appid"), m!)) flagged.Add(g.S("appid"));
            }

        int next = -1;
        async Task Worker()
        {
            while (true)
            {
                var i = Interlocked.Increment(ref next);
                if (i >= rows.Count) return;
                var appid = rows[i].S("appid");
                var m = await RemoteGet(s, "/api.php?action=manifest&appid=" + Uri.EscapeDataString(appid), ManifestTimeoutMs);
                if (!ManifestOk(m, appid)) continue;
                var f = ApplyManifest(db, appid, m!);
                lock (gate) { if (f) flagged.Add(appid); else flagged.Remove(appid); }
            }
        }
        await Task.WhenAll(Enumerable.Range(0, Math.Min(ManifestConcurrency, rows.Count)).Select(_ => Worker()));
        return rows.Select(g => g.S("appid")).Where(flagged.Contains).ToList();
    }

    // Runs once now and on every offline -> online transition; overlapping runs are coalesced.
    public sealed class Backfill : IDisposable
    {
        readonly Services s; readonly IDisposable? off;
        readonly HashSet<string> retry = [];
        int running, again; volatile bool stopped;
        public Backfill(Services s) { this.s = s; off = s.Remote?.OnOnline(() => _ = Run()); _ = Run(); }
        public async Task Run()
        {
            if (stopped) return;
            if (Interlocked.Exchange(ref running, 1) == 1) { Interlocked.Exchange(ref again, 1); return; }
            try { await RefreshManifests(s, onlyMissing: true, retry: retry); }
            catch (Exception e) { Log.Warn("manifest backfill failed: " + e.Message); }
            finally
            {
                Interlocked.Exchange(ref running, 0);
                if (Interlocked.Exchange(ref again, 0) == 1) _ = Run();
            }
        }
        public void Dispose() { stopped = true; off?.Dispose(); }
    }

    // ── art + metadata ──

    static string ImageExt(string url)
    {
        string p; try { p = new Uri(url).AbsolutePath; } catch { p = url; }
        var ext = Path.GetExtension(p).TrimStart('.').ToLowerInvariant();
        var safe = GameUtil.SafeFilename(ext);
        return safe == "" ? "jpg" : safe;
    }

    static void DropImages(string dir, string type, string keep = "")
    {
        foreach (var f in Directory.GetFiles(dir))
        {
            var n = Path.GetFileName(f);
            if (n.StartsWith(type + ".") && n != keep) try { File.Delete(f); } catch { }
        }
    }

    public static async Task<(bool cached, List<string> errors)> CacheGame(Services s, string appid)
    {
        var db = s.Db; var errors = new List<string>();
        var baseUrl = s.Remote?.Url ?? "";
        try
        {
            var body = await RemoteGet(s, "/api.php?action=depot_info&appid=" + Uri.EscapeDataString(appid), 8000);
            if (body == null) { errors.Add($"{appid}: depot_info HTTP 0"); return (false, errors); }
            var depot = (body["depot"] as JsonObject) ?? body;
            if (depot.Count == 0) { errors.Add($"{appid}: bad depot_info"); return (false, errors); }

            JsonObject settings = [];
            var sb = await RemoteGet(s, "/api.php?action=depot_settings&appid=" + Uri.EscapeDataString(appid), 5000);
            if (sb != null && GameUtil.Truthy(sb["success"])) settings = sb;

            var imgDir = Path.Combine(Paths.DataDir, "games", GameUtil.SafeFilename(appid), "images");
            Directory.CreateDirectory(imgDir);
            var images = depot["images"] as JsonObject;
            var paths = new Dictionary<string, string>(); var failed = new List<string>();
            foreach (var type in ImageTypes)
            {
                var node = images?[type] ?? images?[type + "_url"];
                var url = node == null ? null : Str(node);
                if (string.IsNullOrEmpty(url))
                {
                    if (GameUtil.Screenshots.Contains(type) && images != null) DropImages(imgDir, type);
                    continue;
                }
                if (url.StartsWith('/')) url = baseUrl + url;
                var buf = s.Remote == null ? null : await s.Remote.GetBuffer(url, 10_000);
                if (buf is { Length: > 0 })
                {
                    var local = Path.Combine(imgDir, $"{type}.{ImageExt(url)}");
                    File.WriteAllBytes(local, buf);
                    DropImages(imgDir, type, Path.GetFileName(local));
                    paths[type] = local;
                }
                else failed.Add(type);
            }
            var gbe = Str(settings["gbe_settings_path"]);
            object? year = depot["release_year"] is JsonValue yv ? (yv.TryGetValue<long>(out var yl) ? yl : yv.TryGetValue<string>(out var ys) ? ys : null) : null;
            object? P(string k) => paths.TryGetValue(k, out var v) ? v : null;
            db.Run(@"UPDATE games SET cover_path = COALESCE(?, cover_path), background_path = COALESCE(?, background_path), icon_path = COALESCE(?, icon_path),
                     logo_path = COALESCE(?, logo_path), banner_path = COALESCE(?, banner_path), description = ?, genre = ?, dev = ?, release_year = ?, kind = ?,
                     gbe_settings_path = CASE WHEN ? != '' THEN ? ELSE gbe_settings_path END,
                     metadata_cached = CASE WHEN ? = 1 THEN 1 ELSE metadata_cached END WHERE appid = ?",
                P("cover"), P("background"), P("icon"), P("logo"), P("banner"), Str(depot["description"]), Str(depot["genre"]), Str(depot["dev"]), year, Str(depot["kind"]) == "tool" ? "tool" : "game",
                gbe, gbe, failed.Count == 0 ? 1 : 0, appid);
            Log.Info($"[cache_metadata] cached {appid} cover={(paths.ContainsKey("cover") ? "yes" : "no")}");
            if (failed.Count == 0) return (true, errors);
            errors.Add($"{appid}: image download failed: {string.Join(",", failed)}");
            Log.Warn($"[cache_metadata] {appid}: image download failed: {string.Join(",", failed)}");
            return (false, errors);
        }
        catch (Exception e)
        {
            errors.Add($"{appid}: {e.Message}");
            Log.Error($"[cache_metadata] {appid}: {e.Message}");
            return (false, errors);
        }
    }

    // ── library refresh ──

    static readonly string[] Pending = ["queued", "downloading", "verifying", "extracting", "paused"];

    static bool Runnable(string root, JsonNode? commands) =>
        commands is JsonArray a && a.All(c => c is JsonObject o && File.Exists(Path.Combine(root, Str(o["exe_path"]), Str(o["exe_name"]))));

    static JsonObject StoreManifest(Db db, string appid, JsonObject fresh)
    {
        ApplyManifest(db, appid, fresh);
        var row = db.One("SELECT build_id, manifest_json, update_available, install_path FROM games WHERE appid = ?", appid)!;
        var cached = (JsonObject)JsonNode.Parse(row.S("manifest_json"))!;
        var buildId = row.SN("build_id");
        if (!string.IsNullOrEmpty(buildId) && Str(fresh["build"]) == buildId)
        {
            if (fresh["version"] != null) db.Run("UPDATE games SET version = ?, update_available = 0 WHERE appid = ?", Str(fresh["version"]), appid);
            cached = (JsonObject)fresh.DeepClone();
        }
        else if (row.L("update_available") != 0)
        {
            foreach (var k in Settings)
                if (fresh[k] != null && (k != "launch_commands" || Runnable(row.SN("install_path") ?? "", fresh[k]))) cached[k] = fresh[k]!.DeepClone();
        }
        var name = Str(fresh["name"]);
        db.Run("UPDATE games SET manifest_json = ?, name = CASE WHEN ? != '' THEN ? ELSE name END WHERE appid = ?", cached.ToJsonString(), name, name, appid);
        return cached;
    }

    static async Task<bool> RefreshGame(Services s, string appid)
    {
        var fresh = await RemoteGet(s, "/api.php?action=manifest&appid=" + Uri.EscapeDataString(appid), 8000);
        if (fresh == null || !GameUtil.Truthy(fresh["success"]) || Str(fresh["appid"]) != appid) return false;
        StoreManifest(s.Db, appid, fresh);
        await CacheGame(s, appid);
        return true;
    }

    // null when the server cannot be reached. A game on a missing drive is left as it is and not counted.
    public static async Task<Dictionary<string, object?>?> RefreshLibrary(Services s)
    {
        var body = await RemoteGet(s, "/api.php?action=depot_list", 10_000);
        if (body?["games"] is not JsonArray games) return null;
        var served = games.OfType<JsonObject>().Where(g => GameUtil.IsAppId(Str(g["appid"]))).Select(g => Str(g["appid"])).ToHashSet();
        var unavailable = ((body["unavailable"] as JsonArray) ?? []).Select(Str).ToHashSet();
        int refreshed = 0, missing = 0, failed = 0;
        foreach (var row in s.Db.All("SELECT appid FROM games ORDER BY id"))
        {
            var id = row.S("appid");
            if (unavailable.Contains(id)) continue;
            if (!served.Contains(id)) { missing++; continue; }
            var inPending = s.Db.All("SELECT status FROM downloads WHERE appid = ?", id).Any(r => Pending.Contains(r.S("status")));
            if (inPending) continue;
            try { if (await RefreshGame(s, id)) refreshed++; else failed++; }
            catch (Exception e) { Log.Warn($"refresh {id}: {e.Message}"); failed++; }
        }
        return new() { ["refreshed"] = refreshed, ["missing"] = missing, ["failed"] = failed };
    }
}
