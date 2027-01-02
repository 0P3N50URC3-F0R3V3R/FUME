'use strict';

// depots/<appid>/depot.<appid>.json holds everything the database knows about a game, so a copied depot
// folder is a complete backup. On the way back in it is untrusted input.

const fs   = require('fs');
const path = require('path');
const { metaFile, writeTemp, verifyBuild } = require('./builds');
const { MAX_FILES, fileError, dirError, listFiles } = require('./depotfiles');
const { normalizeJsonField } = require('./manifest');
const { depotPathIn, StorageUnavailable, MAIN_ID } = require('./storage');
const log = require('./log');

const VERSION = 1;
const MAX_META_BYTES = 64 * 1024 * 1024;

const text  = v => typeof v === 'string';
const count = v => Number.isSafeInteger(v) && v >= 0;
const flag  = v => v === 0 || v === 1;
const hash  = v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

// A bad value in one of these refuses the game; elsewhere it is reset, as the admin routes and old data do not
// keep every number sensible and the backup must still come back.
const STRICT = ['gbe_settings_path', 'nemir_settings_path', 'rar_filename', 'build_id',
    'launch_commands_json', 'install_steps_json', 'save_paths_json'];

// The only names that reach SQL. null is always allowed.
const COLUMNS = {
    version: text, description: text, dev: text, genre: text, multiplayer_type: text, creators: text,
    collection: text, engine: text, gbe_settings_path: text, nemir_settings_path: text, rar_filename: text,
    launch_commands_json: text, install_steps_json: text, save_paths_json: text,
    release_year: Number.isSafeInteger, upload_date: count, file_size: count, install_size: count,
    is_active: flag, multiplayer: flag, gbe_offline: flag, kind: v => v === 'game' || v === 'tool',
    gbe_listen_port: v => count(v) && v <= 65535,
    sha256: hash, build_id: hash,
};

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const check = (ok, reason) => { if (!ok) throw new Error(reason); };

