using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

public static class PagesAdmin
{
    static string E(object? s) => H.E(s);
    static readonly (string id, string label, string icon)[] Tabs =
    [("overview", "Overview", "bi-speedometer2"), ("games", "Games", "bi-archive"), ("collections", "Collections", "bi-collection"), ("uploads", "Uploads", "bi-cloud-upload"),
     ("news", "News", "bi-newspaper"), ("players", "Players", "bi-people"), ("chat", "Chat", "bi-chat-dots"),
     ("rules", "Upload rules", "bi-shield-x"), ("storage", "Storage", "bi-hdd")];

    static string Header(string title, string extra = "") => $"<div class=\"fume-page-header\">\n    <h2>{E(title)}</h2>\n    <div class=\"fume-page-tools\">{extra}</div>\n</div>\n";

    static string SignedInAs(ServerAccount.Status s) => $"<span class=\"text-muted-2\" data-no-i18n>{E(s.Username)} – {E(s.Url)}</span>\n        <button class=\"fume-btn\" id=\"srv-signout\"><i class=\"bi bi-box-arrow-right\"></i> Sign out of server</button>";

    static string SignInForm(string url, string username, bool pending) => Header("Server account")
        + (pending ? "<div class=\"fume-card\" style=\"max-width:460px\"><p>Account created. An admin has to approve it before you can sign in.</p></div>\n" : "")
        + $@"<div class=""fume-card"" style=""max-width:460px"">
    <div class=""fume-card-title"">Sign in to {E(url)}</div>
    <p class=""text-muted-2"">This account lives on the server, separate from your FUME sign-in on this PC. On a new server, the first account created is its admin. New accounts need a password of at least 8 characters.</p>
    <form id=""srv-signin"">
        <div class=""fume-form-row"">
            <label class=""fume-label"" for=""srv-user"">Server username</label>
            <input type=""text"" class=""fume-input"" id=""srv-user"" value=""{E(username)}"" autocomplete=""off"" required minlength=""3"" maxlength=""32"">
        </div>
        <div class=""fume-form-row"">
            <label class=""fume-label"" for=""srv-pass"">Server password</label>
            <input type=""password"" class=""fume-input"" id=""srv-pass"" required maxlength=""128"">
        </div>
        <!-- fume-remember:start --><div class=""fume-form-row""><label class=""text-muted-2""><input type=""checkbox"" id=""srv-remember""> Stay signed in</label></div><!-- fume-remember:end -->
        <button type=""submit"" class=""fume-btn primary"" data-action=""login"">Sign in</button>
        <button type=""submit"" class=""fume-btn"" data-action=""register"">Create account</button>
    </form>
</div>
";

    public static async Task<string> Body(Services svc, Row? user, bool pending = false)
    {
        var account = svc.Account;
        if (account != null) await account.Refresh();
        var s = account?.GetStatus();
        if (s == null || s.Url == "") return Header("Server account") + "<div class=\"fume-card\"><p>No server is set. Enter its address on the <a href=\"/?page=settings&tab=general\">Settings</a> page.</p></div>\n";
        if (!s.SignedIn) return SignInForm(s.Url, user?.SN("username") ?? "", pending);
        if (s.Role != "admin") return Header("Server account", SignedInAs(s)) + "<div class=\"fume-card\"><p>You are signed in as a player. Ask a server admin for admin rights to manage games, news and players.</p></div>\n";
        var tabs = string.Concat(Tabs.Select(t => $"<button class=\"fume-btn\" data-tab=\"{t.id}\"><i class=\"bi {t.icon}\"></i> {t.label}</button>"));
        return Header("Server admin", SignedInAs(s)) + $"<div class=\"fume-filter-tabs\" id=\"admin-tabs\">\n    {tabs}\n</div>\n<div id=\"admin-view\" data-server=\"{E(s.Url)}\"></div>\n";
    }

    // ── APIs ──

