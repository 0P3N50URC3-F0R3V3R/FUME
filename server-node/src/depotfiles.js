'use strict';

const MAX_FILES = 30;
const MAX_BYTES = 262144;
const MAX_PATH = 260;
const EXTENSIONS = /\.(ini|json|txt|cfg|bat|cmd)$/i;
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9\u00b9\u00b2\u00b3]) *(\.|$)/i;

// An empty first segment is a leading slash; a segment ending in a dot covers "..".
const badSegments = p => /[:\p{Cc}]/u.test(p) || p.split(/[\\/]/).some(s => !s || /[. ]$/.test(s) || DEVICE.test(s));

function pathError(p) {
    if (typeof p !== 'string' || !p || p.length > MAX_PATH) return `"path" must be a string of 1 to ${MAX_PATH} characters`;
    if (badSegments(p))
        return '"path" must be a relative file path, without ":", "..", empty names, device names or names ending in a dot or space';
    if (!EXTENSIONS.test(p)) return '"path" must end in .ini, .json, .txt, .cfg, .bat or .cmd';
    return null;
}

function fileError(path, content) {
    const bad = pathError(path);
    if (bad) return bad;
    if (typeof content !== 'string' || /[\0\p{Surrogate}]/u.test(content)) return '"content" must be UTF-8 text without NUL';
    if (Buffer.byteLength(content) > MAX_BYTES) return `"content" must be at most ${MAX_BYTES} bytes`;
    return null;
}

// '' means none, '.' the archive root.
function dirError(p) {
    if (p === '' || p === '.' || (typeof p === 'string' && p.length <= MAX_PATH && !badSegments(p))) return null;
    return 'nemir_settings_path: must be a folder relative to the install folder, without "..", ":", empty names, device names or names ending in a dot or space, or empty';
}

function listFiles(db, appid) {
    return db.prepare('SELECT path, content FROM depot_files WHERE appid=? ORDER BY path').all(appid);
}

function mountDepotFiles(router, { db, onChange }) {
    const fail = (res, error, code = 400) => res.status(code).json({ success: false, error });
    const slashed = p => p.replace(/\\/g, '/');
    // The column's NOCASE only folds ASCII; Windows file names fold the rest too.
    const sameName = (files, p) => files.find(f => f.path.toLowerCase() === p.toLowerCase());
    const remove = (appid, p) => db.prepare('DELETE FROM depot_files WHERE appid=? AND path=?').run(appid, p);

    const route = router.route('/depots/:appid/files');
    route.all((req, res, next) => {
        if (!db.prepare('SELECT 1 FROM depots WHERE appid=?').get(req.params.appid)) return fail(res, 'Depot not found', 404);
        next();
    });
    route.get((req, res) => res.json({ success: true, files: listFiles(db, req.params.appid) }));
    route.put((req, res) => {
        const { appid } = req.params;
        const { path, content } = req.body || {};
        const error = fileError(path, content);
        if (error) return fail(res, error);
        const stored = slashed(path);
        const files = listFiles(db, appid);
        const old = sameName(files, stored);
        if (!old && files.length >= MAX_FILES) return fail(res, `At most ${MAX_FILES} files per game`);
        db.transaction(() => {
            if (old) remove(appid, old.path);
            db.prepare('INSERT INTO depot_files (appid,path,content) VALUES (?,?,?)').run(appid, stored, content);
        })();
        onChange(appid);
        res.json({ success: true });
    });
    route.delete((req, res) => {
        const { appid } = req.params;
        const { path } = req.body || {};
        const error = pathError(path);
        if (error) return fail(res, error);
        const old = sameName(listFiles(db, appid), slashed(path));
        if (old) remove(appid, old.path);
        onChange(appid);
        res.json({ success: true });
    });
}

module.exports = { MAX_FILES, badSegments, fileError, dirError, listFiles, mountDepotFiles };
