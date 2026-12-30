/* FUME - store / black market */
(function () {
    'use strict';

    let allGames = [];
    let currentGenre = 'all';
    let currentCollection = '';
    let currentQuery = '';
    let featuredId = '';
    let featurePool = [];
    let currentPage = 0;
    const PAGE_SIZE = 36;
    const SORTS = {
        name:  (a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' }),
        year:  (a, b) => (Number(a.release_year) || 0) - (Number(b.release_year) || 0),
        genre: (a, b) => String(window.fumeGenres(a.genre)[0] || '').localeCompare(String(window.fumeGenres(b.genre)[0] || ''), undefined, { sensitivity: 'base' }),
        size:  (a, b) => (Number(a.file_size) || 0) - (Number(b.file_size) || 0),
        added: (a, b) => (Number(a.upload_date) || 0) - (Number(b.upload_date) || 0),
    };
    let currentSort = window.localStorage?.getItem('fume.storeSort') || 'name-asc';

    const grid    = document.getElementById('store-grid');
    const offline = document.getElementById('store-offline');
    const signin  = document.getElementById('store-signin');
    const search  = document.getElementById('store-search');
    const featured = document.getElementById('store-featured');
    const sortEl  = document.getElementById('store-sort');
    const pagerEl = document.getElementById('store-pager');
    const genreEl = document.getElementById('store-genre');
    const collectionEl = document.getElementById('store-collection');
    const collectionKey = g => String(g.collection || '').trim().toLowerCase();
    const pagers = [document.getElementById('store-pager-top'), pagerEl].filter(Boolean);
    const toolsEl = document.getElementById('store-tools');
    let toolsOnly = window.localStorage?.getItem('fume.storeTools') === '1';
    const shown = () => allGames.filter(g => (g.kind === 'tool') === toolsOnly);
    if (toolsEl) {
        toolsEl.checked = toolsOnly;
        toolsEl.addEventListener('change', () => {
            toolsOnly = toolsEl.checked;
            window.localStorage?.setItem('fume.storeTools', toolsOnly ? '1' : '0');
            currentPage = 0;
            buildFilters();
            renderStore();
        });
    }

    // A server that wants a sign-in is not offline, and waiting will not bring the store.
    function askSignIn(ask) {
        if (signin) signin.style.display = ask ? 'block' : 'none';
        if (!ask) return;
        if (offline) offline.style.display = 'none';
        if (!allGames.length) grid.innerHTML = '<div class="fume-empty-state"><i class="bi bi-person-lock"></i><p>This server needs a sign-in.</p></div>';
    }

    async function applyGames(games, online) {
        if (offline) offline.style.display = online ? 'none' : 'block';
        if (!games || games.length === 0) {
            allGames = [];
            renderFeatured();
            grid.innerHTML = online
                ? '<div class="fume-empty-state"><p>No games in depot.</p></div>'
                : '<div class="fume-empty-state"><i class="bi bi-wifi-off"></i><p>Server offline — no store data yet.</p></div>';
            return;
        }
        // Mark the games that are in the library, and those that are installed
        try {
            const lib  = await fetch('/api/games.php?show_hidden=1').then(r => r.json());
            const rows = Object.fromEntries((lib.games || []).map(g => [g.appid, g]));
            allGames = games.map(g => {
                const row = rows[g.appid];
                return { ...g, inLibrary: !!row, installed: !!(row && row.exe_path && row.install_path && parseInt(row.hidden, 10) === 0) };
            });
        } catch {
            allGames = games;
        }
        buildFilters();
        renderStore();
    }

    async function loadStore() {
        if (!grid) return;
        grid.innerHTML = '<div class="fume-empty-state"><i class="bi bi-arrow-repeat"></i><p>Loading...</p></div>';

        // Electron WS: use Node.js pushed cache (non-blocking, already fetched async)
        if (window.fumeWS) {
            const cached = window.fumeStoreCache || [];
            if (cached.length > 0) {
                applyGames(cached, true);
            } else {
                grid.innerHTML = '<div class="fume-empty-state"><i class="bi bi-hourglass-split"></i><p>Waiting for server data...</p></div>';
                window.fumeWS.send({ type: 'refresh_store' });
                if (signin?.style.display === 'block') askSignIn(true);
            }
            return;
        }

        // Non-Electron fallback: PHP proxy
        try {
            const j = await fetch('/api/store_list.php').then(r => r.json());
            applyGames(j.games || [], j.online !== false);
        } catch {
            grid.innerHTML = '<div class="fume-empty-state"><i class="bi bi-x-circle"></i><p>Failed to load.</p></div>';
        }
    }

    // WS push: refresh store when Node.js sends new data
    if (window.fumeWS) {
        window.fumeWS.on('store_updated', data => {
            if (document.body?.dataset?.page === 'store') applyGames(data || [], true);
        });
        window.fumeWS.on('status', ({ online, sign_in }) => {
            if (!online && offline) offline.style.display = 'block';
            askSignIn(!online && !!sign_in);
        });
    }

    function buildFilters() {
        const option = (value, label, attr = '') => `<option value="${window.fumeEscape(value)}"${attr}>${window.fumeEscape(label)}</option>`;
        const games = shown();
        if (genreEl) {
            const genres = window.fumeGenres(games.map(g => g.genre || '').join(';')).sort((a, b) => a.localeCompare(b));
            if (!genres.some(g => g.toLowerCase() === currentGenre)) currentGenre = 'all';
            genreEl.innerHTML = option('all', 'All') + genres.map(g => option(g.toLowerCase(), g)).join('');
            genreEl.value = currentGenre;
        }
        if (collectionEl) {
            const names = new Map();
            for (const g of games) {
                const key = collectionKey(g);
                if (key && !names.has(key)) names.set(key, String(g.collection).trim());
            }
            if (!names.has(currentCollection)) currentCollection = '';
            const sorted = [...names].sort((a, b) => a[1].localeCompare(b[1], undefined, { numeric: true, sensitivity: 'base' }));
            collectionEl.innerHTML = option('', 'Off') + sorted.map(([key, name]) => option(key, name, ' data-no-i18n')).join('');
            collectionEl.value = currentCollection;
            collectionEl.disabled = !names.size;
        }
    }

    const KEPT = 'fume.storeState';
    const reopened = window.performance?.getEntriesByType?.('navigation')?.[0]?.type === 'back_forward';
    let keptScroll = 0;

    // Back from a game lands on the same page of the same search, not on the first one.
    // The page scrolls inside .fume-content, not the window.
    const scroller = () => grid.closest?.('.fume-content') || document.scrollingElement || null;

    function keepState() {
        window.sessionStorage?.setItem(KEPT, JSON.stringify({ page: currentPage, query: currentQuery, genre: currentGenre, collection: currentCollection, y: scroller()?.scrollTop || 0 }));
    }

    if (reopened) {
        try {
            const kept = JSON.parse(window.sessionStorage?.getItem(KEPT) || 'null');
            if (kept) {
                currentPage = Number(kept.page) || 0;
                currentQuery = String(kept.query || '');
                currentGenre = String(kept.genre || 'all');
                currentCollection = String(kept.collection || '');
                keptScroll = Number(kept.y) || 0;
                if (search) search.value = currentQuery;
            }
        } catch {}
    }

    function renderStore() {
        if (!allGames.length) return;
        let list = shown();
        // A picked collection shows whole: search and genre wait, greyed out, until it is off again.
        if (search) search.disabled = !!currentCollection;
        if (genreEl) genreEl.disabled = !!currentCollection;
        if (currentCollection) {
            list = list.filter(g => collectionKey(g) === currentCollection);
        } else {
            if (currentGenre !== 'all') {
                list = list.filter(g => window.fumeGenres(g.genre).some(x => x.toLowerCase() === currentGenre));
            }
            if (currentQuery) {
                const q = currentQuery.trim().toLowerCase();
                list = list.filter(g => `${g.name || ''}\n${g.appid}`.toLowerCase().includes(q));
            }
        }
        featurePool = list.filter(g => g.background_url);
        renderFeatured(featurePool.find(g => g.appid === featuredId) || pickFeatured());
        if (list.length === 0) {
            grid.innerHTML = '<div class="fume-empty-state"><p>No games match.</p></div>';
            renderPager(0);
            return;
        }
        const [sortKey, sortDir] = currentSort.split('-');
        const cmp = SORTS[sortKey] || SORTS.name;
        const dir = sortDir === 'desc' ? -1 : 1;
        list = list.slice().sort((a, b) => (cmp(a, b) || SORTS.name(a, b)) * dir);
        const pages = Math.ceil(list.length / PAGE_SIZE);
        currentPage = Math.min(currentPage, pages - 1);
        renderPager(list.length);
        list = list.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
        grid.innerHTML = list.map(g => {
            const size = g.size_formatted || formatBytes(g.file_size || 0);
            const installedBadge = g.installed
                ? '<span style="color:var(--green);font-size:10px"><i class="bi bi-check-circle-fill"></i> Installed</span>'
                : '<span style="color:var(--text-muted);font-size:10px">Not installed</span>';
            const libraryBtn = g.inLibrary
                ? '<button class="fume-btn fume-icon-btn" disabled title="In library" aria-label="In library"><i class="bi bi-bookmark-check"></i></button>'
                : '<button class="fume-btn fume-icon-btn" data-action="add" title="Add to library" aria-label="Add to library"><i class="bi bi-bookmark-plus"></i></button>';
            const actionBtn = g.installed
                ? '<button class="fume-btn" style="opacity:.7" disabled><i class="bi bi-check-circle"></i> Installed</button>'
                : '<button class="fume-btn primary" data-action="detail"><i class="bi bi-info-circle"></i> Details</button>' + libraryBtn;
            return `
            <div class="fume-game-card" data-appid="${window.fumeEscape(g.appid)}">
                <div class="fume-tilt">
                    <div class="fume-tilt-frame">
                        <img class="fume-tilt-img" src="${window.fumeEscape(g.cover_url || g.cover || '/assets/img/default_cover.png')}"${g.depth_url ? ` data-depth="${window.fumeEscape(g.depth_url)}"` : ''} data-fallback="/assets/img/default_cover.png" alt="">
                    </div>
                    <div class="fume-game-overlay">${actionBtn}</div>
                </div>
                <div class="fume-game-info" style="flex-direction:column;align-items:flex-start;gap:2px;padding:6px 8px">
                    <span class="fume-game-name" title="${window.fumeEscape(g.name)}">${window.fumeEscape(g.name)}</span>
                    <div style="display:flex;justify-content:space-between;width:100%;align-items:center">
                        ${installedBadge}
                        ${size ? `<span class="fume-game-meta">${window.fumeEscape(size)}</span>` : ''}
                    </div>
                </div>
            </div>`;
        }).join('');
        if (keptScroll) {
            const y = keptScroll;
            keptScroll = 0;
            const box = scroller();
            if (box) {
                box.scrollTop = y;
                window.requestAnimationFrame?.(() => { box.scrollTop = y; });
            }
        }
        keepState();
        grid.querySelectorAll('.fume-game-card').forEach(card => {
            const appid = card.getAttribute('data-appid');
            const open = () => openGame(appid);
            const btn = card.querySelector('[data-action="detail"]');
            if (btn) btn.addEventListener('click', e => { e.stopPropagation(); open(); });
            const add = card.querySelector('[data-action="add"]');
            if (add) add.addEventListener('click', e => { e.stopPropagation(); addToLibrary(appid, add); });
            card.addEventListener('click', open);
        });
    }

    async function addToLibrary(appid, btn) {
        btn.disabled = true;
        if (!await window.fumeAddToLibrary(appid)) { btn.disabled = false; return; }
        const game = allGames.find(g => g.appid === appid);
        if (game) game.inLibrary = true;
        renderStore();
    }

    let pageCount = 0;

    function goToPage(page) {
        currentPage = page;
        renderStore();
        const box = scroller();
        if (box) box.scrollTop = 0;
    }

    function renderPager(total) {
        pageCount = Math.ceil(total / PAGE_SIZE);
        const pages = pageCount;
        const button = (to, label, title, off, current) =>
            `<button type="button" class="fume-btn${current ? ' active' : ''}" data-go="${to}"${title ? ` title="${title}"` : ''}${off ? ' disabled' : ''}>${label}</button>`;
        const first = currentPage <= 0;
        const last = currentPage >= pages - 1;
        const markup = pages <= 1 ? '' : button(0, '&laquo;', 'First page', first) + button(currentPage - 1, '&lsaquo;', 'Previous page', first) +
            window.fumePageList(currentPage, pages).map(n => (n === null ? '<span>&hellip;</span>' : button(n, n + 1, '', false, n === currentPage))).join('') +
            button(currentPage + 1, '&rsaquo;', 'Next page', last) + button(pages - 1, '&raquo;', 'Last page', last) +
            `<input type="number" class="fume-input fume-pager-jump" min="1" max="${pages}" placeholder="Go to" aria-label="Go to page">` +
            `<span>Page ${currentPage + 1} of ${pages} (${total} games)</span>`;
        for (const el of pagers) {
            el.hidden = pages <= 1;
            el.innerHTML = markup;
            el.querySelectorAll('[data-go]').forEach(btn => btn.addEventListener('click', () => goToPage(Number(btn.getAttribute('data-go')))));
            el.querySelectorAll('.fume-pager-jump').forEach(box => box.addEventListener('change', () => {
                const n = Math.round(Number(box.value));
                if (n >= 1) goToPage(Math.min(n, pages) - 1);
            }));
        }
    }

    function openGame(appid) {
        window.location.href = '/?page=game&appid=' + encodeURIComponent(appid);
    }

    function pickFeatured() {
        const others = featurePool.filter(g => g.appid !== featuredId);
        const from = others.length ? others : featurePool;
        return from[Math.floor(Math.random() * from.length)];
    }

    window.setInterval?.(() => {
        if (featurePool.length > 1 && !featured?.matches(':hover')) renderFeatured(pickFeatured());
    }, 7000);

    // The art is a CSS background, so one that fails to load leaves the plain banner.
    function renderFeatured(g) {
        window.fumeBackdrop(g ? g.background_url : '');
        if (!featured) return;
        if (featured.getAttribute?.('data-enabled') === '0') { featured.hidden = true; return; }
        featured.hidden = !g;
        if (!g) return;
        featuredId = g.appid;
        const first = !featuredShown;
        featuredShown = true;
        if (first) return paintFeatured(g);
        const call = ++fadeCall;
        featured.classList?.add('fading');
        const img = new Image();
        img.src = g.background_url;
        setTimeout(() => {
            if (call !== fadeCall) return;
            paintFeatured(g);
            requestAnimationFrame(() => featured.classList?.remove('fading'));
        }, 450);
    }

    let fadeCall = 0, featuredShown = false;
    function blurb(g) {
        const text = String(g.description || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/<\/?[a-z][^<>]*>/gi, ' ').replace(/\s+/g, ' ').trim();
        return text.length > 180 ? text.slice(0, 180).replace(/\s+\S*$/, '') + '...' : text;
    }

    function paintFeatured(g) {
        featured.style.backgroundImage = 'url(' + JSON.stringify(g.background_url) + ')';
        const desc = blurb(g);
        const meta = [window.fumeGenres(g.genre).join(', '), g.size_formatted || formatBytes(g.file_size || 0)].filter(Boolean);
        featured.innerHTML = `
            <div class="fume-featured-text">
                ${g.logo_url
                    ? `<img class="fume-featured-logo" src="${window.fumeEscape(g.logo_url)}" alt="${window.fumeEscape(g.name)}">`
                    : `<h3>${window.fumeEscape(g.name)}</h3>`}
                <p>${meta.map(window.fumeEscape).join(' &middot; ')}</p>
                ${desc ? `<p class="fume-featured-desc">${window.fumeEscape(desc)}</p>` : ''}
                <button type="button" class="fume-btn primary">View</button>
            </div>`;
    }

    function formatBytes(b) {
        if (!b) return '';
        const u = ['B','KB','MB','GB','TB'];
        let i = 0; while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
        return b.toFixed(1) + ' ' + u[i];
    }

    const views = { grid: document.getElementById('store-view-grid'), list: document.getElementById('store-view-list') };
    function setView(view) {
        grid.classList.toggle('fume-list', view === 'list');
        for (const [name, btn] of Object.entries(views)) btn.classList.toggle('active', name === view);
        window.localStorage?.setItem('fume.storeView', view);
    }
    if (grid && views.grid && views.list) {
        views.grid.addEventListener('click', () => setView('grid'));
        views.list.addEventListener('click', () => setView('list'));
        setView(window.localStorage?.getItem('fume.storeView') === 'list' ? 'list' : 'grid');
    }

    genreEl?.addEventListener('change', () => {
        currentGenre = genreEl.value;
        currentPage = 0;
        renderStore();
    });
    collectionEl?.addEventListener('change', () => {
        currentCollection = collectionEl.value;
        currentPage = 0;
        renderStore();
    });

    if (featured) featured.addEventListener('click', () => openGame(featuredId));
    window.addEventListener?.('pagehide', keepState);
    if (search) {
        search.addEventListener('input', e => { currentQuery = e.target.value; currentPage = 0; renderStore(); });
        search.focus?.({ preventScroll: true });
    }

    // Left/Right turn the page, Up/Down jump to the first/last. In the search box the caret keeps
    // Left/Right until it has nowhere left to go.
    document.addEventListener('keydown', e => {
        if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || pageCount <= 1) return;
        const t = e.target || {};
        if (t !== search && (['INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName) || t.isContentEditable)) return;
        const atStart = t !== search || (t.selectionStart === 0 && t.selectionEnd === 0);
        const atEnd = t !== search || (t.selectionStart === t.value.length && t.selectionEnd === t.value.length);
        let to;
        if (e.key === 'ArrowLeft' && atStart) to = Math.max(currentPage - 1, 0);
        else if (e.key === 'ArrowRight' && atEnd) to = Math.min(currentPage + 1, pageCount - 1);
        else if (e.key === 'ArrowUp') to = 0;
        else if (e.key === 'ArrowDown') to = pageCount - 1;
        else return;
        e.preventDefault();
        if (to !== currentPage) goToPage(to);
    });
    if (sortEl) {
        if (![...(sortEl.options || [])].some(o => o.value === currentSort)) currentSort = 'name-asc';
        sortEl.value = currentSort;
        sortEl.addEventListener('change', () => {
            currentSort = sortEl.value;
            currentPage = 0;
            window.localStorage?.setItem('fume.storeSort', currentSort);
            renderStore();
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', loadStore);
    } else {
        loadStore();
    }
})();
