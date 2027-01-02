using System.Net;
using System.Text.RegularExpressions;

namespace Fume;

public static class Pages
{
    static string E(object? s) => H.E(s);
    static string N => Services.Nonce;

    static readonly (string slug, string label)[] Tabs = [("store", "Black Market"), ("library", "Library"), ("community", "Community")];
    static readonly (string slug, string label)[] Statuses = [("online", "Online"), ("away", "Away"), ("busy", "Busy"), ("invisible", "Invisible"), ("offline", "Offline")];

    public static readonly Dictionary<string, string[]> PageScripts = new()
    {
        ["library"] = ["gamelist.js", "gamelist-resize.js", "library.js"],
        ["settings"] = ["description.js", "profile.js", "updates.js", "settings-tabs.js"],
        ["players"] = ["description.js", "players.js"],
        ["store"] = ["store.js"],
        ["profile"] = ["description.js", "profile.js", "updates.js", "settings-tabs.js"],
        ["downloads"] = ["downloads.js"],
        ["chat"] = ["chat.js"],
        ["game"] = ["gamelist.js", "gamelist-resize.js", "description.js", "game.js"],
        ["admin"] = ["description.js", "admin-scan.js", "admin-art.js", "admin-ignore.js", "admin-storage.js", "admin-wizard.js", "admin.js"],
    };

    public static readonly Dictionary<string, string> Titles = new()
    {
        ["library"] = "Library", ["store"] = "Black Market", ["community"] = "Community", ["players"] = "Players", ["downloads"] = "Downloads",
        ["console"] = "Console", ["logs"] = "Logs", ["chat"] = "Chat", ["friends"] = "Friends", ["profile"] = "Profile",
        ["settings"] = "Settings", ["game"] = "Game Details", ["admin"] = "Server", ["notifications"] = "Notifications", ["player"] = "Player",
    };

    public static string AvatarUrl(Row? user)
    {
        if (user == null) return "/assets/img/default_avatar.png";
        var url = "/data_proxy.php?type=avatar&u=" + WebUtility.UrlEncode(user.S("username"));
        var file = new FileInfo(ProfileSync.AvatarFile(user.S("username")));
        if (file.Exists) return url + "&v=" + new DateTimeOffset(file.LastWriteTimeUtc).ToUnixTimeMilliseconds();
        // The stored path also counts: the picture is then where an older version put it.
        var p = user.SN("avatar_path");
        if (!string.IsNullOrEmpty(p) && File.Exists(p)) return url;
        return "/assets/img/default_avatar.png";
    }

    public static string PopupLayout(string page, Row? user, string body, string lang)
    {
        var script = page == "chat" ? "chat.js" : page == "friends" ? "friends-window.js" : page == "notifications" ? "notifications.js" : null;
        return $@"<!DOCTYPE html>
<html lang=""en"" data-bs-theme=""dark"">
<head>
<meta charset=""UTF-8"">
<meta name=""viewport"" content=""width=device-width,initial-scale=1"">
<title>FUME &mdash; {E(page)}</title>
<link href=""/assets/vendor/bootstrap/css/bootstrap.min.css"" rel=""stylesheet"">
<link href=""/assets/vendor/bootstrap-icons/bootstrap-icons.min.css"" rel=""stylesheet"">
<link href=""/assets/css/style.css"" rel=""stylesheet"">
<style>body{{overflow:auto;background:var(--bg-primary)}} .fume-content{{padding:12px;height:auto}}</style>
</head>
<body class=""fume-body"" data-page=""{E(page)}""
      data-username=""{E(user?.SN("username"))}""
      data-steam-id=""{E(user?.SN("steam_id"))}"">
<div id=""toast-container"" class=""toast-container position-fixed bottom-0 end-0 p-2""></div>
{body}
<script src=""/assets/vendor/bootstrap/js/bootstrap.bundle.min.js""></script>
<script src=""/assets/js/fume-ws.js""></script>
<script src=""/assets/js/app.js""></script>
{(lang == "hu" ? "<script src=\"/assets/js/i18n.js\"></script>" : "")}
{(script != null ? $"<script src=\"/assets/js/{script}\"></script>" : "")}
</body></html>
";
    }