    static readonly string[] Methods = ["GET", "POST", "PUT", "DELETE"];
    static readonly Regex AdminPath = new(@"^(depots|news|users|settings|update|messages|attachments|broadcast|console|uploadrules|storage)(/[A-Za-z0-9_-]+){0,2}$");
    static readonly Regex RemoveImage = new(@"^depots/[A-Za-z0-9_-]+/images/[a-z0-9]+$");
    static readonly string[] ImageTypes = ["icon", "cover", "background", "logo", "banner", "depth", .. GameUtil.Screenshots];
    const long MaxImage = 20 * 1024 * 1024;
    const long MaxVideo = 500 * 1024 * 1024;

    static Result Err(int status, string error) => Result.OfJson(new { success = false, error }, status);

    static Result? Guard(Ctx c)
    {
        if (c.User == null) return Err(401, "Not authenticated");
        if (c.Method != "POST") return Err(405, "POST required");
        if (c.Svc.Account?.GetStatus().SignedIn != true) return Err(401, "Sign in to the server first");
        return null;
    }

    static Result Relay(ServerAccount.CallResult? r) => r == null ? Err(502, "Server is not reachable") : Result.OfJson(r.Data, r.Status);

    public static void Register(Router r)
    {
        r.Add(["*"], "/api/admin.php", async c =>
        {
            if (Guard(c) is { } refused) return refused;
            var method = c.Field("method"); var target = c.Field("path");
            var known = AdminPath.IsMatch(target) || (method == "DELETE" && RemoveImage.IsMatch(target));
            if (!Methods.Contains(method) || !known) return Err(400, "Unknown admin request");
            object? json = null;
            if (method != "GET" && J.Get(c.Json, "body") is { } b) json = JsonNode.Parse(b.GetRawText());
            // An import checks every chunk of every copied game before it answers. Adding a depot location imports too.
            var slow = target is "depots/import" or "console" || (target == "storage" && method == "POST");
            var timeout = slow ? 10 * 60_000 : 15_000;
            var r = await c.Svc.Account!.Call("/admin/api/" + target, new HttpMethod(method), json, timeout: timeout);
            if (target == "console" && r?.Status == 404) return Err(404, "This server is too old for remote commands");
            return Relay(r);
        });

        r.Add(["*"], "/api/admin_image.php", async c =>
        {
            if (Guard(c) is { } refused) return refused;
            var appid = c.Field("appid"); var type = c.Field("type");
            var video = GameUtil.Videos.Contains(type);
            if (!Regex.IsMatch(appid, "^[A-Za-z0-9_-]+$") || !(video || ImageTypes.Contains(type)) || !c.Files.TryGetValue("image", out var file)) return Err(400, "Unknown admin request");
            if (file.Data.Length > (video ? MaxVideo : MaxImage)) return Err(400, video ? "Video too large (max 500 MB)" : "Image too large (max 20 MB)");
            return await SendImage(c, appid, type, file.Data, file.Type, Path.GetFileName(file.Name.Replace('\\', '/')));
        });

        // The bytes behind a "Save to disk": a file on the server, or an online picture not stored yet.
        r.Add(["GET"], "/api/admin_download.php", async c =>
        {
            if (c.User == null) return Err(401, "Not authenticated");
            if (c.Svc.Account?.GetStatus().SignedIn != true) return Err(401, "Sign in to the server first");
            var url = c.Query.GetValueOrDefault("url", "");
            if (url != "")
            {
                try { var f = await Artwork.Download(url); return new Result { Bytes = f.Bytes, ContentType = f.Type }; }
                catch (Exception e) { return Err(502, e.Message); }
            }
            var appid = c.Query.GetValueOrDefault("appid", ""); var type = c.Query.GetValueOrDefault("type", "");
            if (!Regex.IsMatch(appid, "^[A-Za-z0-9_-]+$") || !(GameUtil.Videos.Contains(type) || ImageTypes.Contains(type))) return Err(400, "Unknown admin request");
            using var res = await c.Svc.Account.Download($"/admin/api/depots/{appid}/images/{type}");
            if (res == null) return Err(502, "Server is not reachable");
            if (!res.IsSuccessStatusCode) return Err((int)res.StatusCode, "No such file");
            return new Result { Bytes = await res.Content.ReadAsByteArrayAsync(), ContentType = "application/octet-stream" };
        });

        r.Add(["*"], "/api/admin_artwork.php", async c =>
        {
            if (Guard(c) is { } refused) return refused;
            var action = c.Field("action");
            var key = c.Db.Get("sgdb_key", "");
            static long? Id(Ctx c, string k) => J.Get(c.Json, k) is { ValueKind: System.Text.Json.JsonValueKind.Number } v && v.TryGetInt64(out var n) && n > 0 ? n : null;
            try
            {
                switch (action)
                {
                    case "status": return Result.OfJson(new { success = true, hasKey = key != "" });
                    case "key":
                        var next = c.Field("key").Trim();
                        if (!Regex.IsMatch(next, "^[A-Za-z0-9]{0,64}$")) return Err(400, "That does not look like an API key");
                        c.Db.Set("sgdb_key", next);
                        return Result.OfJson(new { success = true, hasKey = next != "" });
                    case "search":
                        var name = c.Field("name"); if (name.Length > 120) name = name[..120];
                        return Result.OfJson(new { success = true, matches = await Artwork.Search(c.Field("appid"), name, key) });
                    case "images": return Result.OfJson(new { success = true, images = await Artwork.Images(Id(c, "steam"), Id(c, "sgdb"), key) });
                    case "details":
                        var st = Id(c, "steam");
                        var det = st != null ? await Artwork.Details(st.Value) : null;
                        return det != null ? Result.OfJson(new { success = true, details = det }) : Err(502, "Steam has no details for this game");
                    case "trailer":
                        var game = c.Field("appid"); var source = c.Field("url");
                        var slot = c.Field("slot") is { Length: > 0 } sl ? sl : "trailer";
                        if (!Regex.IsMatch(game, "^[A-Za-z0-9_-]+$") || !GameUtil.Videos.Contains(slot) || !Artwork.Allowed(source)) return Err(400, "Unknown admin request");
                        // The server downloads it: minutes on a slow line.
                        return Relay(await c.Svc.Account!.Call($"/admin/api/depots/{game}/trailer", HttpMethod.Post, new { url = source, slot }, timeout: 11 * 60_000));
                    case "use":
                        var appid = c.Field("appid"); var type = c.Field("type");
                        if (!Regex.IsMatch(appid, "^[A-Za-z0-9_-]+$") || !ImageTypes.Contains(type)) return Err(400, "Unknown admin request");
                        var f = await Artwork.Download(c.Field("url"));
                        return await SendImage(c, appid, type, f.Bytes, f.Type, $"{type}.{f.Ext}");
                }
            }
            catch (Exception e) { Log.Warn("api/admin_artwork: " + e.Message); return Err(502, e.Message); }
            return Err(400, "Unknown admin request");
        });

        r.Add(["*"], "/api/admin_upload.php", c =>
        {
            if (c.User == null) return Err(401, "Not authenticated");
            var up = c.Svc.Uploader;
            if (c.Method == "POST")
            {
                if (c.Field("clear") != "") { c.Svc.TrayTick(); up?.ClearDone(c.Field("clear") == "published"); }
                else up?.Cancel(c.Field("appid"));
            }
            var who = c.Svc.Account?.GetStatus();
            var admin = who is { SignedIn: true, Role: "admin" };
            return Result.OfJson(new { success = true, uploads = admin ? up?.List() ?? [] : [] });
        });
    }

    public static async Task<Result> SendImage(Ctx c, string appid, string type, byte[] data, string mime, string name)
    {
        var form = new MultipartFormDataContent();
        var part = new ByteArrayContent(data);
        if (mime != "") part.Headers.ContentType = System.Net.Http.Headers.MediaTypeHeaderValue.Parse(mime);
        form.Add(part, "image", name);
        return Relay(await c.Svc.Account!.Call($"/admin/api/depots/{appid}/images/{type}", HttpMethod.Post, body: form, timeout: GameUtil.Videos.Contains(type) ? 10 * 60_000 : 60_000));
    }
}
