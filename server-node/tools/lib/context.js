'use strict';
// The one place the scan context is built, for scan and for the re-check after a repair. A scan with a part missing from
// it would skip the checks that need it and call the game clean, so a missing part is an error here.
const path = require('node:path');
const { listGames, listImages } = require('./db');
const { safeAppid } = require('./format');
const { loadLocations } = require('./locations');
const { buildMeta } = require('./meta');

const same = (a, b) => a.toLowerCase() === b.toLowerCase();

// games are the rows to scan; all are the rows of every game, as depots differing only in case share a folder. images and
// meta are what the database says (read before it is closed): the image rows by App ID, and depot.<appid>.json as it
// would be written now for every game to scan. locations is what loadLocations answers.
function makeContext({ dataDir, locations, all, games, images, meta }) {
    const parts = { dataDir, locations, all, games, images, meta };
    const absent = Object.keys(parts).filter((key) => parts[key] === undefined || parts[key] === null);
    if (absent.length) throw new Error(`the scan context is missing ${absent.join(', ')}`);
    if (typeof dataDir !== 'string' || !Array.isArray(all) || !Array.isArray(games) || !(images instanceof Map) || !(meta instanceof Map))
        throw new Error('the scan context has parts of the wrong kind: dataDir is a string, all and games arrays, images and meta maps');
    for (const game of games) {
        if (safeAppid(game.appid) && !meta.has(game.appid)) throw new Error(`the scan context has no meta for the game ${game.appid}`);
    }

    const folders = new Map();
    for (const g of all) {
        const folder = `${locations.idOf(g.appid)}/${g.appid.toLowerCase()}`;
        folders.set(folder, (folders.get(folder) ?? 0) + 1);
    }
    const shared = new Set([...folders].filter(([, n]) => n > 1).map(([folder]) => folder.slice(folder.indexOf('/') + 1)));
    const depotDir = (appid) => {
        if (!safeAppid(appid)) throw new Error(`not a safe App ID: ${appid}`);
        const root = locations.rootOf(appid);
        if (root === null) throw new Error(`the depot location of ${appid} is not known`);
        return path.join(root, appid);
    };
    return { dataDir, locations, depotDir, shared, all, images, meta };
}

// Reads everything from an open database and leaves it open: a scan closes it before the long part, a repair keeps it.
function readContext(db, dataDir, app = []) {
    if (!db) throw new Error('readContext needs an open database');
    const all = listGames(db);
    const games = app.length ? all.filter((g) => app.some((a) => same(a, g.appid))) : all;
    for (const a of app) {
        if (!games.some((g) => same(a, g.appid))) throw new Error(`no game has the App ID ${a}`);
    }
    const images = listImages(db);
    const meta = new Map(games.filter((g) => safeAppid(g.appid)).map((g) => [g.appid, buildMeta(db, g.appid)]));
    return { ctx: makeContext({ dataDir, locations: loadLocations(db, dataDir), all, games, images, meta }), games };
}

module.exports = { makeContext, readContext };
