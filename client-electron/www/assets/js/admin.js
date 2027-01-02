/* FUME - server account and admin tools. Everything the server sends (names, chat, file names) is
 * untrusted: it reaches the page through textContent and .value only, never as markup. */
(function () {
    'use strict';

    const IMAGE_TYPES = [['icon', '64×64'], ['cover', '300×450'], ['background', '1920×1080'], ['logo', 'transparent PNG'], ['banner', '460×215'], ['depth', 'grayscale of the cover: black pops out, white stays back (optional)'],
        ...[1, 2, 3, 4, 5, 6].map((i) => ['screenshot' + i, '1920×1080'])];

    async function postJson(url, body) {
        try {
            const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return { status: r.status, data: await r.json() };
        } catch {
            return { status: 0, data: { success: false, error: 'Network error' } };
        }
    }
    const fail = (data) => window.fumeToast(data.error || 'Failed', 'error');

    // ── Sign in / out ─────────────────────────────────────────────────────────
    const signIn = document.getElementById('srv-signin');
    if (signIn) signIn.addEventListener('submit', async (e) => {
        e.preventDefault();
        const action = e.submitter?.dataset.action || 'login';
        const { data } = await postJson('/api/server_account.php', {
            action,
            username: document.getElementById('srv-user').value,
            password: document.getElementById('srv-pass').value,
            remember: !!document.getElementById('srv-remember')?.checked,
        });
        if (!data.success) return fail(data);
        if (data.pending) return window.fumeToast('Account created. An admin has to approve it before you can sign in.', 'info');
        location.reload();
    });

    document.getElementById('srv-signout')?.addEventListener('click', async () => {
        await postJson('/api/server_account.php', { action: 'logout' });
        location.reload();
    });

    const view = document.getElementById('admin-view');
    if (!view) return;
    const serverUrl = view.dataset.server;

    // A failed call shows why and returns null. A lost session or lost rights re-renders the page.
    async function api(method, path, body) {
        const { status, data } = await postJson('/api/admin.php', { method, path, body });
        if (status === 401 || status === 403) { location.reload(); return null; }
        if (!data.success) { fail(data); return null; }
        return data;
    }

    // ── DOM helpers ───────────────────────────────────────────────────────────
    function el(tag, props, ...children) {
        const e = document.createElement(tag);
        for (const [k, v] of Object.entries(props || {})) {
            if (k === 'dataset') Object.assign(e.dataset, v);
            else e[k] = v;
        }
        e.append(...children.filter((c) => c !== null && c !== undefined));
        return e;
    }
    const icon = (name) => el('i', { className: 'bi ' + name });
    // What people typed stays as written in every interface language.
    const own = (value) => el('span', { dataset: { noI18n: '' }, textContent: String(value) });
    const button = (label, onclick, className = '') => el('button', { type: 'button', className: 'fume-btn ' + className, textContent: label, onclick });
    const card = (title, ...children) => el('div', { className: 'fume-card fume-admin-card' }, title ? el('div', { className: 'fume-card-title', textContent: title }) : null, ...children);
    const note = (text) => el('p', { className: 'text-muted-2', textContent: text });
    const day = (ts) => (ts ? new Date(ts * 1000).toLocaleDateString() : '—');

    function size(b) {
        if (!b) return '—';
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        let i = 0;
        for (b = Number(b); b >= 1024 && i < units.length - 1; i++) b /= 1024;
        return b.toFixed(i ? 1 : 0) + ' ' + units[i];
    }

    function table(headings, rows, empty) {
        const body = el('tbody');
        for (const cells of rows) body.append(el('tr', null, ...cells.map((c) => el('td', null, ...[].concat(c)))));
        if (!rows.length) body.append(el('tr', null, el('td', { colSpan: headings.length, className: 'fume-admin-empty', textContent: empty })));
        return el('table', { className: 'fume-table fume-admin-table' },
            el('thead', null, el('tr', null, ...headings.map((h) => el('th', { textContent: h })))), body);
    }

    function field(label, control, hint) {
        return el('label', { className: 'fume-form-row' }, el('span', { className: 'fume-label', textContent: label }), control,
            hint ? el('span', { className: 'text-muted-2', textContent: hint }) : null);
    }
    const input = (name, value = '', type = 'text') => el('input', { className: 'fume-input', name, type, value: value ?? '' });
    const area = (name, value, rows) => el('textarea', { className: 'fume-input', name, rows, value: value ?? '', spellcheck: false });
    function check(name, label, checked) {
        const box = el('input', { type: 'checkbox', name, checked: !!checked });
        return el('label', { className: 'fume-admin-check' }, box, ' ' + label);
    }
    function select(name, options, value, onchange) {
        const s = el('select', { className: 'fume-select', name, onchange }, ...options.map(([v, label]) => el('option', { value: v, textContent: label })));
        s.value = value;
        return s;
    }
    // Keep in step with SAVE_TOKENS in game/saves.js and server-node/src/manifest.js.
    const SAVE_TOKENS = ['{install}', '%USERPROFILE%', '%APPDATA%', '%LOCALAPPDATA%', '%DOCUMENTS%', '%SAVEDGAMES%'];
    const SAVE_HINT = 'A folder or file the game keeps saves in, below the picked place; * and ? are allowed in a name. Installs and updates never overwrite what is there.';

    const SAVE_VARIABLES = [
        '{install} = the game folder',
        '%USERPROFILE% = C:\\Users\\<player> (LocalLow: %USERPROFILE%\\AppData\\LocalLow)',
        '%APPDATA% = ...\\AppData\\Roaming',
        '%LOCALAPPDATA% = ...\\AppData\\Local',
        '%DOCUMENTS% = the Documents folder, also when moved',
        '%SAVEDGAMES% = the Saved Games folder, also when moved',
    ];

    // Rows for the JSON array of save paths. An untouched row gives back its string exactly: old backups name it.
    function savePaths(list) {
        const rows = el('div');
        function row(value) {
            const text = value === undefined ? '' : String(value);
            const found = SAVE_TOKENS.find((t) => text.toLowerCase().startsWith(t.toLowerCase()) && /^([\\/]|$)/.test(text.slice(t.length)));
            const token = value === undefined ? SAVE_TOKENS[0] : found || '';
            const separator = (found && text.charAt(found.length)) || '\\';
            const rest = found ? text.slice(found.length + 1) : text;
            const options = SAVE_TOKENS.map((t) => [t, t === '{install}' ? '{install} (game folder)' : t]);
            if (value !== undefined && !found) options.push(['', 'as written']);
            const from = select('save_token', options, token);
            const name = Object.assign(input('save_name', rest), { placeholder: 'Folder or file, e.g. MyGame\\Saves' });
            const line = el('div', { className: 'fume-admin-savepath' }, from, name);
            line.append(button('Remove', () => line.remove(), 'danger'));
            line.read = () => {
                if (value !== undefined && from.value === token && name.value === rest) return value;
                const typed = name.value.trim().replace(/^[\\/]+/, '');
                if (!typed) return null;
                // A whole path pasted with its variable counts as written.
                if (SAVE_TOKENS.some((t) => typed.toLowerCase().startsWith(t.toLowerCase()))) return typed;
                return from.value ? from.value + separator + typed : name.value.trim();
            };
            return line;
        }
        rows.append(...(list || []).map(row));
        return {
            node: el('div', null, rows, button('Add save path', () => rows.append(row()))),
            value: () => [...rows.children].map((r) => r.read()).filter((v) => v !== null),
        };
    }
    // Not a <label>: a click on its text would press the first button inside.
    const savePathsField = (rows) => el('div', { className: 'fume-form-row' },
        el('span', { className: 'fume-label', textContent: 'Save paths' }), rows.node, el('span', { className: 'text-muted-2', textContent: SAVE_HINT }),
        el('ul', { className: 'text-muted-2 fume-save-variables' }, ...SAVE_VARIABLES.map((v) => el('li', { textContent: v }))));
    // Not a <label> either, for the same reason.
    const descriptionField = (editor) => el('div', { className: 'fume-form-row' }, el('span', { className: 'fume-label', textContent: 'Description' }), editor.node);
    const importLines = (r) => [
        ...r.imported.map((g) => `Imported ${g.appid} (${g.name})${g.notes.length ? ': ' + g.notes.join('; ') : ''}`),
        ...r.skipped.map((s) => `Skipped ${s.folder}: ${s.reason}`),
    ];
    const request = (method, path, body) => postJson('/api/admin.php', { method, path, body });
    const h = { el, button, card, note, field, input, area, check, select, table, savePaths, savePathsField, descriptionField, request, api, own, size, importLines };
    const scanUi = window.fumeScanUi;

    // ── Views ─────────────────────────────────────────────────────────────────
    let shown = 0;
    let onLeave = null;
    // Only the newest request may draw: a slow answer must not overwrite the view the admin moved to.
    async function show(load, draw) {
        const turn = ++shown;
        const leaving = onLeave;
        onLeave = null;
        leaving?.();
        onUpload = null;
        onScan = null;
        const data = await load();
        if (turn === shown && data) view.replaceChildren(...[].concat(draw(data)));
    }

    const all = async (...paths) => {
        const results = await Promise.all(paths.map((p) => api('GET', p)));
        return results.every(Boolean) ? results : null;
    };

    // ── Server updates ────────────────────────────────────────────────────────
    const MODE_LABELS = { auto: 'Auto', ask: 'Ask', ignore: 'Ignore', off: 'Off' };
    const updateCall = (method, path) => postJson('/api/admin.php', { method, path });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    function serverUpdates() {
        const current = el('div');
        const mode = el('div');
        const where = note('Read-only here. Change update_mode in the server\'s data\\config.json (or FUME_UPDATE_MODE) and restart the server.');
        const status = el('p', { className: 'text-muted-2' });
        const installBtn = button('Install and restart', () => install(), 'primary');
        const checkBtn = button('Check now', async () => {
            checkBtn.disabled = true;
            status.textContent = 'Checking...';
            draw((await updateCall('POST', 'update/check')).data);
            checkBtn.disabled = false;
        });
        installBtn.hidden = true;
        let version = '';

        function progress(p) {
            installBtn.hidden = true;
            if (p.state === 'error') return status.textContent = 'Update failed: ' + p.error;
            status.textContent = {
                downloading: 'Downloading update... ' + p.pct + '%', verifying: 'Verifying the download...', staging: 'Unpacking the update...',
                applying: 'Restarting the server to finish the update...',
            }[p.state] ?? '';
        }

        function draw(s) {
            installBtn.hidden = true;
            if (!s.success) return status.textContent = s.error || 'This server cannot update itself.';
            version = String(s.current ?? '');
            current.replaceChildren('Installed version: ', own(version));
            mode.replaceChildren('Updates: ', MODE_LABELS[s.mode] ? el('span', { textContent: MODE_LABELS[s.mode] }) : own(s.mode ?? '—'),
                ...(s.prerelease ? [' + ', el('span', { textContent: 'Include pre-releases' })] : []));
            if (s.install && s.install.state !== 'error') return progress(s.install);
            if (s.error) return status.textContent = 'Update check failed: ' + s.error;
            if (!s.checkedAt) return status.textContent = 'Not checked yet.';
            if (!s.available) return status.textContent = 'The server is up to date.';
            status.textContent = 'Update available: ' + s.available.version + (s.available.prerelease ? ' (pre-release)' : '');
            if (s.installable) return status.append(el('br'), s.installable);
            installBtn.hidden = false;
        }

        async function install() {
            installBtn.hidden = true;
            checkBtn.disabled = true;
            const { data } = await updateCall('POST', 'update/install');
            if (!data.success) {
                checkBtn.disabled = false;
                return fail(data);
            }
            status.textContent = 'Downloading update... 0%';
            // The server leaves and comes back with the new files.
            for (let i = 0; i < 90; i++) {
                await sleep(2000);
                const { status: code, data: s } = await updateCall('GET', 'update');
                if (code !== 200 || !s.success) { status.textContent = 'The server is restarting...'; continue; }
                if (String(s.current ?? '') !== version) return window.fumeToast('Server updated', 'success'), draw(s), checkBtn.disabled = false;
                if (s.install) progress(s.install);
                if (s.install && s.install.state === 'error') return checkBtn.disabled = false;
            }
            status.textContent = 'The server did not come back in time.';
            checkBtn.disabled = false;
        }

        updateCall('GET', 'update').then(({ data }) => draw(data));
        return card('Server updates', current, mode, where, status, el('div', { className: 'fume-admin-bar' }, checkBtn, installBtn));
    }

    function overview() {
        return show(() => all('depots', 'news', 'users'), ([d, n, u]) => {
            const pending = u.users.filter((x) => x.status === 'pending').length;
            const stats = [['Games', d.depots.length], ['News posts', n.news.length], ['Players', u.users.length - pending], ['Waiting for approval', pending]];
            return [
                el('div', { className: 'fume-admin-stats' }, ...stats.map(([label, value]) =>
                    card(null, el('div', { className: 'fume-admin-num', textContent: String(value) }), el('div', { textContent: label })))),
                card('Recent news', table(['Title', 'Date'], n.news.slice(0, 5).map((x) => [own(x.title), day(x.created_at)]), 'No news.')),
                serverUpdates(),
            ];
        });
    }

    let gameQuery = '';
    const matches = (g, query) => query.toLowerCase().split(/\s+/)
        .every((word) => ['name', 'appid', 'genre', 'collection', 'dev'].some((key) => String(g[key] || '').toLowerCase().includes(word)));

    // The tray notices a failure a second or so after the page does.
    function uploadsSeen(delay = 0) {
        setTimeout(() => { if (!document.hidden) postJson('/api/tray_seen.php', { what: 'uploads' }); }, delay);
    }

    document.addEventListener?.('visibilitychange', () => { if (!document.hidden && onUpload?.uploadsTab) uploadsSeen(); });

    function uploads() {
        uploadsSeen();
        return show(async () => {
            const [d, list] = await Promise.all([api('GET', 'depots'), fetch('/api/admin_upload.php').then((r) => r.json()).catch(() => null)]);
            return d && list ? { depots: d.depots, list: list.uploads || [] } : null;
        }, ({ depots, list }) => {
            const names = new Map(depots.map((g) => [g.appid, g.name]));
            // The upload job does not learn about a later publish; the game itself says whether it is in the store.
            const inStore = new Set(depots.filter((g) => g.is_active).map((g) => g.appid));
            const rows = new Map();
            const holder = el('div');
            const empty = note('No uploads yet. They keep running while you use other pages, and a new one waits here until the earlier ones are finished.');
            const order = () => holder.replaceChildren(...[...rows.values()].map((r) => r.node));
            const publishNow = async (appid) => {
                if (await api('PUT', 'depots/' + appid, { is_active: 1 })) { inStore.add(appid); window.fumeToast('Game published', 'success'); paintRow(rows.get(appid).last); }
            };
            const clear = button('Clear finished', async () => {
                const r = await postJson('/api/admin_upload.php', { clear: true });
                if (r.data.success) uploads();
                else fail(r.data);
            });
            clear.hidden = true;
            const autoRemove = check('auto_remove', 'Auto remove finished from list', window.localStorage?.getItem('fume.autoRemoveUploads') === '1');
            autoRemove.title = 'Only uploads that were published automatically, with no error.';
            const box = autoRemove.children[0];
            const tidy = () => {
                empty.hidden = rows.size > 0;
                clear.hidden = ![...rows.values()].some((r) => ['done', 'checked', 'error', 'cancelled'].includes(r.last?.status));
            };
            const removePublished = () => {
                const gone = box.checked ? [...rows].filter(([, r]) => r.last.status === 'done' && r.last.published) : [];
                if (!gone.length) return;
                for (const [appid] of gone) rows.delete(appid);
                order();
                tidy();
                postJson('/api/admin_upload.php', { clear: 'published' });
            };
            box.onchange = () => {
                window.localStorage?.setItem('fume.autoRemoveUploads', box.checked ? '1' : '0');
                removePublished();
            };
            function paintRow(s) {
                if (s.status === 'error') uploadsSeen(2000);
                let row = rows.get(s.appid);
                if (!row) {
                    const progress = uploadProgress(s.appid);
                    const open = button('Edit game', () => editGame(s.appid));
                    const publish = button('Publish', () => publishNow(s.appid), 'primary');
                    row = { progress, publish, node: card(`${names.get(s.appid) || s.appid} (${s.appid})`, progress.track, progress.status, el('div', { className: 'fume-admin-bar' }, progress.cancel, publish, open)) };
                    rows.set(s.appid, row);
                    order();
                }
                row.last = s;
                row.progress.paint(s);
                row.publish.hidden = !(s.status === 'done' && !s.published && !inStore.has(s.appid));
                tidy();
                removePublished();
            }
            onUpload = paintRow;
            paintRow.uploadsTab = true;
            list.forEach(paintRow);
            tidy();
            return [el('div', { className: 'fume-admin-bar' }, clear, autoRemove), empty, holder];
        });
    }

    let importReport = null;
    async function importDepots() {
        const r = await api('POST', 'depots/import');
        if (!r) return;
        const lines = importLines(r);
        importReport = lines.length ? lines : ['Nothing to import.'];
        games();
    }

    const GAME_COLS = [
        [null, null], ['App ID', 'appid'], ['Name', 'name'], ['Version', 'version'], ['Installed size', 'install_size'],
        ['Compressed', 'file_size'], ['Genre', 'genre'], ['Collection', 'collection'], ['In store', 'is_active'], [null, null]];
    const GAME_PAGE_SIZES = [25, 50, 100];
    const savedList = JSON.parse(window.localStorage?.getItem('fume.adminGames') || '{}');
    let gameSort = { key: savedList.key ?? null, dir: savedList.dir ?? 1 };
    let gamePage = 0;
    let gamePageSize = savedList.size ?? 25;
    const saveList = () => window.localStorage?.setItem('fume.adminGames', JSON.stringify({ ...gameSort, size: gamePageSize }));

    function compareGames(a, b) {
        const { key, dir } = gameSort;
        if (!key) return 0;
        const va = a[key], vb = b[key];
        const num = typeof va === 'number' || typeof vb === 'number' || /^\d+$/.test(String(va)) && /^\d+$/.test(String(vb));
        const r = num ? (Number(va) || 0) - (Number(vb) || 0) : String(va || '').localeCompare(String(vb || ''), undefined, { numeric: true, sensitivity: 'base' });
        return (r || String(a.name || '').localeCompare(String(b.name || ''))) * dir;
    }

    // Unsaved cells of the game list. In sessionStorage because leaving the page reloads it.
    const DRAFTS = 'fume.gameDrafts';
    const storedDrafts = JSON.parse(window.sessionStorage?.getItem(DRAFTS) || 'null');
    const drafts = new Map(storedDrafts?.server === serverUrl ? storedDrafts.games : []);
    const keepDrafts = () => window.sessionStorage?.setItem(DRAFTS, JSON.stringify({ server: serverUrl, games: [...drafts] }));
    const dropDraft = (appid) => { drafts.delete(appid); keepDrafts(); };
    function setDraft(g, key, value) {
        const draft = { ...drafts.get(g.appid), [key]: value };
        if (value === String(g[key] || '')) delete draft[key];
        if (Object.keys(draft).length) drafts.set(g.appid, draft);
        else drafts.delete(g.appid);
        keepDrafts();
    }
    const blankName = (appid) => drafts.get(appid)?.name?.trim() === '';

    async function saveDraft(g) {
        const sent = drafts.get(g.appid);
        if (!(await api('PUT', 'depots/' + g.appid, sent))) return false;
        Object.assign(g, sent);
        // What was typed while the request ran stays unsaved.
        for (const [key, value] of Object.entries(drafts.get(g.appid) || {})) setDraft(g, key, value);
        return true;
    }

    let saving = false;
    // The repaint of the list on screen, if it is the game list.
    let listRepaint = null;
    // Stops at the first failure: with the server gone every further row would fail the same way.
    async function saveGames(list, repaint) {
        const dirty = list.filter((g) => drafts.has(g.appid));
        if (dirty.some((g) => blankName(g.appid))) return window.fumeToast('A name is required', 'error');
        saving = true;
        repaint();
        let saved = 0;
        for (const g of dirty) {
            if (!(await saveDraft(g))) break;
            saved++;
        }
        saving = false;
        if (listRepaint === repaint) repaint();
        // Another visit drew the list while the request ran, perhaps from the values before it.
        else if (listRepaint) games();
        return saved;
    }

    function games() {
        return show(() => all('depots'), ([d]) => {
            const holder = el('div');
            const none = note('No game matches the search.');
            const pager = el('div', { className: 'fume-pager' });
            const pagerTop = el('div', { className: 'fume-pager' });
            const search = Object.assign(input('game-search', gameQuery, 'search'), { placeholder: 'Search by name, App ID, genre, collection or developer' });
            let scope = [];
            let painters = [];
            const saveAll = button('Save all (0)', async () => {
                const saved = await saveGames(scope, repaint);
                if (saved) window.fumeToast('Games saved: ' + saved, 'success');
            }, 'primary');
            function repaint() {
                painters.forEach((paint) => paint());
                const count = scope.filter((g) => drafts.has(g.appid)).length;
                saveAll.textContent = `Save all (${count})`;
                saveAll.disabled = saving || !count;
            }
            listRepaint = repaint;
            onLeave = () => { listRepaint = null; };
            const redraw = () => {
                gameQuery = search.value;
                const found = d.depots.filter((g) => matches(g, gameQuery.trim())).sort(compareGames);
                const pages = Math.max(1, Math.ceil(found.length / gamePageSize));
                gamePage = Math.min(gamePage, pages - 1);
                const shownGames = found.slice(gamePage * gamePageSize, (gamePage + 1) * gamePageSize);
                scope = gameQuery.trim() ? found : shownGames;
                painters = [];
                const rows = shownGames.map((g) => {
                    const thumb = g.icon_url && g.is_active ? el('img', { className: 'fume-admin-thumb', src: serverUrl + g.icon_url, alt: '' }) : '';
                    const cell = (key, label) => {
                        const box = input(key, drafts.get(g.appid)?.[key] ?? String(g[key] || ''));
                        box.ariaLabel = label;
                        box.oninput = () => { setDraft(g, key, box.value); repaint(); };
                        painters.push(() => { box.className = 'fume-input fume-admin-cell' + (drafts.get(g.appid)?.[key] === undefined ? '' : ' dirty'); });
                        return box;
                    };
                    const save = button('Save', async () => { if (await saveGames([g], repaint)) window.fumeToast('Game saved', 'success'); });
                    painters.push(() => { save.disabled = saving || !drafts.has(g.appid); });
                    return [thumb, el('span', { className: 'fume-admin-id', textContent: g.appid }), cell('name', 'Name'), String(g.version || ''), size(g.build ? g.install_size : 0), size(g.file_size), cell('genre', 'Genre'), cell('collection', 'Collection'), [
                        g.is_active ? 'Yes' : 'Hidden',
                        ...(g.available === false ? [el('div', { className: 'fume-admin-offline', textContent: 'Drive unavailable' })] : []),
                    ], [
                        save,
                        button('Edit', () => editGame(g.appid)),
                        button(g.is_active ? 'Hide' : 'Show', async () => { if (await api('PUT', 'depots/' + g.appid, { is_active: g.is_active ? 0 : 1 })) games(); }),
                        button('Delete', async () => {
                            if (!confirm('Delete the game ' + g.name + ' and its files on the server?')) return;
                            const done = await api('DELETE', 'depots/' + g.appid);
                            if (done?.warning) alert(done.warning);
                            if (done) { dropDraft(g.appid); games(); }
                        }, 'danger'),
                    ]];
                });
                const list = table(GAME_COLS.map(([label]) => label), rows, 'No games yet.');
                if (d.depots.length && !rows.length) list.children[1].replaceChildren();
                none.hidden = !d.depots.length || rows.length > 0;
                [...list.children[0].children[0].children].forEach((th, i) => {
                    const key = GAME_COLS[i][1];
                    if (!key) return;
                    th.className = 'fume-sortable';
                    th.textContent = GAME_COLS[i][0] + (gameSort.key === key ? (gameSort.dir > 0 ? ' \u25B2' : ' \u25BC') : '');
                    th.onclick = () => {
                        gameSort = { key, dir: gameSort.key === key ? -gameSort.dir : 1 };
                        gamePage = 0;
                        saveList();
                        redraw();
                    };
                });
                holder.replaceChildren(list);
                repaint();
                const go = (n) => () => { gamePage = n; redraw(); };
                const sizes = select('page-size', GAME_PAGE_SIZES.map((n) => [String(n), n + ' per page']), String(gamePageSize), (e) => {
                    gamePageSize = Number(e.target.value);
                    saveList();
                    gamePage = 0;
                    redraw();
                });
                const prev = button('Prev', go(gamePage - 1));
                const next = button('Next', go(gamePage + 1));
                prev.disabled = gamePage <= 0;
                next.disabled = gamePage >= pages - 1;
                // Numbers, both ends and a box to jump with, above the table and below it.
                const parts = (before, after) => {
                    const jump = Object.assign(input('page-jump', '', 'number'), { placeholder: 'Go to', min: 1, max: pages });
                    jump.className = 'fume-input fume-pager-jump';
                    jump.onchange = () => { const n = Math.round(Number(jump.value)); if (n >= 1) go(Math.min(n, pages) - 1)(); };
                    const edge = (label, title, to, off) => Object.assign(button(label, go(to)), { title, disabled: off });
                    const numbers = (window.fumePageList?.(gamePage, pages) || []).map((n) => (n === null ? el('span', { textContent: '\u2026' })
                        : Object.assign(button(String(n + 1), go(n)), n === gamePage ? { className: 'fume-btn active' } : {})));
                    return [edge('\u00AB', 'First page', 0, gamePage <= 0), before, ...numbers, after, edge('\u00BB', 'Last page', pages - 1, gamePage >= pages - 1),
                        jump, el('span', { textContent: `Page ${gamePage + 1} of ${pages} (${found.length} games)` })];
                };
                const again = (label, to, off) => Object.assign(button(label, go(to)), { disabled: off });
                pagerTop.replaceChildren(...parts(again('Prev', gamePage - 1, gamePage <= 0), again('Next', gamePage + 1, gamePage >= pages - 1)));
                pager.replaceChildren(...parts(prev, next), sizes);
                pager.hidden = pagerTop.hidden = found.length <= GAME_PAGE_SIZES[0];
            };
            search.oninput = () => { gamePage = 0; redraw(); };
            redraw();
            const report = importReport && el('div', null, ...importReport.map(note));
            importReport = null;
            return card(null, el('div', { className: 'fume-admin-bar fume-admin-tools' }, search, saveAll, button('Add game', addGame, 'primary'),
                button('Import depot folders', importDepots)), report, pagerTop, holder, none, pager);
        });
    }

    // ── Game editor ───────────────────────────────────────────────────────────
    let onUpload = null;
    let onScan = null;
    const filesPath = (appid) => `depots/${appid}/files`;

    function launchRow(c = {}) {
        const part = (name, value, placeholder) => Object.assign(input(name, value), { placeholder, title: placeholder });
        const row = el('div', { className: 'fume-admin-launch' },
            part('label', c.label ?? 'Play', 'Label'),
            part('exe_path', c.exe_path, 'Folder of the EXE (e.g. Binaries/Win64)'),
            part('exe_name', c.exe_name, 'EXE name (Game.exe)'),
            part('command_line', c.command_line, 'Command line'),
            check('primary', 'Primary', c.primary));
        row.append(button('Remove', () => row.remove(), 'danger'));
        return row;
    }

    // Syntax check only; the server validates the entries and says what is wrong.
    function jsonArray(text, label) {
        if (!text.trim()) return '[]';
        let value;
        try { value = JSON.parse(text); } catch (e) { throw new Error(label + ': invalid JSON: ' + e.message); }
        if (!Array.isArray(value)) throw new Error(label + ': must be a JSON array');
        return text;
    }
    const pretty = (list) => (list && list.length ? JSON.stringify(list, null, 2) : '');

    const EDIT_TABS = [['base', 'Base data'], ['description', 'Description'], ['start', 'Start and Goldberg'], ['install', 'Install and saves'], ['media', 'Files and media']];

    function editGame(appid, tab = 'base') {
        return show(async () => {
            const data = await all('depots');
            const g = data && data[0].depots.find((x) => x.appid === appid);
            return g ? { g } : null;
        }, ({ g }) => gameEditor(g, tab));
    }

    function addGame() {
        return show(async () => {
            const [d, { status, data }] = await Promise.all([all('depots'), request('GET', 'storage')]);
            if (!d) return null;
            // A server from before locations has no such route; any other failure would hide the choice.
            if (!data.success && status !== 404) { fail(data); return null; }
            return { depots: d[0].depots, locations: data.success ? data.locations.filter((l) => l.available) : [] };
        }, ({ depots, locations }) => window.fumeWizard.open(h, {
            api, depots, locations, uploadProgress, imagesArea,
            listen(handlers) { onScan = handlers.scan; onUpload = handlers.upload; onLeave = handlers.leave; },
            done: games,
        }));
    }

    function kindSelect(value) {
        const select = el('select', { className: 'fume-select', name: 'kind' }, el('option', { value: 'game', textContent: 'Game' }), el('option', { value: 'tool', textContent: 'Tool' }));
        select.value = value === 'tool' ? 'tool' : 'game';
        // A server from before tools sends no kind and would drop it on save without a word.
        select.disabled = value === undefined;
        return select;
    }

    function gameEditor(g, tab) {
        const form = el('form', { id: 'game-form' });
        const launches = el('div', null, ...(g.launch_commands || []).map(launchRow));
        const id = input('appid', g.appid);
        id.disabled = true;
        const saves = savePaths(g.save_paths);
        const description = window.fumeDescription.editor(h, g.description);
        const steamFill = () => button('Fill empty fields from Steam', () => window.fumeArtUi.fill(g.appid, form.elements.namedItem('name').value,
            { description, ...Object.fromEntries(['dev', 'genre', 'release_year'].map((n) => [n, form.elements.namedItem(n)])) }));

        const pane = (name, ...children) => el('div', { dataset: { pane: name } }, ...children);
        // Only hidden, never rebuilt: what was typed on one tab survives a look at another.
        form.noValidate = true;
        form.append(
            pane('base', card('Basic info', el('div', { className: 'fume-admin-grid' },
                field('App ID', id, 'Letters, digits, _ and -'),
                field('Name', input('name', g.name)),
                field('Type', kindSelect(g.kind), g.kind === undefined ? 'Update the server to use this' : 'Tools: dedicated servers, modding tools'),
                field('Version', input('version', g.version)),
                field('Developer', input('dev', g.dev)),
                field('Genre', input('genre', g.genre), 'Several: separate with ;'),
                field('Year', input('release_year', g.release_year, 'number')),
                field('Engine', input('engine', g.engine)),
                field('Collection', input('collection', g.collection)),
                field('Creators', input('creators', g.creators)),
                field('Multiplayer type', input('multiplayer_type', g.multiplayer_type), 'LAN, Online, Co-op')),
                el('div', { className: 'fume-admin-bar' }, check('is_active', 'Visible in the store', g.is_active !== false), check('multiplayer', 'Has multiplayer', g.multiplayer), steamFill()))),
            pane('description', card(null, descriptionField(description), el('div', { className: 'fume-admin-bar' }, steamFill()))),
            pane('start', card('Launch and Goldberg emulator',
                note('Primary: FUME goes to the tray after launching. Others (dedicated server, tools) keep it open.'),
                note(scanUi.VARIABLES_HINT),
                launches, button('Add launch command', () => launches.append(launchRow())),
                el('div', { className: 'fume-admin-grid fume-admin-folders' },
                    field('GBE folder (contains steam_settings; empty = folder of the EXE)', input('gbe_settings_path', g.gbe_settings_path)),
                    field('Nemir folder (contains nepice_settings; empty = none)', input('nemir_settings_path', g.nemir_settings_path)),
                    field('Listen port', input('gbe_listen_port', g.gbe_listen_port || 47584, 'number'))),
                check('gbe_offline', 'Offline mode', g.gbe_offline))),
            pane('install', card('Install steps and saves',
                field('Install steps (JSON array)', area('install_steps', pretty(g.install_steps), 6),
                    'Run in order after installing: .exe, .msi, .bat, .cmd, .ps1, .reg, .crt or .sh inside the game. Keys: exe, args, optional, elevate. A retried install runs every step again.'),
                savePathsField(saves))),
            el('div', { className: 'fume-admin-bar fume-admin-footer' },
                el('button', { type: 'submit', className: 'fume-btn primary', textContent: 'Save changes' })));

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const f = form.elements;
            const text = (n) => f.namedItem(n).value;
            const on = (n) => (f.namedItem(n).checked ? 1 : 0);
            if (!text('name').trim()) return window.fumeToast('A name is required', 'error');
            let body;
            try {
                body = {
                    ...Object.fromEntries(['name', 'version', 'dev', 'genre', 'engine', 'collection', 'creators', 'multiplayer_type', 'gbe_settings_path', 'nemir_settings_path'].map((n) => [n, text(n)])),
                    ...(g.kind === undefined ? {} : { kind: text('kind') }),
                    description: description.value,
                    release_year: text('release_year') || null,
                    gbe_listen_port: parseInt(text('gbe_listen_port'), 10) || 47584,
                    is_active: on('is_active'), multiplayer: on('multiplayer'), gbe_offline: on('gbe_offline'),
                    launch_commands_json: JSON.stringify([...launches.children].map((row) => {
                        const get = (n) => row.querySelector(`[name="${n}"]`);
                        return { label: get('label').value.trim(), exe_path: get('exe_path').value.trim(), exe_name: get('exe_name').value.trim(), command_line: get('command_line').value.trim(), primary: get('primary').checked };
                    }).filter((c) => c.exe_name)),
                    install_steps_json: jsonArray(text('install_steps'), 'Install steps'),
                    save_paths_json: JSON.stringify(saves.value()),
                };
            } catch (err) {
                return window.fumeToast(err.message, 'error');
            }
            if (!(await api('PUT', 'depots/' + g.appid, body))) return;
            window.fumeToast('Game saved', 'success');
            dropDraft(g.appid);
            editGame(g.appid, tab);
        });

        const edited = editedFilesCard(g);
        const media = filesCard(g, edited.load);
        const panes = [...[...form.children].filter((c) => c.dataset?.pane), pane('edited', edited.node), pane('media', media.node)];
        const tabs = EDIT_TABS.map(([name, label]) => [name, button(label, () => select(name))]);
        function select(name) {
            tab = name;
            const open = name === 'install' ? ['install', 'edited'] : [name];
            for (const p of panes) p.hidden = !open.includes(p.dataset.pane);
            for (const [n, b] of tabs) b.classList.toggle('primary', n === name);
            form.hidden = name === 'media';
            if (name === 'media') media.open();
        }
        select(tab);
        onLeave = media.close;
        return [el('h3', { textContent: 'Edit: ' + g.name }), el('div', { className: 'fume-admin-bar' }, ...tabs.map(([, b]) => b), button('Back to games', games)), form, ...panes.slice(-2)];
    }

    function editedFilesCard(g) {
        const body = el('div', null, icon('bi-arrow-repeat'));
        async function load() {
            const data = await api('GET', filesPath(g.appid));
            if (!data) return;
            body.replaceChildren(...(data.files.length ? data.files.map(fileLine) : [note('No edited files. Pick a folder or an archive on the Files and media tab and use Rescan to edit its config files.')]));
        }
        function fileLine(f) {
            const slot = el('div');
            const close = () => slot.replaceChildren();
            const edit = button('Edit', () => slot.replaceChildren(scanUi.fileEditor(h, f.path, f.content, async (content) => {
                if (content === f.content) return close();
                if (await api('PUT', filesPath(g.appid), { path: f.path, content })) { window.fumeToast('File saved', 'success'); load(); }
            }, close)));
            const revert = button('Revert', async () => {
                if (!confirm(`Revert ${f.path} to the game's original file? PCs that already installed the game keep the edited file until they reinstall.`)) return;
                if (await api('DELETE', filesPath(g.appid), { path: f.path })) load();
            }, 'danger');
            return el('div', { className: 'fume-scan-file' },
                el('div', { className: 'fume-scan-name' }, el('code', { textContent: f.path }), el('span', { className: 'text-muted-2', textContent: size(new TextEncoder().encode(f.content).length) }), edit, revert), slot);
        }
        load();
        return { load, node: card('Files', note('Edited config files. FUME writes them over the game\'s files at install and at every launch.'), body) };
    }

    const NOTHING_PICKED = 'Pick a folder or an archive first';

    async function rescan(g, source, ignore, box, trigger, reloadFiles) {
        if (!source) return window.fumeToast(NOTHING_PICKED, 'error');
        const status = note('Scanning ' + source.name);
        box.replaceChildren(status, button('Cancel scan', () => window.fume.send('scan_cancel'), 'danger'));
        const mine = (s) => { status.textContent = scanUi.stageText(s); };
        onScan = mine;
        trigger.disabled = true;
        let r;
        let files;
        try {
            [r, files] = await Promise.all([
                window.fume.scanArchive(source, ignore).catch((e) => ({ ok: false, error: e.message })),
                api('GET', filesPath(g.appid)),
            ]);
        } finally {
            trigger.disabled = false;
            if (onScan === mine) onScan = null;
        }
        if (!r.ok) return box.replaceChildren(note(r.error === 'Cancelled' ? 'Scan cancelled.' : 'Scan failed: ' + r.error));
        if (!files) return box.replaceChildren(note('The game was scanned, but the saved files could not be loaded. Rescan to try again.'));
        box.replaceChildren(rescanPanel(g, r.scan, files.files, () => box.replaceChildren(), reloadFiles));
    }

    const sameFiles = (a, b) => {
        const byPath = new Map(a.map((f) => [f.path.toLowerCase(), f.content]));
        return a.length === b.length && b.every((f) => byPath.get(f.path.toLowerCase()) === f.content);
    };

    function rescanPanel(g, scan, savedFiles, close, reloadFiles) {
        const actions = scanUi.actionsView(h, scanUi.choicesFrom(scan, g));
        const files = scanUi.filesView(h, { configs: scan.configs, saved: savedFiles });
        const emulators = scanUi.emulatorView(h, scan, g);
        const save = async () => {
            const choices = actions.read();
            const tooMany = scanUi.limitError(choices);
            if (tooMany) return window.fumeToast(tooMany, 'error');
            const edits = files.edits();
            const removed = files.removed();
            const kept = new Set(savedFiles.map((f) => f.path.toLowerCase()));
            removed.forEach((p) => kept.delete(p.toLowerCase()));
            edits.forEach((f) => kept.add(f.path.toLowerCase()));
            if (kept.size > 30) return window.fumeToast(`At most 30 edited files per game; this would keep ${kept.size}.`, 'error');
            // The panel's saved copies may be stale (Files card, another admin): never write over newer ones.
            const now = await api('GET', filesPath(g.appid));
            if (!now) return;
            if (!sameFiles(savedFiles, now.files)) return window.fumeToast('Edited files changed since this rescan was opened. Close it and rescan again.', 'error');
            // Files first and the game last: after a refusal the form above still matches the server.
            // Removals before puts, so replacing files never goes over the server's limit on the way.
            const writes = [
                ...removed.map((path) => () => api('DELETE', filesPath(g.appid), { path })),
                ...edits.map((f) => () => api('PUT', filesPath(g.appid), f)),
                () => api('PUT', 'depots/' + g.appid, { ...scanUi.toBodies(choices), ...emulators.read() }),
            ];
            for (const [i, write] of writes.entries()) {
                if (await write()) continue;
                if (i > 0) reloadFiles();
                return;
            }
            window.fumeToast('Rescan saved', 'success');
            editGame(g.appid, 'media');
        };
        return el('div', { className: 'fume-scan' },
            el('h5', { textContent: 'Programs' }), actions.node,
            el('h5', { textContent: 'Config files' }),
            scan.hidden ? note(`${scan.hidden} more files (examples, and images, fonts or sounds in emulator folders) are not listed.`) : null,
            files.node,
            el('h5', { textContent: 'Emulators' }), emulators.node,
            note('Saving reloads this page: unsaved changes on the other tabs are lost.'),
            el('div', { className: 'fume-admin-bar' }, button('Save rescan', save, 'primary'), button('Close', close)));
    }

    function uploadProgress(appid, resume = 'Upload the same folder or archive again to continue where it stopped.') {
        const bar = el('div', { className: 'fume-progress-bar' });
        const track = el('div', { className: 'fume-progress-track' }, bar);
        const status = note('');
        const cancel = button('Cancel upload', () => postJson('/api/admin_upload.php', { appid }), 'danger');
        track.hidden = cancel.hidden = true;

        function paint(s) {
            const busy = ['queued', 'unpacking', 'uploading', 'retrying', 'finishing'].includes(s.status);
            track.hidden = false;
            cancel.hidden = !busy;
            const pct = s.total ? Math.floor((s.sent / s.total) * 100) : 0;
            bar.style.width = pct + '%';
            const packed = s.stored ? `, ${size(s.stored)} compressed` : '';
            const progress = `${s.filename}: ${pct}% (${size(s.sent)} of ${size(s.total)}${packed})`;
            const publishNote = s.publishError ? ` — publishing failed: ${s.publishError}` : s.published ? ' — published' : s.publish ? ' — published when done' : '';
            status.textContent = ({
                queued: `${s.filename}: waiting for the earlier uploads to finish${publishNote}`,
                unpacking: `Unpacking ${s.filename}`,
                uploading: progress,
                retrying: progress + ' — connection problem, retrying',
                finishing: s.filename + ': the server is checking the build',
                checked: s.missing ? `${s.filename}: ${s.missing} of ${s.chunks} parts are missing on the server. Upload again sends only those.` : `${s.filename}: all ${s.chunks} parts are on the server.`,
                done: `${s.filename}: upload complete, installed size ${size(s.total)}${s.stored ? `, compressed ${size(s.stored)}` : ''}${publishNote}`,
                cancelled: 'Upload cancelled. ' + resume,
                error: 'Upload failed: ' + s.error,
            })[s.status];
        }
        return { track, status, cancel, paint };
    }

    const saveToDisk = (url, filename) => window.fume.send('download_attachment', { url, filename });

    async function uploadImage(g, type, blob) {
        const form = new FormData();
        form.append('appid', g.appid);
        form.append('type', type);
        form.append('image', blob);
        try { return await (await fetch('/api/admin_image.php', { method: 'POST', body: form })).json(); }
        catch { return { success: false, error: 'Network error' }; }
    }

    // The stored name carries the extension, so it is read now rather than when the page was built.
    async function saveStored(g, type) {
        const url = (await api('GET', 'depots'))?.depots.find((d) => d.appid === g.appid)?.[type + '_url'];
        if (!url) return window.fumeToast('Nothing to download', 'error');
        const ext = /\.[a-z0-9]+$/i.exec(url)?.[0] ?? '';
        saveToDisk(`/api/admin_download.php?appid=${encodeURIComponent(g.appid)}&type=${type}`, `${g.appid}_${type}${ext}`);
    }

    function imageUploads(g) {
        return IMAGE_TYPES.map(([type, hint]) => {
            const preview = el('img', { className: 'fume-admin-preview', alt: '', hidden: !(g[type + '_url'] && g.is_active) });
            if (!preview.hidden) preview.src = serverUrl + g[type + '_url'];
            const file = el('input', { type: 'file', accept: 'image/*', className: 'fume-input', id: 'img-' + type });
            const send = button('Upload ' + type, async () => {
                if (!file.files[0]) return window.fumeToast('Pick an image first', 'error');
                const data = await uploadImage(g, type, file.files[0]);
                if (!data.success) return fail(data);
                window.fumeToast('Image uploaded', 'success');
                node.show(URL.createObjectURL(file.files[0]));
            });
            const remove = type.startsWith('screenshot') ? button('Remove ' + type, async () => {
                if (!confirm(`Remove ${type} from the server?`)) return;
                if (!(await api('DELETE', `depots/${g.appid}/images/${type}`))) return;
                preview.hidden = remove.hidden = save.hidden = true;
                node.filled = false;
                file.value = '';
            }, 'danger') : null;
            if (remove) remove.hidden = !g[type + '_url'];
            const save = button('Download', () => saveStored(g, type));
            save.hidden = !g[type + '_url'];
            const node = el('div', { className: 'fume-admin-image' }, el('span', { className: 'fume-label', textContent: `${type} (${hint})` }),
                el('div', { className: 'fume-admin-preview-box' }, preview), file, el('div', { className: 'fume-admin-bar' }, send, remove, save));
            // The server does not serve a hidden game's pictures, so a new one is previewed from its source.
            node.slot = type;
            node.filled = !!g[type + '_url'];
            node.show = (src) => {
                node.filled = true;
                preview.hidden = false;
                preview.src = src;
                save.hidden = false;
                if (remove) remove.hidden = false;
            };
            return node;
        });
    }

    const artwork = (game, uploads) => window.fumeArtUi.panel(h, {
        game,
        freeVideo: () => uploads.find((n) => n.slot.startsWith('trailer') && !n.filled)?.slot,
        used: (slot, src, stored) => uploads.find((n) => n.slot === slot)?.show(src, stored),
        freeShots: () => uploads.filter((n) => n.slot.startsWith('screenshot') && !n.filled).map((n) => n.slot),
    });

    function trailerSlot(g, slot, number, changed) {
        const stored = g[slot + '_url'];
        const video = el('video', { className: 'fume-trailer', controls: true, preload: 'metadata' });
        const none = note('No video. Pick one with Find online, or upload an .mp4 file.');
        const file = el('input', { type: 'file', accept: '.mp4,video/mp4', className: 'fume-input', id: slot + '-file' });
        let version = 0;
        let pending = !!stored && !g.is_active;
        let blobUrl = null;
        const send = button('Upload video', async () => {
            if (!file.files[0]) return window.fumeToast('Pick a video first', 'error');
            send.disabled = true;
            const data = await uploadImage(g, slot, file.files[0]);
            send.disabled = false;
            if (!data.success) return fail(data);
            window.fumeToast('Video uploaded', 'success');
            node.show(URL.createObjectURL(file.files[0]), data.url);
            file.value = '';
        });
        const save = button('Download', () => saveStored(g, slot));
        const remove = button('Remove trailer', async () => {
            if (!confirm('Remove the trailer from the server?')) return;
            if (!(await api('DELETE', `depots/${g.appid}/images/${slot}`))) return;
            version++;
            pending = false;
            video.removeAttribute('src');
            video.load();
            video.hidden = remove.hidden = save.hidden = true;
            none.hidden = false;
            node.filled = false;
            changed();
        }, 'danger');
        const node = el('div', { className: 'fume-admin-image' }, el('span', { className: 'fume-label', textContent: `video ${number} (720p)` }), none, video, file, el('div', { className: 'fume-admin-bar' }, send, remove, save));
        node.slot = slot;
        node.filled = !!stored;
        // The stored file when the server will serve it, else the source.
        node.show = (src, stored) => {
            version++;
            node.filled = true;
            // A hidden game's stored file differs from an online source, so it is fetched back.
            pending = !!stored && !g.is_active && !src.startsWith('blob:');
            if (!pending) video.src = stored && g.is_active ? serverUrl + stored + '?v=' + Date.now() : src;
            video.hidden = pending;
            remove.hidden = save.hidden = false;
            none.hidden = true;
            if (pending) node.open();
        };
        video.hidden = remove.hidden = true;
        save.hidden = remove.hidden = !stored;
        none.hidden = !!stored;
        if (stored && g.is_active) node.show(serverUrl + stored);
        const shown = node.show;
        node.show = (...args) => { shown(...args); changed(); };
        // A hidden game's files are not served to the page; they come through the admin download, only when looked at.
        node.open = async () => {
            if (!pending) return;
            pending = false;
            const asked = version;
            const res = await fetch(`/api/admin_download.php?appid=${encodeURIComponent(g.appid)}&type=${slot}`).catch(() => null);
            const blob = res?.ok ? await res.blob() : null;
            if (asked !== version) return;
            if (!blob) { pending = true; return window.fumeToast('The video could not be loaded', 'error'); }
            if (blobUrl) URL.revokeObjectURL(blobUrl);
            blobUrl = URL.createObjectURL(blob.slice(0, blob.size, 'video/mp4'));
            video.src = blobUrl;
            video.hidden = false;
        };
        node.close = () => { version++; if (blobUrl) URL.revokeObjectURL(blobUrl); };
        return node;
    }

    function imagesArea(g) {
        const uploads = imageUploads(g);
        const trailers = [];
        // The videos there are, and one empty place for the next.
        const tidy = () => {
            const free = trailers.find((n) => !n.filled);
            for (const n of trailers) n.hidden = !n.filled && n !== free;
        };
        for (let i = 1; i <= 5; i++) trailers.push(trailerSlot(g, i === 1 ? 'trailer' : 'trailer' + i, i, () => trailers.length === 5 && tidy()));
        tidy();
        const videos = [el('h5', { className: 'fume-admin-section', textContent: 'Videos' }), note('Up to 5 videos. Picking one online takes the next free place.'), ...trailers];
        const trailer = { open: () => Promise.all(trailers.map((n) => n.open())), close: () => trailers.forEach((n) => n.close()) };
        return { trailer, nodes: [artwork(() => ({ appid: g.appid, name: g.name }), [...uploads, ...trailers]), el('div', { className: 'fume-admin-grid' }, ...uploads), ...videos] };
    }

    function onServer(g) {
        if (g.build) return `Current build: ${String(g.build).slice(0, 8)} (installed size ${size(g.install_size)}, compressed on server ${size(g.file_size)})`;
        return g.rar_filename ? `Current archive: ${g.rar_filename} (compressed ${size(g.file_size)})` : 'No build uploaded yet.';
    }

    function filesCard(g, reloadFiles) {
        const current = note(onServer(g));
        let folder = null;
        const pickedFolder = note('');
        const ignoreList = window.fumeIgnoreUi.editor(h, { appid: g.appid, source: () => folder });
        // Archives are uploaded as they are.
        const ignored = () => (folder ? ignoreList.rules() : []);
        const picker = el('input', { type: 'file', accept: '.rar,.zip,.7z', id: 'rar-input', className: 'fume-input',
            onchange: () => { folder = null; pickedFolder.textContent = ''; ignoreList.sourceChanged(); } });
        const pickFolder = button('Pick folder', async () => {
            const r = await window.fume.pickFolder();
            if (!r.ok) return;
            folder = { token: r.token, name: r.name };
            picker.value = '';
            pickedFolder.textContent = 'Picked folder: ' + r.name;
            ignoreList.sourceChanged();
        });
        const source = () => folder || picker.files[0];
        const { track, status, cancel, paint } = uploadProgress(g.appid);

        onUpload = (s) => {
            if (s.appid !== g.appid) return;
            paint(s);
            if (s.status === 'done') api('GET', 'depots').then((d) => {
                const now = d && d.depots.find((x) => x.appid === g.appid);
                if (now) current.textContent = onServer(now);
            });
        };
        fetch('/api/admin_upload.php').then((r) => r.json()).then((d) => (d.uploads || []).forEach((s) => onUpload?.(s))).catch(() => {});

        const upload = button('Upload new build', async () => {
            const picked = source();
            if (!picked) return window.fumeToast(NOTHING_PICKED, 'error');
            const r = await window.fume.uploadGame(g.appid, picked, 'resume', false, ignored());
            if (!r.ok) window.fumeToast(r.error, 'error');
        }, 'primary');

        const rerun = (label, mode, confirmText) => button(label, async () => {
            const picked = source();
            if (!picked) return window.fumeToast(NOTHING_PICKED, 'error');
            if (confirmText && !confirm(confirmText)) return;
            const r = await window.fume.uploadGame(g.appid, picked, mode, false, ignored());
            if (!r.ok) window.fumeToast(r.error, 'error');
        });
        const checkUpload = rerun('Check server files', 'check');
        const freshUpload = rerun('Start over', 'fresh', 'Send every part of the game again, also those the server already has?');

        const rescanBox = el('div');
        const rescanButton = button('Rescan', () => rescan(g, source(), ignored(), rescanBox, rescanButton, reloadFiles));

        const section = (title) => el('h5', { className: 'fume-admin-section', textContent: title });
        const images = imagesArea(g);
        const node = card('Files and images',
            section('Game files'),
            current,
            note('Uploads continue while you use other pages. After an interruption, upload the same folder or archive again to resume.'),
            note('Rescan lists the programs and config files of the picked folder or archive next to what is saved, before or after uploading it.'),
            el('div', { className: 'fume-admin-bar' }, pickFolder, picker), pickedFolder,
            el('div', { className: 'fume-admin-bar' }, upload, checkUpload, freshUpload, rescanButton, cancel), track, status, rescanBox,
            ignoreList.node,
            section('Images'),
            ...images.nodes);
        return { node, open: images.trailer.open, close: images.trailer.close };
    }

    window.addEventListener('pagehide', () => onLeave?.());
    window.fume.on('scan', (s) => onScan?.(s));
    // Every progress report carries the whole job state, so the publish report after "done" still says
    // done: each line is told once per upload, and a new upload of the game starts afresh.
    const told = new Map();
    window.fume.on('upload', (s) => {
        onUpload?.(s);
        if (s.status !== 'done' && s.status !== 'error') told.delete(s.appid);
        if (!told.has(s.appid)) told.set(s.appid, new Set());
        const said = told.get(s.appid);
        const say = (key, text, type) => {
            if (said.has(key)) return;
            said.add(key);
            window.fumeToast(text, type);
        };
        if (s.status === 'done') say('done', s.filename + ' uploaded', 'success');
        if (s.published) say('published', s.filename + ' published', 'success');
        if (s.publishError) say('publishError', 'Publishing failed: ' + s.publishError, 'error');
        if (s.status === 'error') say('error', 'Upload failed: ' + s.error, 'error');
    });

    // ── Collections ───────────────────────────────────────────────────────────
    // A collection is the text its games share in their collection field, so one without games
    // exists only here, until the page is left.
    const collectionKey = (name) => String(name || '').trim().toLowerCase();
    const emptyCollections = new Map();
    let pickedCollection = '';
    let otherQuery = '';
    let collectionsOpen = false;
    let collectionsBusy = false;

    async function setCollection(list, name) {
        collectionsBusy = true;
        for (const g of list) {
            if (!(await api('PUT', 'depots/' + g.appid, { collection: name }))) break;
            // An unsaved cell of the game list would bring the old value back.
            const draft = drafts.get(g.appid);
            if (!draft) continue;
            delete draft.collection;
            if (!Object.keys(draft).length) drafts.delete(g.appid);
            keepDrafts();
        }
        collectionsBusy = false;
        if (collectionsOpen) collections();
    }

    function collections() {
        return show(() => all('depots'), ([d]) => {
            collectionsOpen = true;
            onLeave = () => { collectionsOpen = false; };
            const byName = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { numeric: true, sensitivity: 'base' });
            const games = [...d.depots].sort((a, b) => byName(a.name, b.name));
            const found = new Map();
            for (const g of games) {
                const key = collectionKey(g.collection);
                if (!key) continue;
                if (!found.has(key)) found.set(key, { name: String(g.collection).trim(), games: [] });
                found.get(key).games.push(g);
            }
            for (const [key, name] of emptyCollections) {
                if (found.has(key)) emptyCollections.delete(key);
                else found.set(key, { name, games: [] });
            }
            const sorted = [...found].sort((a, b) => byName(a[1].name, b[1].name));
            if (!found.has(pickedCollection)) pickedCollection = sorted[0]?.[0] ?? '';
            const picked = found.get(pickedCollection);
            const pick = (key) => { pickedCollection = key; collections(); };

            // key '' takes the game out of its collection.
            const move = (g, key) => {
                const from = collectionKey(g.collection);
                if (collectionsBusy || from === key) return;
                const left = found.get(from);
                if (left?.games.length === 1) emptyCollections.set(from, left.name);
                return setCollection([g], key ? found.get(key).name : '');
            };

            let dragged = null;
            const drop = (node, accept) => {
                node.ondragover = (e) => { if (dragged) e.preventDefault(); };
                node.ondrop = (e) => {
                    e.preventDefault();
                    if (dragged) accept(dragged);
                };
                return node;
            };
            const gameRow = (g, label, key, other) => {
                const row = el('div', { className: 'fume-collection-game', draggable: true }, own(g.name || g.appid),
                    other ? el('span', { className: 'text-muted-2', dataset: { noI18n: '' }, textContent: other }) : null,
                    button(label, () => move(g, key)));
                row.ondragstart = (e) => { dragged = g; e.dataTransfer.setData('text/plain', g.appid); };
                row.ondragend = () => { dragged = null; };
                return row;
            };

            const name = Object.assign(input('new-collection'), { placeholder: 'New collection' });
            const create = () => {
                const key = collectionKey(name.value);
                if (!key) return;
                if (!found.has(key)) emptyCollections.set(key, name.value.trim());
                pick(key);
            };
            name.onkeydown = (e) => { if (e.key === 'Enter') create(); };
            const list = card(null, el('div', { className: 'fume-admin-bar' }, name, button('Create', create, 'primary')),
                ...sorted.map(([key, c]) => drop(el('button', { type: 'button', className: 'fume-btn fume-collection-item' + (key === pickedCollection ? ' primary' : ''), onclick: () => pick(key) },
                    own(c.name), el('span', { textContent: String(c.games.length) })), (g) => move(g, key))),
                sorted.length ? null : note('No collections yet.'));
            if (!picked) return [el('div', { className: 'fume-collections' }, list)];

            const rename = () => {
                const typed = renamed.value.trim();
                const key = collectionKey(typed);
                if (collectionsBusy || !key || typed === picked.name) return;
                const same = key === pickedCollection ? null : found.get(key);
                if (same && !confirm(`Merge into the collection ${same.name}?`)) return;
                const to = same ? same.name : typed;
                emptyCollections.delete(pickedCollection);
                pickedCollection = key;
                if (picked.games.length) return setCollection(picked.games, to);
                if (!same) emptyCollections.set(key, to);
                return collections();
            };
            const remove = () => {
                if (collectionsBusy || !confirm(`Delete the collection ${picked.name}? Its games stay.`)) return;
                emptyCollections.delete(pickedCollection);
                return setCollection(picked.games, '');
            };
            const renamed = input('collection-name', picked.name);
            renamed.onkeydown = (e) => { if (e.key === 'Enter') rename(); };
            const members = drop(card('In this collection',
                el('div', { className: 'fume-admin-bar' }, renamed, button('Rename', rename), button('Delete collection', remove, 'danger')),
                ...picked.games.map((g) => gameRow(g, 'Remove', '')),
                picked.games.length ? null : note('Drag games here.')), (g) => move(g, pickedCollection));
            members.className += ' fume-collection-members';

            const search = Object.assign(input('collection-search', otherQuery, 'search'), { placeholder: 'Search by name or App ID' });
            const rest = el('div');
            const drawRest = () => {
                otherQuery = search.value;
                const words = otherQuery.trim().toLowerCase();
                rest.replaceChildren(...games.filter((g) => collectionKey(g.collection) !== pickedCollection && `${g.name} ${g.appid}`.toLowerCase().includes(words))
                    .map((g) => gameRow(g, 'Add', pickedCollection, String(g.collection || '').trim())));
            };
            search.oninput = drawRest;
            drawRest();
            const others = drop(card('Other games', el('div', { className: 'fume-admin-bar' }, search), rest),
                (g) => { if (collectionKey(g.collection) === pickedCollection) move(g, ''); });
            others.className += ' fume-collection-others';

            return [note('Drag a game between the lists, or onto a collection. A game is in one collection at a time; changes are saved at once. An empty collection is kept only until you leave this page.'),
                el('div', { className: 'fume-collections' }, list, members, others)];
        });
    }

    // ── News ──────────────────────────────────────────────────────────────────
    function news() {
        return show(() => all('news'), ([n]) => {
            const editor = el('div');
            const edit = (post) => {
                const title = input('title', post?.title);
                const body = window.fumeDescription.editor(h, post?.body);
                const published = check('published', 'Published', post ? post.is_published : true);
                editor.replaceChildren(card(post ? 'Edit post' : 'New post', field('Title', title), el('span', { className: 'fume-label', textContent: 'Body' }), body.node, published,
                    el('div', { className: 'fume-admin-bar' },
                        button('Save post', async () => {
                            if (!title.value.trim() || !body.value.trim()) return window.fumeToast('Title and body are required', 'error');
                            const data = { title: title.value, body: body.value, is_published: published.querySelector('input').checked ? 1 : 0 };
                            if (await (post ? api('PUT', 'news/' + post.id, data) : api('POST', 'news', data))) news();
                        }, 'primary'),
                        button('Cancel', () => editor.replaceChildren()))));
            };
            return [editor, card(null,
                el('div', { className: 'fume-admin-bar fume-admin-tools' }, button('Add post', () => edit(null), 'primary')),
                table(['Title', 'Date', 'Published', ''], n.news.map((p) => [own(p.title), day(p.created_at), p.is_published ? 'Yes' : 'Draft', [
                    button('Edit', () => edit(p)),
                    button('Delete', async () => { if (confirm('Delete this news post?') && await api('DELETE', 'news/' + p.id)) news(); }, 'danger'),
                ]]), 'No news.'))];
        });
    }

    // ── Players and access ────────────────────────────────────────────────────
    function players() {
        return show(() => all('users', 'settings'), ([u, s]) => {
            // Redraws after a refusal too, so a control never keeps a value the server rejected.
            const act = async (method, path, body) => { await api(method, path, body); players(); };
            const lanChat = check('lanChat', 'LAN chat without a server sign-in', s.lanChat);
            lanChat.querySelector('input').onchange = (e) => act('PUT', 'settings', { lanChat: e.target.checked });
            const pending = u.users.filter((x) => x.status === 'pending');
            return [
                card('Access',
                    field('Registration', select('registration', [['open', 'Open'], ['approval', 'Requires approval'], ['closed', 'Closed']], s.registration,
                        (e) => act('PUT', 'settings', { registration: e.target.value }))),
                    lanChat,
                    note('With it off, only players signed in on this page have their chat logged and can send attachments.')),
                card('Waiting for approval', table(['Username', 'Registered', ''], pending.map((x) => [own(x.username), day(x.register_date), [
                    button('Approve', () => act('POST', `users/${x.id}/approve`), 'primary'),
                    button('Reject', () => { if (confirm('Reject and delete the registration of ' + x.username + '?')) act('POST', `users/${x.id}/reject`); }, 'danger'),
                ]]), 'Nobody is waiting.')),
                card('Players', table(['Username', 'Registered', 'Last sign-in', 'Role', 'State', ''], u.users.filter((x) => x.status !== 'pending').map((x) => [
                    own(x.username), day(x.register_date), x.last_login ? day(x.last_login) : 'Never',
                    select('role', [['user', 'Player'], ['admin', 'Admin']], x.role === 'admin' ? 'admin' : 'user', (e) => act('PUT', `users/${x.id}/role`, { role: e.target.value })),
                    x.is_banned ? 'Banned' : 'Active',
                    x.is_banned
                        ? button('Unban', () => act('POST', `users/${x.id}/unban`))
                        : button('Ban', () => { if (confirm('Ban ' + x.username + '?')) act('POST', `users/${x.id}/ban`); }, 'danger'),
                ]), 'No players.')),
            ];
        });
    }

    // ── Chat moderation ───────────────────────────────────────────────────────
    function chat() {
        return show(() => all('messages', 'attachments'), ([m, a]) => {
            const text = Object.assign(input('broadcast'), { placeholder: 'Announcement to every connected FUME', maxLength: 300 });
            const sent = note('');
            const clear = async (what) => {
                if (confirm(`Delete ALL chat ${what} on the server? This cannot be undone.`) && await api('DELETE', what)) chat();
            };
            const remove = async (path) => { if (await api('DELETE', path)) chat(); };
            // Electron has no prompt dialog, so a message is edited in its own table cell.
            function messageCell(msg) {
                const box = el('div', { className: 'fume-admin-message', textContent: msg.message, dataset: { noI18n: '' } });
                const editButton = button('Edit', () => {
                    const field = input('message', box.textContent);
                    box.replaceChildren(field, button('Save', async () => {
                        const next = field.value.trim();
                        if (next && await api('PUT', 'messages/' + msg.id, { message: next })) chat();
                    }, 'primary'));
                    field.focus();
                });
                return { box, editButton };
            }
            return [
                card('Broadcast', el('div', { className: 'fume-admin-bar' }, text, button('Send to everyone', async () => {
                    if (!text.value.trim()) return;
                    const r = await api('POST', 'broadcast', { message: text.value.trim() });
                    if (r) { sent.textContent = `Sent to ${r.sent} connected client(s).`; text.value = ''; }
                }, 'primary')), sent),
                card('Messages', el('div', { className: 'fume-admin-bar fume-admin-tools' }, button('Delete all messages', () => clear('messages'), 'danger')),
                    table(['From', 'To', 'Message', 'Date', ''], m.messages.map((x) => {
                        const { box, editButton } = messageCell(x);
                        return [own(x.from_name || x.from_steam_id || '?'), x.to_steam_id ? own(x.to_steam_id) : 'everyone', box, day(x.timestamp),
                            [editButton, button('Delete', () => remove('messages/' + x.id), 'danger')]];
                    }), 'No messages.')),
                card('Attachments', el('div', { className: 'fume-admin-bar fume-admin-tools' }, button('Delete all attachments', () => clear('attachments'), 'danger')),
                    table(['File', 'Type', 'Size', 'Uploader', 'Date', ''], a.attachments.map((x) => [
                        own(x.original_name || x.filename), String(x.mime_type || ''), size(x.size), own(x.uploader || '—'), day(x.timestamp),
                        button('Delete', () => remove('attachments/' + x.id), 'danger'),
                    ]), 'No attachments.')),
            ];
        });
    }

    // ── Upload rules ──────────────────────────────────────────────────────────
    function rules() {
        return show(() => all('uploadrules'), ([r]) => {
            const lists = [
                ['folders', 'Blocked folders', 'These and everything inside them.'],
                ['only', 'Blocked only as the picked folder', 'A game in a folder further down can still be uploaded.'],
                ['files', 'Blocked file names', 'An upload that holds one is refused. * and ? are allowed.'],
            ].map(([key, label, hint]) => ({ key, label, hint, box: area(key, (r[key] || []).join('\n'), 10) }));
            const save = async (body) => {
                if (!await api('PUT', 'uploadrules', body)) return;
                window.fumeToast('Saved', 'success');
                rules();
            };
            const lines = (box) => box.value.split('\n').map((x) => x.trim()).filter(Boolean);
            return [card(null,
                note('Checked on the computer that uploads. One per line; %VARIABLES% are that computer\'s, ?: means any drive. A drive root and the Windows folder are always refused.'),
                ...lists.map((l) => field(l.label, l.box, l.hint)),
                el('div', { className: 'fume-admin-bar' },
                    button('Save rules', () => save(Object.fromEntries(lists.map((l) => [l.key, lines(l.box)]))), 'primary'),
                    button('Restore defaults', () => confirm('Replace the lists with the defaults?') && save({ reset: true }))))];
        });
    }

    const storage = () => show(async () => true, () => window.fumeStorage.open(h));

    // ── Tabs ──────────────────────────────────────────────────────────────────
    const tabs = { overview, games, collections, uploads, news, players, chat, rules, storage };
    const tabButtons = [...document.querySelectorAll('#admin-tabs [data-tab]')];
    function openTab(name) {
        tabButtons.forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
        view.replaceChildren(icon('bi-arrow-repeat'));
        tabs[name]();
    }
    tabButtons.forEach((b) => b.addEventListener('click', () => openTab(b.dataset.tab)));
    const asked = /[?&]tab=(\w+)/.exec(globalThis.location?.search)?.[1];
    openTab(Object.hasOwn(tabs, asked) ? asked : 'overview');
})();
