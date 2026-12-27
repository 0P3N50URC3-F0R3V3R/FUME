/* FUME - game scan views for the admin page: actions list, config file editor, emulator summary.
 * File names and contents are untrusted: they reach the page through textContent and .value only.
 * Views take `h`, the DOM helpers of admin.js. */
(function () {
    'use strict';

    const MAX_ACTIONS = 50;
    const MAX_FILE_BYTES = 262144;
    const NEMIR_JSON = /(^|\/)nemirtingasepicemu\.json$/i;
    const AS = [['ignore', 'Ignore'], ['launch', 'Launch'], ['install', 'Install step']];
    const SUGGESTED = { launch: 'Suggested: launch', install: 'Suggested: install step', ignore: '' };
    const KINDS = { bat: 'batch file', reg: 'registry file', crt: 'certificate', sh: 'shell script', ps1: 'PowerShell script' };
    const kindOf = (path) => {
        const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
        return ext === 'exe' || Object.hasOwn(KINDS, ext) ? ext : 'bat';
    };
    const VARIABLES_HINT = 'Variables, replaced per player at launch: {PlayerName} {PlayerSteamID} {UBIID} {EpicUID} {EpicPID}. Work in launch arguments and in edited config files.';
    const STAGES = { listing: 'Listing the files', reading: 'Reading config files' };
    const stageText = (p) => (STAGES[p.stage] || 'Scanning') + (p.count ? ' (' + p.count + ')' : '');

    const str = (v) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
    const slashed = (p) => str(p).replace(/\\/g, '/');
    const key = (p) => slashed(p).replace(/^\/+|\/+$/g, '').toLowerCase();
    const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
    const list = (v) => (Array.isArray(v) ? v.filter(isObject) : []);

    // A textarea hands back LF only, so line endings and the BOM are kept aside and put back.
    // `original` returns the exact bytes when nothing was changed, even with mixed line endings.
    function toEditor(text) {
        const bom = text.startsWith('﻿');
        const body = bom ? text.slice(1) : text;
        return { text: body.replace(/\r\n?/g, '\n'), bom, eol: body.includes('\r\n') ? '\r\n' : '\n', original: text };
    }

    function fromEditor(value, meta) {
        const text = value.replace(/\r\n?/g, '\n');
        if (meta.original !== undefined && text === meta.text) return meta.original;
        return (meta.bom ? '﻿' : '') + text.split('\n').join(meta.eol);
    }

    function launchPath(c) {
        const folder = slashed(c.exe_path).replace(/^\/+|\/+$/g, '');
        const name = slashed(c.exe_name).replace(/^\/+/, '');
        return folder && folder !== '.' ? folder + '/' + name : name;
    }

    const stem = (p) => p.split('/').pop().replace(/\.[^.]*$/, '');
    const blank = { label: '', args: '', primary: false, optional: false, elevate: false };

    // Saved actions come first in their saved order, so saving an untouched list changes nothing.
    // With saved actions, new programs start as Ignore; their suggestion is still shown.
    function choicesFrom(scan, saved) {
        const exes = (scan && Array.isArray(scan.exes)) ? scan.exes : [];
        const found = new Map(exes.map((e) => [key(e.path), e]));
        const used = new Set();
        const from = (path, origin, entry, values) => {
            const e = found.get(key(path));
            if (e) used.add(key(path));
            return {
                ...blank, path: e ? e.path : path, kind: e ? e.kind : kindOf(path), size: e ? e.size : null,
                suggest: e ? e.suggest : null, missing: !e, origin, saved: entry, ...values,
            };
        };
        const choices = [
            ...list(saved && saved.launch_commands).map((c) => from(launchPath(c), 'launch', c,
                { as: 'launch', label: str(c.label), args: str(c.command_line), primary: !!c.primary && c.primary !== '0' })),
            ...list(saved && saved.install_steps).map((s) => from(slashed(s.exe), 'install', s,
                { as: 'install', args: str(s.args), optional: s.optional === true, elevate: s.elevate === true })),
        ];
        const configured = choices.length > 0;
        for (const e of exes) {
            if (used.has(key(e.path))) continue;
            const as = configured ? 'ignore' : e.suggest || 'ignore';
            choices.push({
                ...blank, path: e.path, kind: e.kind, size: e.size, suggest: e.suggest, missing: false, origin: null, saved: null,
                as, label: e.suggest === 'launch' ? 'Play' : stem(e.path), primary: as === 'launch',
            });
        }
        return choices;
    }

    // A saved entry keeps its own path text and extra keys: players' default launch option is keyed on them.
    function toBodies(choices) {
        const launch = [];
        const install = [];
        for (const c of choices) {
            const path = slashed(c.path);
            const windows = path.replace(/\//g, '\\');
            const cut = path.lastIndexOf('/');
            if (c.as === 'launch') {
                const base = c.origin === 'launch' ? { ...c.saved } : { exe_path: cut >= 0 ? windows.slice(0, cut) : '', exe_name: path.slice(cut + 1) };
                launch.push({ ...base, label: str(c.label), command_line: str(c.args), primary: !!c.primary });
            } else if (c.as === 'install') {
                const base = c.origin === 'install' ? { ...c.saved } : { exe: windows };
                install.push({ ...base, args: str(c.args), optional: !!c.optional, elevate: !!c.elevate });
            }
        }
        return { launch_commands_json: JSON.stringify(launch), install_steps_json: JSON.stringify(install) };
    }

    const counts = (choices) => ({
        launch: choices.filter((c) => c.as === 'launch').length,
        install: choices.filter((c) => c.as === 'install').length,
    });

    function limitError(choices) {
        const n = counts(choices);
        if (n.launch > MAX_ACTIONS) return `Too many launch commands: ${n.launch}, at most ${MAX_ACTIONS}.`;
        if (n.install > MAX_ACTIONS) return `Too many install steps: ${n.install}, at most ${MAX_ACTIONS}.`;
        return null;
    }

    function tick(h, name, label, checked) {
        const box = h.el('input', { type: 'checkbox', name, checked: !!checked });
        return { box, node: h.el('label', { className: 'fume-admin-check fume-scan-check' }, box, ' ' + label) };
    }

    function size(b) {
        if (b === null || b === undefined) return '';
        const units = ['B', 'KB', 'MB', 'GB'];
        let i = 0;
        for (b = Number(b); b >= 1024 && i < units.length - 1; i++) b /= 1024;
        return b.toFixed(i ? 1 : 0) + ' ' + units[i];
    }

    function actionsView(h, choices) {
        const count = h.note('');
        const rows = choices.map((c) => {
            const as = h.select('as', AS, c.as || 'ignore', () => { paint(); recount(); });
            const label = Object.assign(h.input('label', c.label), { placeholder: 'Label', title: 'Label' });
            const args = Object.assign(h.input('args', c.args), { placeholder: 'Arguments', title: 'Arguments' });
            const primary = tick(h, 'primary', 'Primary', c.primary);
            const optional = tick(h, 'optional', 'Optional', c.optional);
            const elevate = tick(h, 'elevate', 'As admin', c.elevate);
            const launchOnly = [label, primary.node];
            const installOnly = [optional.node, elevate.node];
            function paint() {
                launchOnly.forEach((n) => { n.hidden = as.value !== 'launch'; });
                installOnly.forEach((n) => { n.hidden = as.value !== 'install'; });
                args.hidden = as.value === 'ignore';
            }
            paint();
            const info = [KINDS[c.kind] || '', size(c.size), c.missing ? 'Not in this scan' : '', c.origin ? '' : SUGGESTED[c.suggest] || '']
                .filter(Boolean).join(' · ');
            const node = h.el('div', { className: 'fume-scan-row' },
                h.el('div', { className: 'fume-scan-name' }, h.el('code', { textContent: c.path }), h.el('span', { className: 'text-muted-2', textContent: info })),
                h.el('div', { className: 'fume-scan-controls' }, as, label, args, primary.node, optional.node, elevate.node));
            const read = () => ({ ...c, as: as.value, label: label.value, args: args.value, primary: primary.box.checked, optional: optional.box.checked, elevate: elevate.box.checked });
            return { node, read };
        });
        const read = () => rows.map((r) => r.read());
        function recount() {
            const n = counts(read());
            const error = limitError(read());
            count.textContent = `Launch commands: ${n.launch} of ${MAX_ACTIONS}. Install steps: ${n.install} of ${MAX_ACTIONS}.` + (error ? ' ' + error : '');
            count.className = error ? 'text-danger' : 'text-muted-2';
        }
        recount();
        const node = h.el('div', { className: 'fume-scan-actions' }, h.note(VARIABLES_HINT), count,
            ...(rows.length ? rows.map((r) => r.node) : [h.note('No programs found.')]));
        return { node, read };
    }

    function byteLength(text) {
        return new TextEncoder().encode(text).length;
    }

    function isJson(text) {
        try {
            JSON.parse(text.replace(/^\uFEFF/, ''));
            return true;
        } catch {
            return false;
        }
    }

    // save(content) gets the file as it should be stored; it is not called when it is too large or a change breaks a .json file.
    function fileEditor(h, path, content, save, cancel) {
        const meta = toEditor(content);
        const text = h.area('content', meta.text, 14);
        text.className = (text.className || '') + ' fume-scan-editor';
        return h.el('div', { className: 'fume-scan-edit' },
            h.note(VARIABLES_HINT),
            NEMIR_JSON.test(slashed(path)) ? h.note('UserName, EpicId and ProductUserId are set per player at launch.') : null,
            text,
            h.el('div', { className: 'fume-admin-bar' },
                h.button('Save', () => {
                    const out = fromEditor(text.value, meta);
                    if (byteLength(out) > MAX_FILE_BYTES) return window.fumeToast(`${path} is larger than 256 KB`, 'error');
                    if (out !== content && /\.json$/i.test(path) && !isJson(out)) return window.fumeToast(`${path} is not valid JSON`, 'error');
                    return save(out);
                }, 'primary'),
                h.button('Cancel', cancel)));
    }

    function fileRow(h, f) {
        let pending;
        let remove = false;
        const base = () => (f.saved !== null ? f.saved : f.archive);
        const current = () => (pending !== undefined ? pending : remove ? f.archive : base());
        const status = h.el('span', { className: 'text-muted-2' });
        const slot = h.el('div');
        const close = () => slot.replaceChildren();
        const edit = h.button('Edit', () => slot.replaceChildren(fileEditor(h, f.path, current(), (text) => {
            pending = text;
            remove = false;
            close();
            paint();
        }, close)));
        const revert = h.button('Revert', () => {
            pending = undefined;
            remove = f.saved !== null;
            close();
            paint();
        });
        const changed = () => pending !== undefined && pending !== base();
        function paint() {
            status.textContent = changed() ? 'Edited, not saved yet'
                : remove ? 'Back to the original file when saved'
                    : f.saved !== null ? 'Edited'
                        : f.archive === null ? f.reason || 'Not editable' : '';
            edit.hidden = current() === null;
            revert.hidden = !changed() && (f.saved === null || remove);
        }
        paint();
        const node = h.el('div', { className: 'fume-scan-file' },
            h.el('div', { className: 'fume-scan-name' }, h.el('code', { textContent: f.path }), status, edit, revert), slot);
        return {
            node,
            edit: () => (changed() ? { path: f.path, content: pending } : null),
            removed: () => (remove && !changed() ? f.savedPath : null),
        };
    }

    function filesView(h, { configs = [], saved = [] } = {}) {
        const savedBy = new Map(saved.map((f) => [key(f.path), f]));
        const listed = new Set();
        const rows = configs.map((c) => {
            listed.add(key(c.path));
            const s = savedBy.get(key(c.path));
            return fileRow(h, { path: c.path, archive: typeof c.content === 'string' ? c.content : null, reason: c.reason, saved: s ? s.content : null, savedPath: s ? s.path : null });
        });
        const gone = saved.filter((f) => !listed.has(key(f.path))).map((f) => {
            const box = tick(h, 'remove', 'Remove', false);
            return { path: f.path, box: box.box, node: h.el('div', { className: 'fume-scan-name' }, h.el('code', { textContent: f.path }), h.el('span', { className: 'text-muted-2', textContent: 'Not in this scan' }), box.node) };
        });
        const node = h.el('div', { className: 'fume-scan-files' },
            ...(rows.length ? rows.map((r) => r.node) : [h.note('No config files found.')]),
            gone.length ? h.el('div', { className: 'fume-scan-gone' }, h.note('Saved edits of files not in this scan:'), ...gone.map((g) => g.node)) : null);
        return {
            node,
            edits: () => rows.map((r) => r.edit()).filter(Boolean),
            removed: () => [...rows.map((r) => r.removed()).filter(Boolean), ...gone.filter((g) => g.box.checked).map((g) => g.path)],
        };
    }

    const shownFolder = (p) => (p === '.' ? '(top folder)' : p);

    const PICK = '?';

    // Editing a game keeps exactly what is saved, '' included: there '' is a setting, not "not set".
    function emulatorView(h, scan, saved) {
        const gbe = (scan && scan.gbe) || { candidates: [] };
        const nemir = (scan && scan.nemir) || { candidates: [] };
        function folder(name, label, candidates, savedValue, empty) {
            const box = h.input(name, saved ? savedValue : candidates[0] || '');
            const offered = saved ? candidates.length > 0 : candidates.length > 1;
            const chooser = offered
                ? h.select(name + '_found', [[PICK, 'Use a folder found in the game'], ['', `Keep empty (${empty})`], ...candidates.map((c) => [c, shownFolder(c)])], PICK,
                    () => { if (chooser.value !== PICK) box.value = chooser.value; })
                : null;
            const found = candidates.length ? candidates.map(shownFolder).join(', ') : '';
            const hint = saved
                ? `Saved: ${savedValue ? shownFolder(savedValue) : empty}, found: ${found || 'nothing'}`
                : found ? 'Found in the game: ' + found : 'Not found in the game.';
            return { box, node: h.el('div', null, h.field(label, box, hint), chooser) };
        }
        const gbeFolder = folder('gbe_settings_path', 'GBE folder (contains steam_settings; empty = folder of the EXE)', gbe.candidates || [], saved && str(saved.gbe_settings_path), 'folder of the EXE');
        const nemirFolder = folder('nemir_settings_path', 'Nemir folder (contains nepice_settings; empty = none)', nemir.candidates || [], saved && str(saved.nemir_settings_path), 'none');
        const port = h.input('gbe_listen_port', saved ? saved.gbe_listen_port || 47584 : gbe.listen_port || 47584, 'number');
        const offline = tick(h, 'gbe_offline', 'Offline mode', saved ? [true, 1, '1'].includes(saved.gbe_offline) : gbe.offline === true);
        const ini = [gbe.listen_port ? 'listen_port ' + gbe.listen_port : '', gbe.offline === true ? 'offline 1' : gbe.offline === false ? 'offline 0' : ''].filter(Boolean);
        const node = h.el('div', { className: 'fume-scan-emulators' },
            h.el('div', { className: 'fume-admin-grid fume-admin-folders' }, gbeFolder.node, nemirFolder.node, h.field('Listen port', port, ini.length ? 'configs.main.ini: ' + ini.join(', ') : null)),
            offline.node);
        return {
            node,
            read: () => ({
                gbe_settings_path: gbeFolder.box.value,
                gbe_listen_port: parseInt(port.value, 10) || 47584,
                gbe_offline: offline.box.checked ? 1 : 0,
                nemir_settings_path: nemirFolder.box.value,
            }),
        };
    }

    window.fumeScanUi = { VARIABLES_HINT, MAX_ACTIONS, STAGES, stageText, toEditor, fromEditor, choicesFrom, toBodies, limitError, actionsView, fileEditor, filesView, emulatorView };
})();
