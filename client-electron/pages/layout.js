'use strict';

const fs = require('node:fs');
const { html } = require('../core/html');
const { NONCE } = require('../core/nonce');
const { phpUrlencode } = require('../core/functions');

const TABS = [
  ['store', 'Black Market'],
  ['library', 'Library'],
  ['community', 'Community'],
];

const { avatarFile } = require('../core/profilesync');

const PAGE_SCRIPTS = {
  library: ['gamelist.js', 'gamelist-resize.js', 'library.js'],
  store: 'store.js',
  profile: ['description.js', 'profile.js', 'updates.js', 'settings-tabs.js'],
  downloads: 'downloads.js',
  chat: 'chat.js',
  game: ['gamelist.js', 'gamelist-resize.js', 'description.js', 'game.js'],
  settings: ['description.js', 'profile.js', 'updates.js', 'settings-tabs.js'],
  players: ['description.js', 'players.js'],
  admin: ['description.js', 'admin-scan.js', 'admin-art.js', 'admin-ignore.js', 'admin-wizard.js', 'admin.js'],
};

const POPUP_SCRIPTS = { chat: 'chat.js', friends: 'friends-window.js', notifications: 'notifications.js' };

const STATUSES = [
  ['online', 'Online'],
  ['away', 'Away'],
  ['busy', 'Busy'],
  ['invisible', 'Invisible'],
  ['offline', 'Offline'],
];

function avatarUrlFor(user) {
  const stat = user && fs.statSync(avatarFile(user.username), { throwIfNoEntry: false });
  if (stat) return '/data_proxy.php?type=avatar&u=' + phpUrlencode(user.username) + '&v=' + Math.floor(stat.mtimeMs);
  // The stored path also counts: the picture is then where an older version put it.
  if (user?.avatar_path && fs.existsSync(user.avatar_path)) return '/data_proxy.php?type=avatar&u=' + phpUrlencode(user.username);
  return '/assets/img/default_avatar.png';
}

