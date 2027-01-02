'use strict';

const express  = require('express');
const { WebSocketServer } = require('ws');
const Database = require('better-sqlite3');
const multer   = require('multer');
const http     = require('http');
const fs       = require('fs');
const path     = require('path');
const os       = require('os');
const crypto   = require('crypto');
const { pipeline } = require('stream');
const { createProfiles } = require('./profiles');
const { loadConfig, validSettings, saveSettings } = require('./config');
const { mountUploadRules } = require('./uploadrules');
const { mountIgnoreLists } = require('./ignorelists');
const { createCommands } = require('./commands');
const { createVerifyJob } = require('./verifyjob');
const { createDepthJob } = require('./depthjob');
const { isTrusted, isLanAddress, isProxy, clientIp, peerOf } = require('./netguard');
const { createServerUpdater } = require('./updates');
const { createUsers } = require('./users');
const { createUserSaves } = require('./usersaves');
const { runMigrations } = require('./migrations');
const { buildManifest, parseJsonArray, normalizeJsonField } = require('./manifest');
const { mountBuilds, readBuild, openChunk, removeDepotFiles, sweepTrash, metaFile } = require('./builds');
const { createDepotMeta } = require('./depotmeta');
const { createStorage, depotPathIn, StorageUnavailable, MAIN_ID } = require('./storage');
const log = require('./log');
const { dirError, listFiles, mountDepotFiles } = require('./depotfiles');
const { startDiscovery } = require('./discovery');
const { saveTrailer } = require('./trailer');
const { createRateLimiter, createLoginGuard, tooMany, perIp } = require('./ratelimit');

const CHAT_LOG_ROWS = 10000;
// A game has up to five videos.
const VIDEO_TYPES = ['trailer', 'trailer2', 'trailer3', 'trailer4', 'trailer5'];
const IMAGE_TYPES = ['icon', 'cover', 'background', 'logo', 'banner', 'depth',
                     'screenshot1', 'screenshot2', 'screenshot3', 'screenshot4', 'screenshot5', 'screenshot6', ...VIDEO_TYPES];
const IMAGE_EXT   = /^\.(png|jpe?g|gif|webp|bmp|ico)$/;
const INERT_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' };
const imageExt =(name) => path.extname(path.basename(name)).toLowerCase();

function sameHost(origin, host) {
    try { return new URL(origin).host === host; } catch { return false; }
}
function safeAppid(s) { return typeof s === 'string' && /^[A-Za-z0-9_-]+$/.test(s); }
// New games: a Steam App ID, or PREFIX_number for everything that has none (noid, GOG, UBI, Epic, Origin, Blizz, ...).
// FUME_ANY_APPID=1 lifts the rule for servers that must keep creating old-style ids.
function catalogAppid(s) {
    if (process.env.FUME_ANY_APPID === '1') return safeAppid(s);
    return typeof s === 'string' && /^(\d{1,12}|[A-Za-z]{2,12}_\d{1,12})$/.test(s);
}
function safeImageType(s) { return IMAGE_TYPES.includes(s); }
function safeImageName(s) { return typeof s === 'string' && !/[\\/:\0]/.test(s) && (IMAGE_EXT.test(imageExt(s)) || /^trailer[2-5]?\.mp4$/.test(s)); }

function initSchema(db) {
    db.exec(`
CREATE TABLE IF NOT EXISTS depots (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    appid                TEXT UNIQUE NOT NULL,
    name                 TEXT NOT NULL,
    version              TEXT DEFAULT '',
    description          TEXT DEFAULT '',
    file_size            INTEGER DEFAULT 0,
    rar_filename         TEXT DEFAULT '',
    upload_date          INTEGER DEFAULT 0,
    is_active            INTEGER DEFAULT 1,
    dev                  TEXT DEFAULT '',
    genre                TEXT DEFAULT '',
    release_year         INTEGER,
    launch_commands_json TEXT DEFAULT '[]',
    gbe_settings_path    TEXT DEFAULT '',
    gbe_listen_port      INTEGER DEFAULT 47584,
    gbe_offline          INTEGER DEFAULT 0,
    multiplayer          INTEGER DEFAULT 0,
    multiplayer_type     TEXT DEFAULT '',
    creators             TEXT DEFAULT '',
    collection           TEXT DEFAULT '',
    engine               TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS depot_images (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    appid    TEXT NOT NULL,
    type     TEXT NOT NULL,
    filename TEXT NOT NULL,
    UNIQUE(appid, type)
);
CREATE TABLE IF NOT EXISTS news (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    title        TEXT NOT NULL,
    body         TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    is_published INTEGER DEFAULT 1
);
CREATE TABLE IF NOT EXISTS server_meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS depot_locations (id TEXT PRIMARY KEY, path TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    email         TEXT DEFAULT '',
    steam_id      TEXT UNIQUE,
    is_banned     INTEGER DEFAULT 0,
    register_date INTEGER NOT NULL,
    last_login    INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS user_profiles (
    user_id INTEGER PRIMARY KEY, persona TEXT DEFAULT '', bio TEXT DEFAULT '', steam_id TEXT DEFAULT '', epic_id TEXT DEFAULT '',
    epic_uid TEXT DEFAULT '', games_json TEXT DEFAULT '[]', total INTEGER DEFAULT 0, updated INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS user_saves (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL,
    appid      TEXT NOT NULL,
    file       TEXT NOT NULL,
    size       INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_attachments (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    filename      TEXT NOT NULL,
    original_name TEXT,
    mime_type     TEXT DEFAULT '',
    size          INTEGER DEFAULT 0,
    uploader      TEXT DEFAULT '',
    timestamp     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_messages (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id     INTEGER DEFAULT 0,
    from_steam_id TEXT DEFAULT '',
    from_name     TEXT DEFAULT '',
    to_steam_id   TEXT DEFAULT '',
    message       TEXT NOT NULL,
    attachment_url TEXT DEFAULT '',
    attachment_name TEXT DEFAULT '',
    timestamp     INTEGER NOT NULL
);
`);
}

function fmtBytes(b) {
    if (!b) return '0 B';
    const u = ['B','KB','MB','GB','TB'];
    let i = 0; b = Number(b);
    while (b >= 1024 && i < u.length-1) { b /= 1024; i++; }
    return b.toFixed(2) + ' ' + u[i];
}

// Returns {start,end} | 'unsatisfiable' | null (no/ignorable range)
function parseRange(header, total) {
    const m = /^bytes=(\d*)-(\d*)$/.exec((header || '').trim());
    if (!m || (m[1] === '' && m[2] === '')) return null;
    let start, end;
    if (m[1] === '') {
        const n = parseInt(m[2], 10);
        if (n === 0 || total === 0) return 'unsatisfiable';
        start = Math.max(0, total - n);
        end = total - 1;
    } else {
        start = parseInt(m[1], 10);
        end = m[2] === '' ? total - 1 : Math.min(parseInt(m[2], 10), total - 1);
        if (start >= total || start > end) return 'unsatisfiable';
    }
    return { start, end };
}

