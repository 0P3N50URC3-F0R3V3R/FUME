using System.Drawing;
using System.Drawing.Imaging;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Fume;

public static class PagesProfile
{
    static string E(object? s) => H.E(s);
    static string N => Services.Nonce;

    public static string Community(Db db)
    {
        var players = db.All("SELECT * FROM lan_players WHERE last_seen > ? ORDER BY persona_name", Util.Now() - 30);
        var friendCount = db.Count("SELECT COUNT(*) AS n FROM friends");
        string block = players.Count == 0
            ? "<div class=\"fume-empty-state\">\n            <i class=\"bi bi-people\"></i>\n            <h3>No players found</h3>\n            <p>Make sure the beacon is running on this and other clients.</p>\n        </div>"
            : "<table class=\"fume-table\">\n            <thead>\n                <tr>\n                    <th>Persona</th>\n                    <th>Status</th>\n                    <th>Playing</th>\n                    <th>IP</th>\n                    <th></th>\n                </tr>\n            </thead>\n            <tbody>\n" +
              string.Concat(players.Select(p => $@"<tr>
                        <td><a class=""fume-profile-link"" href=""/?page=player&sid={E(p["steam_id"])}""><strong>{E(p["persona_name"])}</strong></a>
                            <br><small class=""text-muted-2"">{E(p["steam_id"])}</small>
                        </td>
                        <td><span class=""fume-status-dot"" data-status=""{E(p["status"])}""></span> {E(p["status"])}</td>
                        <td>{(p.S("current_game") != "" ? E(p["current_game"]) : "<span class=\"text-muted-2\">&mdash;</span>")}</td>
                        <td class=""text-muted-2"">{E(p["ip_address"])}</td>
                        <td>
                            <button class=""fume-btn"" data-add-friend=""{E(p["steam_id"])}"" data-name=""{E(p["persona_name"])}"">
                                <i class=""bi bi-person-plus""></i> Add
                            </button>
                        </td>
                    </tr>")) + "</tbody>\n        </table>";
        var inGame = players.Where(p => p.S("current_game") != "" && p.S("current_appid") is not ("" or "0")).ToList();
        var signature = JsonSerializer.Serialize(JsonSerializer.Serialize(players.Select(p => $"{p.S("steam_id")} {p.S("current_game")}").OrderBy(x => x, StringComparer.Ordinal).ToArray())).Replace("<", "\\u003c");
        var playing = inGame.Count == 0 ? "<div class=\"fume-empty-mini\" style=\"padding:8px 0\">Nobody on the LAN is in a game.</div>"
            : string.Concat(inGame.Select(p => $"<div class=\"fume-playing\"><span class=\"fume-status-dot\" data-status=\"in-game\"></span> <strong>{E(p["persona_name"])}</strong> is playing <strong>{E(p["current_game"])}</strong></div>"));
        return $$"""
<div class="fume-page-header">
    <h2>Community</h2>
    <div class="fume-page-tools">
        <!-- fume-players:start --><a href="/?page=players" class="fume-btn"><i class="bi bi-search"></i> Find players</a><!-- fume-players:end -->
        <a href="/?page=friends" class="fume-btn"><i class="bi bi-person-plus"></i> Manage Friends</a>
        <a href="/?page=chat" class="fume-btn primary"><i class="bi bi-chat-dots"></i> Chat</a>
    </div>
</div>

<div class="flex-row" style="margin-bottom:16px;">
    <div class="fume-card" style="flex:1;">
        <div class="fume-card-title">LAN Players Online</div>
        <h2 style="margin:0; color:var(--accent);">{{players.Count + 1}}</h2>
        <small class="text-muted-2">you and {{players.Count}} discovered via beacon (last 30s)</small>
    </div>
    <div class="fume-card" style="flex:1;">
        <div class="fume-card-title">Friends</div>
        <h2 style="margin:0; color:var(--accent);">{{friendCount}}</h2>
        <small class="text-muted-2">saved contacts</small>
    </div>
</div>

<!-- fume-playing:start -->
<div class="fume-card" id="community-playing" style="margin-bottom:16px;">
    <div class="fume-card-title">Now Playing</div>
    {{playing}}
</div>
<script nonce="{{N}}">
(() => {
    const shown = {{signature}};
    const timer = setInterval(async () => {
        try {
            const j = await fetch('/api/players.php').then(r => r.json());
            if (!j.success) return;
            const now = JSON.stringify(j.players.map(p => `${p.steam_id} ${p.current_game ?? ''}`).sort());
            if (now !== shown) { clearInterval(timer); location.reload(); }
        } catch {}
    }, 5000);
})();
</script>
<!-- fume-playing:end -->
<div class="fume-card">
    <div class="fume-card-title">Players on the LAN</div>
    {{block}}
</div>

<div class="fume-card" style="margin-top:14px;">
    <div class="fume-card-title">Server News</div>
    <div id="server-news-list"><div class="fume-empty-mini" style="padding:16px">Loading...</div></div>
</div>

<script nonce="{{N}}">
function renderNews(news) {
    const el = document.getElementById('server-news-list');
    if (!el) return;
    if (!news || news.length === 0) {
        el.innerHTML = '<div class="fume-empty-mini" style="padding:16px">No news from server.</div>';
        return;
    }
    el.innerHTML = news.map(n => `
        <div data-no-i18n style="border-bottom:1px solid var(--border);padding:12px 0">
            <div style="display:flex;justify-content:space-between;align-items:baseline">
                <strong>${window.fumeEscape(n.title)}</strong>
                <small class="text-muted-2">${new Date(n.created_at*1000).toLocaleDateString()}</small>
            </div>
            <div style="margin:6px 0 0;white-space:pre-wrap;font-size:13px;color:var(--text-secondary)">${window.fumeSanitizeHtml(n.body)}</div>
        </div>
    `).join('');
}

(async () => {
    // Use WS news cache (already pushed by Electron from server) — instant, no HTTP
    if (window.fumeNewsCache && window.fumeNewsCache.length > 0) {
        renderNews(window.fumeNewsCache);
    } else {
        // Fallback: PHP proxy to server
        try {
            const j = await fetch('/api/server_news.php').then(r => r.json());
            renderNews(j.news || []);
        } catch {
            const el = document.getElementById('server-news-list');
            if (el) el.innerHTML = '<div class="fume-empty-mini" style="padding:16px;color:var(--text-muted)">Server offline.</div>';
        }
    }
    // Live updates via WS
    if (window.fumeWS) window.fumeWS.on('news_updated', renderNews);
})();

document.querySelectorAll('[data-add-friend]').forEach(btn => {
    btn.addEventListener('click', async () => {
        const sid  = btn.getAttribute('data-add-friend');
        const name = btn.getAttribute('data-name');
        try {
            const r = await fetch('/api/friend_add.php', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({steam_id: sid, display_name: name}),
            });
            const j = await r.json();
            window.fumeToast(j.success ? 'Friend added' : (j.error || 'Failed'), j.success ? 'success' : 'error');
        } catch (e) {
            window.fumeToast('Network error', 'error');
        }
    });
});
</script>
""";
    }

    static readonly string[] Statuses = ["online", "away", "busy", "invisible", "offline"];

    static string Playtime(Db db)
    {
        var games = ProfileSync.PlayedGames(db);
        if (games.Count == 0) return "<div class=\"fume-empty-mini\">Nothing yet.</div>";
        return "<table class=\"fume-table\">\n    <thead><tr><th>Game</th><th>Playtime</th><th>Last played</th></tr></thead>\n    <tbody>"
            + string.Concat(games.Select(g => $"<tr><td data-no-i18n>{E(g["name"])}</td><td data-no-i18n>{GameUtil.FormatMinutes(g.L("minutes"))}</td><td data-no-i18n>{(g.L("last") > 0 ? PagesMore.FormatDate(g.L("last")) : "\u2014")}</td></tr>"))
            + "</tbody>\n  </table>";
    }

    // Filled by www/assets/js/players.js from the server's player list.
    public static string Players() => """
<div class="fume-page-header">
    <h2>Players</h2>
    <div class="fume-page-tools">
        <input type="search" id="players-q" class="fume-input" maxlength="64" placeholder="Search by name or Steam ID">
    </div>
</div>
<div id="players-status" class="text-muted-2"></div>
<div class="fume-players">
    <div id="players-list" class="fume-card"></div>
    <div id="players-view" class="fume-card" hidden></div>
</div>
""";

    // The Profile tab of Settings, and the profile fields that live in other tabs.
    public static (string Panes, string Script) ProfileParts(Db db, Row? user)
    {
        user ??= [];
        var status = user.SN("status") ?? "online";
        var bg = user.SN("profile_background") ?? "";
        string Sel(bool b) => b ? "selected" : "";
        var stOpts = string.Concat(Statuses.Select(st => $"<option value=\"{st}\" {Sel(status == st)}>{char.ToUpperInvariant(st[0]) + st[1..]}</option>"));
        var lang = db.Get("ui_language", "auto");
        var langOpts = string.Concat(new[] { ("auto", "Automatic (follow Windows)"), ("en", "English"), ("hu", "Magyar") }.Select(x => $"<option value=\"{x.Item1}\" {Sel(lang == x.Item1)}>{x.Item2}</option>"));
        var display = user.Count > 0 ? Identity.DisplayName(user) : "Player";
        var connect = ReadOnly.On(db) ? """
<div class="fume-card" style="margin-bottom:14px;">
            <div class="fume-card-title">Read-only mode</div>
            <p>You download games without a server account. Friends, chat, community and cloud saves are off.</p>
            <p class="text-muted-2">LAN play: players on your network are found automatically. Add VPN addresses under VPN / Custom Broadcast IPs.</p>
            <a class="fume-btn primary" href="/?page=admin"><i class="bi bi-plug"></i> Connect to server</a>
        </div>
""" : "";
        const string save = """<button type="submit" form="profile-form" class="fume-btn primary"><i class="bi bi-save"></i> Save Profile</button>""";
        var panes = $$"""
<div data-pane="profile">
<div class="fume-profile-wrap">
    <div class="fume-profile-left">
        <img src="{{E(Pages.AvatarUrl(user))}}" class="fume-avatar-lg" id="profile-avatar">
        <form id="avatar-form" enctype="multipart/form-data" style="margin-top:12px;">
            <label class="fume-btn" style="display:inline-block; cursor:pointer;">
                <i class="bi bi-upload"></i> Upload Avatar
                <input type="file" name="avatar" accept="image/*" style="display:none;" id="avatar-input">
            </label>
        </form>
        <div style="margin-top:14px; color:var(--text-secondary); font-size:11px;">
            Status: <span class="fume-status-dot" data-status="{{E(status)}}"></span>
            {{E(status)}}
        </div>
    </div>

    <div class="fume-profile-right">
        {{connect}}
        <form id="profile-form">
            <div class="fume-form-row">
                <label class="fume-label">Persona Name</label>
                <input type="text" name="persona_name" class="fume-input" value="{{E(user.SN("persona_name"))}}">
            </div>

            <div class="fume-form-row">
                <label class="fume-label">Email</label>
                <input type="email" name="email" class="fume-input" value="{{E(user.SN("email"))}}">
            </div>

            <div class="fume-form-row">
                <label class="fume-label">Custom Note</label>
                <textarea name="custom_note" class="fume-input" rows="2">{{E(user.SN("custom_note"))}}</textarea>
            </div>

            <div class="fume-form-row">
                <label class="fume-label">Profile Background</label>
                <select name="profile_background" class="fume-select">
                    <option value="default" {{Sel(bg == "default")}}>Default</option>
                    <option value="space"   {{Sel(bg == "space")}}>Space</option>
                    <option value="forest"  {{Sel(bg == "forest")}}>Forest</option>
                    <option value="grid"    {{Sel(bg == "grid")}}>Grid</option>
                </select>
            </div>


            <div class="fume-form-row">
                <label class="fume-label">Current Status</label>
                <select name="status" class="fume-select">
                    {{stOpts}}
                </select>
            </div>



            <!-- fume-maint:start -->
            <div class="fume-form-row">
                <label class="fume-label">Interface language</label>
                <select id="ui-language" class="fume-select" style="max-width:220px">
                    {{langOpts}}
                </select>
            </div>
            <script nonce="{{N}}">
document.getElementById('ui-language').addEventListener('change', async (e) => {
    await fetch('/api/settings_save.php', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ ui_language: e.target.value }) });
    location.reload();
});
            </script>
            <!-- fume-maint:end --><button type="submit" class="fume-btn primary"><i class="bi bi-save"></i> Save Profile</button>
        </form>
        <!-- fume-playtime:start -->
        <div class="fume-card" style="margin-top:14px;" id="profile-playtime">
            <div class="fume-card-title">Playtime per game</div>
            {{Playtime(db)}}
        </div>
        <!-- fume-playtime:end -->
    </div>
</div>
</div>

<div class="fume-card mb-2" data-pane="emulator">
            <div class="fume-card-title">Emulator identity</div>

            <div class="fume-form-row">
                <label class="fume-label">Steam ID</label>
                <div class="flex-row" style="align-items:center;">
                    <input form="profile-form" type="text" name="steam_id" class="fume-input" value="{{E(user.SN("steam_id"))}}" maxlength="17" id="steam-id-field">
                    <button type="button" class="fume-btn" id="randomize-id"><i class="bi bi-shuffle"></i> Randomize</button>
                </div>
            </div>

            <div class="fume-form-row">
                <label class="fume-label">GBE player name</label>
                <input form="profile-form" type="text" name="gbe_name" class="fume-input" maxlength="64" value="{{E(user.SN("gbe_name"))}}" placeholder="{{E(display)}}">
            </div>

            <div class="fume-form-row">
                <label class="fume-label">Epic player name</label>
                <input form="profile-form" type="text" name="epic_name" class="fume-input" maxlength="64" value="{{E(user.SN("epic_name"))}}" placeholder="{{E(display)}}">
            </div>
<!-- fume-epicids:start -->
            <div class="fume-form-row">
                <label class="fume-label">Epic account ID (EpicId)</label>
                <input form="profile-form" type="text" name="emu_epic_id" class="fume-input" maxlength="32" spellcheck="false" data-no-i18n value="{{E(user.SN("emu_epic_id"))}}">
            </div>

            <div class="fume-form-row">
                <label class="fume-label">Epic product user ID (ProductUserId)</label>
                <input form="profile-form" type="text" name="emu_epic_uid" class="fume-input" maxlength="32" spellcheck="false" data-no-i18n value="{{E(user.SN("emu_epic_uid"))}}">
                <small class="text-muted-2">32 hexadecimal characters, used for every game. Empty: a random pair per game.</small>
            </div><!-- fume-epicids:end -->
            {{save}}
</div>

<div class="fume-card mb-2" data-pane="network">
    <div class="fume-card-title">LAN addresses</div>
            <div class="fume-form-row">
                <label class="fume-label">VPN / Custom Broadcast IPs (one per line)</label>
                <textarea form="profile-form" name="vpn_ips" class="fume-input" rows="4" placeholder="10.0.0.1&#10;10.0.0.2">{{E(user.SN("vpn_ips"))}}</textarea>
                <small class="text-muted-2">Written to <code>custom_broadcasts.txt</code> for GBE.</small>
            </div>
            {{save}}
</div>

""";
        var script = $$"""
<script nonce="{{N}}">
document.getElementById('randomize-id').addEventListener('click', () => {
    const base = 76561197960265728n;
    const r = BigInt(Math.floor(Math.random() * 0xFFFFFFFF) + 1);
    document.getElementById('steam-id-field').value = (base + r).toString();
});

document.getElementById('profile-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target).entries());
    const idField = document.getElementById('steam-id-field');
    if (idField.value.trim() !== idField.defaultValue
        && !confirm('Changing the Steam ID: saves tied to the old ID may not be picked up. Continue?')) return;
    try {
        const r = await fetch('/api/profile_update.php', {
            method: 'POST',
            headers: {'Content-Type':'application/json'},
            body: JSON.stringify(data)
        });
        const j = await r.json();
        window.fumeToast(j.success ? 'Profile saved' : (j.error || 'Failed'), j.success ? 'success' : 'error');
        if (j.success) window.fumeSettingsSaved('profile-form');
    } catch (err) { window.fumeToast('Network error', 'error'); }
});

document.getElementById('avatar-input').addEventListener('change', async (e) => {
    if (!e.target.files[0]) return;
    const fd = new FormData();
    fd.append('avatar', e.target.files[0]);
    try {
        const r = await fetch('/api/profile_update.php', {method:'POST', body: fd});
        const j = await r.json();
        window.fumeToast(j.success ? 'Avatar updated' : (j.error || 'Failed'), j.success ? 'success' : 'error');
        if (j.success) setTimeout(() => location.reload(), 600);
    } catch (err) { window.fumeToast('Upload failed', 'error'); }
});
</script>
""";
        return (panes, script);
    }

    // ── profile_update API ──

    static bool IsImage(byte[] b)
    {
        if (b.Length < 12) return false;
        string A(int s, int e) => System.Text.Encoding.Latin1.GetString(b, s, e - s);
        return (b[0] == 0x89 && A(1, 4) == "PNG") || (b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff) || A(0, 3) == "GIF" || A(0, 2) == "BM" || (A(0, 4) == "RIFF" && A(8, 12) == "WEBP");
    }

    static byte[] ToPng(byte[] buf)
    {
        if (buf[0] == 0x89 && buf[1] == 'P') return buf;
        try
        {
            using var ms = new MemoryStream(buf); using var img = Image.FromStream(ms); using var o = new MemoryStream();
            img.Save(o, ImageFormat.Png); return o.ToArray();
        }
        catch { return buf; }
    }

    static string EmuName(string v) => string.Concat(Regex.Replace(v, "[\r\n]+", "").Trim().EnumerateRunes().Take(64).Select(r => r.ToString()));

    static bool IsSteamId(string s) => Regex.IsMatch(s, @"^\d{17}$") && ulong.Parse(s) is >= 76561197960265729UL and <= 76561202255233023UL;

    public static Result ProfileUpdate(Ctx c)
    {
        Result Err(int st, string e) => Result.OfJson(new { success = false, error = e }, st);
        if (c.Method != "POST") return Err(405, "POST required");
        var user = c.User; if (user == null) return Err(401, "Not authenticated");
        try
        {
            if (c.Files.TryGetValue("avatar", out var avatar) && (avatar.Name != "" || avatar.Data.Length > 0))
            {
                if (!IsImage(avatar.Data)) return Err(400, "Invalid image file");
                var dir = Path.Combine(Paths.DataDir, "users", GameUtil.SafeFilename(user.S("username")));
                Directory.CreateDirectory(dir);
                var dst = Path.Combine(dir, "avatar.png");
                File.WriteAllBytes(dst, ToPng(avatar.Data));
                c.Db.Run("UPDATE users SET avatar_path = ? WHERE id = ?", dst, user["id"]);
                Log.Info("Avatar updated for " + user.S("username"));
                _ = c.Svc.Profile?.Sync(avatar: true);
                return Result.OfJson(new { success = true, avatar = "/data_proxy.php?type=avatar&u=" + System.Net.WebUtility.UrlEncode(user.S("username")) });
            }
            var sets = new List<string>(); var ps = new List<object?>();
            foreach (var f in new[] { "persona_name", "email", "custom_note", "vpn_ips", "status", "profile_background" })
            {
                if (!c.HasField(f)) continue;
                sets.Add($"{f} = ?");
                var v = c.Field(f);
                if (f == "persona_name") { var tmp = new Row(); tmp["persona_name"] = v; tmp["username"] = user["username"]; v = Identity.DisplayName(tmp); }
                ps.Add(v);
            }
            foreach (var f in new[] { "gbe_name", "epic_name" }) if (c.HasField(f)) { sets.Add($"{f} = ?"); ps.Add(EmuName(c.Field(f))); }
            foreach (var f in new[] { "emu_epic_id", "emu_epic_uid" })
            {
                if (!c.HasField(f)) continue;
                var id = c.Field(f).Trim().ToLowerInvariant();
                if (id != "" && !System.Text.RegularExpressions.Regex.IsMatch(id, "^[0-9a-f]{32}$")) return Err(400, "Epic IDs must be 32 hexadecimal characters");
                sets.Add($"{f} = ?"); ps.Add(id);
            }
            if (c.HasField("steam_id"))
            {
                var sid = c.Field("steam_id").Trim();
                if (sid != user.S("steam_id"))
                {
                    if (!IsSteamId(sid)) return Err(400, "Steam ID must be a 17-digit SteamID64");
                    if (c.Db.Any("SELECT 1 FROM users WHERE steam_id = ? AND id != ?", sid, user["id"])) return Err(400, "Steam ID already used");
                }
                sets.Add("steam_id = ?"); ps.Add(sid);
            }
            if (sets.Count == 0) return Err(400, "No fields to update");
            ps.Add(user["id"]);
            c.Db.Run($"UPDATE users SET {string.Join(", ", sets)} WHERE id = ?", [.. ps]);
            Log.Info("Profile updated: " + user.S("username"));
            _ = c.Svc.Profile?.Sync();
            return Result.OfJson(new { success = true });
        }
        catch (Exception e) { Log.Error("api/profile_update: " + e.Message); return Err(500, e.Message); }
    }
}