    public static string Layout(string title, string active, Row? user, string body, string? serverRole, bool cover3d, string lang, bool notifSound = true, bool fullMotion = false, bool readOnly = false)
    {
        var tabs = Tabs.Where(t => !readOnly || t.slug != "community").Append((slug: "admin", label: serverRole == "admin" ? "Admin" : "Server")).Append((slug: "console", label: "Console")).ToList();
        var tab = active == "game" ? "library" : active;
        var persona = user?.SN("persona_name") ?? user?.SN("username") ?? "Player";
        var status = user?.SN("status") ?? "online";
        var scripts = PageScripts.GetValueOrDefault(active) ?? [];
        var tabHtml = string.Concat(tabs.Select(t => $"<a href=\"/?page={t.slug}\" class=\"{(tab == t.slug ? "active" : "")}\">{E(t.label)}</a>"));
        var statusHtml = string.Concat(Statuses.Select(s => $"<li><a class=\"dropdown-item fume-status-set\" data-status=\"{s.slug}\" href=\"#\"><span class=\"fume-status-dot\" data-status=\"{s.slug}\"></span> {s.label}</a></li>"));
        var socialMenu = readOnly ? "" : @"<li><a class=""dropdown-item"" href=""/?page=friends"">Friends List</a></li>
                <li><a class=""dropdown-item"" href=""/?page=chat"">Chat</a></li>
                <li><a class=""dropdown-item"" href=""/?page=community"">Community</a></li>
                <li><hr class=""dropdown-divider""></li>";
        var chatIcon = readOnly ? "" : @"<a href=""/?page=chat"" class=""fume-icon-btn position-relative"" id=""chat-icon-btn"" title=""Chat"">
            <i class=""bi bi-chat-dots-fill""></i>
            <span class=""fume-badge"" id=""chat-count"" style=""display:none;"">0</span>
        </a>";
        var friendsToggle = readOnly ? "" : @"<button type=""button"" id=""friends-toggle""><i class=""bi bi-people-fill""></i> Friends (<span id=""friends-count"">0</span> online)</button>";
        var scriptHtml = (lang == "hu" ? "<script src=\"/assets/js/i18n.js\"></script>\n" : "") + string.Concat(scripts.Select(s => $"<script src=\"/assets/js/{s}\"></script>\n"));
        return $@"<!DOCTYPE html>
<html lang=""{E(lang)}"" data-bs-theme=""dark"">
<head>
    <meta charset=""UTF-8"">
    <meta name=""viewport"" content=""width=device-width, initial-scale=1"">
    <title>FUME &mdash; {E(title)}</title>
    <link href=""/assets/vendor/bootstrap/css/bootstrap.min.css"" rel=""stylesheet"">
    <link href=""/assets/vendor/bootstrap-icons/bootstrap-icons.min.css"" rel=""stylesheet"">
    <link href=""/assets/css/style.css"" rel=""stylesheet"">
</head>
<body class=""fume-body"" data-page=""{E(active)}"" data-username=""{E(user?.SN("username"))}"" data-steam-id=""{E(user?.SN("steam_id"))}""{(cover3d ? "" : " data-cover3d=\"off\"")}{(fullMotion ? " data-motion=\"full\"" : "")}{(notifSound ? "" : " data-notif-sound=\"off\"")}>

<div id=""fume-backdrop""></div>

<div class=""fume-topbar"">
    <div class=""fume-topbar-left"">
        <div class=""dropdown"">
            <button type=""button"" class=""fume-menu-btn"" data-bs-toggle=""dropdown"" title=""Menu"">
                <img src=""/assets/img/Logo.png"" alt=""FUME"">
                <i class=""bi bi-chevron-down""></i>
            </button>
            <ul class=""dropdown-menu dropdown-menu-dark"">
                <li><a class=""dropdown-item"" href=""/?page=profile"">Profile</a></li>
                <li><a class=""dropdown-item"" href=""/?page=settings"">Settings</a></li>
                <li><hr class=""dropdown-divider""></li>
                <li><a class=""dropdown-item"" href=""/?page=library"">Library</a></li>
                <li><a class=""dropdown-item"" href=""/?page=store"">Black Market</a></li>
                <li><a class=""dropdown-item"" href=""/?page=downloads"">Downloads</a></li>
                <li><a class=""dropdown-item"" href=""/?page=console"">Console</a></li>
                <li><a class=""dropdown-item"" href=""#"" id=""menu-sync-games"">Sync Game List</a></li>
                <li><hr class=""dropdown-divider""></li>
                {socialMenu}
                <li><a class=""dropdown-item"" href=""/?page=logs"">Logs</a></li>
                <li><a class=""dropdown-item"" href=""#"" id=""menu-about"">About FUME</a></li>
                <li><hr class=""dropdown-divider""></li>
                <li><a class=""dropdown-item"" href=""/?page=logout"">Sign Out</a></li>
                <li><a class=""dropdown-item"" id=""fume-exit-btn"" href=""#"" style=""color:#e74c3c""><i class=""bi bi-power""></i> Exit FUME</a></li>
            </ul>
        </div>
        <nav class=""fume-tabs"">
            {tabHtml}
        </nav>
    </div>

    <div class=""fume-topbar-right"">
        <div class=""fume-server-status"" id=""server-status"" title=""Server status"">
            <span class=""fume-dot"" id=""server-dot""></span>
            <span class=""fume-server-label"" id=""server-label"">checking...</span>
        </div>
        <div class=""dropdown"">
            <button type=""button"" class=""fume-icon-btn position-relative"" id=""notif-btn"" title=""Notifications"" data-bs-toggle=""dropdown"">
                <i class=""bi bi-bell-fill""></i>
                <span class=""fume-badge"" id=""notif-count"" style=""display:none;"">0</span>
            </button>
            <div class=""dropdown-menu dropdown-menu-dark dropdown-menu-end fume-notif-panel"" id=""notif-panel""></div>
        </div>
        {chatIcon}
        <div class=""dropdown fume-user-dropdown"">
            <button class=""fume-user-btn"" data-bs-toggle=""dropdown"">
                <img src=""{E(AvatarUrl(user))}"" class=""fume-avatar-sm"" alt=""avatar"">
                <span class=""fume-persona"">{E(persona)}</span>
                <span class=""fume-status-dot"" data-status=""{E(status)}""></span>
            </button>
            <ul class=""dropdown-menu dropdown-menu-dark dropdown-menu-end"">
                <li><h6 class=""dropdown-header"">Set Status</h6></li>
                {statusHtml}
                <li><hr class=""dropdown-divider""></li>
                <li><a class=""dropdown-item"" href=""/?page=profile"">View Profile</a></li>
                <li><a class=""dropdown-item"" href=""/?page=logout"">Sign Out</a></li>
            </ul>
        </div>
        <button class=""fume-wc-btn"" id=""wc-min""   title=""Minimize""><i class=""bi bi-dash-lg""></i></button>
        <button class=""fume-wc-btn"" id=""wc-max""   title=""Maximize""><i class=""bi bi-app"" id=""wc-max-icon""></i></button>
        <button class=""fume-wc-btn fume-wc-close"" id=""wc-close"" title=""Close""><i class=""bi bi-x-lg""></i></button>
    </div>
</div>

<div class=""fume-navbar"">
    <button type=""button"" class=""fume-icon-btn"" id=""nav-back"" title=""Back (Alt+Left)""><i class=""bi bi-arrow-left""></i></button>
    <button type=""button"" class=""fume-icon-btn"" id=""nav-forward"" title=""Forward (Alt+Right)""><i class=""bi bi-arrow-right""></i></button>
    <button type=""button"" class=""fume-icon-btn"" id=""nav-reload"" title=""Reload""><i class=""bi bi-arrow-clockwise""></i></button>
    <input type=""text"" id=""nav-address"" class=""fume-address"" spellcheck=""false"" autocomplete=""off"" aria-label=""Address"">
</div>

<div class=""fume-main"">
    <main class=""fume-content"" id=""main-content"">
        {body}
    </main>
</div>

<footer id=""fume-bottombar"">
    <a href=""/?page=downloads"" id=""bar-downloads"">No downloads</a>
    {friendsToggle}
</footer>

<div class=""toast-container position-fixed bottom-0 end-0 p-3"" id=""toast-container""></div>

<script src=""/assets/vendor/bootstrap/js/bootstrap.bundle.min.js""></script>
<script src=""/assets/js/fume-ws.js""></script>
<script nonce=""{N}"">
document.getElementById('fume-exit-btn').addEventListener('click', async (e) => {{
    e.preventDefault();
    if (!confirm('Exit FUME completely?')) return;
    try {{ await fetch('/api/exit.php'); }} catch {{}}
    window.close();
}});
function fumeWinMin()   {{ if (window.fumeWS) window.fumeWS.send({{ type: 'window_minimize' }}); }}
function fumeWinClose() {{ if (window.fumeWS) window.fumeWS.send({{ type: 'window_close' }}); }}
function fumeWinMax() {{
    if (window.fumeWS) window.fumeWS.send({{ type: 'window_maximize' }});
}}
document.getElementById('wc-min').addEventListener('click', fumeWinMin);
document.getElementById('wc-max').addEventListener('click', fumeWinMax);
document.getElementById('wc-close').addEventListener('click', fumeWinClose);
</script>
<script src=""/assets/js/tilt.js""></script>
<script src=""/assets/js/cover3d.js""></script>
<script src=""/assets/js/navbar.js""></script>
<script src=""/assets/js/app.js""></script>
<script src=""/assets/js/notifications.js""></script>
<script src=""/assets/js/name-check.js""></script>
{scriptHtml}</body>
</html>
";
    }

