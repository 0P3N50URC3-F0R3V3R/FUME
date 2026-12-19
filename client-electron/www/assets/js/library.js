/* FUME - library page */
(function () {
    'use strict';

    const grid       = document.getElementById('library-grid');
    const empty      = document.getElementById('library-empty');
    const recent     = document.getElementById('library-recent');
    const recentGrid = document.getElementById('library-recent-grid');
    const refresh    = document.getElementById('btn-refresh-library');

    function renderLibrary(list, { filtering, error }) {
        const played = filtering ? [] : list.filter(g => g.last_played)
            .sort((a, b) => b.last_played - a.last_played).slice(0, 6);
        recent.hidden = played.length === 0;
        recentGrid.innerHTML = played.map(renderCard).join('');
        // Missing art is served as the default cover, so the path says whether there is any.
        if (!filtering) window.fumeBackdrop(played[0]?.background_path ? played[0].background_url : '');

        empty.style.display = !error && list.length === 0 ? 'block' : 'none';
        grid.innerHTML = error
            ? '<div class="fume-empty-state"><i class="bi bi-exclamation-triangle"></i><p>Failed to load.</p></div>'
            : list.map(renderCard).join('');
        attachHandlers(recentGrid);
        attachHandlers(grid);
    }

    function renderCard(g) {
        const cover = g.cover_url || g.cover_path || '/assets/img/default_cover.png';
        const playtime = g.playtime_formatted || '';
        const hiddenBadge = parseInt(g.hidden, 10) === 1 ? '<span class="fume-status-badge">hidden</span>' : '';
        const block = window.fumeLaunchBlock(g);
        const playOff = block ? ` disabled title="${window.fumeEscape(block)}"` : '';
        const stateBadge = !g.install_path ? '<span class="fume-status-badge">not installed</span>'
            : g.exe_missing ? '<span class="fume-status-badge error">missing files</span>' : '';
        return `
            <div class="fume-game-card" data-appid="${window.fumeEscape(g.appid)}">
                <div class="fume-tilt">
                    <div class="fume-tilt-frame">
                        <img class="fume-tilt-img" src="${window.fumeEscape(cover)}"${g.depth_url ? ` data-depth="${window.fumeEscape(g.depth_url)}"` : ''} data-fallback="/assets/img/default_cover.png" alt="">
                    </div>
                    <div class="fume-game-overlay">
                        <button class="fume-btn green" data-action="launch"${playOff}><i class="bi bi-play-fill"></i> Play</button>
                    </div>
                </div>
                <span class="fume-game-actions" data-action="menu" title="More options">&#8942;</span>
                <div class="fume-game-info">
                    ${window.fumeGameIcon(g)}
                    <span class="fume-game-name" title="${window.fumeEscape(g.name)}">${parseInt(g.favorite, 10) === 1 ? '<i class="bi bi-star-fill fume-fav"></i> ' : ''}${window.fumeEscape(g.name)}</span>
                    <span class="fume-game-meta">${window.fumeEscape(playtime)} ${hiddenBadge}${stateBadge}</span>
                </div>
            </div>
        `;
    }

    function attachHandlers(container) {
        container.querySelectorAll('.fume-game-card').forEach(card => {
            const appid = card.getAttribute('data-appid');
            card.querySelector('[data-action="launch"]').addEventListener('click', e => {
                e.stopPropagation();
                window.fumeLaunch(appid);
            });
            card.querySelector('[data-action="menu"]').addEventListener('click', e => {
                e.stopPropagation();
                window.fumeLibrary.contextMenu(e.clientX, e.clientY, appid);
            });
            window.fumeGameEvents(card, appid);
        });
    }

    if (grid) window.fumeLibrary.onChange(renderLibrary);
    // Takes over what the server says now about the installed games; no game files are downloaded.
    async function refreshFromServer() {
        refresh.disabled = true;
        try {
            const j = await (await fetch('/api/refresh_library.php', { method: 'POST' })).json();
            if (j.success) {
                const parts = ['Refreshed ' + j.refreshed + ' game(s)'];
                if (j.missing) parts.push(j.missing + ' no longer on the server');
                if (j.failed) parts.push(j.failed + ' could not be refreshed');
                window.fumeToast(parts.join(', '), 'success');
            } else {
                window.fumeToast(j.error || 'Refresh failed', 'error');
            }
        } catch {
            window.fumeToast('Network error', 'error');
        }
        refresh.disabled = false;
        window.fumeLibrary.reload();
    }
    if (refresh) refresh.addEventListener('click', refreshFromServer);

    // ── News banner ───────────────────────────────────────────────────────────
    const newsBanner  = document.getElementById('news-banner');
    const newsContent = document.getElementById('news-banner-content');
    const newsClose   = document.getElementById('btn-news-close');
    const newsToggle  = document.getElementById('btn-news-toggle');

    // The server sends created_at (unix seconds).
    const newsTs = n => Number(n.created_at) || 0;

    function latestNewsTs(items) {
        return (items || []).reduce((m, n) => Math.max(m, newsTs(n)), 0);
    }

    function renderNewsBanner(items) {
        if (!items || items.length === 0) return;
        newsContent.innerHTML = items.map(n => {
            const ts = newsTs(n);
            const d  = ts ? new Date(ts * 1000).toLocaleDateString() : '';
            return `<div data-no-i18n style="border-bottom:1px solid var(--border);padding:8px 0;margin-bottom:8px">
                <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
                    <strong>${window.fumeEscape(n.title || 'News')}</strong>
                    ${d ? `<small style="color:var(--text-muted)">${d}</small>` : ''}
                </div>
                <div style="color:var(--text-secondary);font-size:12px;white-space:pre-wrap">${window.fumeSanitizeHtml(n.content || n.body || '')}</div>
            </div>`;
        }).join('');

        const seenTs = parseInt(localStorage.getItem('fume_news_seen_ts') || '0', 10);
        const latest = latestNewsTs(items);
        if (latest > seenTs) {
            newsBanner.style.display = '';
            newsToggle.style.display = 'none';
        } else {
            newsBanner.style.display = 'none';
            newsToggle.style.display = '';
        }
    }

    if (newsClose) newsClose.addEventListener('click', () => {
        newsBanner.style.display = 'none';
        newsToggle.style.display = '';
        const latest = latestNewsTs(window.fumeNewsCache || []);
        if (latest) localStorage.setItem('fume_news_seen_ts', String(latest));
    });

    if (newsToggle) newsToggle.addEventListener('click', () => {
        newsBanner.style.display = '';
        newsToggle.style.display = 'none';
    });

    // Initialise with current WS cache (may already be populated)
    renderNewsBanner(window.fumeNewsCache || []);

    // Update when fresh news arrives
    if (window.fumeWS) window.fumeWS.on('news_updated', renderNewsBanner);
})();
