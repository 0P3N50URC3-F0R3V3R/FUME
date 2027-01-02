/* FUME - downloads progress polling */
(function () {
    'use strict';

    const pane  = document.getElementById('downloads-active');
    if (!pane) return;
    const empty = document.getElementById('downloads-empty');

    const ACTIONS = {
        queued: ['pause', 'cancel'], downloading: ['pause', 'cancel'], extracting: ['pause', 'cancel'],
        paused: ['resume', 'cancel'], error: ['retry'],
    };
    const BUTTONS = {
        pause: ['bi-pause-fill', 'Pause'], resume: ['bi-play-fill', 'Resume'],
        cancel: ['bi-x-lg', 'Cancel'], retry: ['bi-arrow-clockwise', 'Retry'],
    };

    let lastSnapshot = {}; // id => {bytes, ts}

    function fmtBytes(b) {
        b = Number(b) || 0;
        const u = ['B', 'KB', 'MB', 'GB', 'TB'];
        let i = 0;
        while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
        return b.toFixed(1) + ' ' + u[i];
    }

    function computeSpeed(id, bytes) {
        const now  = Date.now() / 1000;
        const prev = lastSnapshot[id];
        let speed  = 0;
        if (prev) {
            const dt = Math.max(0.1, now - prev.ts);
            speed = Math.max(0, (bytes - prev.bytes) / dt / (1024 * 1024));
        }
        lastSnapshot[id] = { bytes: bytes, ts: now };
        return Math.round(speed * 100) / 100;
    }

    function buttons(d) {
        return (ACTIONS[d.status] || []).map(action =>
            '<button class="fume-btn" data-dl-action="' + action + '" data-dl-id="' + Number(d.id) + '"' + (d.build ? ' data-dl-build="1"' : '') + '>' +
            '<i class="bi ' + BUTTONS[action][0] + '"></i> ' + BUTTONS[action][1] + '</button>').join(' ');
    }

    // The "no downloads" placeholder lives inside the pane, so the rows get their own container.
    const rows = document.createElement('div');
    pane.appendChild(rows);

    function render(downloads) {
        if (!downloads || downloads.length === 0) {
            rows.innerHTML = '';
            if (empty) empty.style.display = 'block';
            return;
        }
        if (empty) empty.style.display = 'none';
        rows.innerHTML = downloads.map(d => {
            const speed = computeSpeed(d.id, d.downloaded_bytes);
            const label = d.retry
                ? 'Connection lost — retrying (' + (d.retry.max ? Number(d.retry.attempt) + '/' + Number(d.retry.max) : 'attempt ' + Number(d.retry.attempt)) + ')'
                : window.fumeEscape(d.phase || d.status);
            return '<div class="fume-download-item" data-id="' + d.id + '">' +
                '<div class="fume-download-row">' +
                '<h4>' + (d.kind === 'verify' ? 'Verify files: ' : '') + '<span data-no-i18n>' + window.fumeEscape(d.name) + '</span> <span style="color:var(--text-muted); font-size:11px;">[' + window.fumeEscape(d.appid) + ']</span></h4>' +
                '<span class="fume-status-badge ' + (d.retry ? 'retrying' : d.status) + '">' + label + '</span>' +
                '</div>' +
                '<div class="fume-progress-track"><div class="fume-progress-bar" style="width:' + d.pct + '%;"></div></div>' +
                '<div class="fume-download-meta">' +
                '<span>' + d.pct + '%</span>' +
                '<span>' + fmtBytes(d.downloaded_bytes) + ' / ' + fmtBytes(d.total_bytes) + '</span>' +
                (d.status === 'downloading' && !d.retry ? '<span>' + speed + ' MB/s</span>' : '') +
                (d.error ? '<span style="color:var(--red);">' + window.fumeEscape(d.error) + '</span>' : '') +
                '</div><div style="margin-top:8px;display:flex;gap:6px">' + buttons(d) + '</div></div>';
        }).join('');
    }

    // Delegated: the rows are rebuilt on every poll, and the history table has Retry buttons too.
    document.addEventListener('click', async (e) => {
        const button = e.target.closest?.('[data-dl-action]');
        if (!button) return;
        const action = button.dataset.dlAction;
        // A build is written straight into the game folder, and what is written stays.
        const question = button.dataset.dlBuild ? 'Cancel this download?' : 'Cancel this download? The downloaded data is deleted.';
        if (action === 'cancel' && !confirm(question)) return;
        button.disabled = true;
        try {
            const r = await fetch('/api/download_control.php', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action, id: Number(button.dataset.dlId) }),
            });
            const j = await r.json();
            if (!j.success) window.fumeToast(j.error || 'Failed', 'error');
            // The history table is rendered by the page: reload when it changes.
            else if (action === 'cancel' || !rows.contains(button)) return window.location.reload();
        } catch {
            window.fumeToast('Network error', 'error');
        }
        button.disabled = false;
        poll();
    });

    let pollTimer = null;
    let activeInterval = 2000;
    let idleInterval   = 8000;

    let shown = [];
    async function poll() {
        if (!document.hidden) fetch('/api/tray_seen.php', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"what":"downloads"}' }).catch(() => {});
        try {
            const r = await fetch('/api/download_progress.php');
            if (!r.ok) return;
            const data = await r.json();
            if (data.downloads) {
                const ids = data.downloads.map(d => d.id);
                // A row that left the active list is in the history table now, which the page renders.
                if (shown.some(id => !ids.includes(id))) return window.location.reload();
                shown = ids;
                render(data.downloads);
            }
            // Switch interval based on whether downloads are active
            const hasActive = data.downloads && data.downloads.length > 0;
            const want = hasActive ? activeInterval : idleInterval;
            if (pollTimer && want !== currentInterval) {
                stopPolling(); startPolling(want);
            }
        } catch {}
    }

    let currentInterval = activeInterval;
    function startPolling(ms) {
        currentInterval = ms || activeInterval;
        poll();
        pollTimer = setInterval(poll, currentInterval);
    }

    function stopPolling() {
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    }

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) { stopPolling(); } else { startPolling(); }
    });

    window.addEventListener('beforeunload', stopPolling);

    startPolling();
})();
