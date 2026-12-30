/* FUME - installed game list (library and game pages) */
(function () {
    'use strict';

    const items = document.getElementById('gamelist-items');
    if (!items) return;
    const selected = document.getElementById('gamelist').dataset.selected || '';
    const search = document.getElementById('library-search');
    const tabs   = document.querySelectorAll('.fume-filter-tabs button');
    const categorySelect = document.getElementById('library-category');
    const kindSelect = document.getElementById('library-kind');
    let currentKind = window.localStorage?.getItem('fume.libraryKind') ?? 'game';

    let allGames = [];
    let currentFilter = 'all';
    let currentQuery  = '';
    let currentCategory = '';
    let loaded = false;
    let failed = false;
    const listeners = [];

    async function reload() {
        items.innerHTML = '<li class="fume-empty-mini">Loading...</li>';
        try {
            const r = await fetch('/api/games.php?show_hidden=1');
            const j = await r.json();
            allGames = j.games || [];
            failed = false;
        } catch (e) {
            allGames = [];
            failed = true;
        }
        loaded = true;
        publish();
    }

    function filtered() {
        let list = allGames;
        if (currentFilter === 'recent') {
            list = [...list].filter(g => g.last_played).sort((a, b) => (b.last_played || 0) - (a.last_played || 0));
        } else if (currentFilter === 'hidden') {
            list = list.filter(g => parseInt(g.hidden, 10) === 1);
        } else if (currentFilter === 'favorites') {
            list = list.filter(g => parseInt(g.favorite, 10) === 1 && parseInt(g.hidden, 10) === 0);
        } else {
            list = list.filter(g => parseInt(g.hidden, 10) === 0 || g.appid === selected);
        }
        // The choice only counts while there is a tool to choose.
        if (currentKind && allGames.some(g => g.kind === 'tool')) {
            list = list.filter(g => (g.kind || 'game') === currentKind || g.appid === selected);
        }
        if (currentCategory) list = list.filter(g => (g.category || '') === currentCategory);
        if (currentQuery) {
            const q = currentQuery.trim().toLowerCase();
            list = list.filter(g => `${g.name || ''}\n${g.appid}`.toLowerCase().includes(q));
        }
        // Installed favorites on top; the rest keeps its order.
        const rank = g => (parseInt(g.favorite, 10) === 1 && g.install_path ? 0 : g.install_path ? 1 : 2);
        return currentFilter === 'recent' ? list : list.map((g, i) => [g, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(x => x[0]);
    }

    const notify = (cb, list) => cb(list, { filtering: currentFilter !== 'all' || currentQuery !== '', error: failed });

    function fillCategories() {
        if (kindSelect) {
            kindSelect.value = currentKind;
            kindSelect.hidden = !allGames.some(g => g.kind === 'tool');
        }
        if (!categorySelect) return;
        const cats = categories();
        if (currentCategory && !cats.includes(currentCategory)) currentCategory = '';
        categorySelect.innerHTML = '<option value="">All categories</option>' + cats.map(c => `<option value="${window.fumeEscape(c)}"${c === currentCategory ? ' selected' : ''}>${window.fumeEscape(c)}</option>`).join('');
        categorySelect.hidden = cats.length === 0;
    }

    function publish() {
        fillCategories();
        const list = filtered();
        renderList(list);
        listeners.forEach(cb => notify(cb, list));
    }

    // data_proxy answers a missing icon with the default cover, so the path decides.
    function icon(g) {
        return g.icon_path
            ? `<img class="fume-gl-icon" src="${window.fumeEscape(g.icon_url)}" data-fallback="/assets/img/default_cover.png" alt="">`
            : '<i class="bi bi-controller fume-gl-icon"></i>';
    }

    function renderList(list) {
        if (list.length === 0) {
            items.innerHTML = '<li class="fume-empty-mini">' + (failed ? 'Failed to load.' : 'No games') + '</li>';
            return;
        }
        items.innerHTML = list.map(g => `<li data-appid="${window.fumeEscape(g.appid)}"${g.appid === selected ? ' class="active"' : ''}><a href="/?page=game&amp;appid=${encodeURIComponent(g.appid)}" title="${window.fumeEscape(g.name)}">${icon(g)}<span>${window.fumeEscape(g.name)}</span>${parseInt(g.favorite, 10) === 1 ? '<i class="bi bi-star-fill fume-fav"></i>' : ''}</a></li>`).join('');
        items.querySelectorAll('li[data-appid]').forEach(li => bindGame(li, li.getAttribute('data-appid')));
        items.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
    }

    function bindGame(el, appid) {
        let pending;
        el.addEventListener('click', e => {
            if (e.target.closest('[data-action]')) return;
            e.preventDefault();
            clearTimeout(pending);
            if (e.detail > 1 || appid === selected) return;
            // Opening at once would unload the page before a second click could make it a double click.
            pending = setTimeout(() => { window.location.href = '/?page=game&appid=' + encodeURIComponent(appid); }, e.detail ? 400 : 0);
        });
        el.addEventListener('dblclick', e => {
            if (e.target.closest('[data-action]')) return;
            clearTimeout(pending);
            if (!window.fumeLaunchBlock(gameOf(appid))) window.fumeLaunch(appid);
        });
        el.addEventListener('contextmenu', e => {
            e.preventDefault();
            showContextMenu(e.clientX, e.clientY, appid);
        });
    }

    // The page of a game that has just been removed has nothing left to show.
    function gone(appid) {
        if (appid === selected) window.location.href = '/?page=library';
        else reload();
    }

    const gameOf = appid => allGames.find(g => g.appid === appid);

    // One list of actions for the library menu and the cog beside Play.
    function menuItems(appid) {
        const g = gameOf(appid) || {};
        const hidden = parseInt(g.hidden, 10) === 1;
        const fav = parseInt(g.favorite, 10) === 1;
        const block = window.fumeLaunchBlock(g);
        const files = !!g.install_path;
        const items = [
            { act: 'launch', icon: 'play-fill', label: 'Launch', disabled: !!block, title: block },
            { act: 'favorite', icon: fav ? 'star-fill' : 'star', label: fav ? 'Remove from favorites' : 'Add to favorites' },
            { act: 'category', icon: 'tags', label: g.category ? 'Category: ' + g.category : 'Set category...' },
            { act: 'props', icon: 'sliders', label: 'Properties' },
        ];
        if (files) {
            items.push(
                { divider: true },
                { act: 'browse', icon: 'folder2-open', label: 'Browse local files' },
                { act: 'verify', icon: 'shield-check', label: 'Verify files', disabled: !g.from_build, title: g.from_build ? '' : 'Installed from an archive: there is no file list to check against' },
                { act: 'shortcut', icon: 'window-plus', label: 'Create desktop shortcut' },
            );
        }
        items.push(
            { divider: true },
            { act: 'hide', icon: hidden ? 'eye' : 'eye-slash', label: hidden ? 'Unhide' : 'Hide' },
            { act: 'remove', icon: 'dash-circle', label: 'Remove from library' },
        );
        if (files) items.push({ act: 'delete', icon: 'trash3', label: 'Uninstall from disk (keep in library)', danger: true });
        return items;
    }

    function askText(title, value, suggestions) {
        return new Promise(resolve => {
            const bg = document.createElement('div');
            bg.className = 'fume-modal-bg';
            bg.style.display = 'flex';
            const id = 'cat-' + Date.now();
            bg.innerHTML = `<div class="fume-modal" style="max-width:380px;width:95%">
                <div class="fume-modal-header"><h3>${window.fumeEscape(title)}</h3></div>
                <div class="fume-modal-body"><input class="fume-input" list="${id}" value="${window.fumeEscape(value || '')}" maxlength="40">
                    <datalist id="${id}">${suggestions.map(x => `<option value="${window.fumeEscape(x)}">`).join('')}</datalist></div>
                <div class="fume-modal-footer"><button class="fume-btn" data-r="cancel">Cancel</button><button class="fume-btn primary" data-r="ok">OK</button></div></div>`;
            document.body.appendChild(bg);
            const input = bg.querySelector('input');
            input.focus();
            const done = v => { bg.remove(); resolve(v); };
            bg.querySelector('[data-r="cancel"]').onclick = () => done(null);
            bg.querySelector('[data-r="ok"]').onclick = () => done(input.value.trim());
            input.addEventListener('keydown', e => { if (e.key === 'Enter') done(input.value.trim()); if (e.key === 'Escape') done(null); });
            bg.addEventListener('click', e => { if (e.target === bg) done(null); });
        });
    }

    function askChoice(title, options) {
        return new Promise(resolve => {
            const bg = document.createElement('div');
            bg.className = 'fume-modal-bg';
            bg.style.display = 'flex';
            bg.innerHTML = `<div class="fume-modal" style="max-width:380px;width:95%">
                <div class="fume-modal-header"><h3>${window.fumeEscape(title)}</h3></div>
                <div class="fume-modal-body" style="display:flex;flex-direction:column;gap:6px">${options.map(o => `<button class="fume-btn" data-i="${o.index}">${window.fumeEscape(o.label)}</button>`).join('')}</div>
                <div class="fume-modal-footer"><button class="fume-btn" data-r="cancel">Cancel</button></div></div>`;
            document.body.appendChild(bg);
            const done = v => { bg.remove(); resolve(v); };
            bg.querySelectorAll('[data-i]').forEach(b => { b.onclick = () => done(Number(b.dataset.i)); });
            bg.querySelector('[data-r="cancel"]').onclick = () => done(null);
            bg.addEventListener('click', e => { if (e.target === bg) done(null); });
        });
    }

    async function postJson(url, body) {
        const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return r.json();
    }

    async function runAction(act, appid) {
        const g = gameOf(appid);
        if (act === 'launch') return window.fumeLaunchBlock(g) ? undefined : window.fumeLaunch(appid);
        if (act === 'props') return openProperties(g);
        if (act === 'favorite') {
            const j = await postJson('/api/game_meta.php', { appid, favorite: parseInt(g?.favorite, 10) === 1 ? 0 : 1 });
            if (j.success) reload(); else window.fumeToast('Failed', 'error');
            return;
        }
        if (act === 'category') {
            const value = await askText('Category', g?.category || '', categories());
            if (value === null) return;
            const j = await postJson('/api/game_meta.php', { appid, category: value });
            if (j.success) reload(); else window.fumeToast(j.error || 'Failed', 'error');
            return;
        }
        if (act === 'browse') {
            const j = await postJson('/api/game_folder.php', { appid });
            if (!j.success) window.fumeToast(j.error || 'Could not open the folder', 'error');
            return;
        }
        if (act === 'verify') {
            const j = await postJson('/api/download.php', { appid, verify: true });
            if (j.success || j.error === 'Already queued or downloading') {
                window.fumeToast(j.success ? 'Verification queued' : j.error, j.success ? 'success' : 'info');
            } else window.fumeToast(j.error || 'Failed', 'error');
            return;
        }
        if (act === 'shortcut') {
            let j = await postJson('/api/game_shortcut.php', { appid });
            if (j.success && j.choose) {
                const pick = await askChoice('Which executable?', j.choose);
                if (pick === null) return;
                j = await postJson('/api/game_shortcut.php', { appid, index: pick });
            }
            window.fumeToast(j.success ? 'Shortcut created on the desktop' : (j.error || 'Failed'), j.success ? 'success' : 'error');
            return;
        }
        if (act === 'hide') {
            const hidden = parseInt(g?.hidden, 10) === 1;
            const j = await postJson('/api/game_hide.php', { appid, hidden: hidden ? 0 : 1 });
            window.fumeToast(j.success ? (hidden ? 'Unhidden' : 'Hidden') : 'Failed', j.success ? 'success' : 'error');
            if (j.success) reload();
            return;
        }
        if (act === 'remove') {
            if (!confirm('Remove from library? Playtime, favorite and category are forgotten. Files remain on disk.')) return;
            const j = await postJson('/api/game_uninstall.php', { appid });
            window.fumeToast(j.success ? 'Removed from library' : 'Failed to remove', j.success ? 'success' : 'error');
            if (j.success) gone(appid);
            return;
        }
        if (act === 'delete') {
            const path = g?.install_path || '(unknown path)';
            if (!confirm('Uninstall from disk?\n\nThis will permanently delete:\n' + path + '\n\nThe game stays in your library.')) return;
            window.fumeToast('Uninstalling…', 'info');
            const j = await postJson('/api/game_delete.php', { appid });
            window.fumeToast(j.success ? 'Uninstalled from disk' : 'Failed: ' + (j.error || ''), j.success ? 'success' : 'error');
            if (j.success) gone(appid);
        }
    }

    function showContextMenu(x, y, appid) {
        document.querySelectorAll('.fume-ctxmenu').forEach(m => m.remove());
        const menu = document.createElement('div');
        menu.className = 'fume-ctxmenu';
        menu.style.left = x + 'px';
        menu.style.top  = y + 'px';
        const defs = menuItems(appid);
        menu.innerHTML = defs.map(i => i.divider ? '<div class="divider"></div>'
            : `<div class="fume-ctxitem${i.disabled ? ' disabled' : ''}" data-act="${i.act}"${i.title ? ` title="${window.fumeEscape(i.title)}"` : ''}${i.danger ? ' style="color:var(--red)"' : ''}><i class="bi bi-${i.icon}"></i> ${window.fumeEscape(i.label)}</div>`).join('');
        document.body.appendChild(menu);
        // Rows at the bottom of the list would push the menu out of the window.
        menu.style.top = Math.max(0, Math.min(y, window.innerHeight - menu.offsetHeight - 4)) + 'px';

        menu.querySelectorAll('.fume-ctxitem').forEach(item => {
            item.addEventListener('click', () => {
                menu.remove();
                const act = item.getAttribute('data-act');
                if (defs.find(d => d.act === act)?.disabled) return;
                runAction(act, appid);
            });
        });

        const close = () => menu.remove();
        setTimeout(() => document.addEventListener('click', close, { once: true }), 0);
    }

    function categories() {
        return [...new Set(allGames.map(g => (g.category || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    }

    // ── Per-game emulator overrides ──
    const LANGUAGES = ['english', 'german', 'french', 'spanish', 'russian', 'schinese', 'tchinese', 'japanese', 'koreana', 'polish',
        'portuguese', 'italian', 'dutch', 'hungarian', 'czech', 'danish', 'finnish', 'norwegian', 'swedish', 'romanian', 'turkish'];
    // [setting, label, kind]; kind: 'flag' (on/off), 'language', 'text', 'number' or 'lines'
    const OVERRIDES = [
        ['Persona', [
            ['gbe_name', 'GBE player name', 'text'], ['epic_name', 'Epic player name', 'text'], ['steam_id', 'Steam ID', 'text'],
            ['emu_epic_id', 'Epic account ID (EpicId)', 'text'], ['emu_epic_uid', 'Epic product user ID (ProductUserId)', 'text'],
            ['language', 'Language', 'language'],
        ]],
        ['Network', [
            ['gbe_listen_port', 'GBE Listen Port', 'number'], ['gbe_offline', 'Offline Mode', 'flag'],
            ['gbe_disable_networking', 'Disable GBE Networking', 'flag'], ['gbe_disable_lobby_creation', 'Disable Lobby Creation', 'flag'],
            ['gbe_disable_lan_only', 'Disable LAN-Only Restriction', 'flag'], ['vpn_ips', 'VPN / Custom Broadcast IPs (one per line)', 'lines'],
        ]],
        ['General', [
            ['gbe_enable_account_avatar', 'Enable Account Avatar', 'flag'], ['gbe_new_app_ticket', 'New App Ticket', 'flag'],
            ['gbe_gc_token', 'Game Coordinator Token', 'flag'], ['gbe_record_playtime', 'Record Playtime', 'flag'],
            ['gbe_enable_voice_chat', 'Enable Experimental Voice Chat', 'flag'],
        ]],
        ['Overlay', [
            ['gbe_disable_overlay', 'Disable Overlay', 'flag'], ['gbe_overlay_hook_delay', 'Hook Delay (seconds)', 'number'],
            ['gbe_overlay_achievement_notif', 'Show Achievement Notifications', 'flag'], ['gbe_overlay_friend_notif', 'Show Friend Notifications', 'flag'],
            ['gbe_show_console', 'Show GBE Console Window', 'flag'],
        ]],
    ];

    function overrideField([key, label, kind], own, globals) {
        const esc = window.fumeEscape;
        const value = own[key] ?? '';
        const global = String(globals[key] ?? '');
        const options = (list, first) => [['', first], ...list]
            .map(([v, text]) => `<option value="${v}" ${value === v ? 'selected' : ''}>${text}</option>`).join('');
        let control;
        if (kind === 'flag') control = `<select data-override="${key}" class="fume-select" style="max-width:220px">${options([['1', 'On'], ['0', 'Off']], 'Global (' + (global === '1' ? 'On' : 'Off') + ')')}</select>`;
        else if (kind === 'language') control = `<select data-override="${key}" class="fume-select" style="max-width:220px">${options(LANGUAGES.map(l => [l, l]), 'Global (' + esc(global) + ')')}</select>`;
        else if (kind === 'lines') control = `<textarea data-override="${key}" class="fume-input" rows="3" placeholder="${esc(global)}">${esc(value)}</textarea>`;
        else control = `<input type="${kind}" data-override="${key}" class="fume-input" value="${esc(value)}" placeholder="${esc(global)}">`;
        return `<div class="fume-form-row"><label class="fume-label">${label}</label>${control}</div>`;
    }

    // A group with something set starts open.
    const overrideFields = (own, globals) => OVERRIDES.map(([title, fields]) =>
        `<details ${fields.some(([key]) => key in own) ? 'open' : ''}><summary style="cursor:pointer;padding:6px 0">${title}</summary>
            ${fields.map(f => overrideField(f, own, globals)).join('')}
        </details>`).join('');

    // ── Per-game Properties modal ──────────────────────────────────────────
    async function openProperties(g) {
        if (!g) return;

        // Show loading modal
        let modal = document.getElementById('game-props-modal');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'game-props-modal';
            modal.className = 'fume-modal-bg';
            document.body.appendChild(modal);
        }
        modal.style.display = 'flex';
        modal.innerHTML = `
            <div class="fume-modal" style="max-width:600px;width:95%">
                <div class="fume-modal-header">
                    <h3><i class="bi bi-sliders"></i> ${window.fumeEscape(g.name)} &mdash; Properties</h3>
                    <button class="fume-modal-close" id="props-close">&times;</button>
                </div>
                <div class="fume-modal-body" style="min-height:200px;display:flex;align-items:center;justify-content:center">
                    <i class="bi bi-arrow-repeat"></i>&nbsp;Loading...
                </div>
            </div>`;
        document.getElementById('props-close').onclick = () => { modal.style.display = 'none'; };
        modal.onclick = e => { if (e.target === modal) modal.style.display = 'none'; };

        // Fetch server settings for this game
        let local = null, launchOptions = [], identity = null, own = {}, globals = {};
        try {
            const r = await fetch('/api/game_settings.php?appid=' + encodeURIComponent(g.appid));
            const j = await r.json();
            local = j.local  || null;
            own = j.overrides || {};
            globals = j.globals || {};
            launchOptions = j.launch_options || [];
        } catch {}
        try {
            const r = await fetch('/api/game_identity.php?appid=' + encodeURIComponent(g.appid));
            const j = await r.json();
            if (j.success && j.nemir) identity = j;
        } catch {}
        const confirmNewIds = () => confirm('New Epic IDs: saves tied to the old IDs may not be picked up. Continue?');

        const dlc          = {}; // DLC handled inside GBE per-game config, not depot JSON

        // Build modal body
        const selectedPreset = local ? (local.launch_preset || '') : '';
        const extraArgs      = local ? (local.extra_args || '')    : '';
        const dlcEnabled     = local ? JSON.parse(local.dlc_enabled_json || '{}') : {};

        const dlcHtml = '<p style="color:var(--text-muted);font-size:12px">DLC is configured inside the game\'s GBE steam_settings (achievements.json / DLC.json).</p>';

        // With no known commands the stored choice is kept, not silently erased by Save.
        const presetOptions = launchOptions.length
            ? ['<option value="">— Primary command —</option>',
               ...launchOptions.map(o => `<option value="${window.fumeEscape(o.key)}" ${selectedPreset===o.key?'selected':''}>${window.fumeEscape(o.label)}</option>`)
              ].join('')
            : `<option value="${window.fumeEscape(selectedPreset)}">— No launch options known —</option>`;

        modal.querySelector('.fume-modal-body').innerHTML = `
            <div style="display:flex;flex-direction:column;gap:16px">

                <div class="fume-card mb-0">
                    <div class="fume-card-title">Info</div>
                    <table class="fume-table" style="font-size:12px">
                        <tr><td>AppID</td><td>${window.fumeEscape(g.appid)}</td></tr>
                        <tr><td>Version</td><td>${window.fumeEscape(g.version||'?')}</td></tr>
                        <tr><td>Install Path</td><td style="word-break:break-all">${window.fumeEscape(g.install_path||'?')}</td></tr>
                        <tr><td>Playtime</td><td>${window.fumeEscape(g.playtime_formatted||'0 min')}</td></tr>
                    </table>
                </div>

                <div class="fume-card mb-0">
                    <div class="fume-card-title">Launch Options</div>
                    <div class="fume-form-row">
                        <label class="fume-label">Default launch option</label>
                        <select id="prop-preset" class="fume-select">${presetOptions}</select>
                    </div>
                    <div class="fume-form-row">
                        <label class="fume-label">Additional Arguments (your override)</label>
                        <input type="text" id="prop-extra-args" class="fume-input"
                               value="${window.fumeEscape(extraArgs)}"
                               placeholder="-dx11 -nosplash -fullscreen">
                    </div>
                </div>

                <div class="fume-card mb-0">
                    <div class="fume-card-title">DLC</div>
                    <div id="prop-dlc">${dlcHtml}</div>
                </div>

                <div class="fume-card mb-0">
                    <div class="fume-card-title">Emulator settings for this game</div>
                    <p style="color:var(--text-muted);font-size:12px">A field left on "Global" or empty follows Settings and your profile.</p>
                    ${overrideFields(own, globals)}
                </div>

                ${identity ? `
                <div class="fume-card mb-0">
                    <div class="fume-card-title">Epic emulator IDs</div>
                    <p style="color:var(--text-muted);font-size:12px">IDs set in your profile, or for this game under Persona above, are used instead of these.</p>
                    <div class="fume-form-row">
                        <label class="fume-label">EpicId</label>
                        <input type="text" id="prop-epic-id" class="fume-input" maxlength="32" spellcheck="false" value="${window.fumeEscape(identity.epic_id)}">
                    </div>
                    <div class="fume-form-row">
                        <label class="fume-label">ProductUserId</label>
                        <input type="text" id="prop-epic-product-id" class="fume-input" maxlength="32" spellcheck="false" value="${window.fumeEscape(identity.epic_product_id)}">
                    </div>
                    <button class="fume-btn" id="prop-epic-reset"><i class="bi bi-arrow-repeat"></i> Reset</button>
                </div>` : ''}

            </div>
        `;

        // Append footer buttons
        const footer = document.createElement('div');
        footer.className = 'fume-modal-footer';
        footer.innerHTML = `
            <button class="fume-btn" id="props-cancel">Cancel</button>
            <button class="fume-btn primary" id="props-save"><i class="bi bi-save"></i> Save</button>
        `;
        modal.querySelector('.fume-modal').appendChild(footer);
        document.getElementById('props-cancel').onclick = () => { modal.style.display = 'none'; };
        document.getElementById('props-close').onclick  = () => { modal.style.display = 'none'; };

        const epicInput    = document.getElementById('prop-epic-id');
        const productInput = document.getElementById('prop-epic-product-id');
        if (identity) {
            document.getElementById('prop-epic-reset').onclick = async () => {
                if (!confirmNewIds()) return;
                try {
                    const r = await fetch('/api/game_identity.php', {
                        method: 'POST',
                        headers: {'Content-Type':'application/json'},
                        body: JSON.stringify({ appid: g.appid, action: 'reset' })
                    });
                    const j = await r.json();
                    if (!j.success) return window.fumeToast(j.error || 'Reset failed', 'error');
                    identity = j;
                    epicInput.value = j.epic_id;
                    productInput.value = j.epic_product_id;
                    window.fumeToast('New Epic IDs apply at the next launch', 'success');
                } catch {
                    window.fumeToast('Network error', 'error');
                }
            };
        }

        document.getElementById('props-save').onclick = async () => {
            const dlcResult = {};
            modal.querySelectorAll('[name^="dlc_"]').forEach(cb => {
                dlcResult[cb.value] = cb.checked;
            });
            const payload = {
                launch_preset:   document.getElementById('prop-preset').value,
                extra_args:      document.getElementById('prop-extra-args').value.trim(),
                dlc_enabled:     dlcResult,
                overrides: Object.fromEntries([...modal.querySelectorAll('[data-override]')]
                    .map(f => [f.dataset.override, f.value.trim()]).filter(([, v]) => v !== '')),
            };
            if ((payload.overrides.steam_id || '') !== (own.steam_id || '')
                && !confirm('Changing the Steam ID: saves tied to the old ID may not be picked up. Continue?')) return;
            const ids = identity && { appid: g.appid, epic_id: epicInput.value.trim(), epic_product_id: productInput.value.trim() };
            const idsChanged = ids && (ids.epic_id !== identity.epic_id || ids.epic_product_id !== identity.epic_product_id);
            if (idsChanged && ![ids.epic_id, ids.epic_product_id].every(v => /^[0-9a-f]{32}$/i.test(v))) return window.fumeToast('Epic IDs must be 32 hexadecimal characters', 'error');
            if (idsChanged && !confirmNewIds()) return;
            try {
                const r = await fetch('/api/game_settings.php?appid=' + encodeURIComponent(g.appid), {
                    method: 'POST',
                    headers: {'Content-Type':'application/json'},
                    body: JSON.stringify(payload)
                });
                let j = await r.json();
                if (j.success && idsChanged) {
                    const r2 = await fetch('/api/game_identity.php', {
                        method: 'POST',
                        headers: {'Content-Type':'application/json'},
                        body: JSON.stringify(ids)
                    });
                    j = await r2.json();
                }
                if (j.success) {
                    window.fumeToast('Properties saved', 'success');
                    modal.style.display = 'none';
                } else {
                    window.fumeToast(j.error || 'Save failed', 'error');
                }
            } catch {
                window.fumeToast('Network error', 'error');
            }
        };
    }

    if (kindSelect) kindSelect.addEventListener('change', () => {
        currentKind = kindSelect.value;
        window.localStorage?.setItem('fume.libraryKind', currentKind);
        publish();
    });
    if (categorySelect) categorySelect.addEventListener('change', () => { currentCategory = categorySelect.value; publish(); });
    if (search) search.addEventListener('input', e => { currentQuery = e.target.value; publish(); });
    tabs.forEach(t => {
        t.addEventListener('click', () => {
            tabs.forEach(x => x.classList.remove('active'));
            t.classList.add('active');
            currentFilter = t.getAttribute('data-filter');
            publish();
        });
    });

    window.fumeLibrary = {
        reload,
        onChange(cb) {
            listeners.push(cb);
            if (loaded) notify(cb, filtered());
        },
        contextMenu: showContextMenu,
        menuItems,
        run: runAction,
    };
    window.fumeGameEvents = bindGame;
    window.fumeGameIcon = icon;

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', reload);
    } else {
        reload();
    }
})();
