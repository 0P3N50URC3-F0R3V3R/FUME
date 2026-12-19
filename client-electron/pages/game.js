'use strict';

const { html } = require('../core/html');
const { NONCE } = require('../core/nonce');
const { phpTrim, phpString } = require('../core/functions');
const { gameList } = require('./gamelist');

function render(ctx) {
  const appid = phpTrim(phpString(ctx.query.appid ?? ''));
  if (appid === '') {
    return { body: html`<div class="fume-empty-state"><i class="bi bi-exclamation-triangle"></i><p>No appid specified.</p></div>` };
  }
  return {
    body: html`<div class="fume-split">
${gameList(appid)}
<div class="fume-split-main">
<div id="game-page" data-appid="${appid}">

    <div id="game-hero" class="fume-hero">
        <div id="game-bg"></div>
        <div class="fume-hero-shade"></div>
        <div class="fume-hero-text">
            <img id="game-logo" src="" alt="" style="display:none">
            <div style="flex:1;min-width:0">
                <h1 id="game-title" data-no-i18n>Loading...</h1>
                <div id="game-meta"></div>
            </div>
        </div>
    </div>

    <div class="fume-playbar">
        <div id="game-actions"></div>
        <div id="game-download" hidden></div>
        <div id="game-stats"></div>
    </div>

    <div class="fume-game-columns">
        <div class="fume-game-main">
            <div id="game-media" class="fume-card fume-media" hidden>
                <div class="fume-stage">
                    <div id="game-trailer" hidden>
                        <div id="game-trailer-frame">
                            <div id="game-trailer-player" class="fume-player">
                                <video id="game-trailer-video" class="fume-trailer" controls preload="metadata"></video>
                                <button type="button" id="game-trailer-play" class="fume-bigplay" title="Play"><i class="bi bi-play-fill"></i></button>
                                <button type="button" id="game-trailer-close" class="fume-mini-close" title="Close"><i class="bi bi-x-lg"></i></button>
                            </div>
                        </div>
                    </div>
                    <button type="button" id="game-stage-shot" class="fume-stage-shot" hidden><img id="game-stage-img" alt="Screenshot"></button>
                </div>
                <div id="game-strip" class="fume-strip" hidden>
                    <button type="button" id="game-strip-prev" class="fume-strip-nav" aria-label="Previous">&#10094;</button>
                    <div id="game-screenshots" class="fume-shots"></div>
                    <button type="button" id="game-strip-next" class="fume-strip-nav" aria-label="Next">&#10095;</button>
                </div>
            </div>
        </div>

        <div class="fume-game-side">
            <div class="fume-tilt">
                <div class="fume-tilt-frame">
                    <img id="game-cover" class="fume-tilt-img" src="/assets/img/default_cover.png" alt="">
                </div>
            </div>
            <div id="game-quick-info" class="fume-card"></div>
            <div id="game-friends" class="fume-card" hidden></div>
            <div id="game-launch-section"></div>
        </div>
    </div>

    <div id="game-description" class="fume-card">
        <div class="fume-empty-mini">Loading...</div>
    </div>

    <!-- fume-saves:start -->
    <div id="game-saves" class="fume-card" style="display:none;margin-top:18px;font-size:13px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px">
            <h3 style="margin:0;font-size:15px"><i class="bi bi-archive"></i> Save backups</h3>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button type="button" class="fume-btn" id="fume-save-backup">Back up now</button>
                <button type="button" class="fume-btn" id="fume-save-export">Export to zip</button>
                <button type="button" class="fume-btn" id="fume-save-import">Import from zip</button>
            </div>
        </div>
        <div id="fume-save-ask" hidden style="margin-top:10px;padding:8px;border:1px solid var(--accent);border-radius:3px">
            <div style="margin-bottom:6px">This game already had save files on this PC. They were not changed.</div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button type="button" class="fume-btn primary" id="fume-save-keep">Keep them</button>
                <button type="button" class="fume-btn" id="fume-save-offer" hidden></button>
                <button type="button" class="fume-btn" id="fume-save-ask-import">Import from zip</button>
            </div>
        </div>
        <div id="fume-save-server" hidden style="margin-top:10px">
            <div id="fume-save-server-info" style="margin-bottom:6px"></div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button type="button" class="fume-btn" id="fume-save-upload">Upload now</button>
                <button type="button" class="fume-btn" id="fume-save-server-restore" hidden>Restore from server</button>
                <button type="button" class="fume-btn" id="fume-save-server-previous" hidden>Restore the one before</button>
            </div>
        </div>
        <div id="fume-save-warnings" style="margin-top:8px;color:var(--red)"></div>
        <div id="fume-save-list" style="margin-top:8px"></div>
    </div>
    <script nonce="${NONCE}">
    (function () {
        const appid = document.getElementById('game-page').dataset.appid;
        const section = document.getElementById('game-saves');
        const list = document.getElementById('fume-save-list');
        const warnings = document.getElementById('fume-save-warnings');
        const backupButton = document.getElementById('fume-save-backup');
        const byId = (id) => document.getElementById(id);
        let offer = null;
        let server = {};

        const size = (n) => n < 1024 * 1024 ? Math.ceil(n / 1024) + ' KB' : (n / 1024 / 1024).toFixed(1) + ' MB';

        function setBusy(busy) {
            section.querySelectorAll('button').forEach((b) => { b.disabled = busy; });
        }

        async function refresh() {
            let j;
            try {
                j = await (await fetch('/api/saves.php?appid=' + encodeURIComponent(appid))).json();
            } catch {
                return;
            }
            if (!j.success) return;
            section.style.display = '';
            offer = j.backups.find((b) => b.name === j.offer) || null;
            byId('fume-save-ask').hidden = !j.ask;
            byId('fume-save-offer').hidden = !offer;
            if (offer) byId('fume-save-offer').textContent = 'Restore the backup from ' + new Date(offer.mtime * 1000).toLocaleString();
            warnings.replaceChildren(...(j.warnings || []).map((text) => {
                const line = document.createElement('div');
                line.textContent = 'Ignored by FUME: ' + text;
                return line;
            }));
            list.replaceChildren();
            if (j.backups.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'fume-empty-mini';
                empty.textContent = 'No backups yet.';
                list.appendChild(empty);
            }
            for (const backup of j.backups) {
                const when = new Date(backup.mtime * 1000).toLocaleString();
                const row = document.createElement('div');
                row.style = 'display:flex;justify-content:space-between;align-items:center;gap:10px;padding:4px 0;border-top:1px solid var(--border)';
                const label = document.createElement('span');
                label.textContent = when + ' (' + size(backup.size) + ')' + (backup.name.endsWith('-prerestore.zip') ? ' - saved before last restore' : '');
                const restore = document.createElement('button');
                restore.type = 'button';
                restore.className = 'fume-btn';
                restore.textContent = 'Restore';
                restore.addEventListener('click', () => {
                    if (!confirm('Restore the backup from ' + when + '? Current save files will be overwritten.')) return;
                    send({ action: 'restore', name: backup.name }, (r) => 'Restored ' + r.files + ' file(s)');
                });
                row.append(label, restore);
                list.appendChild(row);
            }
        }

        const stamp = (save) => new Date(save.created_at * 1000).toLocaleString();

        async function refreshServer() {
            let j;
            try {
                j = await (await fetch('/api/saves.php?action=server&appid=' + encodeURIComponent(appid))).json();
            } catch {
                return;
            }
            server = j.success ? j : {};
            const used = server.mode === 'server' || server.mode === 'both';
            byId('fume-save-server').hidden = !(used || server.current);
            byId('fume-save-server-info').textContent = !server.signedIn ? 'Server saves: sign in to your server account.'
                : server.error ? 'Server saves: ' + server.error
                : server.current ? 'Newest save on the server: ' + stamp(server.current) + ' (' + size(server.current.size) + ')'
                : 'No save on the server yet.';
            byId('fume-save-upload').hidden = !server.signedIn;
            byId('fume-save-server-restore').hidden = !server.current;
            byId('fume-save-server-previous').hidden = !server.previous;
        }

        async function zip(action, done) {
            setBusy(true);
            try {
                const r = await window.fume[action](appid);
                if (r.ok) window.fumeToast(done(r), 'success');
                else if (r.error !== 'Cancelled') window.fumeToast(r.error, 'error');
            } catch (err) {
                window.fumeToast(err.message, 'error');
            } finally {
                await refresh();
                setBusy(false);
            }
        }

        function importZip() {
            if (!confirm('Import saves from a zip? The current save files are backed up, then overwritten.')) return;
            zip('importSaves', (r) => 'Imported ' + r.files + ' file(s)');
        }

        function restoreFromServer(which) {
            if (!confirm('Restore the save of ' + stamp(server[which]) + ' from the server? The current save files are backed up, then overwritten.')) return;
            send({ action: 'server_restore', which }, (r) => 'Restored ' + r.files + ' file(s)');
        }

        byId('fume-save-export').addEventListener('click', () => zip('exportSaves', (r) => 'Exported ' + r.files + ' file(s)'));
        byId('fume-save-import').addEventListener('click', importZip);
        byId('fume-save-ask-import').addEventListener('click', importZip);
        byId('fume-save-keep').addEventListener('click', () => send({ action: 'keep' }, () => 'Your saves are kept'));
        byId('fume-save-offer').addEventListener('click', () => {
            if (!confirm('Restore the backup from ' + new Date(offer.mtime * 1000).toLocaleString() + '? The current save files are backed up, then overwritten.')) return;
            send({ action: 'restore', name: offer.name }, (r) => 'Restored ' + r.files + ' file(s)');
        });
        byId('fume-save-upload').addEventListener('click', async () => {
            if (server.current && !confirm('Replace the save on the server (' + stamp(server.current) + ') with the one on this PC?')) return;
            await send({ action: 'upload' }, (r) => r.sent ? 'Saves uploaded' : 'The server already has these saves');
            await refreshServer();
        });
        byId('fume-save-server-restore').addEventListener('click', () => restoreFromServer('current'));
        byId('fume-save-server-previous').addEventListener('click', () => restoreFromServer('previous'));

        async function send(body, done) {
            setBusy(true);
            try {
                const r = await fetch('/api/saves.php', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ appid, ...body })
                });
                const j = await r.json();
                if (j.success) window.fumeToast(done(j), 'success');
                else window.fumeToast(j.error || 'Failed', 'error');
            } catch (err) {
                window.fumeToast('Network error: ' + err.message, 'error');
            } finally {
                await refresh();
                setBusy(false);
            }
        }

        backupButton.addEventListener('click', () => {
            send({ action: 'backup' }, (r) => r.file ? 'Backup created' : 'Nothing new to back up');
        });
        if (window.fume) window.fume.on('notification', (n) => {
            if (!['save_backup', 'save_uploaded', 'save_upload_failed', 'saves_found'].includes(n.type) || n.data.appid !== appid) return;
            refresh();
            refreshServer();
        });
        refresh();
        refreshServer();
    })();
    </script>
    <!-- fume-saves:end -->

</div>

<div id="game-shot-view" class="fume-modal-bg" style="display:none">
    <button type="button" id="game-shot-prev" class="fume-shot-nav" aria-label="Previous">&#10094;</button>
    <img id="game-shot-full" class="fume-shot-full" alt="">
    <button type="button" id="game-shot-next" class="fume-shot-nav" aria-label="Next">&#10095;</button>
</div>

<div id="install-popup" class="fume-modal-bg" style="display:none">
    <div class="fume-modal" style="max-width:520px;width:90%">
        <div class="fume-modal-header">
            <h3><i class="bi bi-hdd"></i> Install to</h3>
            <button class="fume-modal-close" id="install-popup-close">&times;</button>
        </div>
        <div class="fume-modal-body" id="install-popup-body"></div>
        <label style="display:flex;gap:8px;padding:0 16px 12px;cursor:pointer"><input type="checkbox" id="install-popup-shortcut"> Create a desktop icon that starts the game directly</label>
        <div class="fume-modal-footer" style="gap:8px">
            <button class="fume-btn" id="install-popup-cancel">Cancel</button>
            <button class="fume-btn primary" id="install-popup-go"><i class="bi bi-download"></i> Install</button>
        </div>
    </div>
</div>

<!-- Command selection popup -->
<div id="cmd-popup" class="fume-modal-bg" style="display:none">
    <div class="fume-modal" style="max-width:480px;width:90%">
        <div class="fume-modal-header">
            <h3><i class="bi bi-play-circle"></i> Select Launch Option</h3>
            <button class="fume-modal-close" id="cmd-popup-close">&times;</button>
        </div>
        <div class="fume-modal-body" id="cmd-popup-body"></div>
        <div class="fume-modal-footer" style="gap:8px">
            <button class="fume-btn" id="cmd-popup-cancel">Cancel</button>
            <button class="fume-btn primary" id="cmd-launch-btn"><i class="bi bi-play-fill"></i> Launch Selected</button>
        </div>
    </div>
</div>
</div>
</div>
`,
  };
}

module.exports = { render };