    static string AuthTitlebar() => $@"<div class=""fume-auth-titlebar"">
        <button type=""button"" class=""fume-wc-btn"" id=""wc-min"" title=""Minimize""><i class=""bi bi-dash-lg""></i></button>
        <button type=""button"" class=""fume-wc-btn"" id=""wc-max"" title=""Maximize""><i class=""bi bi-app""></i></button>
        <button type=""button"" class=""fume-wc-btn fume-wc-close"" id=""wc-close"" title=""Close""><i class=""bi bi-x-lg""></i></button>
    </div>
    <script nonce=""{N}"">
    for (const [id, type] of [['wc-min', 'window_minimize'], ['wc-max', 'window_maximize'], ['wc-close', 'window_close']]) {{
        document.getElementById(id).addEventListener('click', () => window.fume?.send(type));
    }}
    </script>";

    const string AuthHead = @"<meta charset=""UTF-8"">
    <link href=""/assets/vendor/bootstrap/css/bootstrap.min.css"" rel=""stylesheet"">
    <link href=""/assets/vendor/bootstrap-icons/bootstrap-icons.min.css"" rel=""stylesheet"">
    <link href=""/assets/css/style.css"" rel=""stylesheet"">";

    public static string LoginPage(string error = "", string username = "", bool first = false, string serverUrl = "", bool noServer = false, string lang = "en") => $@"<!DOCTYPE html>
<html lang=""en"" data-bs-theme=""dark"">
<head>
    {AuthHead}
    <title>FUME &mdash; Sign In</title>
</head>
<body class=""fume-auth-page"">
    {AuthTitlebar()}
    <form method=""POST"" action=""/?page=login"" class=""fume-auth-box"">
        <h1>FUME</h1>
        <p class=""subtitle"">{(first ? "Sign in with your server account" : "Sign In")}</p>

