/* FUME - back / forward / reload and the address line under the top bar */
(function () {
    'use strict';

    const PAGES = ['library', 'store', 'game', 'community', 'downloads', 'console', 'logs', 'chat', 'friends', 'profile', 'player', 'settings', 'admin'];
    const ALIASES = { blackmarket: 'store', market: 'store', server: 'admin' };

    // /?page=game&appid=480 <-> fume://game/480
    window.fumeAddress = {
        format(search) {
            const query = new URLSearchParams(search);
            const page = query.get('page') || 'library';
            query.delete('page');
            let path = page;
            if (page === 'game' && query.get('appid')) {
                path += '/' + query.get('appid');
                query.delete('appid');
            }
            const rest = query.toString();
            return 'fume://' + path + (rest ? '?' + rest : '');
        },
        // null when the text names no page.
        parse(text) {
            const [path, rest] = String(text).trim().replace(/^fume:\/*(app\/)?/i, '').split(/\?(.*)/s);
            const [name, ...arg] = path.replace(/\/+$/, '').split('/');
            const wanted = name.toLowerCase().replace(/ /g, '');
            const page = ALIASES[wanted] || wanted || 'library';
            if (!PAGES.includes(page)) return null;
            const query = new URLSearchParams(rest || '');
            query.delete('page');
            if (arg.length) {
                if (page !== 'game') return null;
                query.set('appid', arg.join('/'));
            }
            const tail = query.toString();
            return '/?page=' + page + (tail ? '&' + tail : '');
        },
    };

    const input = document.getElementById('nav-address');
    if (!input) return;
    const back = document.getElementById('nav-back');
    const forward = document.getElementById('nav-forward');
    const current = window.fumeAddress.format(window.location.search);
    input.value = current;

    const arrows = () => {
        back.disabled = window.navigation ? !window.navigation.canGoBack : false;
        forward.disabled = window.navigation ? !window.navigation.canGoForward : false;
    };
    arrows();
    // A page restored from the back/forward cache keeps the state it was left in.
    window.addEventListener('pageshow', () => { input.value = current; arrows(); });

    back.addEventListener('click', () => window.history.back());
    forward.addEventListener('click', () => window.history.forward());
    document.getElementById('nav-reload').addEventListener('click', () => window.location.reload());

    input.addEventListener('focus', () => input.select());
    input.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
            input.value = current;
            input.blur();
            return;
        }
        if (e.key !== 'Enter') return;
        const href = window.fumeAddress.parse(input.value);
        if (href) window.location.href = href;
        else window.fumeToast('No such page: ' + input.value, 'error');
    });

    const NOT_TEXT = ['button', 'checkbox', 'radio', 'submit', 'reset', 'image', 'file', 'range', 'color'];
    const typing = el => !!el && (el.isContentEditable || el.tagName === 'TEXTAREA'
        || (el.tagName === 'INPUT' && !NOT_TEXT.includes(String(el.type || 'text').toLowerCase())));
    document.addEventListener('keydown', e => {
        if (e.key === 'Backspace' && !(e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.defaultPrevented || typing(e.target))) window.history.back();
        else if (e.altKey && e.key === 'ArrowLeft') window.history.back();
        else if (e.altKey && e.key === 'ArrowRight') window.history.forward();
        else if (e.ctrlKey && e.key.toLowerCase() === 'l') input.focus();
        else return;
        e.preventDefault();
    });
    // Mouse side buttons.
    document.addEventListener('mouseup', e => {
        if (e.button !== 3 && e.button !== 4) return;
        e.preventDefault();
        if (e.button === 3) window.history.back();
        else window.history.forward();
    });
})();

// Server switcher at the top of the main menu, once there is more than one server to switch between.
(async function () {
    'use strict';

    const menu = document.querySelector?.('.fume-topbar-left .dropdown-menu');
    if (!menu) return;
    let servers;
    try {
        servers = (await (await fetch('/api/server_switch.php')).json()).servers || [];
    } catch {
        return;
    }
    if (servers.length < 2) return;
    const items = servers.map(s => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'dropdown-item fume-server-item' + (s.active ? ' active' : '');
        const logo = document.createElement('img');
        logo.src = '/assets/img/Logo.png';
        logo.alt = '';
        b.append(logo, `${s.url.replace(/^https?:\/\//, '')} (${s.username})`);
        b.addEventListener('click', async () => {
            if (s.active) return;
            const r = await (await fetch('/api/server_switch.php', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: s.url }),
            })).json();
            if (r.success) window.location.href = '/';
            else window.fumeToast(r.error || 'Could not switch', 'error');
        });
        const li = document.createElement('li');
        li.append(b);
        return li;
    });
    const divider = document.createElement('li');
    divider.innerHTML = '<hr class="dropdown-divider">';
    menu.prepend(...items, divider);
})();
