using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

// Game pictures and details from the Steam store and SteamGridDB, for the admin adding a game.
public static class Artwork
{
    const string Store = "https://store.steampowered.com/api";
    const string Cdn = "https://cdn.cloudflare.steamstatic.com/steam/apps";
    const string Sgdb = "https://www.steamgriddb.com/api/v2";
    static readonly Regex Hosts = new(@"^([a-z0-9-]+\.)*(steamstatic\.com|steampowered\.com|steamgriddb\.com)$", RegexOptions.IgnoreCase);
    static readonly Dictionary<string, string> Types = new()
    {
        ["image/jpeg"] = "jpg", ["image/png"] = "png", ["image/webp"] = "webp", ["image/gif"] = "gif", ["image/bmp"] = "bmp",
        ["image/x-icon"] = "ico", ["image/vnd.microsoft.icon"] = "ico", ["image/ico"] = "ico",
    };
    static readonly Dictionary<string, string> Mimes = new()
    {
        ["jpg"] = "image/jpeg", ["png"] = "image/png", ["webp"] = "image/webp", ["gif"] = "image/gif", ["bmp"] = "image/bmp", ["ico"] = "image/x-icon",
    };

    static bool Starts(byte[] b, params int[] sig)
    {
        if (b.Length < sig.Length) return false;
        for (var i = 0; i < sig.Length; i++) if (sig[i] >= 0 && b[i] != sig[i]) return false;
        return true;
    }

    // The picture's own bytes say what it is; CDNs label icons and generic files as anything.
    static string? Sniff(byte[] b)
    {
        if (Starts(b, 0x89, 0x50, 0x4e, 0x47)) return "png";
        if (Starts(b, 0xff, 0xd8, 0xff)) return "jpg";
        if (Starts(b, 0x47, 0x49, 0x46, 0x38)) return "gif";
        if (Starts(b, 0x52, 0x49, 0x46, 0x46, -1, -1, -1, -1, 0x57, 0x45, 0x42, 0x50)) return "webp";
        if (Starts(b, 0x42, 0x4d)) return "bmp";
        if (Starts(b, 0, 0, 1, 0) && b.Length >= 6 && b[4] > 0) return "ico";
        return null;
    }
    const int MaxBytes = 20 * 1024 * 1024;
    const int PerSlot = 40;
    static readonly (string Slot, string Kind, string Query)[] SgdbSlots =
    [
        ("cover", "grids", "?dimensions=600x900,660x930,342x482"),
        ("icon", "icons", "?mimes=image/png,image/vnd.microsoft.icon"),
        ("background", "heroes", ""),
        ("logo", "logos", ""),
        ("banner", "grids", "?dimensions=460x215,920x430"),
    ];
    static readonly HttpClient Http = new(new SocketsHttpHandler { ConnectTimeout = TimeSpan.FromSeconds(8) }) { Timeout = TimeSpan.FromSeconds(20) };

    public static bool Allowed(string? url) => Uri.TryCreate(url, UriKind.Absolute, out var u) && u.Scheme == "https" && Hosts.IsMatch(u.Host);

