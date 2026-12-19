/* FUME - the friends window. Names come from other players on the LAN: textContent only. */
(function () {
    'use strict';

    const root = document.getElementById('friends-window');
    if (!root) return;
    document.title = window.fumeT?.('Friends') ?? 'Friends';

    let friends = [];
    let lan = [];
    let unread = {};
    let myGame = null;
    let filter = '';

    function el(tag, props, ...children) {
        const e = document.createElement(tag);
        for (const [k, v] of Object.entries(props || {})) {
            if (k === 'dataset') Object.assign(e.dataset, v);
            else e[k] = v;
        }
        e.append(...children.filter(c => c !== null && c !== undefined));
        return e;
    }
    const icon = name => el('i', { className: 'bi bi-' + name });
    const nameOf = p => p.display_name || p.persona_name || 'Unknown';

    async function post(url, body) {
        try {
            const j = await (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
            if (!j.success) window.fumeToast(j.error || 'Failed', 'error');
            return !!j.success;
        } catch {
            window.fumeToast('Network error', 'error');
            return false;
        }
    }

    const act = async (url, body) => { if (await post(url, body)) await load(); };

    // ── Header: who I am, my status, adding a friend ─────────────────────────
    const status = el('select', { className: 'fume-select' }, ...[['online', 'Online'], ['away', 'Away'], ['busy', 'Busy'], ['invisible', 'Invisible'], ['offline', 'Offline']]
        .map(([value, textContent]) => el('option', { value, textContent })));
    status.value = root.dataset.status || 'online';
    status.onchange = () => window.fumeSetStatus(status.value);

    const sid = el('input', { className: 'fume-input', placeholder: 'Steam ID', inputMode: 'numeric' });
    const name = el('input', { className: 'fume-input', placeholder: 'Display name' });
    const formTitle = el('div', { className: 'fume-label', textContent: 'Add friend' });
    const save = el('button', { type: 'submit', className: 'fume-btn primary', textContent: 'Add' });
    const cancel = el('button', { type: 'button', className: 'fume-btn', textContent: 'Cancel', onclick: () => { form.hidden = true; } });
    const form = el('form', { className: 'fume-friends-form', hidden: true }, formTitle, sid, name, el('div', { className: 'fume-friends-row' }, save, cancel));
    form.onsubmit = async e => {
        e.preventDefault();
        if (!/^[0-9]{1,20}$/.test(sid.value.trim())) return window.fumeToast('Steam ID must be 1-20 digits', 'error');
        if (!name.value.trim()) return window.fumeToast('Enter a display name', 'error');
        if (!(await post('/api/friend_add.php', { steam_id: sid.value.trim(), display_name: name.value.trim() }))) return;
        form.hidden = true;
        await load();
    };
    function openForm(person) {
        form.hidden = false;
        sid.value = person ? person.steam_id : '';
        sid.readOnly = !!person;
        name.value = person ? nameOf(person) : '';
        formTitle.textContent = person ? 'Rename' : 'Add friend';
        save.textContent = person ? 'Save' : 'Add';
        (person ? name : sid).focus();
    }

    const search = el('input', { type: 'search', className: 'fume-input', placeholder: 'Search friends' });
    search.oninput = () => { filter = search.value.trim().toLowerCase(); paint(); };

    const header = el('div', { className: 'fume-friends-head' },
        el('img', { src: '/assets/img/default_avatar.png', className: 'fume-avatar-sm', alt: '' }),
        el('div', { className: 'fume-friends-me' }, el('span', { className: 'fume-friend-name', textContent: root.dataset.name }), status),
        el('button', { type: 'button', className: 'fume-icon-btn', title: 'Add friend', onclick: () => openForm(null) }, icon('person-plus')),
        el('button', { type: 'button', className: 'fume-icon-btn', title: 'Manage friends', onclick: () => window.fume.send('show_profile', { steam_id: '' }) }, icon('gear')));
    const list = el('div', { className: 'fume-friends-list' });
    root.append(header, search, form, list);

    // ── Actions and the right-click menu ──────────────────────────────────────
    const canInvite = p => !!(myGame && p.ip_address);
    function invite(p) {
        window.fume.send('gbe_send_invite', { to_steam_id: p.steam_id, to_ip: p.ip_address, lobby_id: myGame.lobby_id || '0', appid: myGame.appid || 0 });
        window.fumeToast('Lobby invite sent', 'success');
    }
    const chat = p => window.fumeOpenChat(p.steam_id, nameOf(p));

    let menu = null;
    const closeMenu = () => { menu?.remove(); menu = null; };
    document.addEventListener('click', closeMenu);
    document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });
    window.addEventListener('blur', closeMenu);

    function openMenu(event, items) {
        event.preventDefault();
        closeMenu();
        menu = el('ul', { className: 'fume-context' }, ...items.filter(Boolean).map(([ico, label, run, danger]) =>
            el('li', null, el('button', { type: 'button', className: danger ? 'danger' : '', onclick: () => run() }, icon(ico), el('span', { textContent: label })))));
        document.body.append(menu);
        menu.style.left = Math.max(0, Math.min(event.clientX, window.innerWidth - menu.offsetWidth - 4)) + 'px';
        menu.style.top = Math.max(0, Math.min(event.clientY, window.innerHeight - menu.offsetHeight - 4)) + 'px';
    }

    const menuFor = p => [
        ['chat-dots', 'Send message', () => chat(p)],
        ['person-badge', 'View profile', () => window.fume.send('show_profile', { steam_id: p.steam_id })],
        canInvite(p) && ['controller', 'Invite to game', () => invite(p)],
        p.friend && [p.is_pinned ? 'star-fill' : 'star', p.is_pinned ? 'Remove from favorites' : 'Add to favorites', () => act('/api/friend_pin.php', { steam_id: p.steam_id, pinned: p.is_pinned ? 0 : 1 })],
        p.friend && ['pencil', 'Rename', () => openForm(p)],
        !p.friend && ['person-plus', 'Add friend', () => act('/api/friend_add.php', { steam_id: p.steam_id, display_name: nameOf(p) })],
        ['clipboard', 'Copy Steam ID', () => navigator.clipboard.writeText(p.steam_id)],
        p.friend && ['trash', 'Remove friend', () => { if (confirm('Remove this friend?')) act('/api/friend_remove.php', { steam_id: p.steam_id }); }, true],
    ];

    // ── List ──────────────────────────────────────────────────────────────────
    function row(p) {
        const n = unread[p.steam_id] || 0;
        const game = p.current_game && p.current_game !== '0' ? p.current_game : '';
        const node = el('div', { className: 'fume-friend' + (p.online ? '' : ' offline') + (game ? ' playing' : ''), tabIndex: 0, dataset: { sid: p.steam_id }, title: 'Double-click to chat' },
            el('span', { className: 'fume-status-dot', dataset: { status: p.online ? p.status || 'online' : 'offline' } }),
            el('div', { className: 'fume-friend-text' },
                el('span', { className: 'fume-friend-name', textContent: nameOf(p) }),
                game ? el('span', { className: 'fume-friend-game', textContent: game }) : null),
            n ? el('span', { className: 'fume-friend-unread', textContent: n > 99 ? '99+' : String(n) }) : null);
        node.ondblclick = () => chat(p);
        node.onkeydown = e => { if (e.key === 'Enter') chat(p); };
        node.oncontextmenu = e => openMenu(e, menuFor(p));
        return node;
    }

    function group(title, people) {
        if (!people.length) return null;
        return el('div', { className: 'fume-friend-group' },
            el('div', { className: 'fume-friend-group-title' }, el('span', { textContent: title }), el('span', { textContent: ` (${people.length})` })),
            ...people.map(row));
    }

    function paint() {
        const match = p => !filter || nameOf(p).toLowerCase().includes(filter);
        const mine = friends.filter(match).map(f => ({ ...f, friend: true }));
        const rest = mine.filter(f => !f.is_pinned);
        const strangers = lan.filter(p => !friends.some(f => f.steam_id === p.steam_id)).map(p => ({ ...p, online: true })).filter(match);
        const playing = p => p.current_game && p.current_game !== '0';
        const all = el('div', { className: 'fume-friend', tabIndex: 0, dataset: { sid: '' }, title: 'Double-click to chat' },
            icon('broadcast'), el('div', { className: 'fume-friend-text' }, el('span', { textContent: 'Everyone on the LAN' })),
            unread[''] ? el('span', { className: 'fume-friend-unread', textContent: String(unread['']) }) : null);
        all.ondblclick = () => window.fumeOpenChat('', 'LAN Broadcast');
        all.onkeydown = e => { if (e.key === 'Enter') window.fumeOpenChat('', 'LAN Broadcast'); };
        const groups = [
            group('Favorites', mine.filter(f => f.is_pinned)),
            group('In game', rest.filter(f => f.online && playing(f))),
            group('Online', rest.filter(f => f.online && !playing(f))),
            group('Offline', rest.filter(f => !f.online)),
            group('LAN players', strangers),
        ].filter(Boolean);
        list.replaceChildren(all, ...(groups.length ? groups : [el('p', { className: 'fume-empty-mini', textContent: filter ? 'No match' : 'No friends yet. Add one above.' })]));
    }

    async function load() {
        try {
            const r = await fetch('/api/friends_list.php');
            // Signed out in the main window.
            if (r.status === 401) return window.close();
            const j = await r.json();
            friends = j.friends || [];
            lan = j.lan || [];
            unread = (await (await fetch('/api/chat_unread.php')).json()).by || {};
        } catch {
            return;
        }
        paint();
    }

    window.fume.on('chat', load);
    window.fume.on('chat_read', load);
    window.fume.on('running_game', game => { myGame = game || null; });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
    setInterval(load, 5000);
    load();
})();
