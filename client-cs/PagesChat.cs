using System.Text.Json;

namespace Fume;

public static class PagesChat
{
    static string E(object? s) => H.E(s);
    static string N => Services.Nonce;

    static string Json(string s) => JsonSerializer.Serialize(s, new JsonSerializerOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.Default }).Replace("/", "\\/");

    public static string Chat(Db db, Dictionary<string, string> q)
    {
        var friends = db.All("SELECT * FROM friends ORDER BY is_pinned DESC, display_name");
        var lan = db.All("SELECT steam_id, persona_name, status, current_appid, current_game, ip_address FROM lan_players WHERE last_seen > ? ORDER BY persona_name", Util.Now() - 60);
        var friendIds = friends.Select(f => f.S("steam_id")).ToHashSet();
        var lanOnly = lan.Where(p => !friendIds.Contains(p.S("steam_id"))).ToList();
        var lanById = lan.GroupBy(p => p.S("steam_id")).ToDictionary(g => g.Key, g => g.First());
        var initWith = q.GetValueOrDefault("with", "").Trim(); var initName = q.GetValueOrDefault("name", "").Trim();

        var fb = friends.Count == 0 ? "<div class=\"fume-empty-mini\">No friends added</div>" : string.Concat(friends.Select(f =>
        {
            var extra = lanById.TryGetValue(f.S("steam_id"), out var l) ? $" data-ip=\"{E(l["ip_address"])}\" data-appid=\"{E(l["current_appid"])}\"" : "";
            return $@"<div class=""fume-contact""
                 data-sid=""{E(f["steam_id"])}""
                 data-name=""{E(f["display_name"])}""{extra}>
                <img class=""fume-avatar-sm"" src=""/assets/img/default_avatar.png"" alt="""">
                <div>
                    <div class=""fume-contact-name"" data-no-i18n>{E(f["display_name"])}</div>
                    <div class=""fume-contact-meta"">friend</div>
                </div>
            </div>";
        }));
        var lb = lanOnly.Count == 0 ? "<div class=\"fume-empty-mini\">No LAN players</div>" : string.Concat(lanOnly.Select(p =>
        {
            var game = p.S("current_game") is { Length: > 0 } and not "0" ? $"<i class=\"bi bi-controller\" style=\"font-size:10px\"></i>\n                            {E(p["current_game"])}" : "on LAN";
            return $@"<div class=""fume-contact""
                 data-sid=""{E(p["steam_id"])}""
                 data-name=""{E(p["persona_name"])}""
                 data-ip=""{E(p["ip_address"])}""
                 data-appid=""{E(p["current_appid"])}"">
                <img class=""fume-avatar-sm"" src=""/assets/img/default_avatar.png"" alt="""">
                <div>
                    <div class=""fume-contact-name"" data-no-i18n>
                        <span class=""fume-status-dot"" data-status=""{E(p["status"])}""></span>
                        {E(p["persona_name"])}
                    </div>
                    <div class=""fume-contact-meta"">
                        {game}
                    </div>
                </div>
            </div>";
        }));
        var solo = q.GetValueOrDefault("popup") == "1" && q.ContainsKey("with");
        var init = solo || initWith != "" ? $"<script nonce=\"{N}\">{(solo ? "window.__chatSolo = true; " : "")}window.__chatInitWith = {Json(initWith)}; window.__chatInitName = {Json(initName)};</script>\n" : "";
        return $$"""
<div class="fume-page-header">
    <h2>Chat</h2>
</div>

<div class="fume-chat-wrap">
    <div class="fume-chat-contacts">
        <div class="fume-chat-contacts-header">
            <strong>Contacts</strong>
            <select class="fume-select" id="chat-status" style="width:auto;">
                <option value="online">Online</option>
                <option value="away">Away</option>
                <option value="busy">Busy</option>
                <option value="invisible">Invisible</option>
                <option value="offline">Offline</option>
            </select>
        </div>

        <div class="fume-chat-section-label">Friends ({{friends.Count}})</div>
        {{fb}}

        <div class="fume-chat-section-label">LAN ({{lanOnly.Count}})</div>
        {{lb}}

        <div class="fume-chat-section-label">Broadcast</div>
        <div class="fume-contact" data-sid="" data-name="LAN Broadcast">
            <img class="fume-avatar-sm" src="/assets/img/default_avatar.png" alt="">
            <div>
                <div class="fume-contact-name"><i class="bi bi-broadcast"></i> Everyone</div>
                <div class="fume-contact-meta">broadcast to LAN</div>
            </div>
        </div>
    </div>

    <div class="fume-chat-window">
        <div id="my-game-indicator" style="display:none;background:rgba(102,192,244,.1);padding:4px 12px;font-size:11px;color:var(--accent);border-bottom:1px solid var(--border)"></div>
        <div class="fume-chat-header">
            <div>
                <strong id="chat-with">Select a contact</strong>
                <div class="fume-contact-meta" id="chat-with-meta"></div>
            </div>
            <button class="fume-btn" id="btn-send-invite" style="display:none">
                <i class="bi bi-controller"></i> Invite to Game
            </button>
        </div>

        <div class="fume-chat-messages" id="chat-messages">
            <div class="fume-empty-state"><i class="bi bi-chat-dots"></i><p>Choose a contact to start chatting.</p></div>
        </div>

        <!-- Attachment preview strip -->
        <div id="attach-preview" style="display:none;padding:6px 12px;background:var(--card-bg);border-top:1px solid var(--border);font-size:12px;display:none;align-items:center;gap:8px">
            <i class="bi bi-paperclip" style="color:var(--accent)"></i>
            <span id="attach-preview-name" style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span>
            <button class="fume-btn" id="attach-clear" style="padding:2px 8px;font-size:11px">✕</button>
        </div>

        <div class="fume-chat-input">
            <label class="fume-btn" for="chat-file-input" id="btn-attach" title="Attach file" style="cursor:pointer;padding:7px 10px">
                <i class="bi bi-paperclip"></i>
            </label>
            <input type="file" id="chat-file-input" style="display:none" accept="image/*,video/*,.pdf,.zip,.rar,.7z,.txt,.doc,.docx,.xls,.xlsx">
            <input type="text" class="fume-input" id="chat-input" placeholder="Type a message..." disabled>
            <button class="fume-btn primary" id="chat-send" disabled><i class="bi bi-send"></i> Send</button>
        </div>
    </div>
</div>

{{init}}
""";
    }

    public static string Player(Db db, Row? user, string sid)
    {
        var own = user != null && user.S("steam_id") == sid;
        var lan = db.One("SELECT * FROM lan_players WHERE steam_id = ? AND last_seen > ?", sid, Util.Now() - 30);
        var friend = db.One("SELECT * FROM friends WHERE steam_id = ?", sid);
        var loaded = own ? (PlayerProfile.OwnProfile(db, user!), 0L, "") : PlayerProfile.Load(db, sid) is { } x ? (x.profile, x.seen, x.name) : ((PlayerProfile.Profile, long, string)?)null;
        if (!own && lan == null && friend == null && loaded == null) return "<div class=\"fume-empty-state\"><i class=\"bi bi-person-x\"></i><p>Unknown player.</p></div>";
        var profile = loaded?.Item1; var seenAt = loaded?.Item2 ?? 0;
        var name = own ? Identity.DisplayName(user!) : lan?.SN("persona_name") is { Length: > 0 } a ? a : loaded?.Item3 is { Length: > 0 } b ? b : friend?.SN("display_name") is { Length: > 0 } c ? c : "Unknown";
        var status = own ? user!.SN("status") ?? "online" : lan?.SN("status") ?? "offline";
        var playing = lan?.SN("current_game") ?? "";
        var tools = own
            ? "<a href=\"/?page=profile\" class=\"fume-btn primary\"><i class=\"bi bi-pencil\"></i> Edit profile</a>"
            : (friend != null ? "" : $"<button type=\"button\" class=\"fume-btn\" id=\"player-add\" data-sid=\"{E(sid)}\" data-name=\"{E(name)}\"><i class=\"bi bi-person-plus\"></i> Add friend</button>") +
              $"\n            <a href=\"/?page=chat&with={Uri.EscapeDataString(sid)}&name={Uri.EscapeDataString(name)}\" class=\"fume-btn primary\"><i class=\"bi bi-chat-dots\"></i> Chat</a>";
        var line = (playing != "" ? $"Playing <strong>{E(playing)}</strong>" : E(status)) + (!own && lan == null && seenAt != 0 ? $" &middot; last seen {PagesMore.FormatDate(seenAt)}" : "");
        var bio = !string.IsNullOrEmpty(profile?.Bio) ? $"<div id=\"player-bio\" data-no-i18n class=\"fume-rich\" data-bio=\"{E(profile!.Bio)}\"></div>" : "<div class=\"fume-empty-mini\">Nothing written.</div>";
        var total = profile != null && profile.Total != 0 ? $" &middot; {GameUtil.FormatMinutes(profile.Total)} in total" : "";
        var games = profile != null && profile.Games.Count > 0
            ? string.Concat(profile.Games.Select(g => $"<div class=\"fume-playing\"><strong>{E(g.name)}</strong> <span class=\"text-muted-2\">{GameUtil.FormatMinutes(g.minutes)}</span></div>"))
            : "<div class=\"fume-empty-mini\">Nothing yet.</div>";
        return $$"""
<div class="fume-page-header">
    <h2><span class="fume-status-dot" data-status="{{E(status)}}"></span> {{E(name)}}</h2>
    <div class="fume-page-tools">
        {{tools}}
    </div>
</div>

<div class="fume-card">
    <small class="text-muted-2">{{E(sid)}}</small>
    <div>{{line}}</div>
</div>

<div class="fume-card" style="margin-top:14px;">
    <div class="fume-card-title">About</div>
    {{bio}}
</div>

<div class="fume-card" style="margin-top:14px;">
    <div class="fume-card-title">Recently played{{total}}</div>
    {{games}}
</div>

<script nonce="{{N}}">
document.addEventListener('DOMContentLoaded', () => {
    const bio = document.getElementById('player-bio');
    if (bio) bio.innerHTML = window.fumeSanitizeHtml(bio.dataset.bio);
    const add = document.getElementById('player-add');
    add?.addEventListener('click', async () => {
        try {
            const j = await (await fetch('/api/friend_add.php', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({ steam_id: add.dataset.sid, display_name: add.dataset.name }),
            })).json();
            window.fumeToast(j.success ? 'Friend added' : (j.error || 'Failed'), j.success ? 'success' : 'error');
            if (j.success) add.remove();
        } catch {
            window.fumeToast('Network error', 'error');
        }
    });
});
</script>
""";
    }
}
