/* FUME - depot locations of the admin page: the list, and a browser of the SERVER's drives to add one.
 * Paths and folder names are untrusted: they reach the page through textContent and .value only.
 * open(h): h are the DOM helpers of admin.js. */
(function () {
    'use strict';

    // size() shows no bytes as unknown; a full drive is not that.
    const space = (h, bytes) => (bytes === 0 ? '0 B' : h.size(bytes));

    // The add under way: it can take minutes, and the tab may be opened again meanwhile.
    let adding = null;

    function open(h) {
        const { el, button, card, note, input, table, own } = h;
        const root = el('div', null, note('Loading...'));
        const browserBox = el('div');
        let report = [];
        let opener = null;

        async function load() {
            const { status, data } = await h.request('GET', 'storage');
            if (status === 401 || status === 403) return location.reload();
            if (!data.success) return root.replaceChildren(card(null, note(status === 404 ? 'Update the server to use this' : data.error || 'Failed')));
            opener = button('Add location', browse, 'primary');
            opener.disabled = !!adding;
            root.replaceChildren(browserBox, card(null,
                el('div', { className: 'fume-admin-bar fume-admin-tools' }, opener),
                ...report.map(note),
                table(['Folder', 'Free space', 'Size', 'State', 'Games', ''], data.locations.map((l) => [
                    l.id === 'main' ? [own(l.path), el('div', { className: 'text-muted-2', textContent: 'Main depot folder' })] : own(l.path),
                    space(h, l.free), space(h, l.total),
                    l.available ? 'Available' : el('span', { className: 'fume-admin-offline', textContent: 'Drive unavailable' }),
                    String(l.games),
                    l.id === 'main' ? '' : button('Remove', () => remove(l), 'danger'),
                ])),
                note('Each location is on its own drive. A game stays in the location picked when it is added.')));
        }

        async function remove(l) {
            if (!confirm(`Remove the depot location ${l.path}? Files in it stay.`)) return;
            if (!(await h.api('DELETE', 'storage/' + l.id))) return;
            report = [];
            load();
        }

        function browse() {
            const path = Object.assign(input('storage-path'), { placeholder: 'Folder on the server, e.g. E:\\FUME-depots' });
            const here = el('code');
            const list = el('div', { className: 'fume-storage-list' });
            const status = note('');
            // What the browser or Pick wrote last; anything else in the field was typed and stays.
            let filled = '';
            const fill = (value) => { path.value = filled = value; };
            // Folders opened so far: the server's paths are not split here, its system may be another one.
            let trail = [];
            let turn = 0;

            const usable = (entry) => !entry.blocked && !entry.taken;
            const top = { path: '', blocked: true };

            async function go(next) {
                const mine = ++turn;
                const at = next.at(-1);
                const data = await h.api('POST', 'storage/browse', { path: at.path });
                if (mine !== turn || !data) return;
                if (!path.value || path.value === filled) fill(usable(at) ? at.path : '');
                trail = next;
                up.disabled = trail.length < 2;
                here.textContent = data.path;
                list.replaceChildren(...data.entries.map(row), ...(data.entries.length ? [] : [note('No folders here.')]));
            }

            function row(entry) {
                const pick = button('Pick', () => fill(entry.path));
                pick.disabled = !usable(entry);
                const reason = entry.blocked ? 'System or network folder' : entry.taken ? 'This drive already has a location' : '';
                return el('div', { className: 'fume-storage-entry' },
                    el('button', { type: 'button', className: 'fume-btn', onclick: () => go([...trail, entry]) }, el('i', { className: 'bi bi-folder' }), ' ', own(entry.name)),
                    reason ? el('span', { className: 'text-muted-2', textContent: reason }) : null, pick);
            }

            const up = button('Up', () => go(trail.slice(0, -1)));
            up.disabled = true;
            const add = button('Add this folder', async () => {
                const wanted = path.value.trim();
                if (!wanted) return window.fumeToast('Pick a folder or type its path first', 'error');
                add.disabled = cancel.disabled = opener.disabled = true;
                status.textContent = 'Adding the location and importing the games in it...';
                adding = h.api('POST', 'storage', { path: wanted });
                const r = await adding;
                adding = null;
                add.disabled = cancel.disabled = opener.disabled = false;
                status.textContent = '';
                if (!r) return;
                window.fumeToast('Depot location added', 'success');
                report = h.importLines(r);
                browserBox.replaceChildren();
                load();
            }, 'primary');
            const cancel = button('Cancel', () => browserBox.replaceChildren());

            browserBox.replaceChildren(card('Add a depot location',
                note('These are the drives of the server. One location per drive; a whole drive gets a FUME-depots folder. A typed folder that does not exist is created.'),
                el('div', { className: 'fume-admin-bar' }, up, here), list,
                el('div', { className: 'fume-admin-bar' }, path, add, cancel), status));
            go([top]);
        }

        load();
        adding?.then(load);
        return root;
    }

    window.fumeStorage = { open, space };
})();
