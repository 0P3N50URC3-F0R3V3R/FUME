namespace Fume;

public static class Routes
{
    static Result Redir(string page) => Result.Redirect($"/?page={page}");

    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    static extern ushort GetUserDefaultUILanguage();

    public static string UiLang(Db db)
    {
        var v = db.Get("ui_language", "auto");
        if (v is "en" or "hu") return v;
        // InvariantGlobalization leaves CultureInfo empty, so Windows is asked directly (0x0E = Hungarian).
        return (GetUserDefaultUILanguage() & 0x3FF) == 0x0E ? "hu" : "en";
    }

    static async Task<Result> Login(Ctx c)
    {
        var first = !Auth.AnyUserExists(c.Db);
        if (c.Method == "POST")
        {
            var username = c.Field("username"); var password = c.Field("password"); var remember = c.Field("remember") != "";
            if (first) return await FromServer(c, username.Trim(), password, remember);
            if (!Auth.Login(c.Db, username, password)) return Result.OfHtml(Pages.LoginPage("Invalid username or password.", username, noServer: ReadOnly.On(c.Db), lang: UiLang(c.Db)));
            ServerSignIn(c, username, password, remember);
            return Result.Redirect("/?page=" + StartPage(c));
        }
        return Result.OfHtml(Pages.LoginPage("", c.Query.GetValueOrDefault("username", ""), first, first ? c.Db.Get("server_url", "") : "", ReadOnly.On(c.Db), lang: UiLang(c.Db)));
    }

    // Signs the server account in with the password just typed. The page does not wait for it.
    static void ServerSignIn(Ctx c, string username, string password, bool remember)
    {
        var account = c.Svc.Account; var profile = c.Svc.Profile;
        if (!remember || account == null || ReadOnly.On(c.Db) || c.Db.Get("server_url", "") == "" || account.GetStatus().SignedIn) return;
        async Task Go()
        {
            try { if ((await account.SignIn(username, password, remember)).ok && profile != null) await profile.Sync(restore: true); }
            catch (Exception e) { Log.Warn("server sign-in: " + e.Message); }
        }
        _ = Go();
    }

    // First start on a PC, for a player who already has an account on a server.
    static async Task<Result> FromServer(Ctx c, string username, string password, bool remember)
    {
        var serverUrl = Remote.TidyUrl(c.Field("server_url"));
        Result Again(string e) => Result.OfHtml(Pages.LoginPage(e, username, true, serverUrl, lang: UiLang(c.Db)));
        if (serverUrl == "" || !Remote.IsServerUrl(serverUrl)) return Again("Server address must start with http:// or https://");
        var account = c.Svc.Account!;
        c.Db.Set("server_url", serverUrl);
        c.Svc.Remote!.SetUrl(serverUrl);
        var (ok, error) = await account.SignIn(username, password);
        if (!ok) return Again(error ?? "Server is not reachable");
        var made = Auth.Register(c.Db, username, password, null);
        if (!made.ok) return Again(made.error ?? "Registration failed.");
        Auth.Login(c.Db, username, password);
        // Signed in again: a session belongs to a local user, who did not exist a moment ago.
        await account.SignIn(username, password, remember);
        if (c.Svc.Profile != null) await c.Svc.Profile.Sync(restore: true, adopt: true);
        return Result.Redirect("/?page=" + StartPage(c));
    }

    static async Task<Result> Register(Ctx c)
    {
        var first = !Auth.AnyUserExists(c.Db);
        var osLang = UiLang(c.Db) == "hu" ? "hungarian" : "english";
        if (c.Method != "POST") return Result.OfHtml(Pages.RegisterPage("", first, new() { ["language"] = osLang }, lang: UiLang(c.Db)));
        var username = c.Field("username"); var password = c.Field("password"); var confirm = c.Field("confirm"); var email = c.Field("email");
        var values = new Dictionary<string, string>
        {
            ["persona"] = c.Field("persona"), ["server_url"] = Remote.TidyUrl(c.Field("server_url")), ["language"] = c.Field("language"), ["download_path"] = c.Field("download_path"),
            ["mode"] = c.Field("mode"),
        };
        Result Again(string e) => Result.OfHtml(Pages.RegisterPage(e, first, values, lang: UiLang(c.Db)));
        if (password != confirm) return Again("Passwords do not match.");
        var url = values["server_url"];
        if (first && url != "" && !Remote.IsServerUrl(url)) return Again("Server address must start with http:// or https://");
        // A server that wants a sign-in is no use without an account on it, so that one is made first: its rules apply.
        var account = c.Svc.Account; var remote = c.Svc.Remote;
        (bool ok, string? error, bool pending)? onServer = null;
        var server = first ? (values["mode"] == "read_only" ? "" : url) : (ReadOnly.On(c.Db) ? "" : c.Db.Get("server_url", ""));
        var existing = false;
        if (server != "" && account != null && remote != null)
        {
            if (first)
            {
                c.Db.Set("server_url", url);
                remote.SetUrl(url);
            }
            // The name is taken on the server: its password makes this the same player, anything else needs another name.
            if (await account.NameTaken(username))
            {
                var (ok, error) = await account.SignIn(username, password);
                if (!ok) return Again(error == "Invalid credentials" ? "This name is taken on the server. Enter its password to use that account, or choose another name." : error ?? "Server is not reachable");
                existing = true;
            }
            else if (first && await remote.DemandsSignIn())
            {
                onServer = await account.Register(username, password);
                if (!onServer.Value.ok) return Again(onServer.Value.error ?? "Registration failed.");
            }
        }
        var res = Auth.Register(c.Db, username, password, email != "" ? email : null);
        if (!res.ok) return Again(res.error ?? "Registration failed.");
        Auth.Login(c.Db, username, password);
        if (first)
        {
            if (values["mode"] == "read_only") c.Db.Set("read_only", "1");
            var persona = values["persona"].Trim();
            if (persona != "") c.Db.Run("UPDATE users SET persona_name = ? WHERE id = ?", persona.Length > 32 ? persona[..32] : persona, res.userId);
            if (url != "") { c.Db.Set("server_url", url); remote?.SetUrl(url); }
            var hu = values["language"] == "hungarian";
            c.Db.Set("language", hu ? "hungarian" : "english");
            c.Db.Set("ui_language", hu ? "hu" : "en");
            if (values["download_path"].Trim() != "") c.Db.Set("download_path", values["download_path"].Trim());
        }
        // Signed in again for the same reason as below: the local user is new.
        if (existing)
        {
            await account!.SignIn(username, password);
            if (c.Svc.Profile != null) await c.Svc.Profile.Sync(restore: true, adopt: true);
        }
        if (onServer is { pending: true }) return Result.Redirect("/?page=admin&pending=1");
        // The sign-in belongs to a local user, who did not exist a moment ago.
        if (onServer != null) await account!.SignIn(username, password);
        return Result.Redirect("/?page=" + StartPage(c));
    }

