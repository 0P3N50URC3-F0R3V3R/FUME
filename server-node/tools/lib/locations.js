'use strict';
// Where each game's depot folder is. The rules are those of src/storage.js: the main folder, <data>/depots, is location "main"
// and has no row; any other one counts only while its marker file names it, so another drive at the same path is not taken for it.
const fs = require('node:fs');
const path = require('node:path');

const MARKER = '.fume-depot.json';
const MAIN_ID = 'main';

const fold = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

function readMarker(dir) {
    try { return JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8')).id; } catch { return undefined; }
}

const isUp = ({ id, path: root }) => id === MAIN_ID || readMarker(root) === id;

// Reads all it needs, so the database may be closed after it. rootOf is null for a location the database does not know;
// isAvailable looks at the drive every time, as it can go while a scan runs; the available of roots is how it was at the start.
function loadLocations(db, dataDir) {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='depot_locations'").get();
    const hasColumn = db.prepare('PRAGMA table_info(depots)').all().some((c) => c.name === 'location_id');
    const extra = hasTable ? db.prepare('SELECT id, path FROM depot_locations ORDER BY rowid').all() : [];
    const games = hasColumn ? db.prepare('SELECT appid, location_id FROM depots WHERE location_id IS NOT NULL').all() : [];

    const roots = [{ id: MAIN_ID, path: path.join(dataDir, 'depots') }, ...extra].map(({ id, path: root }) => ({ id, path: root, available: isUp({ id, path: root }) }));
    const ids = new Map(games.map((g) => [g.appid, g.location_id]));
    const idOf = (appid) => ids.get(appid) ?? MAIN_ID;
    const find = (appid) => roots.find((l) => l.id === idOf(appid));
    return {
        roots,
        idOf,
        rootOf: (appid) => find(appid)?.path ?? null,
        isAvailable: (appid) => {
            const location = find(appid);
            return Boolean(location) && isUp(location);
        },
        // Two can have one path: a missing drive keeps its recorded path when another drive gets its letter.
        byPath: (typed) => {
            const there = roots.filter((l) => fold(l.path) === fold(typed));
            return there.find((l) => l.available) ?? there[0];
        },
    };
}

module.exports = { loadLocations, MAIN_ID };
