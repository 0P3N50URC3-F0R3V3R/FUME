/* FUME - the ignore list of a folder upload: rules, the game's saved lists, and ticking entries of the picked folder.
 * File and list names are untrusted: they reach the page through textContent and .value only. */
(function () {
    'use strict';

    const MATCH_HINT = 'One rule per line. * and ? are wildcards. name = anywhere, /name = only in the picked folder, name/ = folders only.';
    const DEFAULT_NAME = 'default';
    // As nameOk of server-node/src/ignorelists.js: a new game's list is saved only after it exists, too late to fix a name.
    const nameOk = (n) => n.length <= 64 && !/[\\/:*?"<>|\p{Cc}\p{Surrogate}]/u.test(n) && !/[. ]$/.test(n)
        && !/^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9\u00b9\u00b2\u00b3]) *(\.|$)/i.test(n);
    const EXAMPLES = [
        ['*.log', 'every file ending in .log, in any folder'],
        ['steam_api*.dll', 'steam_api.dll, steam_api64.dll and the like (* is any number of characters)'],
        ['save?.dat', 'save1.dat and saveA.dat, not save10.dat (? is exactly one character)'],
        ['Saves/', 'every folder called Saves, with everything inside'],
        ['Saves/*', 'what is inside the Saves folder at the top; the empty folder is still uploaded'],
        ['/config.ini', 'only config.ini in the picked folder itself, not the ones in subfolders'],
        ['Binaries/Win64/my.dll', 'only that file at that place'],
        ['Mods/my_*', 'files and folders in Mods whose name starts with my_'],
        ['Mods/*.pak', 'the .pak files directly in Mods, not those in its subfolders (* does not cross a folder)'],
    ];
    const NOTES = [
        'Upper and lower case do not matter; \\ and / are the same.',
        'No variables such as %APPDATA%: every rule is a path inside the picked game folder.',
    ];

    // appid: null while the game is not created yet. source(): the picked folder, or null.
    function editor(h, { appid = null, source, onChange = () => {} }) {
        const { el, button, note, field, input, area } = h;
        const toast = (m) => window.fumeToast(m, 'error');
        let lists = [];
        let locked = false;
        let canSave = appid !== null;

        const rules = () => text.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const text = area('ignore_rules', '', 6);
        const name = input('ignore_name', '');
        name.placeholder = DEFAULT_NAME;
        const select = el('select', { className: 'fume-select', name: 'ignore_list' });
        const tree = el('div', { className: 'fume-ignore-tree' });
        const status = note('');

        const changed = () => onChange();
        text.oninput = () => { paintTicks(); changed(); };

        const call = (method, body) => h.request(method, `depots/${appid}/ignorelists`, body);

        function fill(selected) {
            select.replaceChildren(el('option', { value: '', textContent: '(none)' }),
                ...lists.map((l) => el('option', { value: l.name, textContent: l.name, dataset: { noI18n: '' } })));
            select.value = selected;
        }

        async function load(selected = '') {
            const { status: code, data } = await call('GET');
            canSave = !!data.success;
            status.textContent = canSave ? '' : code === 404 ? 'Update the server to save ignore lists. The rules still apply to this upload.' : data.error || 'Failed';
            lists = canSave && Array.isArray(data.lists) ? data.lists : [];
            fill(selected);
            paintButtons();
        }

        select.onchange = () => {
            const list = lists.find((l) => l.name === select.value);
            name.value = list ? list.name : '';
            text.value = list ? list.rules.join('\n') : '';
            paintButtons();
            paintTicks();
            changed();
        };

        const same = (a) => lists.find((l) => l.name.toLowerCase() === a.toLowerCase());

        async function put(wanted) {
            const { data } = await call('PUT', { name: wanted, rules: rules() });
            if (!data.success) return toast(data.error || 'Failed');
            window.fumeToast('Ignore list saved', 'success');
            await load(wanted);
            name.value = wanted;
        }

        const save = button('Save', async () => {
            if (!select.value) return toast('Pick a list first, or use Save as new');
            if (confirm(`Overwrite the ignore list ${select.value}?`)) await put(select.value);
        });
        const saveNew = button('Save as new', async () => {
            const wanted = name.value.trim();
            if (!wanted) return toast('Type a name for the list');
            const old = same(wanted);
            if (!old || confirm(`Overwrite the ignore list ${old.name}?`)) await put(wanted);
        });
        const remove = button('Delete', async () => {
            if (!select.value || !confirm(`Delete the ignore list ${select.value}?`)) return;
            const { data } = await call('DELETE', { name: select.value });
            if (!data.success) return toast(data.error || 'Failed');
            text.value = name.value = '';
            paintTicks();
            changed();
            await load();
        }, 'danger');

        // One level of the folder at a time: a game can hold very many files.
        let ticks = [];
        const paintTicks = () => {
            const set = new Set(rules().map((r) => r.toLowerCase()));
            for (const t of ticks) t.box.checked = set.has(t.rule.toLowerCase());
        };

        async function level(dir, into) {
            const picked = source();
            const r = await window.fume.listFolder(picked, dir);
            if (picked !== source()) return;
            if (!r.ok) return toast(r.error);
            into.replaceChildren(...r.entries.map((e) => {
                const rel = dir ? `${dir}/${e.name}` : e.name;
                const rule = `/${rel}${e.dir ? '/' : ''}`;
                const box = el('input', { type: 'checkbox', disabled: locked });
                box.onchange = () => {
                    const kept = rules().filter((x) => x.toLowerCase() !== rule.toLowerCase());
                    text.value = [...kept, ...(box.checked ? [rule] : [])].join('\n');
                    changed();
                };
                ticks.push({ box, rule });
                const label = el('label', { className: 'fume-admin-check' }, box, el('span', { dataset: { noI18n: '' }, textContent: ' ' + e.name + (e.dir ? '\\' : '') }));
                if (!e.dir) return el('div', { className: 'fume-ignore-entry' }, el('span', { className: 'fume-ignore-gap' }), label);
                const inner = el('div', { className: 'fume-ignore-children' });
                const open = button('▸', async () => {
                    if (inner.children.length) {
                        inner.replaceChildren();
                        open.textContent = '▸';
                        return;
                    }
                    open.textContent = '▾';
                    await level(rel, inner);
                    paintTicks();
                }, 'fume-ignore-gap');
                return el('div', null, el('div', { className: 'fume-ignore-entry' }, open, label), inner);
            }));
        }

        const tick = button('Tick files and folders', async () => {
            if (tree.children.length) return closeTree();
            ticks = [];
            await level('', tree);
            paintTicks();
        });
        function closeTree() {
            ticks = [];
            tree.replaceChildren();
        }

        function paintButtons() {
            tick.disabled = locked || !source();
            text.disabled = select.disabled = name.disabled = locked;
            save.disabled = remove.disabled = locked || !canSave || !select.value;
            saveNew.disabled = locked || !canSave;
        }

        const node = el('div', { className: 'fume-ignore' },
            el('h5', { textContent: 'Ignore list' }),
            note('What stays out of a folder upload. The server\'s upload rules still apply.'),
            appid === null ? field('List name', name, 'The rules are saved under this name when the game is created.')
                : el('div', { className: 'fume-admin-bar' }, select, name, save, saveNew, remove),
            field('Rules', text, MATCH_HINT),
            el('div', { className: 'text-muted-2 fume-ignore-examples' }, el('span', { textContent: 'Examples' }),
                el('ul', null, ...EXAMPLES.map(([rule, meaning]) => el('li', null, el('code', { textContent: rule }), el('span', { textContent: meaning })))),
                ...NOTES.map((n) => el('div', { textContent: n }))),
            el('div', { className: 'fume-admin-bar' }, tick), tree, status);
        paintButtons();
        if (appid !== null) load();

        return {
            node,
            rules,
            nameOk: () => !rules().length || nameOk(name.value.trim()),
            // Another folder or an archive was picked.
            sourceChanged() { closeTree(); paintButtons(); },
            lock(value) {
                if (value === locked) return;
                locked = value;
                if (value) closeTree();
                paintButtons();
            },
            // For a new game, once it exists. The upload has started already, so a failure is only told.
            async saveAs(newAppid) {
                if (!rules().length) return;
                const { data } = await h.request('PUT', `depots/${newAppid}/ignorelists`, { name: name.value.trim() || DEFAULT_NAME, rules: rules() });
                if (!data.success) toast('Ignore list not saved: ' + (data.error || 'Failed'));
            },
        };
    }

    window.fumeIgnoreUi = { editor };
})();
