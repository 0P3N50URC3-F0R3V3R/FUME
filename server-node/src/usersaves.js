'use strict';

// Players' save backups: one opaque blob per account and game, plus the one before it. Never unpacked here.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const log = require('./log');

const MB = 1024 * 1024;

function createUserSaves({ db, dataDir, maxUploadMb, maxAccountMb, maxTotalMb }) {
    const dir = path.join(dataDir, 'saves');
    const maxUpload = maxUploadMb * MB;
    const quota = maxAccountMb * MB;
    const totalQuota = maxTotalMb * MB;
    const uploading = new Set();
    fs.mkdirSync(dir, { recursive: true });

    // Newest first: [current, previous].
    const rows = (userId, appid) =>
        db.prepare('SELECT * FROM user_saves WHERE user_id=? AND appid=? COLLATE NOCASE ORDER BY id DESC').all(userId, appid);

    function drop(list) {
        for (const r of list) {
            db.prepare('DELETE FROM user_saves WHERE id=?').run(r.id);
            try { fs.rmSync(path.join(dir, path.basename(r.file)), { force: true }); }
            catch (e) { log.warn(`Could not delete an old save file (${e.code})`); }
        }
    }

    const removeUser = (userId) => drop(db.prepare('SELECT * FROM user_saves WHERE user_id=?').all(userId));

    // Unfinished uploads, files without a record and saves of accounts that are gone.
    function sweep() {
        drop(db.prepare('SELECT * FROM user_saves WHERE user_id NOT IN (SELECT id FROM users)').all());
        const known = new Set(db.prepare('SELECT file FROM user_saves').all().map((r) => r.file));
        for (const name of fs.readdirSync(dir)) {
            if (/\.(sav|part)$/.test(name) && !known.has(name)) fs.rmSync(path.join(dir, name), { force: true });
        }
    }
    sweep();

    const view = (r) => (r ? { id: r.id, size: r.size, created_at: r.created_at } : null);

    // The rest of the body is read and thrown away, so the client gets the answer instead of a broken connection.
    function refuse(req, res, status, error) {
        const answer = () => res.status(status).json({ success: false, error });
        if (req.complete) return answer();
        req.once('end', answer);
        req.resume();
    }

    const sum = (list) => list.reduce((n, r) => n + r.size, 0);
    // Why a save of this size does not fit, or null. Games that are gone do not count against the player.
    function full(userId, appid, size) {
        const replaced = sum(rows(userId, appid).slice(1));
        const used = db.prepare(`SELECT COALESCE(SUM(size), 0) AS n FROM user_saves WHERE user_id=?
            AND appid COLLATE NOCASE IN (SELECT appid FROM depots)`).get(userId).n;
        if (used - replaced + size > quota) return `Your save storage on the server is full (${maxAccountMb} MB)`;
        const all = db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM user_saves').get().n;
        return all - replaced + size > totalQuota ? 'The save storage of the server is full' : null;
    }

    async function receive(req, res, user, appid) {
        const tooLarge = () => refuse(req, res, 413, `Save is larger than the server accepts (${maxUploadMb} MB)`);
        const declared = Number(req.headers['content-length']) || 0;
        if (declared > maxUpload) return tooLarge();
        const noRoom = full(user.id, appid, declared);
        if (noRoom) return refuse(req, res, 413, noRoom);
        // Parts of parallel uploads would all be on disk before any of them is checked.
        if (uploading.has(user.id)) return refuse(req, res, 429, 'Another save of yours is still uploading');
        uploading.add(user.id);
        const part = path.join(dir, crypto.randomBytes(16).toString('hex') + '.part');
        let size = 0;
        const count = new Transform({
            transform(chunk, _enc, done) {
                size += chunk.length;
                // Beyond the limit nothing more is written.
                done(null, size > maxUpload ? undefined : chunk);
            },
        });
        try {
            await pipeline(req, count, fs.createWriteStream(part, { flags: 'wx' }));
            if (size > maxUpload) return tooLarge();
            if (!size) return res.status(400).json({ success: false, error: 'Empty save' });
            // No await from here to the insert, so concurrent uploads cannot pass the cap together.
            const error = full(user.id, appid, size);
            if (error) return res.status(413).json({ success: false, error });
            const replaced = rows(user.id, appid).slice(1);
            const file = crypto.randomBytes(16).toString('hex') + '.sav';
            fs.renameSync(part, path.join(dir, file));
            db.prepare('INSERT INTO user_saves (user_id,appid,file,size,created_at) VALUES (?,?,?,?,?)')
              .run(user.id, appid, file, size, Math.floor(Date.now() / 1000));
            drop(replaced);
            res.json({ success: true, save: view(rows(user.id, appid)[0]) });
        } finally {
            fs.rmSync(part, { force: true });
            uploading.delete(user.id);
        }
    }

    function mount(app, { sessionOf, safeAppid, limit }) {
        const auth = (req, res, next) => {
            req.player = sessionOf(req);
            if (!req.player) return refuse(req, res, 401, 'Sign in required');
            if (!safeAppid(req.params.appid)) return refuse(req, res, 400, 'Invalid appid');
            next();
        };

        app.get('/api/saves/:appid', limit, auth, (req, res) => {
            const [current, previous] = rows(req.player.id, req.params.appid);
            res.json({ success: true, current: view(current), previous: view(previous) });
        });

        app.get('/api/saves/:appid/data', limit, auth, (req, res) => {
            const row = rows(req.player.id, req.params.appid)[req.query.which === 'previous' ? 1 : 0];
            if (!row) return res.status(404).json({ success: false, error: 'No save on the server' });
            res.set({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
            res.sendFile(path.basename(row.file), { root: dir }, (err) => {
                if (err && !res.headersSent) res.status(404).json({ success: false, error: 'No save on the server' });
            });
        });

        app.put('/api/saves/:appid', limit, auth, (req, res, next) => {
            const { appid } = req.params;
            if (!db.prepare('SELECT 1 FROM depots WHERE appid=?').get(appid)) return refuse(req, res, 404, 'Game not found');
            receive(req, res, req.player, appid).catch(next);
        });
    }

    return { mount, removeUser };
}

module.exports = { createUserSaves };
