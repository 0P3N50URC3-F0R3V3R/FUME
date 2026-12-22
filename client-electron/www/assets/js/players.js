/* FUME - Players of the server: search, profile, playtime, add friend. */
(function () {
    'use strict';

    const q = document.getElementById('players-q');
    const list = document.getElementById('players-list');
    const view = document.getElementById('players-view');
    const status = document.getElementById('players-status');
    if (!q || !list || !view || !status) return;

    const el = (tag, props = {}, ...children) => {
        const node = document.createElement(tag);
        for (const [key, value] of Object.entries(props)) {
            if (key === 'own') node.dataset.noI18n = '';
            else node[key] = value;
        }
        node.append(...children);
        return node;
    };
    // What people typed stays as written in every interface language.
    const own = (tag, text, className = '') => el(tag, { own: true, textContent: String(text), className });
    const avatar = (u, className) => el('img', { className, alt: 'avatar', src: u.avatar ? `/api/user_avatar.php?id=${u.id}&v=${u.avatar}` : '/assets/img/default_avatar.png' });
    const played = (minutes) => (minutes < 60 ? minutes + ' min' : (minutes / 60).toFixed(1) + ' h');
    const day = (ts) => (ts ? new Date(ts * 1000).toLocaleDateString() : '—');

    async function get(query) {
        try {
            return await (await fetch('/api/users.php?' + query)).json();
        } catch {
            return { success: false, error: 'Network error' };
        }
    }

    async function addFriend(user, button) {
        try {
            const r = await fetch('/api/friend_add.php', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ steam_id: user.steam_id, display_name: user.persona }),
            });
            const j = await r.json();
            window.fumeToast(j.success ? 'Friend added' : (j.error || 'Failed'), j.success ? 'success' : 'error');
            if (j.success) button.remove();
        } catch {
            window.fumeToast('Network error', 'error');
        }
    }

    const row = (label, value) => el('div', { className: 'fume-form-row' }, el('span', { className: 'fume-label', textContent: label }), own('code', value || '—'));

    function profile(u) {
        const bio = el('div', { className: 'fume-rich' });
        bio.dataset.noI18n = '';
        bio.innerHTML = window.fumeSanitizeHtml(u.bio);
        const add = el('button', { type: 'button', className: 'fume-btn', textContent: 'Add friend' });
        add.onclick = () => addFriend(u, add);
        const games = el('table', { className: 'fume-table' },
            el('thead', {}, el('tr', {}, ...['Game', 'Playtime', 'Last played'].map((t) => el('th', { textContent: t })))),
            el('tbody', {}, ...u.games.map((g) => el('tr', {}, own('td', g.name), own('td', played(g.minutes)), own('td', day(g.last))))));
        view.replaceChildren(
            el('div', { className: 'fume-players-head' }, avatar(u, 'fume-avatar-lg'),
                el('div', {}, own('h3', u.persona), own('div', u.username, 'text-muted-2'), ...(u.steam_id ? [add] : []))),
            row('Steam ID', u.steam_id), row('Epic account ID (EpicId)', u.epic_id), row('Epic product user ID (ProductUserId)', u.epic_uid),
            row('Server user ID', u.id), row('Registered', day(u.registered)), row('Last sign-in', day(u.last_login)),
            el('div', { className: 'fume-card-title', textContent: 'About' }),
            u.bio ? bio : el('div', { className: 'fume-empty-mini', textContent: 'Nothing written.' }),
            el('div', { className: 'fume-card-title', textContent: 'Playtime' }), own('div', played(u.total)),
            u.games.length ? games : el('div', { className: 'fume-empty-mini', textContent: 'Nothing yet.' }));
        view.hidden = false;
    }

    async function open(id) {
        const j = await get('id=' + id);
        if (!j.success) return window.fumeToast(j.error || 'Failed', 'error');
        profile(j.user);
    }

    let turn = 0;
    async function search() {
        const mine = ++turn;
        const j = await get('q=' + encodeURIComponent(q.value));
        if (mine !== turn) return;
        status.textContent = j.success ? (j.users.length ? '' : 'No players.') : j.error || 'Failed';
        list.replaceChildren(...(j.success ? j.users : []).map((u) => {
            const item = el('button', { type: 'button', className: 'fume-players-item' },
                avatar(u, 'fume-avatar-sm'), own('strong', u.persona), own('span', played(u.total), 'text-muted-2'));
            item.onclick = () => open(u.id);
            return item;
        }));
    }

    let typing;
    q.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(search, 300); });
    search();
})();
