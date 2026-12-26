using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Fume;

public static class PagesSettings
{
    static string E(object? s) => H.E(s);
    static string N => Services.Nonce;

    static readonly string[] Languages =
    [
        "english", "german", "french", "spanish", "russian", "schinese", "tchinese", "japanese", "koreana", "polish",
        "portuguese", "italian", "dutch", "hungarian", "czech", "danish", "finnish", "norwegian", "swedish", "romanian", "turkish",
    ];

    static readonly (string id, string label, string icon)[] Tabs =
    [("profile", "Profile", "bi-person"), ("emulator", "Emulator", "bi-controller"), ("network", "Network", "bi-wifi"),
     ("general", "General", "bi-gear"), ("updates", "Updates", "bi-arrow-repeat")];

    public static string Body(Services svc, Db db, Row? user, string? tab = null)
    {
        var active = Tabs.Any(t => t.id == tab) ? tab : "profile";
        var nav = string.Concat(Tabs.Select(t => $"<button type=\"button\" data-tab=\"{t.id}\"><i class=\"bi {t.icon}\"></i> {t.label}</button>"));
        var (profilePanes, profileScript) = PagesProfile.ProfileParts(db, user);
        string S(string key, string def = "") => db.Get(key, def);
        string Sel(string key, string def, string value, string attr) => S(key, def) == value ? attr : "";
        var hotkey = S("fume_overlay_hotkey", "F9");
        var personas = db.All("SELECT id, username, persona_name, steam_id, is_active FROM users ORDER BY id");
        var mismatch = svc.Remote?.Identity;
        var seenText = mismatch == null || mismatch.Seen == "" ? "no identity sent" : mismatch.Seen;
        var identity = mismatch == null ? "" : $@"<!-- fume-identity:start -->
<div class=""fume-card mb-2"" id=""fume-identity-warning"" style=""border:1px solid var(--red)"">
    <div class=""fume-card-title"" style=""color:var(--red)""><i class=""bi bi-shield-exclamation""></i> Server identity changed</div>
    <p>A different server is answering at <strong>{E(mismatch.Url)}</strong>. FUME treats it as offline: nothing is downloaded or synced from it.
    This is expected only if the server was reinstalled or replaced. Otherwise another machine may be impersonating it.</p>
    <p class=""text-muted-2"">Pinned: <code>{E(mismatch.Pinned)}</code><br>Now: <code>{E(seenText)}</code></p>
    <button type=""button"" class=""fume-btn danger"" id=""fume-trust-server"" data-seen=""{E(mismatch.Seen)}"">Trust new server identity</button>
    <script nonce=""{N}"">
    document.getElementById('fume-trust-server').addEventListener('click', async (e) => {{
        if (!confirm('Trust the server that is answering now? Only do this if you know it was reinstalled or replaced.')) return;
        const r = await fetch('/api/server_identity.php', {{
            method: 'POST',
            headers: {{'Content-Type':'application/json'}},
            body: JSON.stringify({{ action: 'trust', seen: e.target.dataset.seen }})
        }});
        const j = await r.json();
        if (j.success) window.location.reload(); else window.fumeToast(j.error || 'Failed', 'error');
    }});
    </script>
</div>
<!-- fume-identity:end -->
";
        var cur = S("language");
        var langOpts = string.Concat(Languages.Select(l => $"<option value=\"{l}\" {(cur == l ? "selected" : "")}>{char.ToUpperInvariant(l[0]) + l[1..]}</option>"));
        var startOpts = string.Concat(new[] { ("nothing", "Do nothing"), ("minimize", "Minimize to taskbar"), ("tray", "Minimize to tray"), ("exit", "Close FUME") }
            .Select(o => $"<option value=\"{o.Item1}\" {(S("game_start_action", "nothing") == o.Item1 ? "selected" : "")}>{o.Item2}</option>"));
        var personaRows = string.Concat(personas.Select(p => $@"<tr>
                    <td>{E(p["username"])}</td>
                    <td>{E(p["persona_name"])}</td>
                    <td class=""text-muted-2"">{E(p["steam_id"])}</td>
                    <td>{(p.L("is_active") != 0 ? "<span class=\"text-green\">Yes</span>" : "No")}</td>
                </tr>"));
        return $$"""
<div class="fume-page-header">
    <h2>Settings</h2>
</div>

{{identity}}<div class="fume-settings" id="fume-settings" data-active="{{active}}">
<nav class="fume-settings-nav">
    {{nav}}
</nav>
<div class="fume-settings-body">
{{profilePanes}}
<form id="settings-form">

<div class="fume-card mb-2" data-pane="general">
    <div class="fume-card-title">General</div>
    <div class="fume-form-row">
        <label class="fume-label">Server URL</label>
        <input type="text" name="server_url" class="fume-input" value="{{E(S("server_url",""))}}">
        <small class="text-muted-2">URL of the FUME server (depot host).</small>
        <!-- fume-discover:start -->
        <div style="margin-top:8px;">
            <button type="button" class="fume-btn" id="fume-find-server"><i class="bi bi-search"></i> Find server</button>
            <div id="fume-server-results"></div>
        </div>
        <script nonce="{{N}}">
        document.getElementById('fume-find-server').addEventListener('click', async function() {
            const button = document.getElementById('fume-find-server');
            const results = document.getElementById('fume-server-results');
            const input = document.querySelector('#settings-form input[name="server_url"]');
            button.disabled = true;
            results.replaceChildren();
            try {
                const r = await fetch('/api/discover.php');
                const j = await r.json();
                if (!j.success) {
                    window.fumeToast(j.error || 'Failed', 'error');
                } else if (j.servers.length === 0) {
                    window.fumeToast('No server found on the network', 'error');
                } else {
                    // Anyone on the LAN can answer: the user picks, by name and address.
                    for (const server of j.servers) {
                        const pick = document.createElement('button');
                        pick.type = 'button';
                        pick.className = 'fume-btn';
                        pick.style = 'display:block;margin-top:6px;';
                        pick.textContent = server.name + ' (' + server.url + ')';
                        pick.addEventListener('click', () => { input.value = server.url; });
                        results.appendChild(pick);
                    }
                }
            } catch (err) {
                window.fumeToast('Network error: ' + err.message, 'error');
            } finally {
                button.disabled = false;
            }
        });
        </script>
        <!-- fume-discover:end -->
    </div>
    <div class="fume-form-row">
        <label class="fume-label">Start page</label>
        <select name="start_page" class="fume-select" style="max-width:260px;">
            <option value="library"   {{Sel("start_page","library","library","selected")}}>Library</option>
            <option value="store"     {{Sel("start_page","library","store","selected")}}>Black Market</option>
            <option value="community" {{Sel("start_page","library","community","selected")}}>Community</option>
            <option value="friends"   {{Sel("start_page","library","friends","selected")}}>Friends</option>
            <option value="chat"      {{Sel("start_page","library","chat","selected")}}>Chat</option>
            <option value="downloads" {{Sel("start_page","library","downloads","selected")}}>Downloads</option>
        </select>
        <small class="text-muted-2">The page shown when FUME opens and after signing in.</small>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">Log files to keep</label>
        <input type="number" name="log_max_files" class="fume-input" min="1" max="100" style="max-width:100px" value="{{S("log_max_files","10")}}">
        <small class="text-muted-2">The oldest log files are deleted at start.</small>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="dev_mode" value="0">
            <input type="checkbox" name="dev_mode" value="1" {{Sel("dev_mode","0","1","checked")}}>
            Developer Mode (developer shortcuts)
        </label>
    </div>
    <!-- fume-maint:start -->
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="auto_sync" value="0">
            <input type="checkbox" name="auto_sync" value="1" {{Sel("auto_sync","1","1","checked")}}>
            Sync games automatically at startup when the depot server is available
        </label>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="auto_resume" value="0">
            <input type="checkbox" name="auto_resume" value="1" {{Sel("auto_resume","1","1","checked")}}>
            Resume downloads by themselves when the connection or server comes back
        </label>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="keepalive" value="0">
            <input type="checkbox" name="keepalive" value="1" {{Sel("keepalive","1","1","checked")}}>
            Keep the server connection alive and reconnect when it drops
        </label>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="bm_banner" value="0">
            <input type="checkbox" name="bm_banner" value="1" {{Sel("bm_banner","1","1","checked")}}>
            Show the rotating banner in the Black Market
        </label>
    </div>
    <!-- fume-maint:end -->
</div>

<div class="fume-card mb-2" style="margin-top:14px;" data-pane="general">
    <div class="fume-card-title">Downloads</div>
    <!-- fume-locations:start -->
    <div class="fume-form-row">
        <label class="fume-label">Install folders</label>
        <div id="install-locations"></div>
        <button type="button" class="fume-btn" id="btn-add-location" style="margin-top:6px;"><i class="bi bi-folder-plus"></i> Add folder (Browse)</button>
        <small class="text-muted-2">New games go to the default folder unless you pick another. Removing a folder here deletes nothing.</small>
    </div>
    <script nonce="{{N}}">
    (function () {
        const box = document.getElementById('install-locations');

        async function show() {
            const j = await (await fetch('/api/locations.php')).json();
            if (!j.success) return;
            box.replaceChildren(...j.locations.map((l) => {
                const row = document.createElement('div');
                row.className = 'fume-location';
                row.style = 'display:flex;align-items:center;gap:8px;padding:4px 0;';
                const label = document.createElement('span');
                label.style = 'flex:1;word-break:break-all;';
                const free = l.free === null ? 'drive not available' : (l.free / 1073741824).toFixed(1) + ' GB free';
                label.textContent = l.path + ' (' + free + ')' + (l.default ? ' - default' : '');
                row.append(label);
                if (!l.default) row.append(button('Set default', 'default', l.path), button('Remove', 'remove', l.path));
                return row;
            }));
        }

        function button(text, action, path) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'fume-btn';
            b.textContent = text;
            b.addEventListener('click', async () => {
                const r = await fetch('/api/locations.php', {
                    method: 'POST',
                    headers: {'Content-Type':'application/json'},
                    body: JSON.stringify({ action, path })
                });
                const j = await r.json();
                if (!j.success) window.fumeToast(j.error || 'Failed', 'error');
                await show();
            });
            return b;
        }

        document.getElementById('btn-add-location').addEventListener('click', async () => {
            const r = await window.fume.addLocation();
            if (!r.ok && r.error !== 'Cancelled') window.fumeToast(r.error, 'error');
            await show();
        });
        show();
    })();
    </script>
    <!-- fume-locations:end -->
</div>

<div class="fume-card mb-2" style="margin-top:14px;" data-pane="network">
    <div class="fume-card-title">LAN Discovery</div>
    <div class="fume-form-row">
        <label class="fume-label">Beacon Port</label>
        <input type="number" name="beacon_port" class="fume-input" value="{{E(S("beacon_port","47585"))}}">
    </div>
    <div class="fume-form-row">
        <label class="fume-label">Broadcast Interval (seconds)</label>
        <input type="number" name="beacon_interval" class="fume-input" min="1" max="60" value="{{E(S("beacon_interval","3"))}}">
    </div>
</div>

<div class="fume-card mb-2" style="margin-top:14px;" data-pane="emulator">
    <div class="fume-card-title">Goldberg Emulator — Global Defaults</div>
    <small class="text-muted-2" style="display:block;margin-bottom:10px;">These apply to all games. Per-game overrides can be set via Library → right-click → Properties.</small>
    <div class="fume-form-row">
        <label class="fume-label">Language</label>
        <select name="language" class="fume-select">
            {{langOpts}}
        </select>
    </div>

    <div class="fume-card-subtitle" style="margin-top:8px;font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--text-secondary);">Network</div>
    <div class="fume-form-row">
        <label class="fume-label">GBE Listen Port</label>
        <input type="number" name="gbe_listen_port" class="fume-input" value="{{E(S("gbe_listen_port","47584"))}}" min="1024" max="65535">
        <small class="text-muted-2">Port GBE listens on for LAN multiplayer (default 47584). All players must use the same port.</small>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="gbe_offline" value="0">
            <input type="checkbox" name="gbe_offline" value="1" {{Sel("gbe_offline","0","1","checked")}}>
            Offline Mode (pretend Steam is offline — some games require this)
        </label>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="gbe_disable_networking" value="0">
            <input type="checkbox" name="gbe_disable_networking" value="1" {{Sel("gbe_disable_networking","0","1","checked")}}>
            Disable GBE Networking (disables lobbies and Steam networking interfaces)
        </label>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="gbe_disable_lobby_creation" value="0">
            <input type="checkbox" name="gbe_disable_lobby_creation" value="1" {{Sel("gbe_disable_lobby_creation","0","1","checked")}}>
            Disable Lobby Creation
        </label>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="gbe_disable_lan_only" value="0">
            <input type="checkbox" name="gbe_disable_lan_only" value="1" {{Sel("gbe_disable_lan_only","0","1","checked")}}>
            Disable LAN-Only Restriction (allow external HTTP requests from game)
        </label>
    </div>

    <div class="fume-card-subtitle" style="margin-top:14px;font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--text-secondary);">General</div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="gbe_enable_account_avatar" value="0">
            <input type="checkbox" name="gbe_enable_account_avatar" value="1" {{Sel("gbe_enable_account_avatar","1","1","checked")}}>
            Enable Account Avatar
        </label>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="gbe_new_app_ticket" value="0">
            <input type="checkbox" name="gbe_new_app_ticket" value="1" {{Sel("gbe_new_app_ticket","1","1","checked")}}>
            New App Ticket (modern auth ticket format — disable for very old games)
        </label>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="gbe_gc_token" value="0">
            <input type="checkbox" name="gbe_gc_token" value="1" {{Sel("gbe_gc_token","1","1","checked")}}>
            Game Coordinator Token (embed GC token inside auth ticket)
        </label>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="gbe_record_playtime" value="0">
            <input type="checkbox" name="gbe_record_playtime" value="1" {{Sel("gbe_record_playtime","1","1","checked")}}>
            Record Playtime (saves playtime.txt in GSE Saves folder)
        </label>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="gbe_enable_voice_chat" value="0">
            <input type="checkbox" name="gbe_enable_voice_chat" value="1" {{Sel("gbe_enable_voice_chat","0","1","checked")}}>
            Enable Experimental Voice Chat (may cause crashes or performance drop)
        </label>
    </div>

    <div class="fume-card-subtitle" style="margin-top:14px;font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--text-secondary);">Overlay</div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="gbe_disable_overlay" value="0">
            <input type="checkbox" name="gbe_disable_overlay" value="1" {{Sel("gbe_disable_overlay","0","1","checked")}}>
            Disable Overlay (global — can be overridden per-game)
        </label>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">Overlay Hotkey</label>
        <input type="text" name="gbe_overlay_hotkey" class="fume-input" value="{{E(S("gbe_overlay_hotkey","SHIFT+TAB"))}}" style="max-width:180px;">
        <small class="text-muted-2">e.g. SHIFT+TAB, F12</small>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">Hook Delay (seconds)</label>
        <input type="number" name="gbe_overlay_hook_delay" class="fume-input" min="0" max="30" value="{{E(S("gbe_overlay_hook_delay","3"))}}" style="max-width:100px;">
        <small class="text-muted-2">Seconds to wait before hooking renderer (increase if overlay crashes)</small>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="gbe_overlay_achievement_notif" value="0">
            <input type="checkbox" name="gbe_overlay_achievement_notif" value="1" {{Sel("gbe_overlay_achievement_notif","1","1","checked")}}>
            Show Achievement Notifications in Overlay
        </label>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="gbe_overlay_friend_notif" value="0">
            <input type="checkbox" name="gbe_overlay_friend_notif" value="1" {{Sel("gbe_overlay_friend_notif","1","1","checked")}}>
            Show Friend Notifications in Overlay
        </label>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="gbe_show_console" value="0">
            <input type="checkbox" name="gbe_show_console" value="1" {{Sel("gbe_show_console","0","1","checked")}}>
            Show GBE Console Window in Game
        </label>
    </div>
</div>

<!-- fume-save-sync:start -->
<div class="fume-card mb-2" style="margin-top:14px;" data-pane="general">
    <div class="fume-card-title">Game Saves</div>
    <div class="fume-form-row">
        <label class="fume-label">Back up saves after playing</label>
        <select name="save_sync" class="fume-select" style="max-width:260px;"{{(ReadOnly.On(db) ? " disabled" : "")}}>
            <option value="local"  {{Sel("save_sync","local","local","selected")}}>On this PC</option>
            <option value="server" {{Sel("save_sync","local","server","selected")}}>On the server</option>
            <option value="both"   {{Sel("save_sync","local","both","selected")}}>On this PC and the server</option>
        </select>
        <small class="text-muted-2">The server needs your server account to be signed in. A copy is always kept on this PC before saves are overwritten.</small>
        {{(ReadOnly.On(db) ? "<small class=\"text-muted-2\">Cloud saves are off in read-only mode.</small>" : "")}}
    </div>
</div>
<!-- fume-save-sync:end -->

<!-- fume-cover3d:start -->
<div class="fume-card mb-2" style="margin-top:14px;" data-pane="profile">
    <div class="fume-card-title">Appearance</div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="cover_3d" value="0">
            <input type="checkbox" name="cover_3d" value="1" {{Sel("cover_3d","1","1","checked")}}>
            3D cover effect
        </label>
        <small class="text-muted-2">Colours in cover art move with the mouse. Off while Windows animations are turned off.</small>
    </div>

    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="full_motion" value="0">
            <input type="checkbox" name="full_motion" value="1" {{Sel("full_motion","0","1","checked")}}>
            Keep 3D and fade effects when Windows animations are off
        </label>
    </div>
</div>
<!-- fume-cover3d:end -->

<!-- fume-notif-sound:start -->
<div class="fume-card mb-2" style="margin-top:14px;" data-pane="profile">
    <div class="fume-card-title">Notifications</div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="notif_sound" value="0">
            <input type="checkbox" name="notif_sound" value="1" {{Sel("notif_sound","1","1","checked")}}>
            Play a sound when a notification arrives
        </label>
    </div>
</div>
<!-- fume-notif-sound:end -->

<!-- fume-updates:start -->
<div class="fume-card mb-2" style="margin-top:14px;" id="fume-updates" data-pane="updates">
    <div class="fume-card-title">Updates</div>
    <div class="fume-form-row">
        <label class="fume-label">Installed version</label>
        <span data-no-i18n id="update-current">{{UpdateService.Version}}</span>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">Updates</label>
        <select name="update_mode" class="fume-select" style="max-width:260px;">
            <option value="auto" {{Sel("update_mode","ask","auto","selected")}}>Auto</option>
            <option value="ask" {{Sel("update_mode","ask","ask","selected")}}>Ask</option>
            <option value="ignore" {{Sel("update_mode","ask","ignore","selected")}}>Ignore</option>
            <option value="off" {{Sel("update_mode","ask","off","selected")}}>Off</option>
        </select>
        <small class="text-muted-2">Checked when FUME starts. Auto installs at once, Ask lets you decide, Ignore only shows it here, Off never checks by itself.</small>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="update_prerelease" value="0">
            <input type="checkbox" name="update_prerelease" value="1" {{Sel("update_prerelease","0","1","checked")}}>
            Include pre-releases
        </label>
    </div>
    <div class="fume-form-row" style="display:flex;gap:8px">
        <button type="button" class="fume-btn" id="update-check"><i class="bi bi-arrow-repeat"></i> Check now</button>
        <button type="button" class="fume-btn primary" id="update-install" style="display:none"><i class="bi bi-download"></i> Install and restart</button>
    </div>
    <div id="update-status" class="text-muted-2"></div>
</div>
<!-- fume-updates:end -->

<div class="fume-card mb-2" style="margin-top:14px;" data-pane="general">
    <div class="fume-card-title">Window Behavior</div>
    <div class="fume-form-row">
        <label class="fume-label">When pressing Close (✕)</label>
        <select name="close_behavior" class="fume-select" style="max-width:260px;">
            <option value="tray"  {{Sel("close_behavior","tray","tray","selected")}}>Minimize to tray (keep running)</option>
            <option value="exit"  {{Sel("close_behavior","tray","exit","selected")}}>Exit FUME completely</option>
        </select>
    </div>
    <!-- fume-maint:start -->
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="hidden" name="remember_window" value="0">
            <input type="checkbox" name="remember_window" value="1" {{Sel("remember_window","1","1","checked")}}>
            Remember window size and position
        </label>
        <small class="text-muted-2">Includes maximized state and popup windows. A window left on a disconnected monitor moves back to the main one.</small>
    </div>
    <div class="fume-form-row">
        <label class="fume-label">When a game starts</label>
        <select name="game_start_action" class="fume-select" style="max-width:260px;">
            {{startOpts}}
        </select>
    </div>
    <div class="fume-form-row" style="display:flex;gap:8px">
        <button type="button" class="fume-btn" id="btn-clear-cache"><i class="bi bi-eraser"></i> Empty cache and IndexedDB</button>
        <button type="button" class="fume-btn" id="btn-reset-client"><i class="bi bi-exclamation-triangle"></i> Reset the whole client</button>
    </div>
    <script nonce="{{N}}">
document.getElementById('btn-clear-cache').addEventListener('click', async () => {
    if (!confirm('Empty the cache and IndexedDB?')) return;
    const r = await window.fume?.clearCache();
    window.fumeToast(r?.ok ? 'Cache emptied' : 'Could not empty the cache', r?.ok ? 'success' : 'error');
});
document.getElementById('btn-reset-client').addEventListener('click', () => window.fume?.resetClient());
    </script>
    <!-- fume-maint:end -->
</div>

<div class="fume-card mb-2" style="margin-top:14px;" data-pane="general">
    <div class="fume-card-title">FUME Overlay</div>
    <small class="text-muted-2" style="display:block;margin-bottom:10px;">Global hotkey to show/hide FUME on top of any running game. Works in borderless windowed and most fullscreen games.</small>
    <div class="fume-form-row">
        <label class="fume-label">
            <input type="checkbox" id="fume-overlay-enabled" {{(hotkey != "" ? "checked" : "")}}>
            Enable overlay hotkey
        </label>
    </div>
    <div class="fume-form-row" id="fume-overlay-hotkey-row" {{(hotkey == "" ? "style=\"display:none\"" : "")}}>
        <label class="fume-label">Hotkey</label>
        <input type="text" name="fume_overlay_hotkey" id="fume-overlay-hotkey" class="fume-input"
               value="{{E(hotkey)}}"
               style="max-width:180px;" placeholder="F9">
        <small class="text-muted-2">Examples: F9, Ctrl+Shift+G, F10 — Save to apply.</small>
    </div>
    <script nonce="{{N}}">
    document.getElementById('fume-overlay-enabled').addEventListener('change', function() {
        const row = document.getElementById('fume-overlay-hotkey-row');
        const input = document.getElementById('fume-overlay-hotkey');
        row.style.display = this.checked ? '' : 'none';
        if (!this.checked) input.value = '';
    });
    </script>
</div>

<div class="fume-card mb-2" style="margin-top:14px;" data-pane="emulator">
    <div class="fume-card-title">Account / Personas</div>
    <table class="fume-table">
        <thead>
            <tr><th>Username</th><th>Persona</th><th>Steam ID</th><th>Active</th></tr>
        </thead>
        <tbody>
            {{personaRows}}
        </tbody>
    </table>
    <small class="text-muted-2">To add a persona, register a new account from the login screen.</small>
</div>

<div style="margin-top:18px;">
    <button type="submit" class="fume-btn primary"><i class="bi bi-save"></i> Save Settings</button>
</div>
</form>
</div>
</div>

{{profileScript}}
<script nonce="{{N}}">
document.getElementById('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const data = {};
    for (const [k, v] of fd.entries()) data[k] = v;
    try {
        const r = await fetch('/api/settings_save.php', {
            method: 'POST',
            headers: {'Content-Type':'application/json'},
            body: JSON.stringify(data)
        });
        const j = await r.json();
        window.fumeToast(j.success ? 'Settings saved' : (j.error || 'Failed'), j.success ? 'success' : 'error');
        if (j.success) window.fumeSettingsSaved?.('settings-form');
        if (j.success) window.fumeCheckName?.();
        if (j.success && data.server_url && window.fumeNotifyServerUrlChanged) {
            window.fumeNotifyServerUrlChanged(data.server_url);
        }
        if (j.success && window.fumeNotifyOverlayHotkeyChanged) {
            window.fumeNotifyOverlayHotkeyChanged(data.fume_overlay_hotkey || '');
        }
        if (j.success && window.fumeWS) {
            window.fumeWS.send({ type: 'set_close_behavior', behavior: data.close_behavior || 'tray' });
        }
    } catch (err) { window.fumeToast('Network error: ' + err.message, 'error'); }
});
</script>
""";
    }

    // ── settings_save ──

    static readonly HashSet<string> Allowed =
    [
        "server_url", "language", "theme", "save_sync", "cover_3d", "notif_sound",
        "beacon_port", "beacon_interval", "dev_mode", "bm_banner", "auto_resume", "keepalive", "ui_language",
        "gbe_disable_overlay", "gbe_show_console",
        "gbe_listen_port", "gbe_offline", "gbe_disable_networking",
        "gbe_disable_lobby_creation", "gbe_disable_lan_only",
        "gbe_enable_account_avatar", "gbe_new_app_ticket", "gbe_gc_token",
        "gbe_record_playtime", "gbe_enable_voice_chat",
        "gbe_overlay_hotkey", "gbe_overlay_hook_delay", "fume_overlay_hotkey", "close_behavior", "game_start_action", "remember_window", "auto_sync",
        "gbe_overlay_achievement_notif", "gbe_overlay_friend_notif", "update_mode", "update_prerelease", "full_motion", "log_max_files", "start_page",
    ];

    public static Result Save(Ctx c)
    {
        Result Err(int st, string e) => Result.OfJson(new { success = false, error = e }, st);
        if (c.Method != "POST") return Err(405, "POST required");
        if (c.User == null) return Err(401, "Not authenticated");
        var input = new Dictionary<string, string>();
        if (c.Json is { ValueKind: System.Text.Json.JsonValueKind.Object } j)
            foreach (var p in j.EnumerateObject()) input[p.Name] = p.Value.ValueKind switch { System.Text.Json.JsonValueKind.String => p.Value.GetString()!, System.Text.Json.JsonValueKind.True => "1", System.Text.Json.JsonValueKind.False or System.Text.Json.JsonValueKind.Null => "", _ => p.Value.ToString() };
        else foreach (var kv in c.Form) input[kv.Key] = kv.Value;
        if (input.Count == 0) return Err(400, "No settings provided");
        if (input.TryGetValue("server_url", out var typed) && typed.Contains('\\')) input["server_url"] = Remote.TidyUrl(typed);
        if (input.TryGetValue("server_url", out var url) && !Remote.IsServerUrl(url)) return Err(400, "Server URL must start with http:// or https://");
        if (input.TryGetValue("log_max_files", out var lm) && !System.Text.RegularExpressions.Regex.IsMatch(lm, @"^([1-9]\d?|100)$")) return Err(400, "Log files to keep must be 1 to 100");
        if (input.TryGetValue("start_page", out var sp) && !Routes.StartPages.Contains(sp)) return Err(400, "Unknown start page");
        if (input.TryGetValue("update_mode", out var um) && um is not ("auto" or "ask" or "ignore" or "off")) return Err(400, "Updates must be auto, ask, ignore, off");
        if (input.TryGetValue("update_prerelease", out var up) && up is not ("0" or "1")) return Err(400, "Pre-releases must be 0 or 1");
        try
        {
            c.Db.Tx(() =>
            {
                static string Bare(string u) => u.Trim().TrimEnd('/');
                if (input.TryGetValue("server_url", out var su) && Bare(su) != Bare(c.Db.Get("server_url", ""))) { c.Db.Set("server_id", ""); c.Db.Set("server_id_url", ""); }
                foreach (var (k, v) in input) if (Allowed.Contains(k)) c.Db.Set(k, v);
            });
            if (input.TryGetValue("server_url", out var u2)) { try { c.Svc.Remote?.SetUrl(u2); } catch { } }
            if (input.TryGetValue("fume_overlay_hotkey", out var hk)) c.Svc.Desktop?.RegisterHotkeyAsync(hk.Trim());
            if (input.TryGetValue("close_behavior", out var cb)) c.Svc.Desktop?.SetBehavior(cb);
            Log.Info("Settings saved: " + string.Join(",", input.Keys.Where(Allowed.Contains)));
            return Result.OfJson(new { success = true });
        }
        catch (Exception e) { Log.Error("api/settings_save: " + e.Message); return Err(500, e.Message); }
    }
}
