/* FUME - add-game wizard of the admin page: Game files, Actions and files, Details, Images, Publish.
 * Archive names and contents and server data are untrusted: they reach the page through textContent and .value only.
 * open(h, env): h are the DOM helpers of admin.js, env its server calls and views (see addGame there). */
(function () {
    'use strict';

    const STEPS = ['Game files', 'Actions and files', 'Details', 'Images', 'Publish'];
    const MAX_FILES = 30;
    // A Steam App ID is a number; a game from anywhere else is PREFIX_number, counted up per prefix.
    const PLATFORMS = [
        ['steam', 'Steam (App ID)', ''], ['noid', 'Unlisted anywhere', 'noid'], ['gog', 'GOG', 'GOG'], ['ubi', 'Ubisoft', 'UBI'],
        ['epic', 'Epic', 'Epic'], ['origin', 'Origin / EA', 'Origin'], ['blizzard', 'Blizzard', 'Blizz'],
    ];
    const APPID = /^(\d{1,12}|[A-Za-z]{2,12}_\d{1,12})$/;
    const TEXT_FIELDS = [
        ['name', 'Name'], ['version', 'Version'], ['dev', 'Developer'], ['genre', 'Genre', 'text', 'Several: separate with ;'], ['release_year', 'Year', 'number'],
        ['engine', 'Engine'], ['collection', 'Collection'], ['creators', 'Creators'], ['multiplayer_type', 'Multiplayer type', 'text', 'LAN, Online, Co-op'],
    ];

    // A picked folder is { token, name }; its name has no extension to drop.
    const nameOf = (source) => (source.token ? source.name : source.name.replace(/\.[^.]*$/, '')).replace(/[._]/g, ' ').trim();

    // The server keeps depots in folders, which ignore case on Windows.
    const isTaken = (depots, appid) => depots.some((g) => String(g.appid).toLowerCase() === appid.toLowerCase());
    const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

    function nextNumber(prefix, depots) {
        const own = new RegExp('^' + prefix + '_(\\d+)$', 'i');
        return depots.reduce((m, g) => Math.max(m, Number((own.exec(String(g.appid)) || [])[1]) || 0), 0) + 1;
    }

    function platformOf(scan) {
        if (scan && scan.gog_id) return 'gog';
        return scan && typeof scan.appid === 'string' ? 'steam' : 'noid';
    }

    function suggestAppid(scan, platform, depots) {
        const prefix = PLATFORMS.find((p) => p[0] === platform)[2];
        if (!prefix) return scan && typeof scan.appid === 'string' && /^\d+$/.test(scan.appid) && !isTaken(depots, scan.appid) ? scan.appid : '';
        if (platform === 'gog' && scan && scan.gog_id && !isTaken(depots, 'GOG_' + scan.gog_id)) return 'GOG_' + scan.gog_id;
        return prefix + '_' + nextNumber(prefix, depots);
    }

    function open(h, env) {
        const scanUi = window.fumeScanUi;
        const { el, button, note, field, input, check } = h;
        const toast = (m) => window.fumeToast(m, 'error');
        const s = { step: 0, source: null, scanning: false, scan: null, views: null, details: null, images: null, appid: null, written: [], uploaded: false, starting: false, upload: null, busy: false, autoPublish: null, needsScan: false };
        let scanTurn = 0;
        let publish = null;
        let publishButton = null;
        let onScanStage = null;
        const root = el('div', { className: 'fume-wizard' });

        env.listen({
            scan: (p) => onScanStage?.(p),
            upload: (u) => {
                if (s.uploaded && !s.starting && u.appid === s.appid) showUpload(u);
            },
            leave: () => { if (s.scanning) window.fume.send('scan_cancel'); },
        });

        // ── 1. Game files ────────────────────────────────────────────────────────
        const picker = el('input', { type: 'file', accept: '.rar,.zip,.7z', className: 'fume-input', onchange: () => { if (picker.files[0]) scan(picker.files[0]); } });
        const scanBox = el('div');
        let scanButton = null;
        let pickButton = null;
        let nextButton = null;
        const ignoreList = window.fumeIgnoreUi.editor(h, { source: () => (s.source?.token ? s.source : null), onChange: rulesChanged });
        const ignored = () => (s.source.token ? ignoreList.rules() : []);

        // Scan results from before a change of the rules would list what is now left out. No redraw: it would take the focus.
        function rulesChanged() {
            if (!s.source?.token || s.uploaded || s.needsScan) return;
            if (s.scanning) window.fume.send('scan_cancel');
            scanTurn++;
            Object.assign(s, { scan: null, views: null, scanning: false, needsScan: true });
            onScanStage = null;
            scanBox.replaceChildren();
            if (scanButton) scanButton.disabled = false;
            if (pickButton) pickButton.disabled = picker.disabled = false;
            if (nextButton) nextButton.disabled = true;
        }

        async function pickFolder() {
            const r = await window.fume.pickFolder();
            if (!r.ok) return;
            picker.value = '';
            if (s.uploaded) return;
            if (s.scanning) window.fume.send('scan_cancel');
            scanTurn++;
            Object.assign(s, { source: { token: r.token, name: r.name }, scan: null, views: null, scanning: false, needsScan: true });
            onScanStage = null;
            scanBox.replaceChildren();
            ignoreList.sourceChanged();
            draw();
        }

        async function scan(source) {
            if (s.uploaded) return;
            const turn = ++scanTurn;
            if (source !== s.source) ignoreList.sourceChanged();
            Object.assign(s, { source, scan: null, views: null, scanning: true, needsScan: false });
            const status = note('Scanning ' + source.name);
            scanBox.replaceChildren(status, button('Cancel scan', () => window.fume.send('scan_cancel'), 'danger'));
            onScanStage = (p) => { status.textContent = scanUi.stageText(p); };
            draw();
            let r;
            try {
                r = await window.fume.scanArchive(source, ignored()).catch((e) => ({ ok: false, error: e.message }));
            } finally {
                if (turn === scanTurn) { s.scanning = false; onScanStage = null; }
            }
            if (turn !== scanTurn) return;
            s.scan = r.ok ? r.scan : null;
            scanBox.replaceChildren(r.ok
                ? note(`${source.name}: ${count(r.scan.exes.length, 'program')}, ${count(r.scan.configs.length, 'config file')}.`)
                : el('div', null, note((r.error === 'Cancelled' ? 'Scan cancelled.' : 'Scan failed: ' + r.error) + ' You can continue without scan results.'), button('Scan again', () => scan(source))));
            draw();
        }

        function sourceStep() {
            const pick = button('Pick folder', pickFolder);
            picker.disabled = pick.disabled = s.scanning || s.uploaded;
            const folder = !!s.source?.token;
            pickButton = pick;
            scanButton = folder && !s.uploaded ? button('Scan', () => scan(s.source), 'primary') : null;
            if (scanButton) scanButton.disabled = s.scanning;
            ignoreList.lock(s.uploaded);
            return [
                note('Pick the game\'s folder or its .rar, .zip or .7z. FUME lists its programs and config files before anything is sent to the server.'),
                el('div', { className: 'fume-admin-bar' }, pick, picker),
                s.source ? note('Picked: ' + s.source.name) : null,
                s.uploaded ? note('The game is created and uploading; upload a new build later from Edit game.') : null,
                scanButton ? el('div', { className: 'fume-admin-bar' }, scanButton) : null,
                scanBox,
                folder ? ignoreList.node : null,
            ];
        }

        // ── 2. Actions and files ──────────────────────────────────────────────
        function views() {
            if (!s.views) {
                s.views = {
                    actions: scanUi.actionsView(h, scanUi.choicesFrom(s.scan, null)),
                    files: scanUi.filesView(h, { configs: s.scan ? s.scan.configs : [], saved: [] }),
                    emulators: scanUi.emulatorView(h, s.scan, null),
                };
            }
            return s.views;
        }

        function actionsStep() {
            const v = views();
            return el('div', { className: 'fume-scan' },
                s.scan ? null : note('No scan results: launch commands and install steps can be added later in Edit game.'),
                el('h5', { textContent: 'Programs' }), v.actions.node,
                el('h5', { textContent: 'Config files' }),
                s.scan && s.scan.hidden ? note(`${s.scan.hidden} more files (examples, and images, fonts or sounds in emulator folders) are not listed.`) : null,
                v.files.node,
                el('h5', { textContent: 'Emulators' }), v.emulators.node);
        }

        // ── 3. Details ────────────────────────────────────────────────────────
        function details() {
            if (s.details) return s.details;
            const name = s.scan && s.scan.name ? s.scan.name : nameOf(s.source);
            const values = { name, version: '1.0' };
            const platform = el('select', { className: 'fume-select' });
            for (const [value, label] of PLATFORMS) platform.append(el('option', { value, textContent: label }));
            platform.value = platformOf(s.scan);
            const appid = input('appid', suggestAppid(s.scan, platform.value, env.depots));
            platform.onchange = () => { appid.value = suggestAppid(s.scan, platform.value, env.depots); compare(); };
            const controls = Object.fromEntries(TEXT_FIELDS.map(([n, , type]) => [n, input(n, values[n], type)]));
            const description = window.fumeDescription.editor(h, '');
            const kind = el('select', { className: 'fume-select' }, el('option', { value: 'game', textContent: 'Game' }), el('option', { value: 'tool', textContent: 'Tool' }));
            kind.value = 'game';
            // As in the editor: a server from before tools would drop the choice.
            kind.disabled = env.depots.length > 0 && env.depots.every((d) => d.kind === undefined);
            const multiplayer = check('multiplayer', 'Has multiplayer', false);
            const saves = h.savePaths([]);
            const place = env.locations.length < 2 ? null
                : h.select('location_id', env.locations.map((l) => [l.id, `${l.path} (${window.fumeStorage.space(h, l.free)} free)`]), 'main');
            const archiveAppid = note('');
            const compare = () => {
                const found = s.scan && s.scan.appid;
                archiveAppid.textContent = found && found !== (s.appid || appid.value.trim()) ? 'steam_appid.txt in the game says ' + found : '';
            };
            appid.oninput = compare;
            const node = el('div', null,
                el('div', { className: 'fume-admin-grid' }, field('Source', platform, 'Sets the numbering; the App ID can still be changed'), field('App ID', appid, 'A number, or PREFIX_number: noid_1, GOG_1207658930, UBI_1'), field('Type', kind, kind.disabled ? 'Update the server to use this' : 'Tools: dedicated servers, modding tools'), ...TEXT_FIELDS.map(([n, label, , hint]) => field(label, controls[n], hint)),
                    place && field('Depot location', place, 'The drive of the server that holds the game; it cannot be changed later')),
                note('The App ID is written as the game\'s Steam App ID for GBE.'),
                archiveAppid,
                h.descriptionField(description),
                el('div', { className: 'fume-admin-bar' }, button('Fill empty fields from Steam', () => window.fumeArtUi.fill(s.appid || appid.value.trim(), controls.name.value,
                    { description, dev: controls.dev, genre: controls.genre, release_year: controls.release_year }))),
                multiplayer,
                h.savePathsField(saves));
            s.details = {
                node, appid, platform, place, compare,
                read: () => ({
                    ...Object.fromEntries(TEXT_FIELDS.map(([n]) => [n, controls[n].value])),
                    kind: kind.value,
                    release_year: controls.release_year.value || null,
                    description: description.value,
                    multiplayer: multiplayer.querySelector('input').checked ? 1 : 0,
                    save_paths_json: JSON.stringify(saves.value()),
                }),
            };
            return s.details;
        }

        function detailsStep() {
            const d = details();
            s.autoPublish ??= check('auto-publish', 'Publish automatically when the upload is done', false);
            d.appid.disabled = !!s.appid;
            d.platform.disabled = !!s.appid;
            if (d.place) d.place.disabled = !!s.appid;
            d.compare();
            return [
                d.node,
                note(s.appid
                    ? 'The game is created (hidden). Next saves these details again.'
                    : 'Next creates the game hidden from the store, saves its programs and files and starts uploading the game. If another upload is running, this one waits in the queue; follow them on the Uploads tab.'),
                s.uploaded ? null : s.autoPublish,
            ];
        }

        // Each call is safe to repeat: the game is created once, later calls only write it again.
        async function save() {
            const d = details().read();
            const appid = s.appid || details().appid.value.trim();
            if (!appid || !d.name.trim()) return toast('App ID and name are required');
            if (!APPID.test(appid)) return toast('App ID: a number, or PREFIX_number such as noid_1 or GOG_123');
            const v = views();
            const choices = v.actions.read();
            const tooMany = scanUi.limitError(choices);
            if (tooMany) return toast(tooMany);
            const edits = v.files.edits();
            if (edits.length > MAX_FILES) return toast(`At most ${MAX_FILES} edited files per game; this has ${edits.length}.`);
            if (!s.appid) {
                if (isTaken(env.depots, appid)) return toast(`App ID ${appid} is already used by another game.`);
                const { place } = details();
                if (!(await env.api('POST', 'depots', { appid, name: d.name, is_active: 0, ...(place && { location_id: place.value }) }))) return;
                s.appid = appid;
                draw();
            }
            const path = `depots/${s.appid}/files`;
            if (!(await env.api('PUT', 'depots/' + s.appid, { ...d, ...scanUi.toBodies(choices), ...v.emulators.read(), is_active: 0 }))) return;
            const kept = new Set(edits.map((f) => f.path.toLowerCase()));
            for (const p of s.written.filter((x) => !kept.has(x.toLowerCase()))) {
                if (!(await env.api('DELETE', path, { path: p }))) return;
                s.written = s.written.filter((x) => x !== p);
            }
            for (const f of edits) {
                if (!(await env.api('PUT', path, f))) return;
                if (!s.written.includes(f.path)) s.written.push(f.path);
            }
            if (!s.uploaded) {
                if (!(await startUpload())) return;
                if (s.source.token) await ignoreList.saveAs(s.appid);
            }
            go(3);
        }

        function showUpload(u) {
            s.upload = u;
            publishView().paint();
        }

        // Pushes during the start may still belong to an earlier job of this App ID, so they are dropped
        // and the new job's state is read back once the start is confirmed.
        async function startUpload(mode = 'resume') {
            Object.assign(s, { upload: null, uploaded: false, starting: true });
            publish?.paint();
            let r;
            try {
                r = await window.fume.uploadGame(s.appid, s.source, mode, !!s.autoPublish?.querySelector('input').checked, ignored());
            } finally {
                s.starting = false;
            }
            publish?.paint();
            if (!r.ok) { toast(r.error); return false; }
            s.uploaded = true;
            const appid = s.appid;
            fetch('/api/admin_upload.php').then((res) => res.json())
                .then((d) => { const u = (d.uploads || []).find((x) => x.appid === appid); if (u && !s.upload) showUpload(u); }).catch(() => {});
            return true;
        }

        // ── 4. Images and 5. Publish ──────────────────────────────────────────
        function imagesStep() {
            s.images ||= env.imagesArea({ appid: s.appid, is_active: false, get name() { return details().read().name; } });
            return [note('Images can also be added later from Edit game.'), ...s.images.nodes];
        }

        function publishView() {
            if (publish) return publish;
            const progress = env.uploadProgress(s.appid, 'Use Upload again to continue where it stopped.');
            const waiting = note('');
            const again = button('Upload again', async () => {
                again.disabled = true;
                await startUpload();
                again.disabled = false;
                paint();
            });
            const rerun = (label, mode) => {
                const b = button(label, async () => {
                    if (mode === 'fresh' && !confirm('Send every part of the game again, also those the server already has?')) return;
                    again.disabled = fresh.disabled = check.disabled = true;
                    await startUpload(mode);
                    again.disabled = fresh.disabled = check.disabled = false;
                    paint();
                });
                return b;
            };
            const fresh = rerun('Start over', 'fresh');
            const check = rerun('Check server files', 'check');
            const summary = el('div', { className: 'fume-admin-facts' });
            function paint() {
                const status = s.upload ? s.upload.status : s.uploaded || s.starting ? 'uploading' : 'idle';
                if (s.upload) progress.paint(s.upload);
                again.hidden = !['error', 'cancelled', 'idle', 'checked'].includes(status);
                fresh.hidden = check.hidden = !['error', 'cancelled', 'idle', 'checked', 'done'].includes(status);
                waiting.textContent = s.upload?.published ? 'The game is on the server and published.' : status === 'done' ? 'The game is on the server. Publishing makes the game visible in the store.'
                    : 'Publishing is possible once the upload is done. Leaving now keeps a hidden game that can be finished from Edit game.';
                if (publishButton) publishButton.disabled = status !== 'done';
            }
            publish = { node: el('div', null, summary, progress.track, progress.status, el('div', { className: 'fume-admin-bar' }, progress.cancel, again, check, fresh), waiting), summary, paint };
            return publish;
        }

        function publishStep() {
            const view = publishView();
            const d = details().read();
            const choices = views().actions.read();
            const facts = [
                ['App ID', s.appid], ['Name', d.name], ['Game files', s.source.name],
                ['Launch commands', String(choices.filter((c) => c.as === 'launch').length)],
                ['Install steps', String(choices.filter((c) => c.as === 'install').length)],
                ['Edited files', String(s.written.length)],
            ];
            view.summary.replaceChildren(...facts.flatMap(([k, val]) => [el('span', { className: 'fume-label', textContent: k }), el('span', { textContent: val })]));
            return view.node;
        }

        async function doPublish() {
            if (!s.upload || s.upload.status !== 'done') return;
            if (!(await env.api('PUT', 'depots/' + s.appid, { is_active: 1 }))) return;
            window.fumeToast('Game published', 'success');
            env.done();
        }

        // ── Frame ─────────────────────────────────────────────────────────────
        const bodies = [sourceStep, actionsStep, detailsStep, imagesStep, publishStep];

        function go(step) {
            s.step = step;
            draw();
        }

        async function next() {
            if (s.busy) return;
            if (s.step === 0 && !s.source) return toast('Pick a folder or an archive first');
            if (s.step === 0 && s.needsScan) return toast('Scan the folder first');
            if (s.step === 0 && s.source.token && !s.uploaded && !ignoreList.nameOk()) return toast('Bad list name');
            if (s.step === 1) {
                const tooMany = scanUi.limitError(views().actions.read());
                if (tooMany) return toast(tooMany);
            }
            if (s.step !== 2) return go(s.step + 1);
            s.busy = true;
            draw();
            try { await save(); } finally { s.busy = false; draw(); }
        }

        function navigation() {
            const back = s.step === 0 ? button('Cancel', env.done) : button('Back', () => go(s.step - 1));
            back.disabled = s.busy;
            if (s.step === 4) {
                publishButton = button('Publish', doPublish, 'primary');
                const later = button('Finish later', env.done);
                publishView().paint();
                return el('div', { className: 'fume-admin-bar fume-admin-footer' }, back, publishButton, later);
            }
            const forward = button('Next', next, 'primary');
            forward.disabled = s.busy || s.scanning || (s.step === 0 && (!s.source || s.needsScan));
            nextButton = forward;
            return el('div', { className: 'fume-admin-bar fume-admin-footer' }, back, forward);
        }

        function draw() {
            root.replaceChildren(
                el('h3', { textContent: 'Add game' }),
                el('ol', { className: 'fume-wizard-steps' }, ...STEPS.map((t, i) => el('li', { className: i === s.step ? 'active' : '', textContent: `${i + 1}. ${t}` }))),
                h.card(STEPS[s.step], ...[].concat(bodies[s.step]())),
                navigation());
        }

        draw();
        return root;
    }

    window.fumeWizard = { open };
})();
