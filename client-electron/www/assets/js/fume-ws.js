/* FUME push client: relays main-process pushes (store, news, status) through the preload bridge
 * (window.fume) and sends settings and window messages back.
 */
(function () {
    'use strict';

    const bridge = window.fume;
    const bridged = new Set();
    const listeners = {};

    // Public API — other scripts listen here
    window.fumeWS = {
        on: (type, cb) => {
            listeners[type] = (listeners[type] || []).concat(cb);
            if (!bridged.has(type)) {
                bridged.add(type);
                bridge.on(type, data => dispatch(type, data));
            }
        },
        send: (msg) => { const { type, ...payload } = msg || {}; return bridge.send(type, payload); },
    };

    function dispatch(type, data) {
        (listeners[type] || []).forEach(fn => { try { fn(data); } catch {} });
    }

    // ── Update server status dot from WS ────────────────────────────────────
    window.fumeWS.on('status', ({ online }) => {
        const dot   = document.getElementById('server-dot');
        const label = document.getElementById('server-label');
        if (!dot) return;
        dot.className   = 'fume-dot ' + (online ? 'online' : 'offline');
        label.textContent = online ? 'online' : 'offline';
    });

    // ── After settings save: tell Node.js the new server URL ────────────────
    window.fumeNotifyServerUrlChanged = function (url) {
        window.fumeWS.send({ type: 'set_server_url', url });
    };

    // ── After settings save: tell Node.js the new overlay hotkey ────────────
    window.fumeNotifyOverlayHotkeyChanged = function (hotkey) {
        window.fumeWS.send({ type: 'set_overlay_hotkey', hotkey: hotkey || '' });
    };

    // ── Expose store/news cache for pages that need it ──────────────────────
    window.fumeStoreCache  = [];
    window.fumeNewsCache   = [];
    window.fumeRemoteUrl   = '';   // populated by 'remote_url' message

    // Prefix relative image URLs from Node.js server with the remote origin
    function prefixImageUrls(games) {
        const base = window.fumeRemoteUrl;
        if (!base) return games;
        return (games || []).map(g => {
            const out = { ...g };
            const art = ['cover','icon','background','logo','banner','depth','screenshot1','screenshot2','screenshot3','screenshot4','screenshot5','screenshot6','trailer','trailer2','trailer3','trailer4','trailer5'];
            for (const k of art.map(a => a + '_url')) {
                if (out[k] && out[k].startsWith('/')) out[k] = base + out[k];
            }
            // Also fix nested images object
            if (out.images) {
                const imgs = { ...out.images };
                for (const k of Object.keys(imgs)) {
                    if (imgs[k] && imgs[k].startsWith('/')) imgs[k] = base + imgs[k];
                    const uk = k + '_url';
                    if (imgs[uk] && imgs[uk].startsWith('/')) imgs[uk] = base + imgs[uk];
                }
                out.images = imgs;
            }
            return out;
        });
    }

    window.fumeWS.on('remote_url', url => {
        window.fumeRemoteUrl = url || '';
    });

    // The pictures of the Black Market are fetched while the app is idle, so the page itself opens with them in the cache.
    const warmed = new Set();
    const queue = [];
    let loading = 0;
    // Two at a time: a browser opens six connections to a server, the page needs the rest.
    function pump() {
        while (loading < 2 && queue.length) {
            loading++;
            const img = new Image();
            img.onload = img.onerror = () => { loading--; pump(); };
            img.decoding = 'async';
            img.src = queue.shift();
        }
    }
    function warmImages(games) {
        for (const g of games || []) {
            for (const u of [g.cover_url, g.background_url, g.logo_url]) if (u && !warmed.has(u)) { warmed.add(u); queue.push(u); }
        }
        const idle = window.requestIdleCallback || (fn => setTimeout(fn, 200));
        idle(pump);
    }

    window.fumeWS.on('store', data => {
        window.fumeStoreCache = prefixImageUrls(data);
        dispatch('store_updated', window.fumeStoreCache);
        warmImages(window.fumeStoreCache);
    });

    window.fumeWS.on('news', data => {
        window.fumeNewsCache = data || [];
        dispatch('news_updated', data);
    });

    window.fumeWS.on('server_identity', data => {
        if (!data?.mismatch) return;
        // Deferred: a snapshot can arrive before app.js has defined fumeToast.
        setTimeout(() => window.fumeToast?.('Warning: a different server is answering at ' + data.url +
            '. FUME stays offline. Check Settings.', 'warning'), 500);
    });

    window.fumeWS.on('server_broadcast', data => {
        if (window.fumeToast && data?.message) {
            window.fumeToast('📢 Admin: ' + data.message, 'info');
        }
    });
})();