// Port of render_layout(). `active` is the page slug, `body` the page's inner html
// (an html`` value or a string of trusted markup). Returns an html string.
function layout({ title, active, user, body, serverRole = null, cover3d = true, fullMotion = false, lang = 'en', notifSound = true, readOnly = false }) {
  const tabs = [...TABS.filter(([slug]) => !readOnly || slug !== 'community'), ['admin', serverRole === 'admin' ? 'Admin' : 'Server'], ['console', 'Console']];
  const tab = active === 'game' ? 'library' : active;
  const persona = user?.persona_name ?? user?.username ?? 'Player';
  const status = user?.status ?? 'online';
  const content = typeof body === 'string' ? html.raw(body) : body;
  const pageScripts = [].concat(PAGE_SCRIPTS[active] ?? []);

  return html`<!DOCTYPE html>
<html lang="${lang}" data-bs-theme="dark">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>FUME &mdash; ${title}</title>
    <link href="/assets/vendor/bootstrap/css/bootstrap.min.css" rel="stylesheet">
    <link href="/assets/vendor/bootstrap-icons/bootstrap-icons.min.css" rel="stylesheet">
    <link href="/assets/css/style.css" rel="stylesheet">
</head>
<body class="fume-body" data-page="${active}" data-username="${user?.username ?? ''}" data-steam-id="${user?.steam_id ?? ''}"${cover3d ? '' : html.raw(' data-cover3d="off"')}${fullMotion ? html.raw(' data-motion="full"') : ''}${notifSound ? '' : html.raw(' data-notif-sound="off"')}>

<div id="fume-backdrop"></div>

<div class="fume-topbar">
    <div class="fume-topbar-left">
        <div class="dropdown">
            <button type="button" class="fume-menu-btn" data-bs-toggle="dropdown" title="Menu">
                <img src="/assets/img/Logo.png" alt="FUME">
                <i class="bi bi-chevron-down"></i>
            </button>
            <ul class="dropdown-menu dropdown-menu-dark">
                <li><a class="dropdown-item" href="/?page=profile">Profile</a></li>
                <li><a class="dropdown-item" href="/?page=settings">Settings</a></li>
                <li><hr class="dropdown-divider"></li>
                <li><a class="dropdown-item" href="/?page=library">Library</a></li>
                <li><a class="dropdown-item" href="/?page=store">Black Market</a></li>
                <li><a class="dropdown-item" href="/?page=downloads">Downloads</a></li>
                <li><a class="dropdown-item" href="/?page=console">Console</a></li>
                <li><a class="dropdown-item" href="#" id="menu-sync-games">Sync Game List</a></li>
                <li><hr class="dropdown-divider"></li>
                ${readOnly ? '' : html`<li><a class="dropdown-item" href="/?page=friends">Friends List</a></li>
                <li><a class="dropdown-item" href="/?page=chat">Chat</a></li>
                <li><a class="dropdown-item" href="/?page=community">Community</a></li>
                <li><hr class="dropdown-divider"></li>`}
                <li><a class="dropdown-item" href="/?page=logs">Logs</a></li>
                <li><a class="dropdown-item" href="#" id="menu-about">About FUME</a></li>
                <li><hr class="dropdown-divider"></li>
                <li><a class="dropdown-item" href="/?page=logout">Sign Out</a></li>
                <li><a class="dropdown-item" id="fume-exit-btn" href="#" style="color:#e74c3c"><i class="bi bi-power"></i> Exit FUME</a></li>
            </ul>
        </div>
        <nav class="fume-tabs">
            ${tabs.map(([slug, label]) => html`<a href="/?page=${slug}" class="${tab === slug ? 'active' : ''}">${label}</a>`)}
        </nav>
    </div>

    <div class="fume-topbar-right">
        <div class="fume-server-status" id="server-status" title="Server status">
            <span class="fume-dot" id="server-dot"></span>
            <span class="fume-server-label" id="server-label">checking...</span>
        </div>
        <div class="dropdown">
            <button type="button" class="fume-icon-btn position-relative" id="notif-btn" title="Notifications" data-bs-toggle="dropdown">
                <i class="bi bi-bell-fill"></i>
                <span class="fume-badge" id="notif-count" style="display:none;">0</span>
            </button>
            <div class="dropdown-menu dropdown-menu-dark dropdown-menu-end fume-notif-panel" id="notif-panel"></div>
        </div>
        ${readOnly ? '' : html`<a href="/?page=chat" class="fume-icon-btn position-relative" id="chat-icon-btn" title="Chat">
            <i class="bi bi-chat-dots-fill"></i>
            <span class="fume-badge" id="chat-count" style="display:none;">0</span>
        </a>`}
        <div class="dropdown fume-user-dropdown">
            <button class="fume-user-btn" data-bs-toggle="dropdown">
                <img src="${avatarUrlFor(user)}" class="fume-avatar-sm" alt="avatar">
                <span class="fume-persona">${persona}</span>
                <span class="fume-status-dot" data-status="${status}"></span>
            </button>
            <ul class="dropdown-menu dropdown-menu-dark dropdown-menu-end">
                <li><h6 class="dropdown-header">Set Status</h6></li>
                ${STATUSES.map(([s, label]) => html`<li><a class="dropdown-item fume-status-set" data-status="${s}" href="#"><span class="fume-status-dot" data-status="${s}"></span> ${label}</a></li>`)}
                <li><hr class="dropdown-divider"></li>
                <li><a class="dropdown-item" href="/?page=profile">View Profile</a></li>
                <li><a class="dropdown-item" href="/?page=logout">Sign Out</a></li>
            </ul>
        </div>
        <!-- Window controls (Electron frameless) — last items in topbar -->
        <button class="fume-wc-btn" id="wc-min"   title="Minimize"><i class="bi bi-dash-lg"></i></button>
        <button class="fume-wc-btn" id="wc-max"   title="Maximize"><i class="bi bi-app" id="wc-max-icon"></i></button>
        <button class="fume-wc-btn fume-wc-close" id="wc-close" title="Close"><i class="bi bi-x-lg"></i></button>
    </div>
</div>

<div class="fume-navbar">
    <button type="button" class="fume-icon-btn" id="nav-back" title="Back (Alt+Left)"><i class="bi bi-arrow-left"></i></button>
    <button type="button" class="fume-icon-btn" id="nav-forward" title="Forward (Alt+Right)"><i class="bi bi-arrow-right"></i></button>
    <button type="button" class="fume-icon-btn" id="nav-reload" title="Reload"><i class="bi bi-arrow-clockwise"></i></button>
    <input type="text" id="nav-address" class="fume-address" spellcheck="false" autocomplete="off" aria-label="Address">
</div>

<div class="fume-main">
    <main class="fume-content" id="main-content">
        ${content}
    </main>
</div>

<footer id="fume-bottombar">
    <a href="/?page=downloads" id="bar-downloads">No downloads</a>
    ${readOnly ? '' : html`<button type="button" id="friends-toggle"><i class="bi bi-people-fill"></i> Friends (<span id="friends-count">0</span> online)</button>`}
</footer>

<div class="toast-container position-fixed bottom-0 end-0 p-3" id="toast-container"></div>

<script src="/assets/vendor/bootstrap/js/bootstrap.bundle.min.js"></script>
<script src="/assets/js/fume-ws.js"></script>
<script nonce="${NONCE}">
document.getElementById('fume-exit-btn').addEventListener('click', async (e) => {
    e.preventDefault();
    if (!confirm('Exit FUME completely?')) return;
    try { await fetch('/api/exit.php'); } catch {}
    window.close();
});

// Window control functions (send via Electron WS)
function fumeWinMin()   { if (window.fumeWS) window.fumeWS.send({ type: 'window_minimize' }); }
function fumeWinClose() { if (window.fumeWS) window.fumeWS.send({ type: 'window_close' }); }
function fumeWinMax() {
    if (window.fumeWS) window.fumeWS.send({ type: 'window_maximize' });
}
document.getElementById('wc-min').addEventListener('click', fumeWinMin);
document.getElementById('wc-max').addEventListener('click', fumeWinMax);
document.getElementById('wc-close').addEventListener('click', fumeWinClose);
</script>
<script src="/assets/js/tilt.js"></script>
<script src="/assets/js/cover3d.js"></script>
<script src="/assets/js/navbar.js"></script>
<script src="/assets/js/app.js"></script>
<script src="/assets/js/notifications.js"></script>
<script src="/assets/js/name-check.js"></script>
${lang === 'hu' ? html`<script src="/assets/js/i18n.js"></script>\n` : ''}${pageScripts.map((s) => html`<script src="/assets/js/${s}"></script>\n`)}</body>
</html>
`;
}

