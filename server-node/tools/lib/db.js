'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { isHash, listPath } = require('./format');

const isDir = p => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
const isFile = p => fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true;

// serverDir holds the server's data folder; the entry works it out, as this file's __dirname means nothing once the tool is one bundled script.
function resolveDataDir(flag, env, serverDir) {
    return path.resolve(flag || env.DATA_DIR || path.join(serverDir, 'data'));
}

// Node 22 and 24 print an ExperimentalWarning when node:sqlite loads; scripts reading our output do not want it.
function loadSqlite() {
    const { emitWarning } = process;
    process.emitWarning = (warning, ...rest) => {
        if ((typeof rest[0] === 'string' ? rest[0] : rest[0]?.type) !== 'ExperimentalWarning') emitWarning.call(process, warning, ...rest);
    };
    try { return require('node:sqlite'); } finally { process.emitWarning = emitWarning; }
}

// A WAL database that is read-only still creates its -wal and -shm files when none exist, which would write into the
// data folder of a stopped server. Without them no server holds the database, so it is read as immutable instead
// (a path SQLite cannot express as a URI, a network share for one, takes the normal way).
function openDb(dataDir, { write }) {
    const hint = 'use --data <folder> or set DATA_DIR';
    if (!isDir(dataDir)) throw new Error(`data folder not found: ${dataDir} (${hint})`);
    const file = path.join(dataDir, 'fume.db');
    if (!isFile(file)) throw new Error(`no fume.db in ${dataDir}, so this is not a FUME data folder (${hint})`);
    const { DatabaseSync } = loadSqlite();
    if (!write && !fs.existsSync(`${file}-wal`) && !fs.existsSync(`${file}-shm`)) {
        try { return new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, { readOnly: true }); } catch {}
    }
    return new DatabaseSync(file, { readOnly: !write });
}

// A running server keeps fume.db open in WAL mode (both servers do), and then taking the exclusive lock fails as busy; once
// taken it outlives the COMMIT, so a server cannot start under a repair either. Proven against a real server in
// test/verify-repair.test.js. A database outside WAL mode holds no lock while idle and would not be noticed.
function lockForRepair(db) {
    try { db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT'); }
    catch (e) {
        if ((e?.errcode & 0xff) === 5 || /database is locked/.test(e?.message ?? '')) throw new Error('The server is running: stop it before repairing');
        throw e;
    }
}

// Rows from node:sqlite have no prototype, which trips up deep comparisons and spreads in the callers.
function listGames(db) {
    return db.prepare(`SELECT appid, name, is_active, build_id, rar_filename, sha256, file_size, install_size
        FROM depots ORDER BY appid COLLATE NOCASE, appid`).all().map(row => ({ ...row }));
}

// The images rows by App ID, in the order depotmeta.write puts them in the metadata file.
function listImages(db) {
    const byGame = new Map();
    for (const { appid, type, filename } of db.prepare('SELECT appid, type, filename FROM depot_images ORDER BY appid, type').all()) {
        if (!byGame.has(appid)) byGame.set(appid, []);
        byGame.get(appid).push({ type, filename });
    }
    return byGame;
}

// What is on disk, not what the row claims: a game whose list or archive is gone has nothing to extract.
function kindOf(game, depotDir) {
    if (isHash(game.build_id) && isFile(listPath(depotDir, game.build_id))) return 'chunks';
    if (game.rar_filename && isFile(path.join(depotDir, path.basename(game.rar_filename)))) return 'archive';
    return 'none';
}

module.exports = { resolveDataDir, openDb, lockForRepair, listGames, listImages, kindOf };
