'use strict';

const { html } = require('../core/html');
const { NONCE } = require('../core/nonce');
const { phpString, displayName, formatMinutes, formatDate } = require('../core/functions');
const { ownProfile, loadProfile } = require('../core/playerprofile');

function render(ctx) {
  const sid = phpString(ctx.query?.sid ?? '');
  const own = ctx.user && phpString(ctx.user.steam_id) === sid;
  const lan = ctx.db.prepare('SELECT * FROM lan_players WHERE steam_id = ? AND last_seen > ?').get(sid, Math.floor(Date.now() / 1000) - 30);
  const friend = ctx.db.prepare('SELECT * FROM friends WHERE steam_id = ?').get(sid);
  const profile = own ? ownProfile(ctx.db, ctx.user) : loadProfile(ctx.db, sid);

  if (!own && !lan && !friend && !profile) {
    return { body: html`<div class="fume-empty-state"><i class="bi bi-person-x"></i><p>Unknown player.</p></div>` };
  }

  const name = (own ? displayName(ctx.user) : lan?.persona_name || profile?.name || friend?.display_name) || 'Unknown';
  const status = own ? ctx.user.status || 'online' : lan?.status || 'offline';
  const playing = lan?.current_game || '';

  return {
    body: html`<div class="fume-page-header">
    <h2><span class="fume-status-dot" data-status="${status}"></span> ${name}</h2>
    <div class="fume-page-tools">
        ${own
          ? html`<a href="/?page=profile" class="fume-btn primary"><i class="bi bi-pencil"></i> Edit profile</a>`
          : html`${friend ? '' : html`<button type="button" class="fume-btn" id="player-add" data-sid="${sid}" data-name="${name}"><i class="bi bi-person-plus"></i> Add friend</button>`}
            <a href="/?page=chat&with=${encodeURIComponent(sid)}&name=${encodeURIComponent(name)}" class="fume-btn primary"><i class="bi bi-chat-dots"></i> Chat</a>`}
    </div>
</div>

<div class="fume-card">
    <small class="text-muted-2">${sid}</small>
    <div>${playing ? html`Playing <strong>${playing}</strong>` : status}${!own && !lan && profile?.seen ? html` &middot; last seen ${formatDate(profile.seen)}` : ''}</div>
</div>

<div class="fume-card" style="margin-top:14px;">
    <div class="fume-card-title">About</div>
    ${profile?.bio
      ? html`<div id="player-bio" data-no-i18n class="fume-rich" data-bio="${profile.bio}"></div>`
      : html`<div class="fume-empty-mini">Nothing written.</div>`}
</div>

<div class="fume-card" style="margin-top:14px;">
    <div class="fume-card-title">Recently played${profile?.total ? html` &middot; ${formatMinutes(profile.total)} in total` : ''}</div>
    ${profile?.games.length
      ? profile.games.map((g) => html`<div class="fume-playing"><strong>${g.name}</strong> <span class="text-muted-2">${formatMinutes(g.minutes)}</span></div>`)
      : html`<div class="fume-empty-mini">Nothing yet.</div>`}
</div>

<script nonce="${NONCE}">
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
`,
  };
}

module.exports = { render };
