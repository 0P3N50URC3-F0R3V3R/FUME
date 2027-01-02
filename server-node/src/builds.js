'use strict';

const express = require('express');
const fs      = require('fs');
const path    = require('path');
const crypto  = require('crypto');
const zlib    = require('zlib');
const { promisify } = require('util');
const { badSegments } = require('./depotfiles');
const { depotPathIn } = require('./storage');
const log = require('./log');

// The format and its list rules belong to client-electron/game/chunks.js; the server package has no client code.
const CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_FILES = 200000;
const MAX_DEPTH = 64;
const MAX_LIST_BYTES = 64 * 1024 * 1024;
const MAX_HASHES = 5000;
const HASH = /^[0-9a-f]{64}$/;

const TRASH = '.trash-';

const decompress = promisify(zlib.zstdDecompress);
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const isHash = v => typeof v === 'string' && HASH.test(v);

function listError(value) {
    const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
    if (!isObject(value)) return 'not an object';
    if (value.v !== 1) return 'unknown version';
    if (value.chunk_size !== CHUNK_SIZE) return 'wrong chunk_size';
    if (!Array.isArray(value.dirs)) return 'dirs is not an array';
    if (!Array.isArray(value.files)) return 'files is not an array';
    if (value.dirs.length > MAX_FILES) return 'too many dirs';
    if (value.files.length > MAX_FILES) return 'too many files';

    // A tree of lower-cased names, null marking a file.
    const tree = new Map();
    const add = (rel, isFile) => {
        if (typeof rel !== 'string' || badSegments(rel) || /[\\<>"|?*]/.test(rel)) return 'path is not allowed';
        const parts = rel.toLowerCase().split('/');
        if (parts.length > MAX_DEPTH) return 'path is too deep';
        const name = parts.pop();
        let node = tree;
        for (const part of parts) {
            if (!node.has(part)) node.set(part, new Map());
            node = node.get(part);
            if (!node) return `path is both a file and a folder: ${rel}`;
        }
        const found = node.get(name);
        if (isFile) {
            if (found === null) return `duplicate path: ${rel}`;
            if (found) return `path is both a file and a folder: ${rel}`;
            node.set(name, null);
        } else {
            if (found === null) return `path is both a file and a folder: ${rel}`;
            if (!found) node.set(name, new Map());
        }
        return null;
    };

    for (const dir of value.dirs) {
        const error = add(dir, false);
        if (error) return error;
    }
    for (const file of value.files) {
        if (!isObject(file)) return 'file is not an object';
        const { path: rel, size, chunks } = file;
        const error = add(rel, true);
        if (error) return error;
        if (!Number.isSafeInteger(size) || size < 0) return `bad size: ${rel}`;
        if (!Array.isArray(chunks)) return `chunks is not an array: ${rel}`;
        if (chunks.length !== Math.ceil(size / CHUNK_SIZE)) return `wrong chunk count: ${rel}`;
        for (const chunk of chunks) {
            if (!Array.isArray(chunk) || chunk.length !== 3) return `bad chunk: ${rel}`;
            const [hash, stored, zstd] = chunk;
            if (!isHash(hash)) return `bad chunk hash: ${rel}`;
            if (!Number.isInteger(stored) || stored <= 0 || stored > CHUNK_SIZE) return `bad chunk stored size: ${rel}`;
            if (zstd !== 0 && zstd !== 1) return `bad chunk zstd flag: ${rel}`;
        }
    }
    return null;
}

const chunkName = (hash, zstd) => `${hash}.${zstd ? 'z' : 'r'}`;
const chunkFile = (depotPath, appid, hash, zstd) => depotPath(appid, 'chunks', hash.slice(0, 2), chunkName(hash, zstd));
// A zstd frame need not say how long its content is, so the length measured on upload is kept beside the chunk.
const lengthFile = (depotPath, appid, hash) => depotPath(appid, 'chunks', hash.slice(0, 2), `${hash}.n`);
const listFile = (depotPath, appid, build) => depotPath(appid, `build.${build}.json`);
const OLD_LIST = /^build\.[0-9a-f]{64}\.json(\.[0-9a-f]{12}\.tmp)?$/;
// Per appid, as depots differing only in case share a folder.
const metaFile = (depotPath, appid) => depotPath(appid, `depot.${appid}.json`);

const absent = e => { if (e.code === 'ENOENT') return null; throw e; };

function recordedLength(file) {
    try {
        const text = fs.readFileSync(file, 'utf8');
        return /^\d+$/.test(text) ? Number(text) : null;
    } catch (e) { return absent(e); }
}

function findChunk(depotPath, appid, hash) {
    for (const zstd of [1, 0]) {
        const file = chunkFile(depotPath, appid, hash, zstd);
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        // A crash can leave an empty file behind: it counts as absent, so the next upload replaces it.
        if (stat?.size) return { file, size: stat.size, zstd, length: zstd ? recordedLength(lengthFile(depotPath, appid, hash)) : stat.size };
    }
    return null;
}

// Synchronous, so no read is open while a finish rewrites the same list: Windows can refuse that rename.
function readBuild(depotPath, appid, build) {
    try { return fs.readFileSync(listFile(depotPath, appid, build)); } catch (e) { return absent(e); }
}

// Streamed, so a client that does not read its answers holds no whole chunks in memory.
async function openChunk(depotPath, appid, hash) {
    const found = findChunk(depotPath, appid, hash);
    const handle = found ? await fs.promises.open(found.file, 'r').catch(absent) : null;
    return handle && { length: found.size, stream: handle.createReadStream() };
}

// `there` throws when the game's drive is gone: making its folders anew would put them on the drive below it.
function writeTemp(target, data, there) {
    there();
    const temp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try { fs.writeFileSync(temp, data); }
    catch (e) { fs.rmSync(temp, { force: true }); throw e; }
    return temp;
}

// The switch has already happened, so nothing here may fail the request.
function discard(file) {
    try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') log.error('Could not delete', file, e.message); }
}

function entries(dir) {
    try { return fs.readdirSync(dir); }
    catch (e) {
        if (e.code !== 'ENOENT') log.error('Could not list', dir, e.message);
        return [];
    }
}

// What a list that passed listError says against the chunks on disk.
function checkList(depotPath, appid, list) {
    const used = new Map();
    const missing = new Set();
    let installSize = 0;
    let uneven;
    for (const file of list.files) {
        installSize += file.size;
        file.chunks.forEach(([hash, stored, zstd], i) => {
            if (!used.has(hash)) used.set(hash, findChunk(depotPath, appid, hash));
            const found = used.get(hash);
            if (!found || found.size !== stored || found.zstd !== zstd || found.length === null) missing.add(hash);
            else if (found.length !== Math.min(CHUNK_SIZE, file.size - i * CHUNK_SIZE)) uneven = file.path;
        });
    }
    const fileSize = [...used.values()].reduce((sum, found) => sum + (found?.size ?? 0), 0);
    return { used, missing, uneven, installSize, fileSize };
}

// For a build that is already on disk. Chunks are not unpacked or hashed: a game can be hundreds of gigabytes.
function verifyBuild(depotPath, appid, build) {
    const stat = fs.statSync(listFile(depotPath, appid, build), { throwIfNoEntry: false });
    if (!stat?.isFile()) return { error: 'the file list is missing' };
    if (stat.size > MAX_LIST_BYTES) return { error: 'the file list is too large' };
    const data = readBuild(depotPath, appid, build);
    if (sha256(data) !== build) return { error: 'the file list does not match its name' };
    let list;
    try { list = JSON.parse(data.toString('utf8')); }
    catch { return { error: 'the file list is not JSON' }; }
    const error = listError(list);
    if (error) return { error: `bad file list: ${error}` };
    const { missing, uneven, installSize, fileSize } = checkList(depotPath, appid, list);
    if (missing.size) return { error: `${missing.size} chunk(s) are missing or have the wrong size` };
    if (uneven !== undefined) return { error: `chunk sizes do not add up: ${uneven}` };
    return { installSize, fileSize };
}

// Depots whose appids differ only in case share one folder on Windows: what their builds use stays. Null when a
// build of theirs cannot be read, so nothing is deleted.
function sharedFolder(db, depotPath, appid) {
    const keep = { chunks: new Set(), lists: new Set() };
    for (const other of db.prepare('SELECT appid, build_id FROM depots WHERE appid=? COLLATE NOCASE AND appid!=?').all(appid, appid)) {
        if (!other.build_id) continue;
        keep.lists.add(path.basename(listFile(depotPath, other.appid, other.build_id)));
        let files;
        try { ({ files } = JSON.parse(readBuild(depotPath, other.appid, other.build_id))); }
        catch { files = null; }
        if (!Array.isArray(files)) {
            log.error(`Keeping every chunk of ${appid}: the build of ${other.appid} cannot be read`);
            return null;
        }
        for (const file of files) {
            for (const [hash, , zstd] of file.chunks) {
                keep.chunks.add(chunkName(hash, zstd));
                if (zstd) keep.chunks.add(`${hash}.n`);
            }
        }
    }
    return keep;
}

function dropUnused(depotPath, appid, build, used, shared) {
    if (!shared) return;
    const current = path.basename(listFile(depotPath, appid, build));
    for (const name of entries(depotPath(appid))) {
        if (name !== current && OLD_LIST.test(name) && !shared.lists.has(name)) discard(depotPath(appid, name));
    }
    const keep = new Set(shared.chunks);
    for (const [hash, { zstd }] of used) {
        keep.add(chunkName(hash, zstd));
        if (zstd) keep.add(`${hash}.n`);
    }
    const root = depotPath(appid, 'chunks');
    for (const sub of entries(root)) {
        for (const name of entries(path.join(root, sub))) {
            if (!keep.has(name)) discard(path.join(root, sub, name));
        }
    }
}

// Depots differing only in case share a folder, so then only what the others do not use goes.
function removeDepotFiles(db, root, appid) {
    // The row may be gone by now, and with it the record of where the game is.
    const depotPath = (...parts) => depotPathIn(root, ...parts);
    const sibling = db.prepare('SELECT 1 FROM depots WHERE appid=? COLLATE NOCASE AND appid!=?').get(appid, appid);
    if (sibling) return dropUnused(depotPath, appid, '', new Map(), sharedFolder(db, depotPath, appid));
    const dir = depotPath(appid);
    // A large game takes seconds to delete, so it is moved aside and emptied without holding up other requests.
    // No appid contains a dot, so the new name can neither be served nor belong to a game.
    const aside = depotPath(`${TRASH}${appid}-${crypto.randomBytes(6).toString('hex')}`);
    try { fs.renameSync(dir, aside); }
    // A file being downloaded keeps the folder where it is.
    catch { return fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
    emptyTrash(aside);
}

function emptyTrash(dir) {
    fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 })
        .catch((e) => log.error(`Could not delete ${dir} (${e.code}); it is tried again at the next start`));
}

function sweepTrash(root) {
    for (const name of entries(root)) {
        if (name.startsWith(TRASH)) emptyTrash(path.join(root, name));
    }
}

function mountBuilds(router, { db, filesOf, onChange }) {
    const fail = (res, error, code = 400, extra) => res.status(code).json({ success: false, error, ...extra });
    const depotOf = appid => db.prepare('SELECT * FROM depots WHERE appid=?').get(appid);
    const rawBody = limit => express.raw({ type: () => true, limit });

    router.post('/depots/:appid/chunks/missing', (req, res) => {
        const { appid } = req.params;
        const hashes = req.body?.hashes;
        if (!Array.isArray(hashes) || hashes.length > MAX_HASHES || !hashes.every(isHash))
            return fail(res, `"hashes" must be at most ${MAX_HASHES} chunk hashes`);
        if (!depotOf(appid)) return fail(res, 'Depot not found', 404);
        const depotPath = filesOf(appid);
        const missing = [];
        const have = {};
        for (const hash of new Set(hashes)) {
            const found = findChunk(depotPath, appid, hash);
            if (found && found.length !== null) have[hash] = [found.size, found.zstd];
            else missing.push(hash);
        }
        // Chunks of a drive that just went away are not missing.
        if (missing.length) filesOf(appid);
        res.json({ success: true, missing, have });
    });

    router.put('/depots/:appid/chunks/:hash', rawBody(CHUNK_SIZE), async (req, res, next) => {
        try {
            const { appid, hash } = req.params;
            const { zstd } = req.query;
            if (!isHash(hash)) return fail(res, 'Invalid hash');
            if (zstd !== '0' && zstd !== '1') return fail(res, 'Invalid zstd flag');
            const data = req.body;
            if (!Buffer.isBuffer(data) || !data.length) return fail(res, 'Empty chunk');
            if (!depotOf(appid)) return fail(res, 'Depot not found', 404);

            let plain = data;
            if (zstd === '1') {
                try { plain = await decompress(data, { maxOutputLength: CHUNK_SIZE }); }
                catch { return fail(res, 'The chunk does not match its name', 422); }
            }
            if (sha256(plain) !== hash) return fail(res, 'The chunk does not match its name', 422);
            // Deleted while unpacking: storing now would bring its folder back.
            if (!depotOf(appid)) return fail(res, 'Depot not found', 404);

            // No await from here on, so two uploads of one chunk cannot store both encodings.
            const there = () => filesOf(appid);
            const depotPath = there();
            let found = findChunk(depotPath, appid, hash);
            if (!found) {
                const target = chunkFile(depotPath, appid, hash, zstd === '1');
                fs.renameSync(writeTemp(target, data, there), target);
                found = { size: data.length, zstd: Number(zstd), length: zstd === '1' ? null : data.length };
            }
            if (found.length === null) {
                const record = lengthFile(depotPath, appid, hash);
                fs.renameSync(writeTemp(record, String(plain.length), there), record);
            }
            res.json({ success: true, stored: [found.size, found.zstd] });
        } catch (e) { next(e); }
    });

    // Synchronous after the body: no other request can change the chunks between the check and the cleanup.
    router.post('/depots/:appid/build', rawBody(MAX_LIST_BYTES), (req, res) => {
        const { appid } = req.params;
        const depot = depotOf(appid);
        if (!depot) return fail(res, 'Depot not found', 404);
        if (!Buffer.isBuffer(req.body)) return fail(res, 'The file list must be sent as application/octet-stream');
        let list;
        try { list = JSON.parse(req.body.toString('utf8')); }
        catch { return fail(res, 'Bad file list: not JSON'); }
        const error = listError(list);
        if (error) return fail(res, `Bad file list: ${error}`);

        const depotPath = filesOf(appid);
        const { used, missing, uneven, installSize, fileSize } = checkList(depotPath, appid, list);
        if (uneven !== undefined || missing.size) filesOf(appid);
        if (uneven !== undefined) return fail(res, `Bad file list: chunk sizes do not add up: ${uneven}`);
        if (missing.size) return fail(res, 'Chunks are missing', 409, { missing: [...missing] });

        const build = sha256(req.body);
        // Each build has its own list and the row picks it, so a failed update leaves the previous one served.
        const target = listFile(depotPath, appid, build);
        fs.renameSync(writeTemp(target, req.body, () => filesOf(appid)), target);
        db.prepare("UPDATE depots SET build_id=?, install_size=?, file_size=?, rar_filename='', sha256=NULL, upload_date=? WHERE appid=?")
          .run(build, installSize, fileSize, Date.now() / 1000 | 0, appid);
        log.info(`New build of ${appid}: ${list.files.length} files, ${installSize} bytes (${fileSize} stored)`);

        dropUnused(depotPath, appid, build, used, sharedFolder(db, depotPath, appid));
        if (depot.rar_filename) discard(depotPath(appid, path.basename(depot.rar_filename)));
        onChange(appid);
        res.json({ success: true, build });
    });
}

module.exports = { mountBuilds, readBuild, openChunk, removeDepotFiles, sweepTrash, metaFile, writeTemp, verifyBuild, listError };
