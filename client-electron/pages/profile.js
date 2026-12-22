'use strict';

const { html } = require('../core/html');
const { settingGet } = require('../core/db');
const { displayName, formatMinutes, formatDate } = require('../core/functions');
const { NONCE } = require('../core/nonce');
const { avatarUrlFor } = require('./layout');
const { playedGames } = require('../core/profilesync');
const { readOnly } = require('../core/readonly');

const STATUSES = ['online', 'away', 'busy', 'invisible', 'offline'];

function playtime(db) {
  const games = playedGames(db);
  if (!games.length) return html`<div class="fume-empty-mini">Nothing yet.</div>`;
  return html`<table class="fume-table">
    <thead><tr><th>Game</th><th>Playtime</th><th>Last played</th></tr></thead>
    <tbody>${games.map((g) => html`<tr><td data-no-i18n>${g.name}</td><td data-no-i18n>${formatMinutes(g.minutes)}</td><td data-no-i18n>${g.last ? formatDate(g.last) : '—'}</td></tr>`)}</tbody>
  </table>`;
}

function render(ctx) {
  const user = ctx.user ?? {};
  const status = user.status ?? 'online';
  const bg = user.profile_background ?? '';
  return {
    body: html`<div class="fume-page-header">
    <h2>Profile</h2>
</div>

<div class="fume-profile-wrap">
    <div class="fume-profile-left">
        <img src="${avatarUrlFor(user)}" class="fume-avatar-lg" id="profile-avatar">
        <form id="avatar-form" enctype="multipart/form-data" style="margin-top:12px;">
            <label class="fume-btn" style="display:inline-block; cursor:pointer;">
                <i class="bi bi-upload"></i> Upload Avatar
                <input type="file" name="avatar" accept="image/*" style="display:none;" id="avatar-input">
            </label>
        </form>
        <div style="margin-top:14px; color:var(--text-secondary); font-size:11px;">
            Status: <span class="fume-status-dot" data-status="${status}"></span>
            ${status}
        </div>
    </div>

    <div class="fume-profile-right">
        ${readOnly(ctx.db) ? html`<div class="fume-card" style="margin-bottom:14px;">
            <div class="fume-card-title">Read-only mode</div>
            <p>You download games without a server account. Friends, chat, community and cloud saves are off.</p>
            <p class="text-muted-2">LAN play: players on your network are found automatically. Add VPN addresses under VPN / Custom Broadcast IPs.</p>
            <a class="fume-btn primary" href="/?page=admin"><i class="bi bi-plug"></i> Connect to server</a>
        </div>` : ''}
        <form id="profile-form">
            <div class="fume-form-row">
                <label class="fume-label">Persona Name</label>
                <input type="text" name="persona_name" class="fume-input" value="${user.persona_name}">
            </div>

            <div class="fume-form-row">
                <label class="fume-label">Email</label>
                <input type="email" name="email" class="fume-input" value="${user.email}">
            </div>

            <div class="fume-form-row">
                <label class="fume-label">Custom Note</label>
                <textarea name="custom_note" class="fume-input" rows="2">${user.custom_note}</textarea>
            </div>

            <div class="fume-form-row">
                <label class="fume-label">Profile Background</label>
                <select name="profile_background" class="fume-select">
                    <option value="default" ${bg === 'default' ? 'selected' : ''}>Default</option>
                    <option value="space"   ${bg === 'space' ? 'selected' : ''}>Space</option>
                    <option value="forest"  ${bg === 'forest' ? 'selected' : ''}>Forest</option>
                    <option value="grid"    ${bg === 'grid' ? 'selected' : ''}>Grid</option>
                </select>
            </div>

            <div class="fume-form-row">
                <label class="fume-label">VPN / Custom Broadcast IPs (one per line)</label>
                <textarea name="vpn_ips" class="fume-input" rows="4" placeholder="10.0.0.1&#10;10.0.0.2">${user.vpn_ips}</textarea>
                <small class="text-muted-2">Written to <code>custom_broadcasts.txt</code> for GBE.</small>
            </div>

            <div class="fume-form-row">
                <label class="fume-label">Current Status</label>
                <select name="status" class="fume-select">
                    ${STATUSES.map((st) => html`<option value="${st}" ${status === st ? 'selected' : ''}>${st[0].toUpperCase() + st.slice(1)}</option>`)}
                </select>
            </div>

            <h3 style="margin:0 0 10px;font-size:15px">Emulator identity</h3>

            <div class="fume-form-row">
                <label class="fume-label">Steam ID</label>
                <div class="flex-row" style="align-items:center;">
                    <input type="text" name="steam_id" class="fume-input" value="${user.steam_id}" maxlength="17" id="steam-id-field">
                    <button type="button" class="fume-btn" id="randomize-id"><i class="bi bi-shuffle"></i> Randomize</button>
                </div>
            </div>

            <div class="fume-form-row">
                <label class="fume-label">GBE player name</label>
                <input type="text" name="gbe_name" class="fume-input" maxlength="64" value="${user.gbe_name}" placeholder="${displayName(user)}">
            </div>

            <div class="fume-form-row">
                <label class="fume-label">Epic player name</label>
                <input type="text" name="epic_name" class="fume-input" maxlength="64" value="${user.epic_name}" placeholder="${displayName(user)}">
            </div>
<!-- fume-epicids:start -->
            <div class="fume-form-row">
                <label class="fume-label">Epic account ID (EpicId)</label>
                <input type="text" name="emu_epic_id" class="fume-input" maxlength="32" spellcheck="false" data-no-i18n value="${user.emu_epic_id}">
            </div>

            <div class="fume-form-row">
                <label class="fume-label">Epic product user ID (ProductUserId)</label>
                <input type="text" name="emu_epic_uid" class="fume-input" maxlength="32" spellcheck="false" data-no-i18n value="${user.emu_epic_uid}">
                <small class="text-muted-2">32 hexadecimal characters, used for every game. Empty: a random pair per game.</small>
            </div><!-- fume-epicids:end -->

            <!-- fume-maint:start -->
            <div class="fume-form-row">
                <label class="fume-label">Interface language</label>
                <select id="ui-language" class="fume-select" style="max-width:220px">
                    ${[['auto', 'Automatic (follow Windows)'], ['en', 'English'], ['hu', 'Magyar']].map(([v, label]) => html`<option value="${v}" ${settingGet(ctx.db, 'ui_language', 'auto') === v ? 'selected' : ''}>${label}</option>`)}
                </select>
            </div>
            <script nonce="${NONCE}">
document.getElementById('ui-language').addEventListener('change', async (e) => {
    await fetch('/api/settings_save.php', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ ui_language: e.target.value }) });
    location.reload();
});
            </script>
            <!-- fume-maint:end --><button type="submit" class="fume-btn primary"><i class="bi bi-save"></i> Save Profile</button>
        </form>
        <!-- fume-profile-update:start -->
        <div style="margin-top:14px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <button type="button" class="fume-btn" id="update-check"><i class="bi bi-arrow-repeat"></i> Check for FUME updates</button>
            <button type="button" class="fume-btn primary" id="update-install" style="display:none"><i class="bi bi-download"></i> Install and restart</button>
            <span id="update-status" class="text-muted-2"></span>
        </div>
        <!-- fume-profile-update:end -->
<!-- fume-playtime:start -->
        <div class="fume-card" style="margin-top:14px;" id="profile-playtime">
            <div class="fume-card-title">Playtime per game</div>
            ${playtime(ctx.db)}
        </div>
<!-- fume-playtime:end -->
    </div>
</div>

<script nonce="${NONCE}">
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
        if (j.success) setTimeout(() => location.reload(), 600);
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
`,
  };
}

module.exports = { render };
