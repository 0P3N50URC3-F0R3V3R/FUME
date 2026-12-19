'use strict';

const { html } = require('../core/html');
const { NONCE } = require('../core/nonce');
const { formatDate, displayName } = require('../core/functions');

function render(ctx) {
  // The small friends window draws itself (friends-window.js).
  if (ctx.query?.popup === '1') {
    return { body: html`<div id="friends-window" data-name="${displayName(ctx.user)}" data-status="${ctx.user.status || 'online'}"></div>` };
  }
  const friends = ctx.db.prepare('SELECT * FROM friends ORDER BY is_pinned DESC, display_name').all();
  const lan = ctx.db
    .prepare('SELECT * FROM lan_players WHERE last_seen > ? ORDER BY persona_name')
    .all(Math.floor(Date.now() / 1000) - 30);
  const friendIds = new Set(friends.map((f) => f.steam_id));
  const lanOnly = lan.filter((p) => !friendIds.has(p.steam_id));

  const friendsBlock =
    friends.length === 0
      ? html`<div class="fume-empty-state"><p>No friends yet. Add someone above.</p></div>`
      : html`<table class="fume-table">
            <thead>
                <tr><th></th><th>Name</th><th>Steam ID</th><th>Added</th><th></th></tr>
            </thead>
            <tbody>
                ${friends.map(
                  (f) => html`<tr data-sid="${f.steam_id}">
                        <td><img src="/assets/img/default_avatar.png" class="fume-avatar-sm"></td>
                        <td><a class="fume-profile-link" href="/?page=player&sid=${f.steam_id}"><strong>${f.display_name}</strong></a></td>
                        <td class="text-muted-2">${f.steam_id}</td>
                        <td class="text-muted-2">${f.added_date ? formatDate(f.added_date) : html.raw('&mdash;')}</td>
                        <td>
                            <button class="fume-btn danger" data-remove><i class="bi bi-trash"></i> Remove</button>
                        </td>
                    </tr>`
                )}
            </tbody>
        </table>`;

  const lanBlock =
    lanOnly.length === 0
      ? html`<div class="fume-empty-mini" style="padding:18px;">No new LAN players discovered.</div>`
      : html`<table class="fume-table">
            <thead><tr><th>Persona</th><th>Status</th><th>IP</th><th></th></tr></thead>
            <tbody>
                ${lanOnly.map(
                  (p) => html`<tr>
                        <td><strong>${p.persona_name}</strong><br>
                            <small class="text-muted-2">${p.steam_id}</small></td>
                        <td><span class="fume-status-dot" data-status="${p.status}"></span> ${p.status}</td>
                        <td class="text-muted-2">${p.ip_address}</td>
                        <td>
                            <button class="fume-btn primary"
                                    data-quick-add
                                    data-sid="${p.steam_id}"
                                    data-name="${p.persona_name}">
                                <i class="bi bi-person-plus"></i> Add as Friend
                            </button>
                        </td>
                    </tr>`
                )}
            </tbody>
        </table>`;

  return {
    body: html`<div class="fume-page-header">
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
    ${friendsBlock}
</div>

<div class="fume-card mb-2" style="margin-top:14px;">
    <div class="fume-card-title">LAN Players (not yet friends)</div>
    ${lanBlock}
</div>

<script nonce="${NONCE}">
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
`,
  };
}

module.exports = { render };