async function createApp({ dataDir, port = 0, discoveryPort, trailer, updater } = {}) {
    if (!dataDir) throw new Error('dataDir required');
    dataDir = path.resolve(dataDir);
    const config = loadConfig(dataDir);
    updater ??= createServerUpdater({ dataDir, exit: () => process.exit(0) });

    const DEPOTS_DIR      = path.join(dataDir, 'depots');
    const ATTACHMENTS_DIR = path.join(dataDir, 'attachments');
    for (const d of [DEPOTS_DIR, ATTACHMENTS_DIR]) fs.mkdirSync(d, { recursive: true });

    const db = new Database(path.join(dataDir, 'fume.db'));
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    const fresh = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('users','depots')").get();
    initSchema(db);
    runMigrations(db, { fresh });

    const storage = createStorage({ db, dataDir });
    const depotPath = (appid, ...parts) => depotPathIn(storage.rootOf(appid), appid, ...parts);
    // The game's drive looked up once, for an operation that touches many files.
    const filesOf = (appid) => {
        const root = storage.rootOf(appid);
        return (...parts) => depotPathIn(root, ...parts);
    };
    const offline = (appid) => !storage.isAvailable(storage.locationOf(appid));
    // A failed file call may only mean that the drive has just gone.
    const lostDrive = (err, appid) => ((err.syscall || err.status >= 500) && offline(appid) ? new StorageUnavailable() : err);
    for (const location of storage.availableRoots()) sweepTrash(location.path);

    const settings = { registration: config.registration, lanChat: config.lanChat, maintenance: config.maintenance };
    // Archives being sent: maintenance cuts them.
    const archives = new Set();
    const userSaves = createUserSaves({ db, dataDir, maxUploadMb: config.save_max_upload_mb, maxAccountMb: config.save_max_account_mb, maxTotalMb: config.save_max_total_mb });
    const profiles = createProfiles({ db, dataDir });
    const users = createUsers({ db, settings, onRemove: (id) => { userSaves.removeUser(id); profiles.removeUser(id); } });

    if (fresh) {
        db.prepare('INSERT INTO news (title, body, created_at) VALUES (?,?,?)')
          .run('Welcome to FUME', 'FUME LAN gaming platform. Admins add games from the Server page of the FUME client.', Date.now()/1000|0);
    }

    function depotImages(appid) {
        const rows = db.prepare('SELECT type, filename FROM depot_images WHERE appid=?').all(appid);
        const base = `/data/depots/${appid}/images/`;
        const out  = { icon: null, cover: null, background: null, logo: null, banner: null };
        for (const r of rows) {
            out[r.type] = base + r.filename;
            out[r.type + '_url'] = base + r.filename;
        }
        return out;
    }

    function depotRow(d) {
        const imgs = depotImages(d.appid);
        return {
            appid:            d.appid,
            name:             d.name,
            version:          d.version,
            description:      d.description,
            file_size:        d.file_size,
            rar_filename:     d.rar_filename,
            dev:              d.dev,
            genre:            d.genre,
            release_year:     d.release_year,
            kind:             d.kind === 'tool' ? 'tool' : 'game',
            is_active:        d.is_active === 1,
            upload_date:      d.upload_date,
            multiplayer:      d.multiplayer === 1,
            multiplayer_type: d.multiplayer_type,
            creators:         d.creators,
            collection:       d.collection,
            engine:           d.engine,
            launch_commands:  parseJsonArray(d.launch_commands_json),
            install_steps:    parseJsonArray(d.install_steps_json),
            save_paths:       parseJsonArray(d.save_paths_json),
            sha256:           d.sha256 || null,
            build:            d.build_id || null,
            install_size:     d.install_size,
            gbe_settings_path:d.gbe_settings_path,
            gbe_listen_port:  d.gbe_listen_port,
            gbe_offline:      d.gbe_offline === 1,
            nemir_settings_path: d.nemir_settings_path,
            images:           imgs,
            ...imgs,
            size_formatted:   fmtBytes(d.file_size),
        };
    }

    const app    = express();
    const server = http.createServer(app);
    // Clients only listen. Browsers always send Origin; the FUME client (Node ws) does not.
    const wss    = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024,
        verifyClient: ({ origin, req }) => (origin === undefined || sameHost(origin, req.headers.host)) && maySubscribe(req) });
    server.maxConnections = 1000;
    server.headersTimeout = 15_000;
    app.set('trust proxy', (address, hop) => hop === 0 && isProxy(address, config.trusted_proxy));
    // Strangers share what the LAN leaves, and no one of them takes much of it.
    const outsiders = new Map();
    let outside = 0;
    server.on('connection', (socket) => {
        const ip = peerOf({ socket });
        if (isLanAddress(ip) || isProxy(ip, config.trusted_proxy)) return;
        const mine = outsiders.get(ip) || 0;
        if (mine >= 64 || outside >= 800) return socket.destroy();
        outsiders.set(ip, mine + 1);
        outside++;
        socket.once('close', () => {
            outside--;
            if (outsiders.get(ip) === 1) outsiders.delete(ip);
            else outsiders.set(ip, outsiders.get(ip) - 1);
        });
    });
    wss.on('error', () => {});   // ws re-emits the HTTP server's errors; listen() below reports them

    let wsClients = new Set();

    function wsBroadcast(type, data, extra) {
        const msg = JSON.stringify({ type, data, ...extra, ts: Date.now() });
        for (const ws of wsClients) {
            if (ws.readyState === 1) ws.send(msg);
        }
    }

    function maySubscribe(req) {
        try {
            if (!trusted(req) && !sessionOf(req)) return false;
        } catch (e) {
            log.error('WebSocket sign-in check failed:', e);
            return false;
        }
        if (wsClients.size >= 500) return false;
        return [...wsClients].filter((ws) => ws.player.ip === peer(req)).length < 32;
    }
    const peer = (req) => clientIp(req, config.trusted_proxy);

    // A client that vanished without closing is only found by asking.
    const beat = setInterval(() => {
        for (const ws of wsClients) {
            // Also ends the sockets of banned, signed-out and expired sessions.
            if (!ws.alive || (ws.token && !users.sessionUser(ws.token))) { ws.terminate(); continue; }
            ws.alive = false;
            ws.ping();
        }
    }, Number(process.env.FUME_WS_BEAT_MS) || 30_000);
    beat.unref();

    wss.on('connection', (ws, req) => {
        // A token that does not check out leaves the socket anonymous: it still gets the store and the news.
        const user = sessionOf(req);
        ws.player = { userId: user?.id ?? null, name: user?.username ?? null, ip: peer(req), since: Date.now() };
        ws.token = user ? bearerToken(req) : null;
        ws.alive = true;
        ws.on('pong', () => { ws.alive = true; });
        wsClients.add(ws);
        ws.on('close',  () => wsClients.delete(ws));
        ws.on('error',  () => wsClients.delete(ws));

        // Push current depot list and news on connect. A throw here would be uncaught and end the process.
        try {
            const { games, unavailable } = storeList('name');
            const news   = db.prepare('SELECT * FROM news WHERE is_published=1 ORDER BY created_at DESC LIMIT 20').all();
            ws.send(JSON.stringify({ type: 'store', data: games, unavailable, ts: Date.now() }));
            ws.send(JSON.stringify({ type: 'news',  data: news,   ts: Date.now() }));
        } catch (e) {
            log.error('WebSocket greeting failed:', e);
        }
    });

    // Games on a missing drive are left out and listed, so clients can hide what they have not installed.
    function storeList(order) {
        const unavailable = storage.unavailableAppids();
        const off = new Set(unavailable);
        const games = db.prepare(`SELECT * FROM depots WHERE is_active=1 ORDER BY ${order}`).all()
            .filter((d) => !off.has(d.appid)).map(depotRow);
        return { games, unavailable };
    }

    // Helper to push depot updates to all clients
    function pushStoreUpdate() {
        const { games, unavailable } = storeList('name');
        wsBroadcast('store', games, { unavailable });
    }

    const depotMeta = createDepotMeta({ db, depotPath, storage, safeAppid, safeImageType, safeImageName });
    function gameChanged(appid) {
        depotMeta.write(appid);
        pushStoreUpdate();
    }
    function importDepots() {
        const report = depotMeta.importAll();
        if (report.imported.length) pushStoreUpdate();
        return report;
    }
    // The order matters: a game imported now keeps its backup as it was copied.
    depotMeta.writeAll();
    importDepots();

    function checkStorage() {
        const { gone, back } = storage.check();
        for (const { id, path: root } of back.length ? storage.availableRoots() : []) {
            if (!back.includes(id)) continue;
            sweepTrash(root);
            depotMeta.writeAll(id);
        }
        if (gone.length || back.length) pushStoreUpdate();
    }
    function addLocation(input) {
        const added = storage.add(input);
        if (!added.success) return added;
        // A repointed location is back: the same order as at start, backups written before the import.
        checkStorage();
        const { id, path: root } = added.location;
        // A repoint that no check saw leaves the new folder with the backups it was copied with.
        depotMeta.writeAll(id);
        log.info(`Depot location set: ${id} ${JSON.stringify(root)}`);
        const report = importDepots();
        return { success: true, location: storage.list().find((l) => l.id === id), ...report };
    }
    function removeLocation(id) {
        const known = storage.list().find((l) => l.id === id);
        const result = storage.remove(id);
        if (result.success && known) log.info(`Depot location removed: ${id} ${JSON.stringify(known.path)}`);
        return result;
    }
    const storageCheck = setInterval(() => {
        try { checkStorage(); }
        catch (e) { log.error('Storage check failed:', e); }
    }, Number(process.env.FUME_STORAGE_CHECK_MS) || 30_000);
    storageCheck.unref();

    app.use((req, res, next) => {
        // Read at the start: routers rewrite the url while they handle it.
        const { method, originalUrl, ip } = req;
        res.on('finish', () => log.debug(`${method} ${originalUrl} ${res.statusCode} ${ip}`));
        next();
    });

    // ─── Static file serving ──────────────────────────────────────────────────
    // Uploaded files share the admin origin, so they must never run as active content there.
    // Images of active depots only; archives go through action=download.
    const trusted = (req) => isTrusted(req, config.anonymous);
    const imageLimit = perIp(createRateLimiter({ max: 600, windowMs: 60_000 }));
    app.get('/data/depots/:appid/images/:file', (req, res, next) => (trusted(req) ? next() : imageLimit(req, res, next)), (req, res, next) => {
        const { appid, file } = req.params;
        const notFound = () => res.status(404).send('Not found');
        if (!safeAppid(appid) || !safeImageName(file)
            || !db.prepare('SELECT 1 FROM depots WHERE appid=? AND is_active=1').get(appid)) return notFound();
        // root keeps send's dotfile check off the data directory's own path.
        // CORS: the launcher's cover effect reads the pixels, which a page on another origin otherwise may not.
        res.sendFile(file, { root: depotPath(appid, 'images'), dotfiles: 'deny', maxAge: 300000, headers: { ...INERT_HEADERS, 'Access-Control-Allow-Origin': '*' } }, (err) => {
            if (!err || res.headersSent) return;
            if (offline(appid)) return next(new StorageUnavailable());
            notFound();
        });
    });
    app.use('/data/depots', (req, res) => res.status(404).send('Not found'));
    // Parsed per route: anonymous bodies stay small, and limits and auth run before parsing.
    const bodyParsers = (limit) => [express.json({ limit }), express.urlencoded({ extended: true, limit })];
    const publicBody = bodyParsers('64kb');

    const bearerToken = (req) => /^Bearer (\S+)$/i.exec(req.headers.authorization || '')?.[1];
    const sessionOf = (req) => {
        const token = bearerToken(req);
        return token ? users.sessionUser(token) : null;
    };

    // The role is read from the database on every request, so a demotion or ban takes effect at once.
    function adminAuth(req, res, next) {
        const user = sessionOf(req);
        if (!user) return res.status(401).json({ success: false, error: 'Sign in required' });
        if (user.role !== 'admin') return res.status(403).json({ success: false, error: 'Admin rights required' });
        req.admin = user.username;
        next();
    }

    // Per IP. Generous: every player at a LAN party has an own address.
    const perMinute = (max) => createRateLimiter({ max, windowMs: 60_000 });
    const authLimits = { login: perMinute(30), register: perMinute(30), name: perMinute(30) };
    const outsideNameChecks = createRateLimiter({ max: 20, windowMs: 60 * 60_000 });
    const loginGuard = createLoginGuard();
    // Each of these waits for an admin, so an outsider gets few.
    const outsideRegistrations = createRateLimiter({ max: 5, windowMs: 60 * 60_000 });
    const chatLimit = perIp(perMinute(120));
    const attachLimit = perIp(perMinute(20));

    userSaves.mount(app, { sessionOf, safeAppid, limit: perIp(perMinute(120)) });
    profiles.mount(app, { sessionOf, limit: perIp(perMinute(600)) });

    const api = (req, res, next) => {
        handleAction(req, res).catch((e) => next(safeAppid(req.query.appid) ? lostDrive(e, req.query.appid) : e));
    };
    app.get('/api.php', api);
    app.post('/api.php', publicBody, api);
    app.get('/api/:action', (req, res, next) => { req.query.action = req.params.action; api(req, res, next); });

    async function handleAction(req, res) {
        const action = req.query.action || req.body?.action || '';
        if (!['ping', 'login', 'register', 'username_check', 'session', 'logout'].includes(action) && !trusted(req) && !sessionOf(req))
            return res.status(401).json({ success: false, error: 'Sign in required' });
        if (settings.maintenance && ['manifest', 'filelist', 'chunk', 'download'].includes(action))
            return res.status(503).json({ success: false, maintenance: true, error: settings.maintenance });

        switch (action) {

            case 'ping': {
                return res.json({ success: true, status: 'ok', app: 'FUME', version: '2.0.0',
                                  time: Date.now()/1000|0, node: true, server_id: config.server_id, lan_chat: settings.lanChat && trusted(req),
                                  ...(trusted(req) ? {} : { sign_in: true }) });
            }

            case 'store':
            case 'depot_list': {
                const { games, unavailable } = storeList('name COLLATE NOCASE');
                return res.json({ success: true, games, depots: games, unavailable });
            }

            case 'depot_info': {
                const appid = req.query.appid || '';
                if (!appid) return res.status(400).json({ success: false, error: 'Missing appid' });
                const d = db.prepare('SELECT * FROM depots WHERE appid=?').get(appid);
                if (!d) return res.status(404).json({ success: false, error: 'Not found' });
                return res.json({ success: true, depot: depotRow(d) });
            }

            case 'depot_settings': {
                const appid = req.query.appid || '';
                if (!appid) return res.status(400).json({ success: false, error: 'Missing appid' });
                const d = db.prepare('SELECT * FROM depots WHERE appid=?').get(appid);
                if (!d) return res.status(404).json({ success: false, error: 'Not found' });
                return res.json({
                    success: true, appid: d.appid,
                    launch_commands:   parseJsonArray(d.launch_commands_json),
                    gbe_settings_path: d.gbe_settings_path,
                    gbe_listen_port:   d.gbe_listen_port,
                    gbe_offline:       d.gbe_offline === 1,
                    multiplayer:       d.multiplayer === 1,
                    multiplayer_type:  d.multiplayer_type,
                    creators:          d.creators,
                    collection:        d.collection,
                    engine:            d.engine,
                    images:            depotImages(d.appid),
                });
            }

            case 'manifest': {
                const appid = req.query.appid || '';
                if (!safeAppid(appid)) return res.status(400).json({ success: false, error: 'Invalid appid' });
                const d = db.prepare('SELECT * FROM depots WHERE appid=? AND is_active=1').get(appid);
                if (!d) return res.status(404).json({ success: false, error: 'Not found' });
                return res.json(buildManifest(d, depotImages(appid), listFiles(db, appid)));
            }

            case 'download': {
                const appid = req.query.appid || '';
                if (!appid || !safeAppid(appid))
                    return res.status(400).set('Content-Type','text/plain').send('Invalid appid');

                const d = db.prepare('SELECT * FROM depots WHERE appid=? AND is_active=1').get(appid);
                const missing = () => res.status(404).set('Content-Type','text/plain').send('Depot or file not found');
                if (!d) return missing();
                const at = filesOf(appid);
                if (!d.rar_filename) return missing();

                let filePath;
                try { filePath = at(appid, path.basename(d.rar_filename)); }
                catch { return res.status(400).set('Content-Type','text/plain').send('Invalid path'); }
                let stat;
                try { stat = fs.statSync(filePath); }
                catch {
                    filesOf(appid);
                    return res.status(404).set('Content-Type','text/plain').send('File not on disk');
                }
                const total = stat.size;

                res.set('Accept-Ranges', 'bytes');
                res.set('Content-Type', 'application/octet-stream');
                res.set('Content-Disposition', `attachment; filename="${path.basename(d.rar_filename).replace(/["\r\n]/g, '_')}"`);
                res.set('Cache-Control', 'no-store');
                if (d.sha256) res.set('ETag', `"${d.sha256}"`);

                const range = parseRange(req.headers.range, total);
                if (range === 'unsatisfiable')
                    return res.status(416).set('Content-Range', `bytes */${total}`).end();

                let opts;
                if (range) {
                    res.status(206);
                    res.set('Content-Range', `bytes ${range.start}-${range.end}/${total}`);
                    res.set('Content-Length', String(range.end - range.start + 1));
                    opts = { start: range.start, end: range.end };
                } else {
                    res.status(200);
                    res.set('Content-Length', String(total));
                }
                const stream = fs.createReadStream(filePath, opts);
                archives.add(res);
                res.on('close', () => archives.delete(res));
                stream.on('error', () => {
                    if (res.headersSent || !offline(appid)) return res.destroy();
                    for (const name of ['Accept-Ranges', 'Content-Type', 'Content-Disposition', 'Content-Length', 'Content-Range', 'ETag']) res.removeHeader(name);
                    const gone = new StorageUnavailable();
                    res.status(gone.status).json({ success: false, unavailable: true, error: gone.message });
                });
                res.on('close', () => stream.destroy());
                stream.pipe(res);
                return;
            }

            case 'filelist':
            case 'chunk': {
                const { appid = '', hash } = req.query;
                if (!safeAppid(appid) || (action === 'chunk' && (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))))
                    return res.status(400).json({ success: false, error: 'Invalid appid or hash' });
                const d = db.prepare('SELECT build_id FROM depots WHERE appid=? AND is_active=1').get(appid);
                const at = d && filesOf(appid);
                const data = d?.build_id ? await (action === 'chunk' ? openChunk(at, appid, hash) : readBuild(at, appid, d.build_id)) : null;
                if (!data) {
                    if (d) filesOf(appid);
                    return res.status(404).json({ success: false, error: 'Not found' });
                }
                res.set({ 'Content-Type': action === 'chunk' ? 'application/octet-stream' : 'application/json',
                          'Content-Length': String(data.length), 'Cache-Control': 'no-store' });
                if (action !== 'chunk') return res.end(data);
                return pipeline(data.stream, res, () => {});
            }

            case 'news': {
                const limit  = Math.min(100, parseInt(req.query.limit || '20') || 20);
                const offset = parseInt(req.query.offset || '0') || 0;
                const news = db.prepare('SELECT * FROM news WHERE is_published=1 ORDER BY created_at DESC LIMIT ? OFFSET ?')
                               .all(limit, offset);
                return res.json({ success: true, news });
            }

            case 'login':
            case 'register': {
                // Blocked before the password is checked, so a blocked address learns nothing from further guesses.
                const local = trusted(req);
                const wait = (action === 'login' && loginGuard.retryAfter(req.ip, req.body?.username, local)) || authLimits[action].take(req.ip)
                    || (action === 'register' && !local && outsideRegistrations.take(req.ip));
                if (wait) return tooMany(res, wait);
                const result = await (action === 'login' ? users.login(req.body, req.ip) : users.register(req.body, local));
                if (action === 'login' && result.error === 'Invalid credentials') loginGuard.fail(req.ip, req.body?.username, local);
                return res.json(result);
            }

            case 'username_check': {
                if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'POST required' });
                const local = trusted(req);
                const wait = authLimits.name.take(req.ip) || (!local && outsideNameChecks.take(req.ip));
                if (wait) return tooMany(res, wait);
                return res.json(users.nameTaken(req.body, local));
            }

            case 'session': {
                const user = sessionOf(req);
                if (!user) return res.status(401).json({ success: false, error: 'Sign in required' });
                return res.json({ success: true, user: { username: user.username, role: user.role } });
            }

            case 'logout': {
                if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'POST required' });
                const token = bearerToken(req);
                if (token) users.endSession(token);
                return res.json({ success: true });
            }

            default:
                return res.status(404).json({ success: false, error: `Unknown action: ${action}` });
        }
    }

    const attachStorage = multer.diskStorage({
        destination: (req, file, cb) => cb(null, ATTACHMENTS_DIR),
        filename:    (req, file, cb) => {
            const ext = path.extname(file.originalname).toLowerCase();
            cb(null, Date.now() + '_' + crypto.randomBytes(4).toString('hex') + (/^\.[a-z0-9]{1,15}$/.test(ext) ? ext : ''));
        },
    });
    const uploadAttach = multer({ storage: attachStorage, defParamCharset: 'utf8',
        limits: { fileSize: 50 * 1024 * 1024, files: 1, fields: 5, parts: 10, fieldSize: 4096 } });
    const attachmentQuota = config.attachment_max_total_mb * 1024 * 1024;
    const capped = (v, max) => typeof v === 'string' ? v.slice(0, max) : '';

    function chatAuth(req, res, next) {
        if (settings.lanChat === true && trusted(req)) return next();
        if (sessionOf(req)) return next();
        res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    // Log a chat message from any FUME client (open on the LAN while lanChat is on)
    app.post('/api/chat_message', chatLimit, chatAuth, publicBody, (req, res) => {
        const body = req.body || {};
        const message = capped(body.message, 4000);
        if (!message) return res.json({ success: false, error: 'Empty message' });
        const clientId = Number(body.client_id);
        const id = db.prepare(
            'INSERT INTO chat_messages (client_id, from_steam_id, from_name, to_steam_id, message, attachment_url, attachment_name, timestamp) VALUES (?,?,?,?,?,?,?,?)'
        ).run(Number.isSafeInteger(clientId) ? clientId : 0, capped(body.from_steam_id, 32), capped(body.from_name, 64),
               capped(body.to_steam_id, 32), message, capped(body.attachment_url, 1024), capped(body.attachment_name, 255),
               Math.floor(Date.now()/1000)).lastInsertRowid;
        db.prepare('DELETE FROM chat_messages WHERE id<=?').run(id - CHAT_LOG_ROWS);
        res.json({ success: true, id });
    });

    app.post('/api/attachment', attachLimit, chatAuth, uploadAttach.single('file'), (req, res) => {
        if (!req.file) return res.json({ success: false, error: 'No file' });
        // No await between the sum and the insert, so concurrent uploads cannot pass the cap together.
        const used = db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM chat_attachments').get().n;
        if (used + req.file.size > attachmentQuota) {
            fs.rmSync(req.file.path, { force: true });
            return res.status(413).json({ success: false, error: 'Attachment storage is full' });
        }
        const id = db.prepare(
            'INSERT INTO chat_attachments (filename, original_name, mime_type, size, uploader, timestamp) VALUES (?,?,?,?,?,?)'
        ).run(req.file.filename, capped(req.file.originalname, 255), capped(req.file.mimetype, 128),
               req.file.size, capped(req.body?.uploader, 64), Math.floor(Date.now() / 1000)).lastInsertRowid;
        res.json({ success: true, id, url: `/attachments/${req.file.filename}` });
    });

    app.get('/attachments/:filename', (req, res) => {
        const name = path.basename(req.params.filename);
        const fp = path.join(ATTACHMENTS_DIR, name);
        // Only uploaded names, which also keeps out Windows device names and streams.
        if (!db.prepare('SELECT 1 FROM chat_attachments WHERE filename=?').get(name) || !fs.existsSync(fp))
            return res.status(404).send('Not found');
        res.sendFile(fp, { headers: { ...INERT_HEADERS, 'Content-Disposition': 'attachment' } });
    });

    const adminRouter = express.Router();
    adminRouter.use(adminAuth, bodyParsers('10mb'));

    // Upload storage
    const imageStorage = multer.diskStorage({
        destination: (req, file, cb) => {
            const { appid, type } = req.params;
            if (!safeAppid(appid) || !safeImageType(type)) return cb(new Error('Invalid appid or type'));
            try {
                const dir = depotPath(appid, 'images');
                fs.mkdirSync(dir, { recursive: true });
                cb(null, dir);
            } catch (e) { cb(e); }
        },
        filename: (req, file, cb) => cb(null, `${req.params.type}.${crypto.randomBytes(6).toString('hex')}.tmp`),
    });
    // fileFilter runs before destination, so a rejected upload creates nothing.
    const upload = multer({ storage: imageStorage, limits: { fileSize: Infinity }, fileFilter: (req, file, cb) => {
        const trailer = VIDEO_TYPES.includes(req.params.type);
        if (trailer ? imageExt(file.originalname) === '.mp4' : IMAGE_EXT.test(imageExt(file.originalname))) cb(null, true);
        else cb(new Error(trailer ? 'The video must be an .mp4 file' : 'Image must be png, jpg, jpeg, gif, webp, bmp or ico'));
    } });

    adminRouter.param('appid', (req, res, next, appid) => {
        if (!safeAppid(appid)) return res.status(400).json({ success: false, error: 'Invalid appid' });
        next();
    });
    adminRouter.param('type', (req, res, next, type) => {
        if (!safeImageType(type)) return res.status(400).json({ success: false, error: 'Invalid image type' });
        next();
    });

    adminRouter.get('/depots', (req, res) => {
        const up = new Set(storage.availableRoots().map((l) => l.id));
        const depots = db.prepare('SELECT * FROM depots ORDER BY appid').all().map((d) => {
            const location = d.location_id ?? MAIN_ID;
            return { ...depotRow(d), location_id: location, available: up.has(location) };
        });
        res.json({ success: true, depots });
    });

    adminRouter.post('/depots', (req, res) => {
        const { appid, name, version, description, dev, genre, release_year, is_active = 1, kind = 'game' } = req.body;
        if (!appid || !name || !catalogAppid(appid))
            return res.status(400).json({ success: false, error: 'appid and name required (appid: a number, or PREFIX_number such as noid_1, GOG_123)' });
        if (is_active !== 0 && is_active !== 1)
            return res.status(400).json({ success: false, error: 'is_active must be 0 or 1' });
        if (kind !== 'game' && kind !== 'tool')
            return res.status(400).json({ success: false, error: 'kind must be game or tool' });
        // Windows folders ignore case, so two such appids would share one depot folder.
        const taken = db.prepare('SELECT appid FROM depots WHERE appid=? COLLATE NOCASE').get(appid);
        if (taken)
            return res.json({ success: false, error: taken.appid === appid ? 'appid exists' : `appid exists as ${taken.appid}` });
        const location = req.body.location_id ?? MAIN_ID;
        if (location !== MAIN_ID && !storage.list().some((l) => l.id === location))
            return res.status(400).json({ success: false, error: 'Unknown depot location' });
        const root = storage.rootFor(location);
        db.prepare(`INSERT INTO depots (appid,name,version,description,dev,genre,release_year,upload_date,is_active,kind,location_id)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
          .run(appid, name, version||'', description||'', dev||'', genre||'',
               release_year ? parseInt(release_year) : null, Date.now()/1000|0, is_active, kind, location === MAIN_ID ? null : location);
        fs.mkdirSync(depotPathIn(root, appid, 'images'), { recursive: true });
        log.info(`Game added: ${appid} ${JSON.stringify(name)}`);
        gameChanged(appid);
        res.json({ success: true });
    });

    adminRouter.put('/depots/:appid', (req, res) => {
        const { appid } = req.params;
        const fields = ['name','version','description','dev','genre','release_year',
                        'launch_commands_json','gbe_settings_path','gbe_listen_port','gbe_offline',
                        'multiplayer','multiplayer_type','creators','collection','engine','is_active','kind',
                        'install_steps_json','save_paths_json','nemir_settings_path'];
        const nemir = req.body.nemir_settings_path;
        if (req.body.kind !== undefined && req.body.kind !== 'game' && req.body.kind !== 'tool')
            return res.status(400).json({ success: false, error: 'kind must be game or tool' });
        const badDir = nemir === undefined ? null : dirError(nemir);
        if (badDir) return res.status(400).json({ success: false, error: badDir });
        const updates = [];
        const vals    = [];
        for (const f of fields) {
            if (req.body[f] === undefined) continue;
            const { value, error } = normalizeJsonField(f, req.body[f]);
            if (error) return res.status(400).json({ success: false, error });
            updates.push(`${f}=?`);
            vals.push(value);
        }
        if (!updates.length) return res.json({ success: true, message: 'nothing to update' });
        vals.push(appid);
        db.prepare(`UPDATE depots SET ${updates.join(',')} WHERE appid=?`).run(...vals);
        log.info(`Game changed: ${appid}`);
        gameChanged(appid);
        res.json({ success: true });
    });

    // Returns a warning when the rows are gone but the files could not be.
    async function deleteDepot(appid) {
        // Read while the row still says where the game is.
        const location = storage.locationOf(appid);
        const root = storage.rootFor(location);
        // First, so that whatever else fails, an import cannot bring the game back.
        fs.rmSync(metaFile(depotPath, appid), { force: true });
        db.transaction(() => {
            for (const table of ['depot_images', 'depot_files', 'depots']) db.prepare(`DELETE FROM ${table} WHERE appid=?`).run(appid);
        })();
        log.info(`Game deleted: ${appid}`);
        pushStoreUpdate();
        const leftBehind = (reason) => {
            const warning = `The game is removed, but its files could not be deleted (${reason}). Delete ${depotPathIn(root, appid)} by hand.`;
            log.error(warning);
            return warning;
        };
        try {
            await removeDepotFiles(db, root, appid);
            // A drive that went away looks like files already deleted.
            if (!storage.isAvailable(location)) return leftBehind(new StorageUnavailable().message);
        } catch (e) {
            return leftBehind(e.code);
        } finally {
            // On Windows a game differing only in case had its metadata in the file just removed.
            for (const other of db.prepare('SELECT appid FROM depots WHERE appid=? COLLATE NOCASE').all(appid)) depotMeta.write(other.appid);
        }
    }

    adminRouter.post('/depots/import', (req, res) => res.json({ success: true, ...importDepots() }));

    adminRouter.delete('/depots/:appid', (req, res, next) => {
        // Without a row the folder may be a copied backup that was not imported.
        if (!db.prepare('SELECT 1 FROM depots WHERE appid=?').get(req.params.appid))
            return res.status(404).json({ success: false, error: 'Game not found' });
        deleteDepot(req.params.appid).then((warning) => res.json({ success: true, ...(warning && { warning }) }), next);
    });

    adminRouter.get('/storage', (req, res) => res.json({ success: true, locations: storage.list() }));
    adminRouter.post('/storage/browse', (req, res) => res.json(storage.browse(req.body?.path)));
    adminRouter.post('/storage', (req, res) => res.json(addLocation(req.body?.path)));
    adminRouter.delete('/storage/:id', (req, res) => res.json(removeLocation(req.params.id)));

    mountDepotFiles(adminRouter, { db, onChange: gameChanged });
    mountBuilds(adminRouter, { db, filesOf, onChange: gameChanged });

    // Image upload
    adminRouter.post('/depots/:appid/images/:type', upload.single('image'), (req, res) => {
        const { appid, type } = req.params;
        if (!req.file) return res.status(400).json({ success: false, error: 'No file' });
        if (!db.prepare('SELECT 1 FROM depots WHERE appid=?').get(appid)) {
            fs.rmSync(req.file.path, { force: true });
            // The folder multer made for it, unless something else is in it.
            for (const dir of [req.file.destination, path.dirname(req.file.destination)]) try { fs.rmdirSync(dir); } catch {}
            return res.status(404).json({ success: false, error: 'Game not found' });
        }
        // Named only now, so a broken upload leaves the current image alone.
        const filename = type + imageExt(req.file.originalname);
        fs.renameSync(req.file.path, path.join(req.file.destination, filename));
        db.prepare('INSERT OR REPLACE INTO depot_images (appid,type,filename) VALUES (?,?,?)')
          .run(appid, type, filename);
        gameChanged(appid);
        res.json({ success: true, filename, url: `/data/depots/${appid}/images/${filename}` });
    });

    // For saving a copy: also serves a hidden game's files, which /data does not.
    adminRouter.get('/depots/:appid/images/:type', (req, res, next) => {
        const { appid, type } = req.params;
        const row = db.prepare('SELECT filename FROM depot_images WHERE appid=? AND type=?').get(appid, type);
        const notFound = () => res.status(404).json({ success: false, error: 'No such file' });
        if (!row) return notFound();
        res.sendFile(path.basename(row.filename), { root: depotPath(appid, 'images'), dotfiles: 'deny', headers: INERT_HEADERS }, (err) => {
            if (!err || res.headersSent) return;
            if (offline(appid)) return next(new StorageUnavailable());
            notFound();
        });
    });

    adminRouter.delete('/depots/:appid/images/:type', (req, res) => {
        const { appid, type } = req.params;
        const row = db.prepare('SELECT filename FROM depot_images WHERE appid=? AND type=?').get(appid, type);
        if (row) {
            fs.rmSync(depotPath(appid, 'images', path.basename(row.filename)), { force: true });
            // A drive that just went looks like a file already removed.
            filesOf(appid);
            db.prepare('DELETE FROM depot_images WHERE appid=? AND type=?').run(appid, type);
            gameChanged(appid);
        }
        res.json({ success: true });
    });

    const trailersBusy = new Set();
    const knownGame = (appid) => !!db.prepare('SELECT 1 FROM depots WHERE appid=?').get(appid);
    adminRouter.post('/depots/:appid/trailer', (req, res, next) => {
        const { appid } = req.params;
        const refuse = (status, error) => res.status(status).json({ success: false, error });
        if (!knownGame(appid)) return refuse(404, 'Game not found');
        const slot = req.body?.slot || 'trailer';
        if (!VIDEO_TYPES.includes(slot)) return refuse(400, 'Invalid image type');
        if (trailersBusy.has(appid)) return refuse(409, 'A trailer for this game is already downloading');
        const dir = depotPath(appid, 'images');
        trailersBusy.add(appid);
        const temp = path.join(dir, `trailer.${crypto.randomBytes(6).toString('hex')}.tmp`);
        (async () => {
            fs.mkdirSync(dir, { recursive: true });
            await saveTrailer(String(req.body?.url ?? ''), temp, trailer);
            if (!knownGame(appid)) return refuse(404, 'Game not found');
            fs.renameSync(temp, path.join(dir, `${slot}.mp4`));
            db.prepare('INSERT OR REPLACE INTO depot_images (appid,type,filename) VALUES (?,?,?)').run(appid, slot, `${slot}.mp4`);
            log.info(`Trailer saved: ${appid}`);
            gameChanged(appid);
            res.json({ success: true, url: `/data/depots/${appid}/images/${slot}.mp4` });
        })().catch(next).finally(() => {
            trailersBusy.delete(appid);
            // On a drive that went away this can fail, and nothing catches it here.
            try { fs.rmSync(temp, { force: true }); } catch {}
        });
    });

    // News CRUD
    const pushNews = () => wsBroadcast('news', db.prepare('SELECT * FROM news WHERE is_published=1 ORDER BY created_at DESC LIMIT 20').all());
    adminRouter.get('/news', (req, res) => {
        res.json({ success: true, news: db.prepare('SELECT * FROM news ORDER BY created_at DESC').all() });
    });
    adminRouter.post('/news', (req, res) => {
        const { title, body, is_published } = req.body;
        if (!title || !body) return res.json({ success: false, error: 'title and body required' });
        const id = db.prepare('INSERT INTO news (title,body,created_at,is_published) VALUES (?,?,?,?)')
                     .run(title, body, Date.now()/1000|0, is_published ? 1 : 0).lastInsertRowid;
        pushNews();
        res.json({ success: true, id });
    });
    adminRouter.put('/news/:id', (req, res) => {
        const { title, body, is_published } = req.body;
        db.prepare('UPDATE news SET title=COALESCE(?,title), body=COALESCE(?,body), is_published=COALESCE(?,is_published) WHERE id=?')
          .run(title||null, body||null, is_published!==undefined?Number(is_published):null, req.params.id);
        pushNews();
        res.json({ success: true });
    });
    adminRouter.delete('/news/:id', (req, res) => {
        db.prepare('DELETE FROM news WHERE id=?').run(req.params.id);
        pushNews();
        res.json({ success: true });
    });

    users.mountAdmin(adminRouter);
    mountUploadRules(adminRouter, dataDir);
    mountIgnoreLists(adminRouter, { db, depotPath });

    const settingsReply = () => ({ success: true, registration: settings.registration, lanChat: settings.lanChat });
    adminRouter.get('/settings', (req, res) => res.json(settingsReply()));
    adminRouter.put('/settings', (req, res) => {
        if (!validSettings(req.body))
            return res.status(400).json({ success: false, error: 'Accepted: registration (open, approval, closed), lanChat (boolean)' });
        saveSettings(dataDir, req.body);
        Object.assign(settings, req.body);
        res.json(settingsReply());
    });

    adminRouter.get('/update', (req, res) => res.json({ success: true, ...updater.status() }));
    adminRouter.post('/update/check', async (req, res) => {
        await updater.check();
        res.json({ success: true, ...updater.status() });
    });
    // Answers at once: the server leaves when it has staged the update, and the page polls GET /update.
    adminRouter.post('/update/install', (req, res) => {
        try {
            updater.install().catch(() => {});
        } catch (err) {
            return res.status(400).json({ success: false, error: err.message });
        }
        res.json({ success: true });
    });

    // Chat message management
    adminRouter.get('/messages', (req, res) => {
        res.json({ success: true, messages: db.prepare('SELECT * FROM chat_messages ORDER BY timestamp DESC LIMIT 500').all() });
    });
    adminRouter.put('/messages/:id', (req, res) => {
        const { message } = req.body || {};
        if (!message) return res.json({ success: false, error: 'Empty message' });
        db.prepare('UPDATE chat_messages SET message=? WHERE id=?').run(message, req.params.id);
        res.json({ success: true });
    });
    adminRouter.delete('/messages/:id', (req, res) => {
        const row = db.prepare('SELECT client_id, from_steam_id FROM chat_messages WHERE id=?').get(req.params.id);
        db.prepare('DELETE FROM chat_messages WHERE id=?').run(req.params.id);
        // Push delete to all connected FUME clients
        if (row?.client_id) {
            const payload = JSON.stringify({ type: 'chat_delete', data: { client_id: row.client_id, from_steam_id: row.from_steam_id } });
            wss.clients.forEach(c => { if (c.readyState === 1) c.send(payload); });
        }
        res.json({ success: true });
    });
    adminRouter.delete('/messages', (req, res) => {
        const count = db.prepare('SELECT COUNT(*) AS n FROM chat_messages').get().n;
        db.prepare('DELETE FROM chat_messages').run();
        res.json({ success: true, count });
    });

    // Chat attachment management
    adminRouter.get('/attachments', (req, res) => {
        res.json({ success: true, attachments: db.prepare('SELECT * FROM chat_attachments ORDER BY timestamp DESC LIMIT 500').all() });
    });
    adminRouter.delete('/attachments/:id', (req, res) => {
        const row = db.prepare('SELECT filename FROM chat_attachments WHERE id=?').get(req.params.id);
        if (row) {
            const fp = path.join(ATTACHMENTS_DIR, path.basename(row.filename));
            if (fs.existsSync(fp)) try { fs.unlinkSync(fp); } catch {}
            db.prepare('DELETE FROM chat_attachments WHERE id=?').run(req.params.id);
        }
        res.json({ success: true });
    });
    adminRouter.delete('/attachments', (req, res) => {
        const rows = db.prepare('SELECT filename FROM chat_attachments').all();
        rows.forEach(r => { try { fs.unlinkSync(path.join(ATTACHMENTS_DIR, path.basename(r.filename))); } catch {} });
        db.prepare('DELETE FROM chat_attachments').run();
        res.json({ success: true, count: rows.length });
    });

    // Chat broadcast — push a message to all connected FUME clients via WebSocket
    function broadcast(message) {
        const payload = JSON.stringify({
            type: 'server_broadcast',
            data: { message, timestamp: Math.floor(Date.now() / 1000) },
        });
        let sent = 0;
        wss.clients.forEach(c => { if (c.readyState === 1) { c.send(payload); sent++; } });
        return sent;
    }
    adminRouter.post('/broadcast', (req, res) => {
        const message = (req.body?.message || '').trim();
        if (!message) return res.json({ success: false, error: 'Empty message' });
        res.json({ success: true, sent: broadcast(message) });
    });

    let runCommand;
    adminRouter.post('/console', (req, res, next) => {
        const line = req.body?.line;
        if (typeof line !== 'string' || /[\r\n]/.test(line))
            return res.status(400).json({ success: false, error: 'line must be one line of text' });
        // 'close' also fires for a client that left, so it cannot call off a stop.
        const source = { admin: req.admin, after: (fn) => (res.closed ? fn() : res.once('close', fn)) };
        runCommand(line, source).then((output) => res.json({ success: true, output }), next);
    });

    // Last, so that it sees what every game route passes on.
    adminRouter.use('/depots/:appid', (err, req, res, next) => next(safeAppid(req.params.appid) ? lostDrive(err, req.params.appid) : err));

    app.use('/admin/api', adminRouter);

    app.get('/', (req, res) => {
        const p = server.address()?.port;
        res.json({ app: 'FUME Server', version: '2.0.0', node: true, port: p,
                   ws: `ws://localhost:${p}/ws` });
    });

    app.use((err, req, res, next) => {
        if (res.headersSent) return next(err);
        // A system error carries server paths and is not the client's fault.
        if (err.syscall) {
            log.error(err);
            return res.status(500).json({ success: false, error: `Server error (${err.code})` });
        }
        res.status(err.status || 400).json({ success: false, ...(err instanceof StorageUnavailable && { unavailable: true }), error: err.message || 'Bad request' });
    });

    const sessionSweep = setInterval(() => {
        users.purgeExpiredSessions();
    }, 3600 * 1000);
    sessionSweep.unref();

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '0.0.0.0', () => { server.off('error', reject); resolve(); });
    });

    const discovery = discoveryPort
        ? await startDiscovery({
            port: discoveryPort,
            httpPort: server.address().port,
            serverId: config.server_id,
            name: typeof config.server_name === 'string' && config.server_name ? config.server_name : os.hostname(),
        })
        : null;

    const verify = createVerifyJob({ dataDir, serverDir: path.join(__dirname, '..'), print: (text) => console.log(text) });

    // Pictures for the covers: a game that has one is left alone unless forced, also one uploaded while the job ran.
    const imageRow = (appid, type) => db.prepare('SELECT filename FROM depot_images WHERE appid=? AND type=?').get(appid, type);
    const depth = createDepthJob({
        serverDir: path.join(__dirname, '..'),
        print: (text) => console.log(text),
        // One push for the whole run: each one resends the list and redraws the store.
        finished: pushStoreUpdate,
        store: ({ appid, out, force }) => {
            if (!knownGame(appid) || (!force && imageRow(appid, 'depth'))) return false;
            const old = imageRow(appid, 'depth');
            const at = filesOf(appid);
            fs.renameSync(out, at(appid, 'images', 'depth.png'));
            if (old && old.filename !== 'depth.png') fs.rmSync(at(appid, 'images', path.basename(old.filename)), { force: true });
            db.prepare('INSERT OR REPLACE INTO depot_images (appid,type,filename) VALUES (?,?,?)').run(appid, 'depth', 'depth.png');
            depotMeta.write(appid);
            return true;
        },
    });
    const makeDepth = (appid, force) => {
        if (depth.running()) return 'A depth run is already running.';
        if (depth.missing()) return depth.missing();
        const games = db.prepare('SELECT appid,name FROM depots ORDER BY name COLLATE NOCASE').all().filter((g) => !appid || g.appid === appid);
        if (appid && !games.length) return `No such game: ${appid}`;
        const jobs = [];
        // Its own name each run: a stopped run cleans up after the next one has started.
        const temp = `depth.${Date.now().toString(36)}.tmp.png`;
        const off = new Set(storage.unavailableAppids());
        for (const g of games) {
            if (off.has(g.appid)) {
                if (appid) return `${g.name}: Game storage is unavailable.`;
                continue;
            }
            let at;
            try { at = filesOf(g.appid); }
            catch (e) {
                if (!(e instanceof StorageUnavailable)) throw e;
                if (appid) return `${g.name}: ${e.message}.`;
                continue;
            }
            const row = imageRow(g.appid, 'cover');
            const cover = row && at(g.appid, 'images', path.basename(row.filename));
            if (!cover || !fs.existsSync(cover)) {
                if (appid) return `${g.name} has no cover.`;
            } else if (!force && imageRow(g.appid, 'depth')) {
                if (appid) return `${g.name} already has a depth picture. To redo it: depth ${appid} force`;
            } else jobs.push({ appid: g.appid, name: g.name, cover, out: at(g.appid, 'images', temp), force });
        }
        return jobs.length ? depth.start(jobs) : 'Nothing to do.';
    };

    async function close() {
        verify.kill();
        depth.kill();
        clearInterval(beat);
        clearInterval(sessionSweep);
        clearInterval(storageCheck);
        await discovery?.close();
        for (const c of wss.clients) c.terminate();
        await new Promise(r => wss.close(r));
        server.closeAllConnections?.();
        await new Promise(r => server.close(r));
        db.close();
    }

    let stopHook = () => close();
    const running = {
        port: server.address().port, discoveryPort: discovery ? discovery.port : null, db, dataDir,
        needsConsoleAdmin: users.needsConsoleAdmin(), close,
        users, deleteDepot, importDepots, broadcast, clientCount: () => wsClients.size,
        onStop: (fn) => { stopHook = fn; },
        verify,
        depth, makeDepth,
        maintenance: () => settings.maintenance,
        setMaintenance: (message) => {
            saveSettings(dataDir, { maintenance: message });
            settings.maintenance = message;
            if (!message) return;
            broadcast(message);
            for (const res of archives) res.destroy();
        },
        players: () => [...wsClients].map((ws) => ws.player),
        disconnect: (userId) => {
            const theirs = [...wsClients].filter((ws) => ws.player.userId === userId);
            for (const ws of theirs) ws.terminate();
            return theirs.length;
        },
        updater, pushNews,
        storage, addLocation, removeLocation, checkStorage, formatBytes: fmtBytes,
        depots: () => db.prepare('SELECT * FROM depots ORDER BY name COLLATE NOCASE').all().map(depotRow),
        setActive: (appid, on) => {
            db.prepare('UPDATE depots SET is_active=? WHERE appid=?').run(on ? 1 : 0, appid);
            log.info(`Game changed: ${appid}`);
            gameChanged(appid);
        },
    };
    runCommand = createCommands(running, { stop: () => stopHook() });
    running.console = runCommand;
    return running;
}

module.exports = { createApp, initSchema, safeAppid, parseRange };
