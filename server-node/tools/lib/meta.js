'use strict';
// What depotmeta.write (src/depotmeta.js) puts in depot.<appid>.json, byte for byte: the game row without its id and location, the images
// by type and the settings files by path. test/verify-scan-rest.test.js has the server write one and compares.
function buildMeta(db, appid) {
    const row = db.prepare('SELECT * FROM depots WHERE appid=?').get(appid);
    if (!row) throw new Error(`no game has the App ID ${appid}`);
    const { id, location_id, ...game } = row;
    const images = db.prepare('SELECT type, filename FROM depot_images WHERE appid=? ORDER BY type').all(appid);
    const files = db.prepare('SELECT path, content FROM depot_files WHERE appid=? ORDER BY path').all(appid);
    return JSON.stringify({ v: 1, game, images, files }, null, 2);
}

module.exports = { buildMeta };