    static async Task<JsonNode?> GetJson(string url, string? key = null)
    {
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            if (!string.IsNullOrEmpty(key)) req.Headers.TryAddWithoutValidation("Authorization", "Bearer " + key);
            using var r = await Http.SendAsync(req);
            return r.IsSuccessStatusCode ? JsonNode.Parse(await r.Content.ReadAsStringAsync()) : null;
        }
        catch { return null; }
    }

    static async Task<bool> Exists(string url)
    {
        try { using var r = await Http.SendAsync(new HttpRequestMessage(HttpMethod.Head, url)); return r.IsSuccessStatusCode; }
        catch { return false; }
    }

    const string Language = "hungarian";

    // Steam answers in English wherever a game has no text in the asked language.
    static async Task<JsonNode?> AppDetails(string id, string language = "english")
    {
        var j = await GetJson($"{Store}/appdetails?appids={id}&l={language}");
        return j?[id]?["success"]?.GetValue<bool>() == true ? j[id]!["data"] : null;
    }

    public static string Tidy(string name)
    {
        var s = name.Replace('_', ' ');
        s = Regex.Replace(s, @"[\[(].*?[\])]", " ");
        s = Regex.Replace(s, @"\bv\d+(\.\d+)*\b", " ", RegexOptions.IgnoreCase);
        s = Regex.Replace(s, "([a-z])([A-Z0-9])", "$1 $2");
        s = Regex.Replace(s, "[.-]+", " ");
        return Regex.Replace(s, @"\s+", " ").Trim();
    }

    sealed record Match(long? Steam, long? SgdbId, string Name);

    static async Task<List<Match>> StoreSearch(string term)
    {
        var j = await GetJson($"{Store}/storesearch/?term={Uri.EscapeDataString(term)}&l=english&cc=US");
        var list = new List<Match>();
        if (j?["items"] is JsonArray items)
            foreach (var x in items)
                if (x?["type"]?.GetValue<string>() == "app" && x["id"] != null) list.Add(new(x["id"]!.GetValue<long>(), null, x["name"]?.ToString() ?? ""));
        return list;
    }

    public static async Task<List<Dictionary<string, object?>>> Search(string appid, string name, string key)
    {
        var matches = new List<Match>();
        if (Regex.IsMatch(appid, @"^\d{1,10}$") && await AppDetails(appid) is { } d) matches.Add(new(long.Parse(appid), null, d["name"]?.ToString() ?? ""));
        var term = name.Trim();
        if (term != "")
        {
            var hits = await StoreSearch(term);
            if (hits.Count == 0 && Tidy(term) != term) hits = await StoreSearch(Tidy(term));
            matches.AddRange(hits.Where(h => !matches.Any(m => m.Steam == h.Steam)));
            if (key != "")
            {
                var t = Tidy(term); if (t == "") t = term;
                var j = await GetJson($"{Sgdb}/search/autocomplete/{Uri.EscapeDataString(t)}", key);
                if (j?["data"] is JsonArray arr)
                    foreach (var x in arr.Take(12)) if (x?["id"] != null) matches.Add(new(null, x["id"]!.GetValue<long>(), x["name"] + " (SteamGridDB)"));
            }
        }
        return matches.Take(25).Select(m => new Dictionary<string, object?> { ["steam"] = m.Steam, ["sgdb"] = m.SgdbId, ["name"] = m.Name }).ToList();
    }

    public static async Task<Dictionary<string, List<object>>> Images(long? steam, long? sgdb, string key)
    {
        var o = new Dictionary<string, List<object>>();
        foreach (var k in new[] { "icon", "cover", "background", "logo", "banner", "screenshot", "trailer" }) o[k] = [];
        void Add(string slot, string? url, string? thumb = null)
        {
            thumb ??= url;
            if (Allowed(url) && Allowed(thumb)) lock (o) o[slot].Add(new { url, thumb, source = "Steam" });
        }
        if (steam != null)
        {
            var id = steam.ToString()!;
            var d = await AppDetails(id);
            var local = await AppDetails(id, Language);
            // Trailers differ by language; the highlighted one first.
            var movies = local?["movies"] is JsonArray { Count: > 0 } l ? l : d?["movies"] as JsonArray ?? [];
            foreach (var m in movies.OrderByDescending(m => m?["highlight"]?.GetValue<bool>() == true))
            {
                var url = m?["hls_h264"]?.ToString(); var thumb = m?["thumbnail"]?.ToString();
                if (Allowed(url) && Allowed(thumb)) o["trailer"].Add(new { url, thumb, name = m!["name"]?.ToString() ?? "", source = "Steam" });
            }
            var files = new (string Slot, string Full, string Thumb)[]
            {
                ("cover", "library_600x900_2x.jpg", "library_600x900.jpg"), ("background", "library_hero.jpg", "library_hero.jpg"),
                ("logo", "logo.png", "logo.png"), ("banner", "header.jpg", "header.jpg"), ("banner", "capsule_616x353.jpg", "capsule_616x353.jpg"),
            };
            var found = await Task.WhenAll(files.Select(async f =>
            {
                var url = $"{Cdn}/{id}/{f.Full}"; var small = $"{Cdn}/{id}/{f.Thumb}";
                if (f.Full == "header.jpg" && d?["header_image"]?.ToString() is { } hi && Allowed(hi)) url = small = hi;
                else if (!await Exists(url)) return ((string, string, string)?)null;
                return (f.Slot, url, small);
            }));
            foreach (var h in found) if (h is { } t) Add(t.Item1, t.Item2, t.Item3);
            if (d?["background_raw"]?.ToString() is { } bg) Add("background", bg);
            if (d?["screenshots"] is JsonArray shots) foreach (var sh in shots) Add("screenshot", sh?["path_full"]?.ToString(), sh?["path_thumbnail"]?.ToString());
        }
        if (key != "" && (steam != null || sgdb != null))
        {
            var gid = sgdb;
            if (gid == null && (await GetJson($"{Sgdb}/games/steam/{steam}", key))?["data"]?["id"] is { } n) gid = n.GetValue<long>();
            if (gid != null)
                await Task.WhenAll(SgdbSlots.Select(async s =>
                {
                    var j = await GetJson($"{Sgdb}/{s.Kind}/game/{gid}{s.Query}", key);
                    if (j?["data"] is not JsonArray arr) return;
                    var items = arr.Where(x => x != null && Allowed(x["url"]?.ToString()) && Allowed(x["thumb"]?.ToString() is { Length: > 0 } t ? t : x["url"]?.ToString())).Take(PerSlot)
                        .Select(x => (object)new { url = x!["url"]!.ToString(), thumb = x["thumb"]?.ToString() is { Length: > 0 } t2 ? t2 : x["url"]!.ToString(), source = "SteamGridDB" }).ToList();
                    lock (o) o[s.Slot].AddRange(items);
                }));
        }
        return o;
    }

    // Some games' long description is only pictures, which the page does not show.
    static string Description(JsonNode d)
    {
        string Text(string key) => d[key]?.ToString() ?? "";
        var longText = Text("about_the_game");
        if (longText == "") return Text("detailed_description") is { Length: > 0 } detailed ? detailed : Text("short_description");
        return Regex.Replace(longText, "<[^>]*>|&nbsp;", "").Trim() != "" ? longText : Text("short_description");
    }

    public static async Task<object?> Details(long steam)
    {
        var d = await AppDetails(steam.ToString());
        if (d == null) return null;
        string Join(string key, string? sub = null) => d[key] is JsonArray a ? string.Join(sub == null ? ", " : "; ", a.Select(x => sub == null ? x?.ToString() : x?[sub]?.ToString())) : "";
        // Genres stay English, so the store's genre filters do not split by language.
        var desc = Description(await AppDetails(steam.ToString(), Language) ?? d);
        var year = Regex.Match(d["release_date"]?["date"]?.ToString() ?? "", @"\b(19|20)\d\d\b").Value;
        return new { name = d["name"]?.ToString() ?? "", description = desc, dev = Join("developers"), genre = Join("genres", "description"), release_year = year };
    }

    public static async Task<(byte[] Bytes, string Type, string Ext)> Download(string url)
    {
        if (!Allowed(url)) throw new Exception("Pictures come from Steam or SteamGridDB only");
        using var r = await Http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead);
        if (!r.IsSuccessStatusCode) throw new Exception("Download failed (" + (int)r.StatusCode + ")");
        if (r.RequestMessage?.RequestUri is { } fin && !Allowed(fin.ToString())) throw new Exception("The picture was redirected to another site");
        var labelled = (r.Content.Headers.ContentType?.MediaType ?? "").ToLowerInvariant();
        if ((r.Content.Headers.ContentLength ?? 0) > MaxBytes) throw new Exception("Image too large (max 20 MB)");
        var bytes = await r.Content.ReadAsByteArrayAsync();
        if (bytes.Length > MaxBytes) throw new Exception("Image too large (max 20 MB)");
        var ext = Sniff(bytes) ?? (Types.TryGetValue(labelled, out var t) ? t : null);
        if (ext == null) throw new Exception("Not a picture");
        return (bytes, Mimes[ext], ext);
    }
}