    public static readonly string[] StartPages = ["library", "store", "community", "friends", "chat", "downloads"];

    static string StartPage(Ctx c)
    {
        var page = c.Db.Get("start_page", "library");
        return StartPages.Contains(page) ? page : "library";
    }

    static async Task<Result> Index(Ctx c)
    {
        var page = (c.Query.GetValueOrDefault("page") ?? "library").Trim().ToLowerInvariant();
        if (page == "") page = "library";
        if (page == "logout") { Auth.Logout(c.Db); return Redir("login"); }
        if (!Auth.AnyUserExists(c.Db) && page is not ("register" or "login")) return Redir("register");
        if (c.User == null && page is not ("login" or "register")) return Redir("login");
        if (page == "login") return await Login(c);
        if (page == "register") return await Register(c);
        // Only the address without a page, as at app start; a link to the library stays one.
        if (string.IsNullOrEmpty(c.Query.GetValueOrDefault("page")) && c.Query.GetValueOrDefault("popup") != "1" && StartPage(c) != "library") return Redir(StartPage(c));
        if (ReadOnly.Pages.Contains(page) && ReadOnly.On(c.Db)) return Redir("library");

        var popup = c.Query.GetValueOrDefault("popup") == "1";
        if (!popup && !Pages.Titles.ContainsKey(page)) page = "library";
        var rendered = await RenderPage(page, c);
        if (popup) return Result.OfHtml(Pages.PopupLayout(page, c.User, rendered ?? PagesMore.LibraryFallback(), UiLang(c.Db)), 200);
        var role = c.Svc.Account?.GetStatus().Role;
        var title = page == "admin" && role == "admin" ? "Admin" : Pages.Titles.GetValueOrDefault(page, page);
        return Result.OfHtml(Pages.Layout(title, page, c.User, rendered ?? Pages.NotYetPorted(page), role, c.Db.Get("cover_3d", "1") != "0", UiLang(c.Db), c.Db.Get("notif_sound", "1") != "0", c.Db.Get("full_motion", "0") == "1", ReadOnly.On(c.Db)), rendered == null ? 404 : 200);
    }

    static async Task<string?> RenderPage(string page, Ctx c) => page switch
    {
        "library" => Pages.LibraryBody(),
        "store" => Pages.StoreBody(c.Svc.Remote, c.Db),
        "downloads" => PagesMore.Downloads(c.Db),
        "friends" => PagesMore.Friends(c.Db, c.User, c.Query.GetValueOrDefault("popup") == "1"),
        "logs" => PagesStatic.Logs(),
        "console" => PagesStatic.Console(),
        "notifications" => PagesStatic.Notifications(),
        "chat" => PagesChat.Chat(c.Db, c.Query),
        "player" => PagesChat.Player(c.Db, c.User, c.Query.GetValueOrDefault("sid", "")),
        "community" => PagesProfile.Community(c.Db),
        "players" => PagesProfile.Players(),
        "profile" => PagesSettings.Body(c.Svc, c.Db, c.User, "profile"),
        "settings" => PagesSettings.Body(c.Svc, c.Db, c.User, c.Query.GetValueOrDefault("tab")),
        "admin" => await PagesAdmin.Body(c.Svc, c.User, c.Query.GetValueOrDefault("pending") == "1"),
        "game" => GamePage.Body(c.Query.GetValueOrDefault("appid", "").Trim()),
        _ => null,
    };

    public static void Register(Router r)
    {
        r.Add(["GET", "POST"], "/", Index);
        r.Add(["GET", "POST"], "/index.php", Index);
        r.Add(["GET", "POST"], "/login", Login);
        r.Add(["GET", "POST"], "/register", Register);
        Api.Register(r);
        r.Get("/logout", c => { Auth.Logout(c.Db); return Redir("login"); });
    }
}
