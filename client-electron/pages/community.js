'use strict';

const { html } = require('../core/html');
const { NONCE } = require('../core/nonce');

function render(ctx) {
  const players = ctx.db
    .prepare('SELECT * FROM lan_players WHERE last_seen > ? ORDER BY persona_name')
    .all(Math.floor(Date.now() / 1000) - 30);
  const friendCount = ctx.db.prepare('SELECT COUNT(*) AS n FROM friends').get().n;

  const playersBlock =
    players.length === 0
      ? html`<div class="fume-empty-state">
            <i class="bi bi-people"></i>
            <h3>No players found</h3>
            <p>Make sure the beacon is running on this and other clients.</p>
        </div>`
      : html`<table class="fume-table">
            <thead>
                <tr>
                    <th>Persona</th>
                    <th>Status</th>
                    <th>Playing</th>
                    <th>IP</th>
                    <th></th>
                </tr>
            </thead>
            <tbody>
                ${players.map(
                  (p) => html`<tr>
                        <td><a class="fume-profile-link" href="/?page=player&sid=${p.steam_id}"><strong>${p.persona_name}</strong></a>
                            <br><small class="text-muted-2">${p.steam_id}</small>
                        </td>
                        <td><span class="fume-status-dot" data-status="${p.status}"></span> ${p.status}</td>
                        <td>${p.current_game !== '' ? p.current_game : html.raw('<span class="text-muted-2">&mdash;</span>')}</td>
                        <td class="text-muted-2">${p.ip_address}</td>
                        <td>
                            <button class="fume-btn" data-add-friend="${p.steam_id}" data-name="${p.persona_name}">
                                <i class="bi bi-person-plus"></i> Add
                            </button>
                        </td>
                    </tr>`
                )}
            </tbody>
        </table>`;

  const inGame = players.filter((p) => p.current_game && p.current_appid && String(p.current_appid) !== '0');
  // The page is rendered once: it reloads itself when someone comes, goes, or starts or stops a game.
  const signature = JSON.stringify(players.map((p) => `${p.steam_id} ${p.current_game ?? ''}`).sort());
  const playingBlock = html`<!-- fume-playing:start -->
<div class="fume-card" id="community-playing" style="margin-bottom:16px;">
    <div class="fume-card-title">Now Playing</div>
    ${inGame.length === 0
      ? html`<div class="fume-empty-mini" style="padding:8px 0">Nobody on the LAN is in a game.</div>`
      : inGame.map((p) => html`<div class="fume-playing"><span class="fume-status-dot" data-status="in-game"></span> <strong>${p.persona_name}</strong> is playing <strong>${p.current_game}</strong></div>`)}
</div>
<script nonce="${NONCE}">
(() => {
    const shown = ${html.raw(JSON.stringify(signature).replace(/</g, '\\u003c'))};
    const timer = setInterval(async () => {
        try {
            const j = await fetch('/api/players.php').then(r => r.json());
            if (!j.success) return;
            const now = JSON.stringify(j.players.map(p => \`\${p.steam_id} \${p.current_game ?? ''}\`).sort());
            if (now !== shown) { clearInterval(timer); location.reload(); }
        } catch {}
    }, 5000);
})();
</script>
<!-- fume-playing:end -->`;

  return {
    body: html`<div class="fume-page-header">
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
        <h2 style="margin:0; color:var(--accent);">${players.length + 1}</h2>
        <small class="text-muted-2">you and ${players.length} discovered via beacon (last 30s)</small>
    </div>
    <div class="fume-card" style="flex:1;">
        <div class="fume-card-title">Friends</div>
        <h2 style="margin:0; color:var(--accent);">${friendCount}</h2>
        <small class="text-muted-2">saved contacts</small>
    </div>
</div>

${playingBlock}
<div class="fume-card">
    <div class="fume-card-title">Players on the LAN</div>
    ${playersBlock}
</div>

<div class="fume-card" style="margin-top:14px;">
    <div class="fume-card-title">Server News</div>
    <div id="server-news-list"><div class="fume-empty-mini" style="padding:16px">Loading...</div></div>
</div>

<script nonce="${NONCE}">
function renderNews(news) {
    const el = document.getElementById('server-news-list');
    if (!el) return;
    if (!news || news.length === 0) {
        el.innerHTML = '<div class="fume-empty-mini" style="padding:16px">No news from server.</div>';
        return;
    }
    el.innerHTML = news.map(n => \`
        <div data-no-i18n style="border-bottom:1px solid var(--border);padding:12px 0">
            <div style="display:flex;justify-content:space-between;align-items:baseline">
                <strong>\${window.fumeEscape(n.title)}</strong>
                <small class="text-muted-2">\${new Date(n.created_at*1000).toLocaleDateString()}</small>
            </div>
            <div style="margin:6px 0 0;white-space:pre-wrap;font-size:13px;color:var(--text-secondary)">\${window.fumeSanitizeHtml(n.body)}</div>
        </div>
    \`).join('');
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
`,
  };
}

module.exports = { render };