function createDepotMeta({ db, depotPath, storage, safeAppid, safeImageType, safeImageName }) {
    // A game being imported has no row yet, so its readers take the path function of the root being scanned.
    const isFile = (at, ...parts) => !!fs.statSync(at(...parts), { throwIfNoEntry: false })?.isFile();

    // Never throws: the change it records has already happened.
    function write(appid) {
        try {
            const row = db.prepare('SELECT * FROM depots WHERE appid=?').get(appid);
            // A request that outlived a delete must not bring the file back.
            if (!row || !safeAppid(appid)) return;
            const { id, location_id, ...game } = row;
            const images = db.prepare('SELECT type, filename FROM depot_images WHERE appid=? ORDER BY type').all(appid);
            const target = metaFile(depotPath, appid);
            const temp = writeTemp(target, JSON.stringify({ v: VERSION, game, images, files: listFiles(db, appid) }, null, 2), () => storage.rootOf(appid));
            try { fs.renameSync(temp, target); }
            catch (e) { fs.rmSync(temp, { force: true }); throw e; }
        } catch (e) {
            log.warn(`Could not write the metadata file of ${appid}: ${e.message}`);
        }
    }

    function writeAll(location) {
        const offline = new Set(storage.unavailableAppids());
        for (const { appid, location_id } of db.prepare('SELECT appid, location_id FROM depots').all()) {
            if (!offline.has(appid) && (location === undefined || location_id === location)) write(appid);
        }
    }

    function readMeta(at, folder) {
        const wanted = `depot.${folder.toLowerCase()}.json`;
        const name = fs.readdirSync(at(folder)).find(n => n.toLowerCase() === wanted);
        check(name, `no depot.${folder}.json`);
        const file = at(folder, name);
        check(fs.statSync(file).size <= MAX_META_BYTES, `${name} is too large`);
        let meta;
        try { meta = JSON.parse(fs.readFileSync(file, 'utf8')); }
        catch (e) { throw e.syscall ? e : new Error(`${name} is not valid JSON`); }
        check(isObject(meta) && meta.v === VERSION && isObject(meta.game) && Array.isArray(meta.images) && Array.isArray(meta.files),
            `${name} is not a FUME depot file of version ${VERSION}`);
        return meta;
    }

    function readGame(folder, game, notes) {
        const { appid, name } = game;
        check(safeAppid(appid) && appid.toLowerCase() === folder.toLowerCase(), 'the App ID does not match the folder');
        check(text(name) && name, 'the name is missing');
        const row = { appid, name };
        for (const [column, valid] of Object.entries(COLUMNS)) {
            let value = game[column];
            if (value === undefined) continue;
            if (value !== null && !valid(value)) {
                check(!STRICT.includes(column), `bad value for ${column}`);
                notes.push(`bad value for ${column}: reset`);
                if (column === 'is_active') row.is_active = 0;
                continue;
            }
            if (value !== null) {
                const normal = normalizeJsonField(column, value);
                check(!normal.error, normal.error);
                value = normal.value;
            }
            row[column] = value;
        }
        const badDir = row.nemir_settings_path ? dirError(row.nemir_settings_path) : null;
        check(!badDir, badDir);
        return row;
    }

    function readImages(at, folder, list, notes) {
        const types = new Set();
        return list.filter((image) => {
            const { type, filename } = isObject(image) ? image : {};
            check(safeImageType(type) && safeImageName(filename) && !types.has(type), 'bad image entry');
            types.add(type);
            const found = isFile(at, folder, 'images', filename);
            if (!found) notes.push(`the image ${filename} is missing`);
            return found;
        });
    }

    function readFiles(list) {
        check(list.length <= MAX_FILES, `more than ${MAX_FILES} settings files`);
        const names = new Set();
        return list.map((file) => {
            const { path: rel, content } = isObject(file) ? file : {};
            const error = fileError(rel, content);
            check(!error, `settings file: ${error}`);
            const stored = rel.replace(/\\/g, '/');
            check(!names.has(stored.toLowerCase()), `settings file given twice: ${stored}`);
            names.add(stored.toLowerCase());
            return { path: stored, content };
        });
    }

    // A game whose files did not all arrive is added without them and out of the store.
    function dropIncomplete(at, folder, row, notes) {
        if (row.rar_filename) {
            const archive = row.rar_filename;
            check(path.basename(archive) === archive && !/[\\/:\0]/.test(archive), 'bad archive file name');
            if (!isFile(at, folder, archive)) {
                Object.assign(row, { rar_filename: '', sha256: null, file_size: 0, is_active: 0 });
                notes.push(`the archive ${archive} is missing: imported hidden`);
            }
        }
        if (!row.build_id) return;
        const { error, installSize, fileSize } = verifyBuild(at, folder, row.build_id);
        if (error) {
            Object.assign(row, { build_id: null, install_size: 0, file_size: 0, is_active: 0 });
            notes.push(`the build is incomplete (${error}): imported hidden, without a build`);
        } else {
            Object.assign(row, { install_size: installSize, file_size: fileSize });
        }
    }

    function importOne(at, folder, location) {
        const meta = readMeta(at, folder);
        const notes = [];
        const row = readGame(folder, meta.game, notes);
        const images = readImages(at, folder, meta.images, notes);
        const files = readFiles(meta.files);
        dropIncomplete(at, folder, row, notes);
        row.location_id = location === MAIN_ID ? null : location;

        // A drive that went away looks like missing files, which must not be recorded.
        if (!storage.isAvailable(location)) throw new StorageUnavailable();

        const { appid } = row;
        const columns = Object.keys(row);
        db.transaction(() => {
            db.prepare(`INSERT INTO depots (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...Object.values(row));
            for (const table of ['depot_images', 'depot_files']) db.prepare(`DELETE FROM ${table} WHERE appid=?`).run(appid);
            for (const { type, filename } of images) db.prepare('INSERT INTO depot_images (appid,type,filename) VALUES (?,?,?)').run(appid, type, filename);
            for (const file of files) db.prepare('INSERT INTO depot_files (appid,path,content) VALUES (?,?,?)').run(appid, file.path, file.content);
        })();
        return { appid, name: row.name, notes };
    }

    // Adds the games whose folder has no row yet; an existing game is never touched.
    function importAll() {
        const imported = [];
        const skipped = [];
        // A system error's message carries server paths.
        const skip = (folder, e) => skipped.push({ folder, reason: e.syscall ? `cannot be read (${e.code})` : e.message });
        for (const { id, path: root } of storage.availableRoots()) {
            const at = (...parts) => depotPathIn(root, ...parts);
            let folders;
            try { folders = fs.readdirSync(root); }
            catch (e) { skip(root, e); continue; }
            for (const folder of folders) {
                // Dot names are what a delete moved aside.
                if (folder.startsWith('.')) continue;
                try {
                    if (!fs.statSync(at(folder), { throwIfNoEntry: false })?.isDirectory()) continue;
                    check(safeAppid(folder), 'not a valid App ID');
                    if (db.prepare('SELECT 1 FROM depots WHERE appid=? COLLATE NOCASE').get(folder)) {
                        check(storage.locationOf(folder) === id, 'the game is in another depot location');
                        continue;
                    }
                    imported.push(importOne(at, folder, id));
                } catch (e) {
                    skip(folder, e);
                }
            }
        }
        for (const g of imported) log.info(`Game imported: ${g.appid} ${JSON.stringify(g.name)}${g.notes.map(n => `; ${n}`).join('')}`);
        for (const s of skipped) log.warn(`Not imported: ${s.folder}: ${s.reason}`);
        return { imported, skipped };
    }

    return { write, writeAll, importAll };
}

module.exports = { createDepotMeta };
