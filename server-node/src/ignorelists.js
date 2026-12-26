'use strict';
// The named lists of what an admin leaves out when uploading a game, kept in the game's depot folder.
// The server only stores them; the admin's client applies them.
const fs = require('fs');
const path = require('path');

const SUFFIX = '_ignore_filelist.json';
const MAX_LISTS = 50;
const MAX_RULES = 2000;
const MAX_LENGTH = 500;
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9\u00b9\u00b2\u00b3]) *(\.|$)/i;

const nameOk = (n) => typeof n === 'string' && n.length >= 1 && n.length <= 64 && !/[\\/:*?"<>|\p{Cc}\p{Surrogate}]/u.test(n) && !/[. ]$/.test(n) && !DEVICE.test(n);
const rulesOk = (r) => Array.isArray(r) && r.length <= MAX_RULES && r.every((x) => typeof x === 'string' && x.length <= MAX_LENGTH);

function mountIgnoreLists(router, { db, depotPath }) {
    const fail = (res, error, code = 400) => res.status(code).json({ success: false, error });
    const folder = (appid) => depotPath(appid, 'ignorelist');
    const names = (appid) => {
        try { return fs.readdirSync(folder(appid)).filter((f) => f.endsWith(SUFFIX)).map((f) => f.slice(0, -SUFFIX.length)); } catch (e) {
            if (e.code === 'ENOENT') return [];
            throw e;
        }
    };
    const fileOf = (appid, name) => path.join(folder(appid), name + SUFFIX);
    const sameName = (appid, name) => names(appid).filter((n) => n.toLowerCase() === name.toLowerCase());
    // A damaged file is left out, so it can be saved again over.
    const read = (appid, name) => {
        try {
            const { rules } = JSON.parse(fs.readFileSync(fileOf(appid, name), 'utf8').replace(/^\uFEFF/, ''));
            return rulesOk(rules) ? [{ name, rules }] : [];
        } catch { return []; }
    };

    const route = router.route('/depots/:appid/ignorelists');
    route.all((req, res, next) => {
        if (!db.prepare('SELECT 1 FROM depots WHERE appid=?').get(req.params.appid)) return fail(res, 'Depot not found', 404);
        next();
    });
    route.get((req, res) => {
        const { appid } = req.params;
        const lists = names(appid).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1)).flatMap((n) => read(appid, n));
        res.json({ success: true, lists });
    });
    route.put((req, res) => {
        const { appid } = req.params;
        const { name, rules } = req.body || {};
        if (!nameOk(name)) return fail(res, 'Bad list name');
        if (!rulesOk(rules)) return fail(res, `At most ${MAX_RULES} rules of up to ${MAX_LENGTH} characters`);
        const old = sameName(appid, name);
        if (!old.length && names(appid).length >= MAX_LISTS) return fail(res, `At most ${MAX_LISTS} lists per game`);
        fs.mkdirSync(folder(appid), { recursive: true });
        const temp = fileOf(appid, name) + '.tmp';
        fs.writeFileSync(temp, JSON.stringify({ v: 1, rules }, null, 2));
        for (const n of old) fs.rmSync(fileOf(appid, n), { force: true });
        fs.renameSync(temp, fileOf(appid, name));
        res.json({ success: true });
    });
    route.delete((req, res) => {
        const { appid } = req.params;
        const { name } = req.body || {};
        if (!nameOk(name)) return fail(res, 'Bad list name');
        for (const n of sameName(appid, name)) fs.rmSync(fileOf(appid, n), { force: true });
        res.json({ success: true });
    });
}

module.exports = { mountIgnoreLists };