// Port of the popup branch of index.php (no frame; chat/friends windows).
function popupLayout({ page, user, body, lang = 'en' }) {
  const content = typeof body === 'string' ? html.raw(body) : body;
  const script = POPUP_SCRIPTS[page];
  return html`<!DOCTYPE html>
<html lang="en" data-bs-theme="dark">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>FUME &mdash; ${page}</title>
<link href="/assets/vendor/bootstrap/css/bootstrap.min.css" rel="stylesheet">
<link href="/assets/vendor/bootstrap-icons/bootstrap-icons.min.css" rel="stylesheet">
<link href="/assets/css/style.css" rel="stylesheet">
<style>body{overflow:auto;background:var(--bg-primary)} .fume-content{padding:12px;height:auto}</style>
</head>
<body class="fume-body" data-page="${page}"
      data-username="${user?.username ?? ''}"
      data-steam-id="${user?.steam_id ?? ''}">
<div id="toast-container" class="toast-container position-fixed bottom-0 end-0 p-2"></div>
${content}
<script src="/assets/vendor/bootstrap/js/bootstrap.bundle.min.js"></script>
<script src="/assets/js/fume-ws.js"></script>
<script src="/assets/js/app.js"></script>
${lang === 'hu' ? html`<script src="/assets/js/i18n.js"></script>\n` : ''}${script ? html`<script src="/assets/js/${script}"></script>` : ''}
</body></html>
`;
}

module.exports = { layout, popupLayout, avatarUrlFor, PAGE_SCRIPTS };