        {(error != "" ? $"<div class=\"error\">{E(error)}</div>" : "")}

        {(first ? $@"<div class=""fume-form-row"">
            <label class=""fume-label"" for=""server_url"">Server address</label>
            <input type=""text"" id=""server_url"" name=""server_url"" class=""fume-input"" required value=""{E(serverUrl)}"" placeholder=""http://192.168.0.10:8080"">
        </div>" : "")}

        <div class=""fume-form-row"">
            <label class=""fume-label"" for=""username"">Username</label>
            <input type=""text"" id=""username"" name=""username"" class=""fume-input"" required autofocus{(username != "" ? $" value=\"{E(username)}\"" : "")}>
        </div>

        <div class=""fume-form-row"">
            <label class=""fume-label"" for=""password"">Password</label>
            <input type=""password"" id=""password"" name=""password"" class=""fume-input"" required>
        </div>

        {(noServer ? "" : @"<div class=""fume-form-row"">
            <label style=""color: var(--text-secondary); font-size:12px;"">
                <input type=""checkbox"" name=""remember""> Remember me and sign in to the server
            </label>
        </div>")}

        <button type=""submit"" class=""fume-btn primary"" style=""width:100%; justify-content:center;"">Sign In</button>

        <div class=""fume-auth-actions"">
            <span style=""color: var(--text-muted); font-size: 11px;"">{(first ? "First time here?" : "No account?")}</span>
            <a href=""/?page=register"">{(first ? "Create a new account" : "Register")}</a>
        </div>
    </form>
{(lang == "hu" ? "<script src=\"/assets/js/i18n.js\"></script>\n" : "")}</body>
</html>
";

    public static string RegisterPage(string error, bool first, Dictionary<string, string> v, string lang = "en")
    {
        string V(string k) => E(v.GetValueOrDefault(k, ""));
        var firstFields = first ? $@"<!-- fume-readonly:start -->
        <div class=""fume-form-row"">
            <label class=""fume-label"" for=""mode"">How do you want to use FUME?</label>
            <select id=""mode"" name=""mode"" class=""fume-select"">
                <option value=""full""{(v.GetValueOrDefault("mode") != "read_only" ? " selected" : "")}>Full: friends, chat and cloud saves</option>
                <option value=""read_only""{(v.GetValueOrDefault("mode") == "read_only" ? " selected" : "")}>Read-only: download games without a server account</option>
            </select>
        </div>
        <!-- fume-readonly:end --><div class=""fume-form-row"">
            <label class=""fume-label"" for=""persona"">Display name (shown to other players)</label>
            <input type=""text"" id=""persona"" name=""persona"" class=""fume-input"" value=""{V("persona")}"" maxlength=""32"" placeholder=""Same as username"">
        </div>
        <div class=""fume-form-row"">
            <label class=""fume-label"" for=""server_url"">Server address</label>
            <input type=""text"" id=""server_url"" name=""server_url"" class=""fume-input"" value=""{V("server_url")}"" placeholder=""http://192.168.0.10:8080"">
            <small class=""text-muted-2"">Leave empty to set it later in Settings.</small>
        </div>
        <div class=""fume-form-row"">
            <label class=""fume-label"" for=""language"">Language</label>
            <select id=""language"" name=""language"" class=""fume-select"">
                <option value=""english""{(v.GetValueOrDefault("language") != "hungarian" ? " selected" : "")}>English</option>
                <option value=""hungarian""{(v.GetValueOrDefault("language") == "hungarian" ? " selected" : "")}>Magyar</option>
            </select>
        </div>
        <div class=""fume-form-row"">
            <label class=""fume-label"" for=""download_path"">Games are installed in</label>
            <input type=""text"" id=""download_path"" name=""download_path"" class=""fume-input"" value=""{V("download_path")}"" placeholder=""C:\Games"">
        </div>" : "";
        return $@"<!DOCTYPE html>
<html lang=""en"" data-bs-theme=""dark"">
<head>
    {AuthHead}
    <title>FUME &mdash; Register</title>
</head>
<body class=""fume-auth-page"">
    {AuthTitlebar()}
    <form method=""POST"" action=""/?page=register"" class=""fume-auth-box"">
        <h1>FUME</h1>
        <p class=""subtitle"">{(first ? "Welcome - first start setup" : "Create Account")}</p>

        {(error != "" ? $"<div class=\"error\">{E(error)}</div>" : "")}

        <div class=""fume-form-row"">
            <label class=""fume-label"" for=""username"">Username</label>
            <input type=""text"" id=""username"" name=""username"" class=""fume-input"" required autofocus minlength=""3"">
        </div>

        <div class=""fume-form-row"">
            <label class=""fume-label"" for=""password"">Password</label>
            <input type=""password"" id=""password"" name=""password"" class=""fume-input"" required minlength=""4"">
        </div>

        <div class=""fume-form-row"">
            <label class=""fume-label"" for=""confirm"">Confirm Password</label>
            <input type=""password"" id=""confirm"" name=""confirm"" class=""fume-input"" required minlength=""4"">
        </div>

        <div class=""fume-form-row"">
            <label class=""fume-label"" for=""email"">Email (optional)</label>
            <input type=""email"" id=""email"" name=""email"" class=""fume-input"">
        </div>

        {firstFields}

        <button type=""submit"" class=""fume-btn primary"" style=""width:100%; justify-content:center;"">{(first ? "Finish setup" : "Create Account")}</button>

        <div class=""fume-auth-actions"">
            <span style=""color: var(--text-muted); font-size: 11px;"">{(first ? "Already have an account on a server?" : "Already registered?")}</span>
            <a href=""/?page=login"">Sign In</a>
        </div>
    </form>
{(lang == "hu" ? "<script src=\"/assets/js/i18n.js\"></script>\n" : "")}</body>
</html>
";
    }


    public static string GameList(string selected = "") => $@"<aside class=""fume-gamelist"" id=""gamelist"" data-selected=""{E(selected)}"">
    <input type=""text"" id=""library-search"" class=""fume-input"" placeholder=""Search installed games..."">
    <div class=""fume-filter-tabs"">
        <button data-filter=""all"" class=""active"">All</button>
        <button data-filter=""favorites"">Favorites</button>
        <button data-filter=""recent"">Recently Played</button>
        <button data-filter=""hidden"">Hidden</button>
    </div>
    <!-- fume-kind:start --><select id=""library-kind"" class=""fume-select"" hidden><option value=""game"">Games</option><option value=""tool"">Tools</option><option value="""">All types</option></select><!-- fume-kind:end -->
    <select id=""library-category"" class=""fume-select"" hidden></select>
    <ul id=""gamelist-items""></ul>
</aside>";

    public static string LibraryBody() => $@"<div class=""fume-split"">
{GameList()}
<div class=""fume-split-main"">
<div class=""fume-page-header"">
    <h2>Library</h2>
    <div class=""fume-page-tools"">
        <button class=""fume-btn"" id=""btn-news-toggle"" style=""display:none"" title=""Show server news"">
            <i class=""bi bi-newspaper""></i> News
        </button>
        <a href=""/?page=store"" class=""fume-btn primary""><i class=""bi bi-bag-fill""></i> Black Market</a>
        <button class=""fume-btn"" id=""btn-refresh-library""><i class=""bi bi-arrow-clockwise""></i> Refresh</button>
    </div>
</div>

<div id=""news-banner"" style=""display:none;background:var(--bg-card);border:1px solid var(--accent);border-radius:4px;margin-bottom:14px;overflow:hidden"">
    <div style=""display:flex;align-items:center;justify-content:space-between;padding:8px 14px;background:rgba(26,159,255,.08);border-bottom:1px solid var(--border)"">
        <strong style=""color:var(--accent)""><i class=""bi bi-newspaper""></i> Server News</strong>
        <button class=""fume-btn"" id=""btn-news-close"" style=""padding:2px 10px;font-size:11px"">
            <i class=""bi bi-x""></i> Close
        </button>
    </div>
    <div id=""news-banner-content"" style=""padding:12px 14px;max-height:260px;overflow-y:auto""></div>
</div>

<section id=""library-recent"" hidden>
    <h3 class=""fume-section-title"">Recent</h3>
    <div id=""library-recent-grid"" class=""fume-grid fume-cards""></div>
</section>

<div id=""library-grid"" class=""fume-grid fume-cards"">
    <div class=""fume-empty-state"" id=""library-loading"">
        <i class=""bi bi-arrow-repeat""></i>
        <p>Loading library...</p>
    </div>
</div>

<div id=""library-empty"" class=""fume-empty-state"" style=""display:none;"">
    <i class=""bi bi-collection-play""></i>
    <h3>No games installed</h3>
    <p>Visit the <a href=""/?page=store"">Black Market</a> to download games.</p>
</div>
</div>
</div>
";

    public static string StoreBody(Remote? remote, Db db)
    {
        var offline = remote?.Identity != null
            ? "A different server is answering at this address, so FUME stays offline. Check Settings."
            : "Server is offline. Configure the server URL in Settings.";
        return $@"<div class=""fume-page-header"">
    <h2>Black Market</h2>
</div>

<div id=""store-signin"" class=""fume-offline-banner"" style=""display:{(remote?.NeedsSignIn == true ? "block" : "none")};"">
    <i class=""bi bi-person-lock""></i>
    <span>This server needs a sign-in.</span>
    <a class=""fume-btn primary"" href=""/?page=admin"">Sign in</a>
</div>

<div id=""store-offline"" class=""fume-offline-banner"" style=""display:none;"">
    <i class=""bi bi-exclamation-triangle""></i>
    <span>{E(offline)}</span>
</div>

<div id=""store-featured"" class=""fume-featured"" data-enabled=""{E(db.Get("bm_banner", "1"))}"" hidden></div>

<div class=""fume-sort-bar"">
    <label for=""store-genre"" class=""text-muted-2"">Genre</label>
    <select id=""store-genre"" class=""fume-select"">
        <option value=""all"">All</option>
    </select>
    <label for=""store-collection"" class=""text-muted-2"">Collection</label>
    <select id=""store-collection"" class=""fume-select"">
        <option value="""">Off</option>
    </select>
    <label for=""store-sort"" class=""text-muted-2"">Sort by</label>
    <select id=""store-sort"" class=""fume-select"">
        <option value=""name-asc"">Name A-Z</option>
        <option value=""name-desc"">Name Z-A</option>
        <option value=""year-desc"">Year (newest first)</option>
        <option value=""year-asc"">Year (oldest first)</option>
        <option value=""genre-asc"">Genre A-Z</option>
        <option value=""genre-desc"">Genre Z-A</option>
        <option value=""size-desc"">Size (largest first)</option>
        <option value=""size-asc"">Size (smallest first)</option>
        <option value=""added-desc"">Recently added</option>
    </select>
    <div class=""fume-store-search"">
        <i class=""bi bi-search""></i>
        <input type=""text"" id=""store-search"" class=""fume-input"" placeholder=""Search depot..."" autocomplete=""off"">
    </div>
    <!-- fume-tools:start --><label class=""text-muted-2""><input type=""checkbox"" id=""store-tools""> Show tools</label><!-- fume-tools:end -->
    <span style=""flex:1""></span>
</div>

<div class=""fume-view-switch"">
    <button type=""button"" id=""store-view-grid"" class=""fume-btn"" title=""Grid view""><i class=""bi bi-grid-3x3-gap-fill""></i></button>
    <button type=""button"" id=""store-view-list"" class=""fume-btn"" title=""List view""><i class=""bi bi-list-ul""></i></button>
</div>

<!-- fume-tools:start --><div id=""store-pager-top"" class=""fume-pager"" hidden></div><!-- fume-tools:end -->
<div id=""store-grid"" class=""fume-grid fume-cards"">
    <div class=""fume-empty-state"">
        <i class=""bi bi-arrow-repeat""></i>
        <p>Loading depot...</p>
    </div>
</div>
<div id=""store-pager"" class=""fume-pager"" hidden></div>
";
    }

    public static string NotYetPorted(string page) =>
        $"<div class=\"fume-empty\"><h3>{E(Titles.GetValueOrDefault(page, page))}</h3><p>This page is not yet ported.</p></div>";
}
