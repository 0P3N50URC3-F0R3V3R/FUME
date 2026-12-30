/* FUME - main app JS */
(function () {
    'use strict';

    window.fumeToast = function (msg, type = 'info') {
        const container = document.getElementById('toast-container');
        if (!container) { console.log('[toast]', type, msg); return; }
        const cls = {
            success: 'bg-success', error: 'bg-danger', warning: 'bg-warning', info: 'bg-primary'
        }[type] || 'bg-secondary';
        const el = document.createElement('div');
        el.className = 'toast align-items-center text-white ' + cls + ' border-0';
        el.setAttribute('role', 'alert');
        el.innerHTML = `
            <div class="d-flex">
                <div class="toast-body">${escapeHtml(msg)}</div>
                <button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button>
            </div>`;
        container.appendChild(el);
        const t = new bootstrap.Toast(el, { delay: 3500 });
        t.show();
        el.addEventListener('hidden.bs.toast', () => el.remove());
    };

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, c => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]));
    }
    window.fumeEscape = escapeHtml;

    // Page numbers (from 0) a pager offers: both ends and two on each side of the current one; null is a gap.
    window.fumePageList = (page, pages) => {
        const near = [...Array(pages).keys()].filter(n => n === 0 || n === pages - 1 || Math.abs(n - page) <= 2);
        return near.flatMap((n, i) => {
            const skipped = i ? n - near[i - 1] - 1 : 0;
            return skipped === 0 ? [n] : skipped === 1 ? [n - 1, n] : [null, n];
        });
    };

    // Server-supplied rich text. The output is built from scratch: only these tags, never with
    // attributes, and everything else is escaped text, so it is safe to assign to innerHTML.
    const SAFE_TAGS = new Set(['h1', 'h2', 'blockquote', 'b', 'i', 'u', 'em', 'strong', 'br', 'p', 'ul', 'ol', 'li', 'h3', 'h4', 'code']);
    const MARKUP_RE = /<!--[\s\S]*?(?:-->|$)|<[!?][^>]*(?:>|$)|<(\/?)([A-Za-z][^\s/>]*)((?:=\s*"[^"]*(?:"|$)|=\s*'[^']*(?:'|$)|[^>=]|=)*)(?:>|$)/g;
    const safeText = (s) => s.replace(/&(?!(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});)|[<>"']/gi,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    window.fumeSanitizeHtml = function (input) {
        const src = String(input ?? '');
        const open = [];
        let out = '';
        let last = 0;
        const re = new RegExp(MARKUP_RE);
        let m;
        while ((m = re.exec(src))) {
            out += safeText(src.slice(last, m.index));
            last = re.lastIndex;
            if (m[2] === undefined) continue;
            const closing = m[1] === '/';
            const tag = m[2].toLowerCase();
            if (!closing && (tag === 'script' || tag === 'style')) {
                const end = new RegExp('</' + tag + '(?=[\\s/>])[^>]*(?:>|$)', 'gi');
                end.lastIndex = last;
                last = re.lastIndex = end.exec(src) ? end.lastIndex : src.length;
                continue;
            }
            if (!SAFE_TAGS.has(tag)) continue;
            if (tag === 'br') {
                out += '<br>';
            } else if (!closing) {
                open.push(tag);
                out += '<' + tag + '>';
            } else if (open.includes(tag)) {
                let t;
                do {
                    t = open.pop();
                    out += '</' + t + '>';
                } while (t !== tag);
            }
        }
        out += safeText(src.slice(last));
        while (open.length) out += '</' + open.pop() + '>';
        return out;
    };

    // A game's genres are one string, ';' separated; older data used ','.
    window.fumeGenres = function (genre) {
        const parts = String(genre ?? '').split(/[;,]/).map(g => g.trim()).filter(Boolean);
        return parts.filter((g, i) => parts.findIndex(x => x.toLowerCase() === g.toLowerCase()) === i);
    };

    window.fumeNavigate = function (page) {
        window.location.href = '/?page=' + encodeURIComponent(page);
    };

    window.fumeLaunch = async function (appid) {
        try {
            window.fumeToast('Launching...', 'info');
            const r = await fetch('/api/launch.php', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ appid })
            });
            const j = await r.json();
            window.fumeToast(j.success ? (j.message || 'Launched') : (j.error || 'Failed'),
                             j.success ? 'success' : 'error');
        } catch (e) {
            window.fumeToast('Network error', 'error');
        }
    };

    // Black Market: puts a game in the library without downloading it. Resolves true once it is there.
    window.fumeAddToLibrary = async function (appid) {
        try {
            const r = await fetch('/api/game_add.php', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ appid })
            });
            const j = await r.json();
            window.fumeToast(j.success ? 'Added to library' : (j.error || 'Failed'), j.success ? 'success' : 'error');
            return !!j.success;
        } catch (e) {
            window.fumeToast('Network error', 'error');
            return false;
        }
    };

    // Why Play is refused for a library entry, or '' when it is not. A game that was uninstalled is not broken.
    window.fumeLaunchBlock = function (g) {
        if (!g || !g.install_path) return 'Not installed';
        return g.exe_missing ? 'Game executable not found' : '';
    };

    // Play buttons rendered by a page itself (download history).
    window.fumeDisableMissing = async function () {
        const buttons = [...document.querySelectorAll('[data-launch-appid]')];
        if (!buttons.length) return;
        try {
            const j = await (await fetch('/api/games.php?show_hidden=1')).json();
            if (!j.games) return;
            for (const b of buttons) {
                const block = window.fumeLaunchBlock(j.games.find(g => g.appid === b.dataset.launchAppid));
                b.disabled = !!block;
                if (block) b.title = block;
            }
        } catch {}
    };

    let backdropCall = 0;
    window.fumeBackdrop = function (src) {
        const call = ++backdropCall;
        const el = document.getElementById('fume-backdrop');
        if (!el) return;
        if (!src) {
            el.classList.remove('on');
            return;
        }
        const img = new Image();
        img.onload = () => {
            if (call !== backdropCall) return;
            const paint = () => {
                if (call !== backdropCall) return;
                el.style.backgroundImage = 'url(' + JSON.stringify(src) + ')';
                el.classList.add('on');
            };
            // A change fades out, swaps and fades in; the first one just fades in.
            if (el.classList.contains('on') && el.style.backgroundImage !== 'url(' + JSON.stringify(src) + ')') {
                el.classList.remove('on');
                setTimeout(paint, 500);
            } else paint();
        };
        img.onerror = () => {
            if (call === backdropCall) el.classList.remove('on');
        };
        img.src = src;
    };

    // Image load errors do not bubble, hence the capture phase.
    document.addEventListener('error', (e) => {
        const img = e.target;
        const fallback = img?.tagName === 'IMG' ? img.dataset.fallback : '';
        if (!fallback) return;
        delete img.dataset.fallback;
        img.src = fallback;
    }, true);

    function serverStatusCheck() {
        // Status is now pushed by Node.js WebSocket (fume-ws.js handles updates).
        // This function kept as fallback stub for non-Electron deployments.
        if (window.fumeWS) return; // WS handles it
        const dot   = document.getElementById('server-dot');
        const label = document.getElementById('server-label');
        if (!dot) return;
        fetch('/api/server_status.php', { cache: 'no-store' })
            .then(r => r.json())
            .then(j => {
                dot.className     = 'fume-dot ' + (j.online ? 'online' : 'offline');
                label.textContent = j.online ? `online ${j.latency_ms}ms` : 'offline';
            })
            .catch(() => {
                dot.className = 'fume-dot offline';
                label.textContent = 'offline';
            });
    }

    function setFriendsCount(n) {
        const count = document.getElementById('friends-count');
        if (count) count.textContent = n;
    }

    async function loadFriendsCount() {
        if (!document.getElementById('friends-count')) return;
        try {
            const j = await (await fetch('/api/friends_list.php')).json();
            const friends = (j.friends || []).filter(f => f.online);
            const lanOnly = (j.lan || []).filter(p => !(j.friends || []).some(f => f.steam_id === p.steam_id));
            setFriendsCount(friends.length + lanOnly.length);
        } catch {
            setFriendsCount(0);
        }
    }

    async function loadDownloadBar() {
        const bar = document.getElementById('bar-downloads');
        if (!bar) return;
        try {
            const r = await fetch('/api/download_progress.php');
            if (!r.ok) return;
            const downloads = (await r.json()).downloads || [];
            const d = downloads.find(x => x.status === 'downloading' || x.status === 'extracting') || downloads[0];
            bar.dataset.idle = d ? '' : '1';
            if (!d) {
                bar.textContent = 'No downloads';
                return;
            }
            const pct = Number(d.pct) || 0;
            const status = escapeHtml(d.status);
            const badge = d.status === 'downloading'
                ? '' : `<span class="fume-status-badge ${status}">${escapeHtml(d.phase || d.status)}</span>`;
            bar.innerHTML = `
                <span class="fume-bar-name">${escapeHtml(d.name || 'Download')}</span>
                ${badge}
                <span>${pct}%</span>
                <span class="fume-progress-track"><span class="fume-progress-bar" style="width:${pct}%"></span></span>`;
        } catch {}
    }

    // Only an admin's client has uploads to list.
    async function loadUploadBar() {
        const downloads = document.getElementById('bar-downloads');
        if (!downloads) return;
        try {
            const r = await fetch('/api/admin_upload.php');
            if (!r.ok) return;
            const jobs = ((await r.json()).uploads || []).filter(j => !j.check && ['queued', 'unpacking', 'uploading', 'retrying', 'finishing'].includes(j.status));
            let bar = document.getElementById('bar-uploads');
            if (!bar) {
                bar = document.createElement('a');
                bar.id = 'bar-uploads';
                bar.href = '/?page=admin&tab=uploads';
                downloads.after(bar);
            }
            bar.hidden = !jobs.length;
            if (!jobs.length) return;
            const job = jobs.find(j => j.status !== 'queued') || jobs[0];
            const pct = job.total ? Math.min(100, Math.floor(job.sent / job.total * 1000) / 10) : 0;
            const badge = job.status === 'uploading' ? '' : `<span class="fume-status-badge ${escapeHtml(job.status)}">${escapeHtml(job.status)}</span>`;
            bar.innerHTML = `
                <i class="bi bi-cloud-upload"></i>
                <span class="fume-bar-name">${escapeHtml(job.filename)}</span>
                ${badge}
                <span>${pct}%</span>
                <span class="fume-progress-track"><span class="fume-progress-bar" style="width:${pct}%"></span></span>
                ${jobs.length > 1 ? `<span>+${jobs.length - 1} queued</span>` : ''}`;
        } catch {}
    }

    // The client keeps one window per conversation: opening it again brings it forward.
    window.fumeOpenFriends = () => window.open('/?page=friends&popup=1', '_blank', 'width=300,height=620');
    window.fumeOpenChat = (sid, name) => window.open('/?page=chat&popup=1&with=' + encodeURIComponent(sid) + '&name=' + encodeURIComponent(name),
        '_blank', 'width=420,height=540');

    // Chat links open a conversation; the chat icon and the Friends and Chat menu entries open the friends window.
    function initFriendWindows() {
        document.getElementById('friends-toggle')?.addEventListener('click', () => window.fumeOpenFriends());
        document.addEventListener('click', e => {
            const link = e.target?.closest?.('a[href^="/?page=chat&with="], #chat-icon-btn, a.dropdown-item[href="/?page=chat"], a.dropdown-item[href="/?page=friends"]');
            if (!link) return;
            e.preventDefault();
            const q = new URLSearchParams(link.getAttribute('href').slice(2));
            if (q.has('with')) window.fumeOpenChat(q.get('with'), q.get('name') || q.get('with'));
            else window.fumeOpenFriends();
        });
    }

    async function setStatus(status) {
        try {
            const r = await fetch('/api/profile_update.php', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status })
            });
            const j = await r.json();
            window.fumeToast(j.success ? `Status: ${status}` : 'Failed', j.success ? 'success' : 'error');
            if (j.success) {
                document.querySelectorAll('.fume-user-btn .fume-status-dot').forEach(d => {
                    d.setAttribute('data-status', status);
                });
            }
        } catch {
            window.fumeToast('Network error', 'error');
        }
    }
    window.fumeSetStatus = setStatus;

    function initApp() {
        // Status setter from dropdown
        document.querySelectorAll('.fume-status-set').forEach(a => {
            a.addEventListener('click', e => {
                e.preventDefault();
                setStatus(a.getAttribute('data-status'));
            });
        });

        // Sync games menu
        const syncBtn = document.getElementById('menu-sync-games');
        if (syncBtn) {
            syncBtn.addEventListener('click', async e => {
                e.preventDefault();
                window.fumeToast('Syncing...', 'info');
                try {
                    // Sync depot list + cache metadata/images for installed games
                    const [syncRes, cacheRes] = await Promise.allSettled([
                        fetch('/api/sync_games.php').then(r => r.json()),
                        fetch('/api/cache_metadata.php').then(r => r.json()),
                    ]);
                    const sync  = syncRes.status  === 'fulfilled' ? syncRes.value  : null;
                    const cache = cacheRes.status === 'fulfilled' ? cacheRes.value : null;
                    const msg = [
                        sync?.success  ? `${sync.new_available?.length || 0} new in depot` : null,
                        cache?.success ? `${cache.cached || 0} games metadata cached` : null,
                    ].filter(Boolean).join(', ') || 'Sync done';
                    if (sync?.success) window.fumeToast(msg, 'success');
                    else window.fumeToast(sync?.error || 'Sync failed', 'error');
                } catch { window.fumeToast('Sync failed', 'error'); }
            });
        }

        // About menu
        const about = document.getElementById('menu-about');
        if (about) {
            about.addEventListener('click', e => {
                e.preventDefault();
                window.fumeToast('FUME 1.0.0 - LAN gaming platform', 'info');
            });
        }

        initFriendWindows();
        window.fumeDisableMissing();
        serverStatusCheck();
        loadFriendsCount();
        loadDownloadBar();
        loadUploadBar();
        setInterval(serverStatusCheck, 60000);   // was 30s, now 60s
        setInterval(loadFriendsCount, 20000);
        setInterval(loadDownloadBar, 2000);
        setInterval(loadUploadBar, 2000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initApp);
    } else {
        initApp();
    }
})();
