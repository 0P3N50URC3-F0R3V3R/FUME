/* FUME - notifications */
(function () {
    'use strict';

    let unread    = 0;
    const handled = new Set();
    const badge   = document.getElementById('notif-count');

    function updateBadge() {
        if (!badge) return;
        if (unread > 0) {
            badge.style.display = '';
            badge.textContent = unread > 99 ? '99+' : String(unread);
        } else {
            badge.style.display = 'none';
        }
    }

    function describe(n) {
        const d = n.data || {};
        let msg, type = 'info';
        switch (n.type) {
            case 'download_complete': msg = 'Download complete: ' + d.name; type = 'success'; break;
            case 'download_failed': msg = 'Installing ' + d.name + ' stopped: ' + d.error; type = 'error'; break;
            case 'verify_complete': msg = 'Verified ' + d.name + ': ' + d.repaired + ' file(s) repaired'; type = 'success'; break;
            case 'player_online':    msg = d.name + ' is now online'; break;
            case 'invite':           msg = 'Invite from ' + d.from; break;
            case 'message':          msg = (d.from || 'Someone') + ': ' + (d.preview || ''); break;
            case 'game_launched':    msg = 'Launched ' + d.name; type = 'success'; break;
            case 'save_backup':      msg = 'Saves backed up: ' + d.name; type = 'success'; break;
            case 'save_uploaded':    msg = 'Saves uploaded to the server: ' + d.name; type = 'success'; break;
            case 'save_upload_failed': msg = 'Saves of ' + d.name + ' were not uploaded: ' + d.error; type = 'error'; break;
            case 'update_available': msg = 'Update available: ' + d.version + (d.prerelease ? ' (pre-release)' : '') + '. See Settings.'; break;
            case 'saves_found':      msg = d.name + ' already had saves; they were kept. See its game page.'; break;
            default:                 msg = n.type;
        }
        return { msg, type };
    }

    // One soft two-note chime, synthesised so there is no file to ship. A burst (a backup and an upload
    // finishing together) chimes once.
    let audio = null;
    let lastChime = 0;
    const chimed = new Set();

    function chime() {
        const Context = window.AudioContext || window.webkitAudioContext;
        if (!Context || Date.now() - lastChime < 800) return;
        lastChime = Date.now();
        try {
            audio = audio || new Context();
            if (audio.state === 'suspended') audio.resume();
            const now = audio.currentTime;
            [[880, 0], [1318.5, 0.12]].forEach(([freq, at]) => {
                const osc = audio.createOscillator();
                const gain = audio.createGain();
                osc.frequency.value = freq;
                gain.gain.setValueAtTime(0.0001, now + at);
                gain.gain.exponentialRampToValueAtTime(0.15, now + at + 0.02);
                gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.3);
                osc.connect(gain);
                gain.connect(audio.destination);
                osc.start(now + at);
                osc.stop(now + at + 0.32);
            });
        } catch {}
    }

    function handle(n) {
        if (handled.has(n.id)) return;
        handled.add(n.id);
        unread++;
        updateBadge();
        const { msg, type } = describe(n);
        if (window.fumeToast) window.fumeToast(msg, type);
    }

    // ── Bell panel (a dropdown in the top bar, or the whole notifications popup) ──
    const panel = document.getElementById('notif-panel');

    function line(className, text) {
        const el = document.createElement('div');
        el.className = className;
        el.textContent = text;
        return el;
    }

    function clearButton() {
        const button = line('fume-notif-clear', 'Clear all');
        button.addEventListener('click', async (e) => {
            // A click inside a dropdown would close it.
            e.stopPropagation();
            try {
                await fetch('/api/notif_clear.php', { method: 'POST' });
            } catch {
                return;
            }
            unread = 0;
            updateBadge();
            loadPanel();
        });
        return button;
    }

    async function loadPanel() {
        if (!panel) return;
        let list;
        try {
            list = (await (await fetch('/api/notif_recent.php')).json()).notifications || [];
        } catch {
            return;
        }
        panel.replaceChildren(...(list.length ? [clearButton(), ...list.map(n => {
            const item = line('fume-notif-item', '');
            item.append(line('fume-notif-text', describe(n).msg),
                line('fume-notif-time', n.timestamp ? new Date(n.timestamp * 1000).toLocaleString() : ''));
            return item;
        })] : [line('fume-empty-mini', 'No notifications yet.')]));
    }

    // ── Unread chat messages (top bar) ───────────────────────────────────────
    const chatBadge = document.getElementById('chat-count');

    async function refreshChatBadge() {
        if (!chatBadge) return;
        let count = 0;
        // On the chat page everything counts as read (chat.js marks it so).
        if (document.body?.dataset?.page !== 'chat') {
            try {
                count = (await (await fetch('/api/chat_unread.php')).json()).unread || 0;
            } catch {
                return;
            }
        }
        chatBadge.style.display = count > 0 ? '' : 'none';
        chatBadge.textContent = count > 99 ? '99+' : String(count);
    }

    window.fume.on('chat', m => {
        if (String(m.is_outgoing) !== '1') refreshChatBadge();
    });
    window.fume.on('chat_read', refreshChatBadge);
    refreshChatBadge();

    async function poll() {
        try {
            const r = await fetch('/api/notif_stream.php');
            if (!r.ok) return;
            const data = await r.json();
            if (Array.isArray(data.notifications)) {
                data.notifications.forEach(handle);
            }
        } catch {}
    }

    // Reading the stream marks rows read, which stops the tray flash. A hidden page leaves them
    // unread and picks them up when it is shown again.
    window.fume.on('notification', n => {
        if (!chimed.has(n.id)) {
            chimed.add(n.id);
            if (document.body?.dataset?.notifSound !== 'off') chime();
        }
        if (document.hidden) return;
        handle(n);
        poll();
        loadPanel();
    });

    const btn = document.getElementById('notif-btn');
    if (btn) btn.addEventListener('click', () => { unread = 0; updateBadge(); loadPanel(); });
    if (document.body?.dataset?.page === 'notifications') loadPanel();

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) poll();
    });

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', poll);
    } else {
        poll();
    }
})();
