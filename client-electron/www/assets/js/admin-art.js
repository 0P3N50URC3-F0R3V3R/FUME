/* FUME - "Find online": pictures and details for a game from Steam and SteamGridDB. Names that come
 * back are untrusted: textContent and .value only. */
(function () {
    'use strict';

    const SLOTS = ['icon', 'cover', 'background', 'logo', 'banner'];

    async function call(body) {
        try {
            const r = await fetch('/api/admin_artwork.php', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            const data = await r.json();
            if (data.success) return data;
            window.fumeToast(data.error || 'Failed', 'error');
        } catch {
            window.fumeToast('Network error', 'error');
        }
        return null;
    }

    // Writes Steam's details into the empty controls only. controls: { description, dev, genre, release_year }.
    async function fill(appid, name, controls) {
        const found = await call({ action: 'search', appid, name });
        if (!found) return;
        const match = found.matches.find((m) => m.steam);
        if (!match) return window.fumeToast('No Steam game found for ' + (name || appid), 'error');
        const r = await call({ action: 'details', steam: match.steam });
        if (!r) return;
        let filled = 0;
        for (const [key, control] of Object.entries(controls)) {
            if (control.value || !r.details[key]) continue;
            control.value = r.details[key];
            filled++;
        }
        window.fumeToast(filled ? `Filled ${filled} field(s) from ${r.details.name}` : 'Nothing to fill: no empty field has data', 'info');
    }

    function withSave(el, pick, url, name) {
        const ext = /\.(png|jpe?g|webp|gif|bmp|ico)(?=$|\?)/i.exec(url)?.[0] ?? '.jpg';
        const save = el('button', { type: 'button', className: 'fume-art-save', title: 'Download' }, el('i', { className: 'bi bi-download' }));
        save.onclick = () => window.fume.send('download_attachment', { url: '/api/admin_download.php?url=' + encodeURIComponent(url), filename: name + ext });
        return el('div', { className: 'fume-art-item' }, pick, save);
    }

    // game(): { appid, name }. used(slot, url) is told what is now on the server (for a picture, its thumbnail).
    // freeShots(): the screenshot slots with no picture.
    function panel(h, { game, used, freeShots, freeVideo }) {
        const { el, button, note, input, select } = h;
        const box = el('div');
        const results = el('div');
        const term = input('art-search', '');
        let matches = [];
        let turn = 0;
        let hasKey = false;

        function slotRow(slot, list) {
            const items = [];
            const thumbs = list.map((c, i) => {
                const pick = el('button', { type: 'button', className: 'fume-art-pick', title: c.source },
                    el('img', { src: c.thumb, alt: c.source, loading: 'lazy' }));
                pick.onclick = async () => {
                    pick.disabled = true;
                    const r = await call({ action: 'use', appid: game().appid, type: slot, url: c.url });
                    pick.disabled = false;
                    if (!r) return;
                    for (const other of thumbs) other.className = 'fume-art-pick';
                    pick.className = 'fume-art-pick picked';
                    window.fumeToast(slot + ' saved to the server', 'success');
                    used?.(slot, c.thumb);
                };
                items.push(withSave(el, pick, c.url, `${game().appid}_${slot}_${i + 1}`));
                return pick;
            });
            const empty = slot === 'icon' && !hasKey ? 'Icons come from SteamGridDB: save a key above.' : 'Nothing found';
            return el('div', { className: 'fume-art-slot fume-art-' + slot },
                el('span', { className: 'fume-label', textContent: `${slot} (${thumbs.length})` }),
                el('div', { className: 'fume-art-row' }, ...(items.length ? items : [note(empty)])));
        }

        // Ticked, then added together: they go into whichever slots are free at that moment.
        function shotRow(list) {
            const picked = new Set();
            const state = note('');
            const paint = () => {
                state.textContent = `${picked.size} selected, ${freeShots().length} of 6 screenshot slots free`;
                for (const t of thumbs) if (!t.node.disabled) t.node.className = 'fume-art-pick' + (picked.has(t) ? ' picked' : '');
            };
            const thumbs = list.map((c) => {
                const t = { ...c, node: el('button', { type: 'button', className: 'fume-art-pick', title: c.source }, el('img', { src: c.thumb, alt: 'screenshot', loading: 'lazy' })) };
                t.node.onclick = () => {
                    if (!picked.delete(t)) {
                        if (picked.size >= freeShots().length) window.fumeToast('No free slot left: remove a screenshot below first.', 'error');
                        else picked.add(t);
                    }
                    paint();
                };
                return t;
            });
            const add = button('Add selected screenshots', async () => {
                const slots = freeShots();
                const chosen = [...picked].slice(0, slots.length);
                if (!chosen.length) return window.fumeToast('Tick screenshots first', 'error');
                const { appid } = game();
                add.disabled = true;
                for (const [i, t] of chosen.entries()) {
                    if (!(await call({ action: 'use', appid, type: slots[i], url: t.url }))) break;
                    picked.delete(t);
                    t.node.disabled = true;
                    t.node.className = 'fume-art-pick picked';
                    used?.(slots[i], t.thumb);
                }
                add.disabled = false;
                paint();
            }, 'primary');
            paint();
            return el('div', { className: 'fume-art-slot fume-art-screenshot' },
                el('span', { className: 'fume-label', textContent: `screenshots (${list.length})` }),
                el('div', { className: 'fume-art-row' }, ...(thumbs.length ? thumbs.map((t, i) => withSave(el, t.node, t.url, `${game().appid}_screenshot_${i + 1}`)) : [note('Nothing found: screenshots come from a Steam game.')])),
                thumbs.length ? el('div', { className: 'fume-admin-bar' }, add, state) : null);
        }

        // Picked like a picture, watched here first, then downloaded by the server.
        function trailerRow(list) {
            let chosen = null;
            const player = el('video', { className: 'fume-trailer', controls: true, hidden: true });
            const save = button('Use this trailer', async () => {
                if (!chosen) return window.fumeToast('Pick a trailer first', 'error');
                const { url } = chosen;
                const slot = freeVideo ? freeVideo() : 'trailer';
                if (!slot) return window.fumeToast('All 5 video places are full. Remove one first.', 'error');
                save.disabled = true;
                save.textContent = 'The server is downloading it...';
                const r = await call({ action: 'trailer', appid: game().appid, url, slot });
                save.disabled = false;
                save.textContent = 'Use this trailer';
                if (!r) return;
                window.fumeToast('Trailer saved to the server', 'success');
                used?.(slot, url, r.url);
            }, 'primary');
            const thumbs = list.map((c) => {
                const pick = el('button', { type: 'button', className: 'fume-art-pick', title: c.name }, el('img', { src: c.thumb, alt: c.name, loading: 'lazy' }));
                pick.onclick = () => {
                    chosen = c;
                    for (const other of thumbs) other.className = 'fume-art-pick';
                    pick.className = 'fume-art-pick picked';
                    player.hidden = false;
                    player.poster = c.thumb;
                    player.src = c.url;
                };
                return pick;
            });
            return el('div', { className: 'fume-art-slot fume-art-trailer' },
                el('span', { className: 'fume-label', textContent: `trailers (${list.length})` }),
                el('div', { className: 'fume-art-row' }, ...(thumbs.length ? thumbs : [note('Nothing found: trailers come from a Steam game.')])),
                thumbs.length ? player : null,
                thumbs.length ? el('div', { className: 'fume-admin-bar' }, save) : null);
        }

        async function pictures(match) {
            const mine = ++turn;
            results.replaceChildren(note('Looking for pictures...'));
            const r = await call({ action: 'images', steam: match.steam, sgdb: match.sgdb });
            if (mine !== turn) return;
            results.replaceChildren(...(r ? [...SLOTS.map((slot) => slotRow(slot, r.images[slot] || [])), shotRow(r.images.screenshot || []), trailerRow(r.images.trailer || [])] : []));
        }

        const matchBox = el('div');
        async function search() {
            const mine = ++turn;
            results.replaceChildren(note('Searching...'));
            matchBox.replaceChildren();
            const r = await call({ action: 'search', appid: game().appid, name: term.value });
            if (mine !== turn) return;
            if (!r) return results.replaceChildren();
            matches = r.matches;
            if (!matches.length) return results.replaceChildren(note('No game found. Try another name.'));
            const choice = select('art-match', matches.map((m, i) => [String(i), m.name]), '0', () => pictures(matches[Number(choice.value)]));
            matchBox.replaceChildren(choice);
            await pictures(matches[0]);
        }

        function keyRow() {
            const key = input('sgdb-key', '', 'password');
            const state = note('');
            const row = el('div', null, state, el('div', { className: 'fume-admin-bar' }, key, button('Save key', async () => {
                const r = await call({ action: 'key', key: key.value });
                if (!r) return;
                key.value = '';
                describe(r.hasKey);
                search();
            })));
            const describe = (has) => {
                hasKey = has;
                state.textContent = has
                    ? 'SteamGridDB key saved. Saving an empty field removes it.'
                    : 'Only Steam is searched. For more pictures and icons, paste a free API key from steamgriddb.com (Preferences, API).';
            };
            const ready = call({ action: 'status' }).then((r) => { if (r) describe(r.hasKey); });
            return { row, ready };
        }

        const open = button('Find online', () => {
            term.value = game().name;
            term.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); search(); } };
            const key = keyRow();
            box.replaceChildren(key.row, el('div', { className: 'fume-admin-bar' }, term, button('Search', search, 'primary')), matchBox, results);
            key.ready.then(search);
        });
        box.append(open);
        return box;
    }

    window.fumeArtUi = { panel, fill };
})();
