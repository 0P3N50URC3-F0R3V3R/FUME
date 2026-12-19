using System.Globalization;

namespace Fume;

public static class PagesMore
{
    static string E(object? s) => H.E(s);
    static string N => Services.Nonce;

    public static string FormatDate(long ts, bool withTime = false)
    {
        var d = DateTimeOffset.FromUnixTimeSeconds(ts).ToLocalTime();
        return withTime ? d.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture) : d.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
    }

    public static string LibraryFallback() => Pages.LibraryBody();

    public static string Downloads(Db db)
    {
        var completed = db.All("SELECT * FROM downloads WHERE status IN ('complete','error','canceled') ORDER BY finished_at DESC LIMIT 50");
        string history;
        if (completed.Count == 0) history = "<div class=\"fume-empty-state\">\n        <p>No completed downloads yet.</p>\n    </div>";
        else
        {
            var rows = string.Concat(completed.Select(d =>
            {
                var status = d.S("status");
                var action = "";
                if (d.SN("kind") == "verify" && status == "complete") action += $"<small class=\"text-muted-2\">Verified: {E(d["repaired"])} file(s) repaired</small> ";
                if (status == "complete") action += $"<button class=\"fume-btn green\" data-launch-appid=\"{E(d["appid"])}\"><i class=\"bi bi-play-fill\"></i> Play</button>";
                else if (status == "error") action += $"<button class=\"fume-btn\" data-dl-action=\"retry\" data-dl-id=\"{E(d["id"])}\"><i class=\"bi bi-arrow-clockwise\"></i> Retry</button>\n                              <small class=\"text-muted-2\">{E(d["error_msg"])}</small>";
                var fin = d.LN("finished_at") is { } f && f != 0 ? FormatDate(f, true) : "&mdash;";
                return $@"<tr>
                    <td><strong>{E(d["game_name"])}</strong></td>
                    <td><span class=""fume-status-badge {E(status)}"">{E(status)}</span></td>
                    <td>{Fmt.Bytes(d.L("total_bytes"))}</td>
                    <td class=""text-muted-2"">{fin}</td>
                    <td>
                        {action}
                    </td>
                </tr>";
            }));
            history = $"<table class=\"fume-table\">\n        <thead>\n            <tr>\n                <th>Game</th>\n                <th>Status</th>\n                <th>Size</th>\n                <th>Finished</th>\n                <th></th>\n            </tr>\n        </thead>\n        <tbody>\n            {rows}\n        </tbody>\n    </table>";
        }
        var clear = completed.Count > 0 ? "<button class=\"fume-btn\" style=\"font-size:11px;padding:3px 10px\" id=\"btn-clear-history\">\n        <i class=\"bi bi-trash\"></i> Clear History\n    </button>" : "";
        return $$"""
<div class="fume-page-header">
    <h2>Downloads</h2>
    <div class="fume-page-tools">
        <a href="/?page=store" class="fume-btn primary"><i class="bi bi-bag-fill"></i> Browse Black Market</a>
    </div>
</div>

<div class="fume-card-title">Active</div>
<div id="downloads-active">
    <div class="fume-empty-state" id="downloads-empty">
        <i class="bi bi-download"></i>
        <p>No active downloads.</p>
    </div>
</div>

<div class="fume-card-title" style="margin-top:24px;display:flex;align-items:center;justify-content:space-between;">
    History
    {{clear}}
</div>
{{history}}
<script nonce="{{N}}">
document.querySelectorAll('[data-launch-appid]').forEach((b) => {
    b.addEventListener('click', () => window.fumeLaunch(b.dataset.launchAppid));
});
const _clearBtn = document.getElementById('btn-clear-history');
if (_clearBtn) {
    _clearBtn.addEventListener('click', async () => {
        if (!confirm('Clear all completed, failed and canceled downloads from history?')) return;
        const r = await fetch('/api/downloads_clear.php', { method: 'POST' });
        const j = await r.json();
        if (j.success) window.location.reload(); else window.fumeToast('Failed', 'error');
    });
}
</script>
""";
    }

    public static string Friends(Db db, Row? user, bool popup)
    {
        // The small friends window draws itself (friends-window.js).
        if (popup) return $"<div id=\"friends-window\" data-name=\"{E(Identity.DisplayName(user!))}\" data-status=\"{E(user!.SN("status") is { Length: > 0 } s ? s : "online")}\"></div>";
        var friends = db.All("SELECT * FROM friends ORDER BY is_pinned DESC, display_name");
        var lan = db.All("SELECT * FROM lan_players WHERE last_seen > ? ORDER BY persona_name", Util.Now() - 30);
        var ids = friends.Select(f => f.S("steam_id")).ToHashSet();
        var lanOnly = lan.Where(p => !ids.Contains(p.S("steam_id"))).ToList();
        string fb = friends.Count == 0
            ? "<div class=\"fume-empty-state\"><p>No friends yet. Add someone above.</p></div>"
            : "<table class=\"fume-table\">\n            <thead>\n                <tr><th></th><th>Name</th><th>Steam ID</th><th>Added</th><th></th></tr>\n            </thead>\n            <tbody>\n" +
              string.Concat(friends.Select(f => $@"<tr data-sid=""{E(f["steam_id"])}"">
                        <td><img src=""/assets/img/default_avatar.png"" class=""fume-avatar-sm""></td>
                        <td><a class=""fume-profile-link"" href=""/?page=player&sid={E(f["steam_id"])}""><strong>{E(f["display_name"])}</strong></a></td>
                        <td class=""text-muted-2"">{E(f["steam_id"])}</td>
                        <td class=""text-muted-2"">{(f.LN("added_date") is { } a && a != 0 ? FormatDate(a) : "&mdash;")}</td>
                        <td>
                            <button class=""fume-btn danger"" data-remove><i class=""bi bi-trash""></i> Remove</button>
                        </td>
                    </tr>")) + "</tbody>\n        </table>";
        string lb = lanOnly.Count == 0
            ? "<div class=\"fume-empty-mini\" style=\"padding:18px;\">No new LAN players discovered.</div>"
            : "<table class=\"fume-table\">\n            <thead><tr><th>Persona</th><th>Status</th><th>IP</th><th></th></tr></thead>\n            <tbody>\n" +
              string.Concat(lanOnly.Select(p => $@"<tr>
                        <td><strong>{E(p["persona_name"])}</strong><br>
                            <small class=""text-muted-2"">{E(p["steam_id"])}</small></td>
                        <td><span class=""fume-status-dot"" data-status=""{E(p["status"])}""></span> {E(p["status"])}</td>
                        <td class=""text-muted-2"">{E(p["ip_address"])}</td>
                        <td>
                            <button class=""fume-btn primary""
                                    data-quick-add
                                    data-sid=""{E(p["steam_id"])}""
                                    data-name=""{E(p["persona_name"])}"">
                                <i class=""bi bi-person-plus""></i> Add as Friend
                            </button>
                        </td>
                    </tr>")) + "</tbody>\n        </table>";
        return $$"""
<div class="fume-page-header">
    <h2>Friends</h2>
</div>

<div class="fume-card mb-2">
    <div class="fume-card-title">Add Friend</div>
    <form id="add-friend-form" class="flex-row">
        <input type="text" name="steam_id" class="fume-input" placeholder="Steam ID or 17-digit ID" required style="flex:1;">
        <input type="text" name="display_name" class="fume-input" placeholder="Display name" required style="flex:1;">
        <button type="submit" class="fume-btn primary"><i class="bi bi-person-plus"></i> Add</button>
    </form>
</div>

<div class="fume-card mb-2" style="margin-top:14px;">
    <div class="fume-card-title">Friends List</div>
    {{fb}}
</div>

<div class="fume-card mb-2" style="margin-top:14px;">
    <div class="fume-card-title">LAN Players (not yet friends)</div>
    {{lb}}
</div>

<script nonce="{{N}}">
async function addFriend(steam_id, display_name) {
    const r = await fetch('/api/friend_add.php', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({steam_id, display_name})
    });
    return r.json();
}

document.getElementById('add-friend-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target).entries());
    if (!/^[0-9]{1,20}$/.test(data.steam_id.trim())) {
        window.fumeToast('Steam ID must be 1-20 digits', 'error');
        return;
    }
    const j = await addFriend(data.steam_id, data.display_name);
    window.fumeToast(j.success ? 'Friend added' : (j.error || 'Failed'), j.success ? 'success' : 'error');
    if (j.success) setTimeout(() => location.reload(), 500);
});

document.querySelectorAll('[data-quick-add]').forEach(btn => {
    btn.addEventListener('click', async () => {
        const j = await addFriend(btn.dataset.sid, btn.dataset.name);
        window.fumeToast(j.success ? 'Added' : (j.error || 'Failed'), j.success ? 'success' : 'error');
        if (j.success) setTimeout(() => location.reload(), 500);
    });
});

document.querySelectorAll('[data-remove]').forEach(btn => {
    btn.addEventListener('click', async () => {
        const row = btn.closest('tr');
        const sid = row.getAttribute('data-sid');
        if (!confirm('Remove this friend?')) return;
        const r = await fetch('/api/friend_remove.php', {
            method:'POST', headers:{'Content-Type':'application/json'},
            body: JSON.stringify({steam_id: sid})
        });
        const j = await r.json();
        window.fumeToast(j.success ? 'Removed' : 'Failed', j.success ? 'success' : 'error');
        if (j.success) row.remove();
    });
});
</script>
""";
    }
}
