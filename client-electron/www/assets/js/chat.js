/* FUME - chat (history from api/chat_stream, live messages pushed through window.fume) */
(function () {
    'use strict';

    const contacts      = document.querySelectorAll('.fume-contact');
    const headerName    = document.getElementById('chat-with');
    const headerMeta    = document.getElementById('chat-with-meta');
    const messagesEl    = document.getElementById('chat-messages');
    const inputEl       = document.getElementById('chat-input');
    const sendBtn       = document.getElementById('chat-send');
    const statusSel     = document.getElementById('chat-status');
    const fileInput     = document.getElementById('chat-file-input');
    const attachPreview = document.getElementById('attach-preview');
    const attachName    = document.getElementById('attach-preview-name');
    const attachClear   = document.getElementById('attach-clear');
    const mySteamId     = document.body.getAttribute('data-steam-id') || '';
    // Steam ids come from LAN peers, so they are compared as data, never built into selectors.
    const contactFor    = sid => [...contacts].find(c => c.getAttribute('data-sid') === String(sid));

    let currentWith   = null;
    let since         = Math.floor(Date.now() / 1000) - 3600;
    const seenIds     = new Set();
    let pendingFile   = null;
    let myRunningGame = null;

    // ── Invite to Game (GBE lobby invite — separate from chat messages) ──────
    function updateInviteBtn() {
        const btn = document.getElementById('btn-send-invite');
        if (!btn) return;
        const contact = currentWith ? contactFor(currentWith) : null;
        const hasIp   = contact?.dataset.ip && contact.dataset.ip !== '';
        btn.style.display = (myRunningGame && currentWith && hasIp) ? '' : 'none';
    }

    function sendLobbyInvite() {
        if (!currentWith || !myRunningGame) return;
        const contact = contactFor(currentWith);
        const toIp    = contact?.dataset.ip || '';
        if (!toIp) { window.fumeToast('Contact IP unknown', 'error'); return; }
        const invitePayload = {
            type: 'gbe_send_invite', to_steam_id: currentWith, to_ip: toIp,
            lobby_id: myRunningGame.lobby_id || '0', appid: myRunningGame.appid || 0,
        };
        window.fume.send('gbe_send_invite', invitePayload);
        window.fumeToast('Lobby invite sent', 'success');
    }
    document.getElementById('btn-send-invite')?.addEventListener('click', sendLobbyInvite);

    // ── Contact selection ─────────────────────────────────────────────────────
    function selectContact(sid, name) {
        contacts.forEach(x => x.classList.remove('active'));
        const match = contactFor(sid);
        if (match) match.classList.add('active');
        currentWith = sid;
        if (headerName) headerName.textContent = name || 'Chat';
        if (headerMeta) headerMeta.textContent = sid === '' ? 'Broadcast to LAN' : ('Steam ID: ' + sid);
        if (inputEl)  { inputEl.disabled = false; inputEl.focus(); }
        if (sendBtn)  sendBtn.disabled = false;
        seenIds.clear();
        if (messagesEl) messagesEl.innerHTML = '';
        since = Math.floor(Date.now() / 1000) - (solo ? 7 * 86400 : 3600);
        clearPendingFile();
        updateInviteBtn();
        poll();
    }

    contacts.forEach(c => c.addEventListener('click', () =>
        selectContact(c.getAttribute('data-sid'), c.getAttribute('data-name'))));

    if (statusSel) statusSel.addEventListener('change', () => window.fumeSetStatus(statusSel.value));

    // ── Attachment handling ───────────────────────────────────────────────────
    if (fileInput) fileInput.addEventListener('change', () => {
        const f = fileInput.files?.[0] || null;
        if (!f) return;
        pendingFile = f;
        if (attachName)    attachName.textContent = f.name + ' (' + fmtBytes(f.size) + ')';
        if (attachPreview) attachPreview.style.display = 'flex';
    });
    if (attachClear) attachClear.addEventListener('click', clearPendingFile);

    function clearPendingFile() {
        pendingFile = null;
        if (fileInput)     fileInput.value = '';
        if (attachPreview) attachPreview.style.display = 'none';
        if (attachName)    attachName.textContent = '';
    }

    function fmtBytes(b) {
        if (b < 1024) return b + ' B';
        if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
        return (b / 1048576).toFixed(1) + ' MB';
    }

    function onChatDelete({ id }) {
        seenIds.delete(String(id));
        // Remove from DOM if currently displayed
        if (messagesEl) {
            [...messagesEl.children].forEach(el => {
                if (el.dataset.msgId === String(id)) el.remove();
            });
        }
    }

    // Having the chat page open reads what arrives; a hidden window leaves it unread.
    // A chat window reads only its own conversation.
    const solo = !!window.__chatSolo;
    const mine = m => (window.__chatInitWith === ''
        ? m.to_steam_id === '' || m.to_steam_id === 'gbe_broadcast'
        : m.from_steam_id === window.__chatInitWith && m.to_steam_id !== '' && m.to_steam_id !== 'gbe_broadcast');
    async function markRead() {
        // A window behind the game is not hidden, only unfocused.
        if (document.hidden || !document.hasFocus()) return;
        const scope = solo ? '?with=' + encodeURIComponent(window.__chatInitWith) : '';
        try { await fetch('/api/chat_unread.php' + scope, { method: 'POST' }); } catch {}
    }
    markRead();

    // ── Push events ────────────────────────────────────────────────────────────
    window.fume.on('chat', m => {
        if (String(m.is_outgoing) !== '1' && (!solo || mine(m))) markRead();
        if (currentWith === null) return;
        const inScope = currentWith !== ''
            ? (m.from_steam_id === currentWith || m.to_steam_id === currentWith)
            : (m.to_steam_id === '' || m.to_steam_id === 'gbe_broadcast');
        if (inScope) appendMessage(m);
    });
    window.fume.on('chat_delete', onChatDelete);
    window.fume.on('gbe_peer_update', ({ steam_id, appid }) => {
        const c = contactFor(steam_id);
        if (!c) return;
        c.dataset.appid = appid || '';
        if (appid > 0) {
            const meta = c.querySelector('.fume-contact-meta');
            if (meta && meta.textContent.trim() === 'on LAN') meta.textContent = '🎮 App ' + appid;
        }
    });
    window.fume.on('running_game', game => {
        myRunningGame = game || null;
        const el = document.getElementById('my-game-indicator');
        if (el) { el.textContent = game ? '🎮 Playing: ' + game.name : ''; el.style.display = game ? '' : 'none'; }
        updateInviteBtn();
    });
    // GBE lobby invite received — toast only, no chat message
    window.fume.on('gbe_invite', invite => {
        const type = invite.type === 'lobby' ? 'Lobby Invite' : 'Game Invite';
        window.fumeToast(`${invite.from || 'Someone'}: ${type} received!`, 'info');
    });

    // ── Message rendering ─────────────────────────────────────────────────────
    const DL_BTN = `<button class="fume-btn fume-dl-btn" style="font-size:11px;padding:3px 10px;margin-top:6px">
            <i class="bi bi-download"></i> Save As…
        </button>`;

    // The file name is attached through the DOM, never through markup: any name must survive unchanged.
    function wireDownload(el, msgId, type, fname) {
        const btn = el.querySelector('.fume-dl-btn');
        if (!btn) return;
        const fallback = type.startsWith('image/') ? 'image' : type.startsWith('video/') ? 'video' : 'file';
        btn.dataset.url  = '/api/chat_attachment.php?id=' + encodeURIComponent(msgId);
        btn.dataset.name = fname || fallback;
        btn.addEventListener('click', () =>
            window.fume.send('download_attachment', { url: btn.dataset.url, filename: btn.dataset.name }));
    }

    function renderAttachment(msgId, type, fname) {
        if (!msgId || !type) return '';
        const url  = '/api/chat_attachment.php?id=' + encodeURIComponent(msgId);
        const safe = window.fumeEscape(fname || 'attachment');
        if (type.startsWith('image/'))
            return `<div style="margin-top:6px">
                <img src="${url}" alt="${safe}" style="max-width:260px;max-height:200px;border-radius:4px;display:block">
                ${DL_BTN}
            </div>`;
        if (type.startsWith('video/'))
            return `<div style="margin-top:6px">
                <video src="${url}" controls style="max-width:280px;border-radius:4px;display:block"></video>
                ${DL_BTN}
            </div>`;
        const icon = type === 'application/pdf' ? 'bi-file-pdf' :
                     (type.includes('zip') || type.includes('rar')) ? 'bi-file-zip' : 'bi-file-earmark';
        return `<div style="margin-top:6px;display:flex;align-items:center;gap:8px">
            <i class="bi ${icon}" style="color:var(--accent);font-size:18px"></i>
            <span style="font-size:12px;color:var(--text-primary)">${safe}</span>
            ${DL_BTN}
        </div>`;
    }

    function appendMessage(m) {
        const id = String(m.id);
        if (seenIds.has(id)) return;
        seenIds.add(id);

        const out  = String(m.is_outgoing) === '1' || m.from_steam_id === mySteamId;
        const time = new Date((m.timestamp || Math.floor(Date.now() / 1000)) * 1000).toLocaleTimeString();
        const hasAttach = !!m.attachment_type;
        const showText  = m.message && !(hasAttach && m.message === (m.attachment_name || ''));

        const div = document.createElement('div');
        div.className = 'fume-msg ' + (out ? 'out' : 'in');
        div.dataset.msgId = id;
        div.innerHTML =
            '<div class="fume-msg-bubble" data-no-i18n>' +
                (showText ? window.fumeEscape(m.message) : '') +
                (hasAttach ? renderAttachment(m.id, m.attachment_type, m.attachment_name) : '') +
            '</div>' +
            '<div class="fume-msg-meta">' + window.fumeEscape(m.from_name || 'Unknown') + (out ? ' (you)' : '') + ' • ' + time + '</div>';
        if (hasAttach) wireDownload(div, m.id, m.attachment_type, m.attachment_name);
        messagesEl.appendChild(div);
        messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    // ── History ───────────────────────────────────────────────────────────────
    async function poll() {
        if (currentWith === null) return;
        try {
            const qs = '?since=' + encodeURIComponent(since) +
                       (currentWith !== '' ? '&with=' + encodeURIComponent(currentWith) : '');
            const r = await fetch('/api/chat_stream.php' + qs);
            if (!r.ok) return;
            const d = await r.json();
            if (Array.isArray(d.messages)) {
                d.messages.forEach(m => appendMessage(m));
                if (d.since) since = d.since;
            }
        } catch {}
    }

    // ── Send ──────────────────────────────────────────────────────────────────
    let sending = false;
    async function sendCurrent() {
        if (sending) return;
        const text = (inputEl?.value || '').trim();
        if (!text && !pendingFile) return;
        if (currentWith === null) return;
        const target = currentWith;
        if (inputEl) inputEl.value = '';
        sending = true;

        let ok = false, sentId = null, sentAt = null, sentName = null;

        try {
            let r;
            if (pendingFile) {
                const fd = new FormData();
                fd.append('to_steam_id', currentWith);
                fd.append('message', text);
                fd.append('attachment', pendingFile, pendingFile.name);
                r = await fetch('/api/chat_send.php', { method: 'POST', body: fd });
            } else {
                r = await fetch('/api/chat_send.php', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ message: text, to_steam_id: currentWith }),
                });
            }
            const j = await r.json();
            ok = j.success;
            sentId = j.id ?? null;
            sentAt = j.timestamp ?? null;
            sentName = j.from_name ?? null;
            if (!ok) window.fumeToast(j.error || 'Send failed', 'error');
        } catch { window.fumeToast('Network error', 'error'); }
        sending = false;

        if (!ok) {
            if (inputEl && !inputEl.value && currentWith === target) inputEl.value = text;
            return;
        }

        if (pendingFile) {
            // File send: no optimistic render — the pushed row
            // has attachment_type/attachment_name for proper image/link display
            clearPendingFile();
        } else if (sentId !== null && currentWith === target) {
            // The push of this row may have arrived already: appendMessage renders each id once.
            appendMessage({
                id: sentId, from_steam_id: mySteamId, from_name: sentName, to_steam_id: target,
                message: text, timestamp: sentAt, is_outgoing: 1,
            });
        }
    }

    if (sendBtn) sendBtn.addEventListener('click', sendCurrent);
    if (inputEl) inputEl.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendCurrent(); }
    });

    window.addEventListener?.('focus', () => { markRead(); poll(); });

    // ── Lifecycle ─────────────────────────────────────────────────────────────
    // Catches up on anything missed while the window was hidden.
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) return;
        markRead();
        poll();
    });

    if (solo) {
        document.body.classList.add('fume-chat-solo');
        document.title = window.__chatInitWith ? window.__chatInitName : window.fumeT?.('LAN Broadcast') ?? 'LAN Broadcast';
    }
    if (solo || window.__chatInitWith)
        selectContact(window.__chatInitWith, window.__chatInitName || window.__chatInitWith);
})();
