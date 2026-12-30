/* FUME - game detail / store page */
(function () {
    'use strict';

    const el = document.getElementById('game-page');
    if (!el) return;
    const appid = el.dataset.appid;
    for (const popup of ['cmd-popup', 'install-popup']) {
        for (const id of [popup + '-close', popup + '-cancel']) {
            document.getElementById(id)?.addEventListener('click', () => { document.getElementById(popup).style.display = 'none'; });
        }
    }

    let serverData  = null;  // depot info from server
    let localGame   = null;  // local DB row (installed)
    let inLibrary   = false; // has a local row, installed or not
    const installedRow = g => (g && g.install_path !== '' ? g : null);
    const setLocal = row => { localGame = installedRow(row); inLibrary = !!row; };
    let cmdsList    = [];    // launch commands from server
    let players     = [];    // friends and LAN players online
    let pending     = null;  // status of this game's unfinished download
    const PENDING = { queued: 'Queued', downloading: 'Downloading...', extracting: 'Installing...', paused: 'Paused' };

    // ── Bootstrap ────────────────────────────────────────────────────────────
    async function init() {
        // 1. Local data first (fast — local SQLite, instant render)
        try {
            const lr = await fetch('/api/games.php?appid=' + encodeURIComponent(appid)).then(r => r.json());
            if (lr.success) setLocal((lr.games || [])[0]);
        } catch {}

        // Also check WS store cache for server metadata before making network call
        const wsCached = (window.fumeStoreCache || []).find(g => g.appid === appid);
        if (wsCached) serverData = wsCached;

        render(); // Render immediately with whatever we have
        if (localGame) checkUpdate();
        watchDownload();
        window.setInterval?.(watchDownload, 2000);

        loadFriends();
        setInterval(loadFriends, 20000);

        // 2. Fetch server data in background (may take 3-6s if server slow)
        if (!serverData) {
            fetch('/api/store_detail.php?appid=' + encodeURIComponent(appid))
                .then(r => r.json())
                .then(j => {
                    if (j.success && j.game) { serverData = j.game; render(); }
                })
                .catch(() => {});
        }
    }

    async function checkUpdate() {
        try {
            const j = await fetch('/api/sync_games.php?appid=' + encodeURIComponent(appid)).then(r => r.json());
            if (!j.success) return;
            const lr = await fetch('/api/games.php?appid=' + encodeURIComponent(appid)).then(r => r.json());
            if (!lr.success || !lr.games?.[0]) return;
            setLocal(lr.games[0]);
            renderActions();
        } catch {}
    }

    // While this game is queued or downloading its download buttons stay disabled.
    async function watchDownload() {
        let rows;
        try {
            const j = await (await fetch('/api/download_progress.php')).json();
            rows = (j.downloads || []).filter(d => PENDING[d.status]);
        } catch {
            return;
        }
        const mine = rows.find(d => String(d.appid) === appid);
        const other = rows.find(d => String(d.appid) !== appid && (d.status === 'downloading' || d.status === 'extracting'));
        showDownloads(mine, other);
        const status = mine?.status ?? null;
        if (status === pending) return;
        const finished = !status;
        pending = status;
        if (finished) {
            try {
                const lr = await fetch('/api/games.php?appid=' + encodeURIComponent(appid)).then(r => r.json());
                if (lr.success) setLocal((lr.games || [])[0]);
            } catch {}
        }
        renderActions();
    }

    // This game's progress, and a way to the game being installed if that is another one.
    function showDownloads(mine, other) {
        const box = document.getElementById('game-download');
        const item = (d, href, label) => {
            const pct = Number(d.pct) || 0;
            return `<a class="fume-btn fume-game-dl" href="${href}">
                <span>${label}</span> <span>${pct}%</span>
                <span class="fume-progress-track"><span class="fume-progress-bar" style="width:${pct}%"></span></span></a>`;
        };
        box.innerHTML = (mine ? item(mine, '/?page=downloads', PENDING[mine.status]) : '')
            + (other ? item(other, '/?page=game&amp;appid=' + encodeURIComponent(other.appid),
                `<i class="bi bi-download"></i> ${window.fumeEscape(other.name)}`) : '');
        box.hidden = !box.innerHTML;
    }

    // ── Render ────────────────────────────────────────────────────────────────
    function render() {
        const g  = serverData || {};
        const lg = localGame  || {};

        // Prefer local cached data when installed, fall back to server
        const name = lg.name || g.name || appid;
        document.getElementById('game-title').textContent = name;
        document.title = 'FUME — ' + name;

        // Images: local proxy when installed, server URL when browsing store
        // Missing local art is served as the default cover, so the path says whether there is any.
        const bgSrc   = (lg.background_path && lg.background_url) || g.background_url || null;
        const logoSrc = (lg.logo_path && lg.logo_url)             || g.logo_url       || null;
        const covSrc  = lg.cover_url     || g.cover_url      || '/assets/img/default_cover.png';

        // Background
        if (bgSrc) {
            const bgEl = document.getElementById('game-bg');
            bgEl.style.backgroundImage = 'url(' + JSON.stringify(bgSrc) + ')';
        }

        window.fumeBackdrop(bgSrc || (lg.cover_path && lg.cover_url) || g.cover_url || '');

        // Logo
        const logoEl = document.getElementById('game-logo');
        if (logoSrc) {
            logoEl.src = logoSrc;
            logoEl.style.display = '';
            logoEl.onerror = () => { logoEl.style.display = 'none'; };
        }

        // Cover
        const coverEl = document.getElementById('game-cover');
        coverEl.src = covSrc;
        const depthSrc = lg.depth_url || g.depth_url;
        if (depthSrc) coverEl.dataset.depth = depthSrc;
        coverEl.onerror = () => { coverEl.src = '/assets/img/default_cover.png'; };

        // Meta chips
        const metaEl = document.getElementById('game-meta');
        const chips = [];
        for (const genre of window.fumeGenres(g.genre || lg.genre)) chips.push(chip('bi-tag', genre));
        if (g.release_year)    chips.push(chip('bi-calendar3',    String(g.release_year)));
        if (g.multiplayer)     chips.push(chip('bi-people-fill',  g.multiplayer_type || 'Multiplayer'));
        if (g.engine)          chips.push(chip('bi-cpu',          g.engine));
        if (g.collection)      chips.push(chip('bi-collection',   g.collection));
        if (g.creators)        chips.push(chip('bi-person-badge', g.creators));
        if (g.size_formatted)  chips.push(chip('bi-hdd',          g.size_formatted));
        if (localGame)         chips.push(chip('bi-check-circle-fill', 'Installed', 'color:var(--green)'));
        metaEl.innerHTML = chips.join('');

        // Quick info card
        const qi = document.getElementById('game-quick-info');
        const qrows = [];
        if (g.dev)          qrows.push(qrow('Developer', g.dev));
        if (g.version)      qrows.push(qrow('Version',   g.version));
        if (lg.install_path)qrows.push(qrow('Path',      lg.install_path));
        qi.innerHTML = qrows.length
            ? '<table style="width:100%;border-collapse:collapse">' + qrows.join('') + '</table>'
            : '<span style="color:var(--text-muted);font-size:11px">No info available.</span>';

        document.getElementById('game-stats').innerHTML = localGame
            ? stat('Last played', lg.last_played ? new Date(lg.last_played * 1000).toLocaleDateString() : 'Never')
              + stat('Play time', lg.playtime_formatted || '0 min')
            : '';
        renderFriends();

        renderMedia(g, lg, bgSrc);

        // Description — prefer local cached, fall back to server
        const descEl = document.getElementById('game-description');
        const desc = lg.description || g.description || '';
        if (desc) { g.description = desc; }
        if (g.description) {
            window.fumeDescription.render(descEl, g.description);
        } else {
            descEl.innerHTML = '<p style="color:var(--text-muted)">No description available.</p>';
        }

        // Launch commands from server depot_settings
        cmdsList = g.launch_commands || [];

        // Action buttons
        renderActions();
    }

    function renderActions() {
        const actEl    = document.getElementById('game-actions');
        const launchEl = document.getElementById('game-launch-section');

        if (localGame) {
            // Installed
            const due = localGame.incomplete ? 'Resume update' : localGame.update_available ? 'Update' : '';
            const update = due ? `<button class="fume-btn primary fume-play" id="btn-update"><i class="bi bi-download"></i> ${due}</button>` : '';
            const disabled = localGame.exe_missing ? ' disabled' : '';
            const repair = localGame.exe_missing && localGame.from_build ? ' <button class="fume-btn" id="btn-verify-missing"><i class="bi bi-shield-check"></i> Verify files</button>' : '';
            const missing = localGame.exe_missing ? '<span style="color:var(--red);font-size:12px">The game\'s executable was not found.</span>' + repair : '';
            const noVerify = localGame.from_build ? '' : ' disabled title="Installed from an archive: there is no file list to check against"';
            actEl.innerHTML = `<div style="display:flex;gap:8px;align-items:center">
                ${update}
                <button class="fume-btn green fume-play" id="btn-play"${disabled}>
                    <i class="bi bi-play-fill"></i> Play
                </button>
                <div class="dropup">
                    <button class="fume-btn" data-bs-toggle="dropdown" title="Manage"><i class="bi bi-gear-fill"></i></button>
                    <ul class="dropdown-menu dropdown-menu-dark" id="game-cog-menu">
                        <li><button class="dropdown-item" id="btn-browse"><i class="bi bi-folder2-open"></i> Browse local files</button></li>
                        <li><button class="dropdown-item" id="btn-verify"${noVerify}><i class="bi bi-shield-check"></i> Verify files</button></li>
                    </ul>
                </div>${missing}</div>`;
            document.getElementById('btn-browse').addEventListener('click', browseFiles);
            // Everything the library menu offers, read when the cog opens so favorite and hidden are current.
            const cog = document.getElementById('game-cog-menu');
            cog?.parentElement?.addEventListener('show.bs.dropdown', () => {
                if (!window.fumeLibrary?.menuItems) return;
                const skip = new Set(['launch', 'browse', 'verify']);
                cog.querySelectorAll('[data-extra]').forEach(n => n.remove());
                for (const i of window.fumeLibrary.menuItems(appid)) {
                    if (!i.divider && skip.has(i.act)) continue;
                    const li = document.createElement('li');
                    li.dataset.extra = '1';
                    if (i.divider) li.innerHTML = '<hr class="dropdown-divider">';
                    else {
                        li.innerHTML = `<button class="dropdown-item${i.disabled ? ' disabled' : ''}"${i.danger ? ' style="color:var(--red)"' : ''}><i class="bi bi-${i.icon}"></i> ${window.fumeEscape(i.label)}</button>`;
                        li.firstChild.addEventListener('click', () => { if (!i.disabled) window.fumeLibrary.run(i.act, appid); });
                    }
                    cog.appendChild(li);
                }
            });
            if (localGame.from_build) {
                for (const id of repair ? ['btn-verify', 'btn-verify-missing'] : ['btn-verify']) {
                    const verifyBtn = document.getElementById(id);
                    verifyBtn.addEventListener('click', () => startDownload(verifyBtn, { verify: true }));
                }
            }
            if (due) {
                const updateBtn = document.getElementById('btn-update');
                updateBtn.addEventListener('click', () => startDownload(updateBtn));
            }
            launchEl.innerHTML = '';
            // If multiple commands, show list
            if (cmdsList.length > 1) {
                launchEl.innerHTML = cmdsList.map((c, i) => `
                    <button class="fume-btn" data-cmd-idx="${i}" style="font-size:12px"${disabled}>
                        <i class="bi bi-${c.primary ? 'play-circle-fill' : 'terminal'}"></i>
                        ${window.fumeEscape(c.label || (c.primary ? 'Play' : 'Secondary'))}
                    </button>`).join('');
                launchEl.querySelectorAll('[data-cmd-idx]').forEach(btn => {
                    btn.addEventListener('click', () => launchCommand(parseInt(btn.dataset.cmdIdx, 10)));
                });
            }
            document.getElementById('btn-play').addEventListener('click', () => {
                if (gameRunning) {
                    closeGame();
                } else if (cmdsList.length > 1) {
                    showCommandPicker();
                } else {
                    launchCommand(); // no index: the player's preset applies
                }
            });
        } else {
            // Not installed
            const srv = serverData || {};
            const hasFile = !!srv.rar_filename || srv.file_size > 0;
            const shelf = inLibrary
                ? '<button class="fume-btn fume-icon-btn" id="btn-add-library" disabled title="In library" aria-label="In library"><i class="bi bi-bookmark-check"></i></button>'
                : '<button class="fume-btn fume-icon-btn" id="btn-add-library" title="Add to library" aria-label="Add to library"><i class="bi bi-bookmark-plus"></i></button>';
            actEl.innerHTML = hasFile
                ? `<div style="display:flex;gap:8px;align-items:center">
                       <button class="fume-btn primary fume-play" id="btn-download">
                           <i class="bi bi-download"></i> Download
                       </button>${shelf}</div>`
                : `<span style="color:var(--text-muted);font-size:12px">Not available for download</span>`;
            launchEl.innerHTML = '';
            const dlBtn = document.getElementById('btn-download');
            if (dlBtn) {
                dlBtn.addEventListener('click', () => chooseLocation(dlBtn));
            }
            if (hasFile && !inLibrary) {
                const addBtn = document.getElementById('btn-add-library');
                addBtn.addEventListener('click', async () => {
                    addBtn.disabled = true;
                    if (!await window.fumeAddToLibrary(appid)) { addBtn.disabled = false; return; }
                    inLibrary = true;
                    window.fumeLibrary?.reload();
                    renderActions();
                });
            }
        }
        if (pending) disableDownloads();
        fitCover();
    }

    function disableDownloads() {
        for (const id of ['btn-download', 'btn-update', 'btn-verify', 'btn-verify-missing', 'btn-add-library']) {
            const btn = document.getElementById(id);
            if (!btn) continue;
            btn.disabled = true;
            if (id === 'btn-download' || id === 'btn-update') btn.innerHTML = `<i class="bi bi-hourglass-split"></i> ${PENDING[pending]}`;
        }
    }

    // The cover is sized so that it and the panels under it end level with the media box.
    function fitCover() {
        const media = document.getElementById('game-media');
        const info = document.getElementById('game-quick-info');
        const side = info?.parentElement;
        if (!side?.children || !media.offsetHeight) return;
        // Twice: a narrower column can wrap the text under the cover onto more lines.
        for (let pass = 0; pass < 2; pass++) {
            const below = [...side.children].slice(1).filter(c => c.offsetHeight)
                .reduce((sum, c) => sum + c.offsetHeight + 12, 0);
            side.style.setProperty('--cover-w', Math.max(160, Math.floor((media.offsetHeight - below) * 2 / 3)) + 'px');
        }
    }

    function dockTrailer() {
        document.getElementById('game-trailer-player').classList?.remove('floating');
        document.getElementById('game-trailer-frame').style.height = '';
    }

    // Scrolled away while playing, the trailer follows as a mini player until closed or scrolled back.
    function bindTrailer() {
        const frame = document.getElementById('game-trailer-frame');
        const player = document.getElementById('game-trailer-player');
        const video = document.getElementById('game-trailer-video');
        const big = document.getElementById('game-trailer-play');
        big.addEventListener('click', () => video.play());
        video.addEventListener('play', () => { big.hidden = true; });
        video.addEventListener('pause', () => { big.hidden = false; });
        document.getElementById('game-trailer-close').addEventListener('click', () => { video.pause(); dockTrailer(); });
        window.addEventListener?.('pagehide', () => video.pause());
        document.addEventListener?.('visibilitychange', () => { if (document.hidden) video.pause(); });
        if (!window.IntersectionObserver) return;
        new window.IntersectionObserver(([entry]) => {
            if (entry.isIntersecting) return dockTrailer();
            if (video.paused || document.fullscreenElement) return;
            frame.style.height = frame.offsetHeight + 'px';
            player.classList.add('floating');
        }).observe(frame);
    }

    // The carousel: the trailer first, then the screenshots; the picked one fills the stage above.
    let media = null;
    let current = 0;
    let picked = null;
    let openShot = () => {};

    function renderMedia(g, lg, poster) {
        const shots = lg.screenshots || [1, 2, 3, 4, 5, 6].map(i => g['screenshot' + i + '_url']).filter(Boolean);
        const videos = ['', 2, 3, 4, 5].map(i => g['trailer' + i + '_url']).filter(Boolean);
        if (videos.length && poster) document.getElementById('game-trailer-video').poster = poster;
        const items = [...videos.map(src => ({ video: true, src })), ...shots.map(src => ({ src }))];
        if (JSON.stringify(items) === JSON.stringify(media)) return;
        media = items;

        const thumb = poster || shots[0];
        const img = (src, alt) => `<img src="${window.fumeEscape(src)}" alt="${alt}">`;
        const box = document.getElementById('game-screenshots');
        box.innerHTML = items.map((m, i) => m.video
            ? `<button type="button" class="fume-shot fume-shot-video" data-i="${i}" title="Trailer">${thumb ? img(thumb, '') : ''}<i class="bi bi-play-fill"></i></button>`
            : `<button type="button" class="fume-shot" data-i="${i}">${img(m.src, 'Screenshot')}</button>`).join('');
        box.hidden = items.length === 0;
        box.onclick = e => {
            const button = e.target.closest('.fume-shot');
            if (button) pick(Number(button.dataset.i));
        };
        document.getElementById('game-strip-prev').onclick = () => pick(current - 1);
        document.getElementById('game-strip-next').onclick = () => pick(current + 1);
        document.getElementById('game-media').hidden = items.length === 0;
        document.getElementById('game-strip').hidden = items.length < 2;
        placeDescription(items.length === 0);
        openShot = bindViewer(shots);
        show(Math.max(0, items.findIndex(m => m.src === picked)));
    }

    // With nothing to show in the media column, the description fills it, left of the cover.
    function placeDescription(beside) {
        const description = document.getElementById('game-description');
        const main = document.getElementById('game-media').parentElement;
        description.classList?.toggle('beside', beside);
        if (beside) main?.appendChild(description);
        else main?.parentElement.after(description);
    }

    function pick(i) {
        show(i);
        picked = media[current].src;
        if (media[current].video) document.getElementById('game-trailer-video').play?.()?.catch(() => {});
    }

    function show(i) {
        const video = document.getElementById('game-trailer-video');
        const still = document.getElementById('game-stage-shot');
        current = media.length ? (i + media.length) % media.length : 0;
        const item = media[current];
        document.getElementById('game-trailer').hidden = !item?.video;
        // Streamed from the server; setting the same source again would restart it.
        if (item?.video && video.src !== item.src) video.src = item.src;
        still.hidden = !item || !!item.video;
        if (!item?.video) {
            video.pause?.();
            dockTrailer();
        }
        if (item && !item.video) {
            document.getElementById('game-stage-img').src = item.src;
            still.onclick = () => openShot(media.filter(m => !m.video).indexOf(item));
        }
        const box = document.getElementById('game-screenshots');
        box.querySelectorAll?.('.fume-shot').forEach((button, j) => {
            button.classList.toggle('selected', j === current);
            if (j === current) box.scrollLeft = button.offsetLeft - (box.clientWidth - button.offsetWidth) / 2;
        });
    }

    function bindViewer(shots) {
        const view = document.getElementById('game-shot-view');
        const full = document.getElementById('game-shot-full');
        const prev = document.getElementById('game-shot-prev');
        const next = document.getElementById('game-shot-next');
        let index = 0, zoom = 1, x = 0, y = 0, drag = null, dragged = false;
        const paint = () => { full.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`; };
        const setZoom = z => {
            zoom = Math.min(5, Math.max(1, z));
            if (zoom === 1) x = y = 0;
            paint();
        };
        const show = i => {
            index = (i + shots.length) % shots.length;
            full.src = shots[index];
            setZoom(1);
        };
        const close = () => { view.style.display = 'none'; };
        prev.onclick = e => { e.stopPropagation(); show(index - 1); };
        next.onclick = e => { e.stopPropagation(); show(index + 1); };
        view.onclick = e => {
            if (dragged) dragged = false;
            else if (e.target !== full) close();
        };
        view.onwheel = e => { e.preventDefault(); setZoom(zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2)); };
        full.onpointerdown = e => {
            e.preventDefault();
            drag = { x: e.clientX - x, y: e.clientY - y };
            full.setPointerCapture(e.pointerId);
        };
        full.onpointermove = e => {
            if (!drag || zoom === 1) return;
            x = e.clientX - drag.x;
            y = e.clientY - drag.y;
            dragged = true;
            paint();
        };
        full.onpointerup = () => { drag = null; };
        window.onkeydown = e => {
            if (view.style.display !== 'flex') return;
            if (e.key === 'ArrowLeft') show(index - 1);
            else if (e.key === 'ArrowRight') show(index + 1);
            else if (e.key === '+') setZoom(zoom * 1.2);
            else if (e.key === '-') setZoom(zoom / 1.2);
            else if (e.key === 'Escape') close();
            else return;
            e.preventDefault();
        };
        return i => {
            prev.hidden = next.hidden = shots.length < 2;
            show(i);
            view.style.display = 'flex';
        };
    }

    async function loadFriends() {
        try {
            const j = await (await fetch('/api/friends_list.php')).json();
            const friends = j.friends || [];
            players = [
                ...friends.filter(f => f.online),
                ...(j.lan || []).filter(p => !friends.some(f => f.steam_id === p.steam_id)),
            ];
        } catch {
            players = [];
        }
        renderFriends();
    }

    function renderFriends() {
        const box = document.getElementById('game-friends');
        const name = localGame?.name || serverData?.name;
        const playing = players.filter(p => (p.current_appid && String(p.current_appid) === String(appid)) || (name && p.current_game === name));
        box.hidden = playing.length === 0;
        box.innerHTML = '<div class="fume-card-title">Friends playing</div>'
            + playing.map(p => `<div class="fume-playing">
                <span class="fume-status-dot" data-status="${window.fumeEscape(p.status || 'online')}"></span>
                <span>${window.fumeEscape(p.display_name || p.persona_name || 'Unknown')}</span>
            </div>`).join('');
        fitCover();
    }

    async function browseFiles() {
        try {
            const r = await fetch('/api/game_folder.php', {
                method: 'POST',
                headers: {'Content-Type':'application/json'},
                body: JSON.stringify({ appid })
            });
            const j = await r.json();
            if (!j.success) window.fumeToast(j.error || 'Could not open the folder', 'error');
        } catch {
            window.fumeToast('Network error', 'error');
        }
    }

    // ── Command picker popup ──────────────────────────────────────────────────
    function showCommandPicker() {
        const popup = document.getElementById('cmd-popup');
        const body  = document.getElementById('cmd-popup-body');

        body.innerHTML = `
            <p style="color:var(--text-secondary);font-size:13px;margin-bottom:12px">
                Select which programs to launch. FUME keeps running while you play.
            </p>
            ${cmdsList.map((c, i) => `
                <label class="fume-cmd-option" style="display:flex;align-items:center;gap:10px;padding:8px;cursor:pointer;border-radius:3px;transition:background .15s">
                    <input type="checkbox" data-cmd-idx="${i}" ${c.primary ? 'checked' : ''} style="width:16px;height:16px">
                    <div>
                        <div style="font-weight:${c.primary?'600':'400'};color:${c.primary?'var(--accent)':'var(--text-primary)'}">
                            <i class="bi bi-${c.primary?'play-circle-fill':'terminal'}"></i>
                            ${window.fumeEscape(c.label || (c.primary ? 'Play' : 'Secondary'))}
                            ${c.primary ? '<span style="font-size:10px;background:var(--accent);color:#000;border-radius:2px;padding:1px 5px;margin-left:4px">PRIMARY</span>' : ''}
                        </div>
                        <div style="font-size:11px;color:var(--text-muted);margin-top:2px">
                            ${window.fumeEscape(c.exe_name || '')}
                            ${c.command_line ? '<code style="font-size:10px"> ' + window.fumeEscape(c.command_line) + '</code>' : ''}
                        </div>
                    </div>
                </label>
            `).join('')}
        `;

        popup.style.display = 'flex';
        popup.onclick = e => { if (e.target === popup) popup.style.display = 'none'; };

        document.getElementById('cmd-launch-btn').onclick = async () => {
            const checked = [...body.querySelectorAll('[data-cmd-idx]:checked')];
            if (!checked.length) { window.fumeToast('Select at least one', 'error'); return; }
            popup.style.display = 'none';
            for (const cb of checked) {
                await launchCommand(parseInt(cb.dataset.cmdIdx, 10));
            }
        };
    }

    // ── Launch ────────────────────────────────────────────────────────────────
    let gameRunning = false;

    async function closeGame() {
        if (!confirm('Force close the game? Unsaved progress is lost.')) return;
        try {
            const r = await fetch('/api/game_stop.php', {
                method: 'POST',
                headers: {'Content-Type':'application/json'},
                body: JSON.stringify({ appid })
            });
            const j = await r.json();
            if (!j.success) window.fumeToast(j.error || 'Could not close the game', 'error');
        } catch {
            window.fumeToast('Network error', 'error');
        }
    }

    window.setInterval?.(async () => {
        const btn = document.getElementById('btn-play');
        if (!btn) return;
        try {
            const j = await (await fetch('/api/game_running.php?appid=' + encodeURIComponent(appid))).json();
            gameRunning = !!j.running;
        } catch {
            return;
        }
        if (btn.classList.contains('running') === gameRunning) return;
        btn.classList.toggle('running', gameRunning);
        btn.classList.toggle('green', !gameRunning);
        btn.innerHTML = gameRunning ? '<i class="bi bi-x-lg"></i> Close' : '<i class="bi bi-play-fill"></i> Play';
    }, 2000);

    async function launchCommand(cmdIndex) {
        const cmd = cmdsList[cmdIndex] || null;
        try {
            const r = await fetch('/api/launch.php', {
                method: 'POST',
                headers: {'Content-Type':'application/json'},
                body: JSON.stringify({ appid, command_index: cmdIndex })
            });
            const j = await r.json();
            if (!j.success) {
                window.fumeToast(j.error || 'Launch failed', 'error');
                return;
            }
            window.fumeToast((cmd?.label || 'Game') + ' launched!', 'success');
            // FUME stays open — GBE overlay/invitations need it running
        } catch {
            window.fumeToast('Network error', 'error');
        }
    }

    // ── Download ─────────────────────────────────────────────────────────────
    // A new install asks where; updates and repairs stay in the folder the game is in.
    async function chooseLocation(btn) {
        let j;
        btn.disabled = true;
        try {
            j = await (await fetch('/api/locations.php?appid=' + encodeURIComponent(appid))).json();
        } catch {
            j = { error: 'Network error' };
        }
        btn.disabled = false;
        if (!j.success) return window.fumeToast(j.error || 'Failed', 'error');

        const list = j.locations;
        let picked = list.findIndex(l => l.ok && l.previous);
        if (picked < 0) picked = list.findIndex(l => l.ok && l.default);
        if (picked < 0) picked = list.findIndex(l => l.ok);
        const body = document.getElementById('install-popup-body');
        body.innerHTML = list.map((l, i) => `
            <label style="display:flex;gap:10px;padding:8px;${l.ok ? 'cursor:pointer' : 'opacity:.6'}">
                <input type="radio" name="install-location" value="${i}"${l.ok ? '' : ' disabled'}${i === picked ? ' checked' : ''}>
                <span style="word-break:break-all">${window.fumeEscape(l.path)}${l.default ? ' (default)' : ''}
                    <span style="display:block;font-size:11px;color:var(--${l.ok ? 'text-muted' : 'red'})">Needs ${formatBytes(l.need)}, ${l.free === null ? 'drive not available' : formatBytes(l.free) + ' free'}</span>
                </span>
            </label>`).join('');

        const popup = document.getElementById('install-popup');
        popup.style.display = 'flex';
        popup.onclick = e => { if (e.target === popup) popup.style.display = 'none'; };
        const go = document.getElementById('install-popup-go');
        go.disabled = picked < 0;
        go.onclick = () => {
            const checked = body.querySelector('input[name="install-location"]:checked');
            popup.style.display = 'none';
            return startDownload(btn, { location: list[checked ? Number(checked.value) : picked].path, shortcut: document.getElementById('install-popup-shortcut').checked });
        };
    }

    function formatBytes(b) {
        const u = ['B', 'KB', 'MB', 'GB', 'TB'];
        let i = 0;
        while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
        return b.toFixed(1) + ' ' + u[i];
    }

    async function startDownload(btn, options = {}) {
        const label = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<i class="bi bi-hourglass-split"></i> Queuing...';
        try {
            const r = await fetch('/api/download.php', {
                method: 'POST',
                headers: {'Content-Type':'application/json'},
                body: JSON.stringify({ appid, ...options })
            });
            const j = await r.json();
            if (j.success || j.error === 'Already queued or downloading') {
                window.fumeToast(j.success ? (options.verify ? 'Verification queued' : 'Download queued') : j.error, j.success ? 'success' : 'info');
                btn.disabled = false;
                btn.innerHTML = label;
                pending = undefined;
                await watchDownload();
            } else {
                window.fumeToast(j.error || 'Failed', 'error');
                btn.disabled = false;
                btn.innerHTML = label;
            }
        } catch {
            window.fumeToast('Network error', 'error');
            btn.disabled = false;
            btn.innerHTML = label;
        }
    }

    // ── Helpers ───────────────────────────────────────────────────────────────
    function chip(icon, text, extra = '') {
        return `<span style="display:inline-flex;align-items:center;gap:4px;${extra}">
            <i class="bi ${icon}" style="font-size:11px"></i>
            ${window.fumeEscape(text)}
        </span>`;
    }

    function stat(label, value) {
        return `<div><div class="fume-stat-label">${window.fumeEscape(label)}</div><div>${window.fumeEscape(value)}</div></div>`;
    }

    function qrow(k, v) {
        return `<tr style="border-bottom:1px solid var(--border)">
            <td style="padding:3px 6px 3px 0;color:var(--text-muted);white-space:nowrap">${window.fumeEscape(k)}</td>
            <td style="padding:3px 0;word-break:break-all">${window.fumeEscape(v)}</td>
        </tr>`;
    }

    // ── fumeNavigate helper (go to any page) ──────────────────────────────────
    window.fumeNavigate = window.fumeNavigate || function(page) {
        window.location.href = '/?page=' + encodeURIComponent(page);
    };

    bindTrailer();
    if (window.ResizeObserver) new window.ResizeObserver(fitCover).observe(document.getElementById('game-media'));
    init();
})();
