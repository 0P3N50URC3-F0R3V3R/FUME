'use strict';
// Checks one game against the disk and the database rows around it, and writes nothing. The chunk rules are findChunk and
// checkList of src/builds.js, except that what the server lumps together as "missing" is told apart here, as the repair differs.
const crypto = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { isDeepStrictEqual, promisify } = require('node:util');
const { CHUNK_SIZE, MAX_LIST_BYTES, OLD_LIST, sha256, isHash, safeAppid, listError, chunkPath, lengthPath, listPath, metaPath } = require('./format');
const { MAIN_ID } = require('./locations');

const unzstd = promisify(zlib.zstdDecompress);

// Any error zstd or zlib raises while decoding is the data's fault: a flipped bit in the body surfaces as several codes
// (corruption_detected, dstSize_tooSmall, a truncated frame is Z_BUF_ERROR ...), so no list of them can be complete. What is
// left out is the machine failing to unpack, which says nothing about the chunk and must not quarantine it or hide the game.
const MACHINE_FAILURE = new Set(['ERR_MEMORY_ALLOCATION_FAILED', 'ZSTD_error_memory_allocation', 'ZSTD_error_workSpace_tooSmall']);
const isBadFrame = (e) => typeof e?.code === 'string' && !MACHINE_FAILURE.has(e.code)
    && (e.code === 'ERR_BUFFER_TOO_LARGE' || e.code.startsWith('ZSTD_error_') || e.code.startsWith('Z_'));

// code -> [fix, hides]. A game is hidden for what the server cannot serve from; a length file or a total is only wrong.
const CODES = {
    'appid-bad': ['none', false],
    'storage-unavailable': ['none', false],
    'list-missing': ['hide', true],
    'list-bad': ['quarantine', true],
    'chunk-missing': ['hide', true],
    'chunk-size': ['quarantine', true],
    'chunk-corrupt': ['quarantine', true],
    'chunk-unreadable': ['none', false],
    'length-bad': ['rewrite-n', false],
    'sizes': ['set-sizes', false],
    'archive-missing': ['quarantine', true],
    'archive-size': ['quarantine', true],
    'archive-corrupt': ['quarantine', true],
    'archive-unreadable': ['none', false],
    'image-missing': ['drop-image-row', false],
    'image-extra': ['none', false],
    'meta-bad': ['rewrite-meta', false],
    'unused': ['prune', false],
    'empty': ['delete', false],
    'row-no-folder': ['hide', true],
    'folder-no-row': ['none', false],
};

function finding(code, appid, detail, extra) {
    const [fix, hides] = CODES[code];
    return { code, appid, detail, ...extra, fix, hides };
}

// Paths in findings are relative to the depot folder and use "/", so a repair can put them under quarantine/<stamp>/.
const relative = (depotDir, file) => path.relative(depotDir, file).split(path.sep).join('/');
const describe = (size, zstd) => `${size} bytes${zstd ? ' (zstd)' : ''}`;

async function pool(count, workers, task) {
    let next = 0;
    let failed;
    const run = async () => {
        while (!failed && next < count) {
            try { await task(next++); } catch (e) { failed ??= { e }; }
        }
    };
    await Promise.all(Array.from({ length: Math.min(workers, count) }, run));
    if (failed) throw failed.e;
}

async function readList(depotDir, build) {
    const file = listPath(depotDir, build);
    const fail = (code, detail) => ({ code, detail });
    let stat;
    try { stat = await fs.stat(file); }
    catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return fail('list-missing', 'the file list is missing');
        return fail('list-bad', `the file list cannot be read (${e.code})`);
    }
    if (!stat.isFile()) return fail('list-bad', 'the file list is not a file');
    if (stat.size > MAX_LIST_BYTES) return fail('list-bad', 'the file list is too large');
    let data;
    try { data = await fs.readFile(file); }
    catch (e) { return fail('list-bad', `the file list cannot be read (${e.code})`); }
    if (sha256(data) !== build) return fail('list-bad', 'the file list does not match its name');
    let list;
    try { list = JSON.parse(data.toString('utf8')); }
    catch { return fail('list-bad', 'the file list is not JSON'); }
    const error = listError(list);
    return error ? fail('list-bad', `bad file list: ${error}`) : { list };
}

// findChunk's order and its rule that an empty file is absent; a folder or an unreadable entry is neither found nor
// missing, and size 0 is what Windows reports for a folder, so isFile comes first.
async function locate(depotDir, hash) {
    for (const zstd of [1, 0]) {
        const file = chunkPath(depotDir, hash, zstd);
        let stat;
        try { stat = await fs.stat(file); }
        catch (e) {
            if (e.code === 'ENOENT') continue;
            return { unreadable: file, why: e.code };
        }
        if (!stat.isFile()) return { unreadable: file, why: 'not a file' };
        if (stat.size) return { file, size: stat.size, zstd };
    }
    return null;
}

// The server's recordedLength answers null for no file and for a plain-number mismatch alike, so it calls both missing; the
// scan tells them apart for the message: undefined when there is no file, null when the content is not a plain number.
async function recordedLength(file) {
    let handle;
    try {
        handle = await fs.open(file, 'r');
        const buffer = Buffer.alloc(33);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        const text = buffer.toString('utf8', 0, bytesRead);
        return bytesRead < buffer.length && /^\d+$/.test(text) ? Number(text) : null;
    } catch (e) {
        if (e.code === 'ENOENT') return undefined;
        throw e;
    } finally { await handle?.close(); }
}

// `bad` marks a chunk that has to be uploaded again; `uneven` is a file whose chunk lengths do not add up to its size.
async function inspectChunk(depotDir, appid, { hash, refs }, quick, unpack) {
    const at = (code, detail, file) => finding(code, appid, detail, { path: relative(depotDir, file), hash });
    const found = await locate(depotDir, hash);
    if (!found) return { bad: true, findings: [at('chunk-missing', 'the chunk is missing or empty', chunkPath(depotDir, hash, refs[0].zstd))] };
    if (found.unreadable) return { findings: [at('chunk-unreadable', `the chunk cannot be read (${found.why})`, found.unreadable)] };
    const off = refs.find((r) => r.stored !== found.size || r.zstd !== found.zstd);
    if (off) return { bad: true, findings: [at('chunk-size', `stored as ${describe(found.size, found.zstd)}, the list says ${describe(off.stored, off.zstd)}`, found.file)] };

    // The unpacked length, once it is known: a zstd chunk's is only known after unpacking.
    let length = found.zstd ? undefined : found.size;
    if (!quick) {
        let data;
        try { data = await fs.readFile(found.file); }
        catch (e) { return { findings: [at('chunk-unreadable', `the chunk cannot be read (${e.code})`, found.file)] }; }
        let plain = data;
        if (found.zstd) {
            try { plain = await unpack(data, { maxOutputLength: CHUNK_SIZE }); }
            catch (e) {
                if (isBadFrame(e)) return { bad: true, findings: [at('chunk-corrupt', `the chunk does not unpack (${e.code})`, found.file)] };
                return { findings: [at('chunk-unreadable', `the chunk could not be unpacked (${e?.code ?? e?.message})`, found.file)] };
            }
        }
        if (sha256(plain) !== hash) return { bad: true, findings: [at('chunk-corrupt', 'the content does not match the name', found.file)] };
        length = plain.length;
    }

    const findings = [];
    if (found.zstd) {
        const file = lengthPath(depotDir, hash);
        let recorded;
        try { recorded = await recordedLength(file); }
        catch (e) { return { findings: [at('chunk-unreadable', `the length file cannot be read (${e.code})`, file)] }; }
        const wrong = (detail) => findings.push(at('length-bad', detail, file));
        if (recorded === undefined) wrong('the length file is missing');
        else if (recorded === null) wrong('the length file is not a number');
        else if (length !== undefined) {
            if (recorded !== length) wrong(`the length file says ${recorded}, the chunk unpacks to ${length}`);
        } else {
            const expected = refs.find((r) => r.expected !== recorded)?.expected;
            if (expected !== undefined) wrong(`the length file says ${recorded}, the list needs ${expected}`);
        }
    }
    return { findings, uneven: length === undefined ? undefined : refs.find((r) => r.expected !== length)?.file };
}

const gone = (e) => e.code === 'ENOENT' || e.code === 'ENOTDIR';
const TMP = /\.tmp$/i;
const CHUNK_FILE = /^([0-9a-f]{64})\.[zrn]$/;
const MAX_META_BYTES = 64 * 1024 * 1024;
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

// A file name from the database that is one plain name in the folder it is looked up in, never a path: the rule of the
// server's import (dropIncomplete in src/depotmeta.js) and nothing more, as what the server serves from a Linux folder is
// not limited by Windows device names or a trailing dot. A name is only turned into a path after this.
const plainName = (name) => typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !/[\\/:\0]/.test(name);

// A list can be as long as the depot has files, and push(...list) throws RangeError from about 125,000 items on.
const append = (target, items) => { for (const item of items) target.push(item); };

// What a folder holds, by name; a folder that cannot be listed has nothing to report.
async function entriesOf(dir) {
    try { return (await fs.readdir(dir, { withFileTypes: true })).sort(byName); } catch { return []; }
}

// Depots differing only in case share one folder on Windows, so what belongs to one of them is not stray for the others.
function peersOf(ctx, game) {
    const lower = game.appid.toLowerCase();
    if (!ctx.shared?.has(lower)) return [];
    return (ctx.all ?? []).filter((g) => g.appid !== game.appid && g.appid.toLowerCase() === lower && ctx.locations.idOf(g.appid) === ctx.locations.idOf(game.appid));
}

const folderName = (location, root, appid) => (location === MAIN_ID ? `depots/${appid}` : path.join(root, appid));

const folderProblem = async (depotDir, name) => {
    try { return (await fs.stat(depotDir)).isDirectory() ? null : `${name} is not a folder`; }
    catch (e) { return gone(e) ? `the folder ${name} is missing` : null; }
};

// The chunked build: returns its chunks by hash, or null when there is no build or it cannot be read (reported then).
async function scanBuild(game, depotDir, result, report, { quick, workers, onProgress, unpack }) {
    if (!game.build_id) return null;
    if (!isHash(game.build_id)) {
        report('list-missing', 'the build id in the database is not a valid build id');
        return null;
    }

    const listFile = relative(depotDir, listPath(depotDir, game.build_id));
    const read = await readList(depotDir, game.build_id);
    if (!read.list) {
        report(read.code, read.detail, { path: listFile });
        return null;
    }
    const { list } = read;

    const chunks = new Map();
    let installSize = 0;
    for (const file of list.files) {
        installSize += file.size;
        file.chunks.forEach(([hash, stored, zstd], i) => {
            if (!chunks.has(hash)) chunks.set(hash, { hash, refs: [] });
            chunks.get(hash).refs.push({ file: file.path, stored, zstd, expected: Math.min(CHUNK_SIZE, file.size - i * CHUNK_SIZE) });
        });
    }
    const order = [...chunks.values()];
    const fileSize = order.reduce((sum, chunk) => sum + chunk.refs[0].stored, 0);
    result.chunks = order.length;

    const inspected = new Array(order.length);
    let finished = 0;
    if (order.length) onProgress(0, order.length);
    await pool(order.length, workers, async (i) => {
        inspected[i] = await inspectChunk(depotDir, game.appid, order[i], quick, unpack);
        onProgress(++finished, order.length);
    });

    const bad = new Set();
    let uneven;
    inspected.forEach((item, i) => {
        append(result.findings, item.findings);
        if (item.bad) {
            bad.add(order[i].hash);
            result.badBytes += order[i].refs[0].stored;
        }
        uneven ??= item.uneven;
    });
    result.badChunks = bad.size;
    if (bad.size) result.affected = list.files.filter((file) => file.chunks.some(([hash]) => bad.has(hash))).map((file) => file.path);

    // The totals come from the list, as the server's rows were set from it, so a missing chunk is not also a sizes finding.
    if (uneven !== undefined) report('list-bad', `chunk sizes do not add up: ${uneven}`, { path: listFile });
    else {
        const wrong = [];
        if (Number(game.install_size ?? 0) !== installSize) wrong.push(`install_size is ${game.install_size}, the list says ${installSize}`);
        if (Number(game.file_size ?? 0) !== fileSize) wrong.push(`file_size is ${game.file_size}, the list says ${fileSize}`);
        if (wrong.length) report('sizes', wrong.join('; '), { install_size: installSize, file_size: fileSize });
    }
    return chunks;
}

async function hashFile(file, size, onProgress) {
    const hash = crypto.createHash('sha256');
    let read = 0;
    onProgress(0, size);
    for await (const part of fsSync.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
        hash.update(part);
        onProgress(Math.min(read += part.length, size), size);
    }
    return hash.digest('hex');
}

// The server serves path.basename(rar_filename) from the depot folder, so that is the file looked at, and a name that is no
// plain file name even then is one it cannot serve either. An unknown file_size (0 or NULL) is not a size to hold the
// archive to, but an empty archive is never right; a recorded sha256 that is no hash proves nothing and is not held against it.
const archiveName = (game) => typeof game.rar_filename === 'string' && game.rar_filename ? path.basename(game.rar_filename) : '';

async function checkArchive(depotDir, game, { quick, onProgress }, report) {
    if (!game.rar_filename) return;
    const name = archiveName(game);
    if (!plainName(name)) return report('archive-missing', `bad archive file name: ${JSON.stringify(game.rar_filename)}`);
    const file = path.join(depotDir, name);
    const at = { path: name };
    let stat;
    try { stat = await fs.stat(file); }
    catch (e) {
        if (gone(e)) return report('archive-missing', `the archive ${name} is missing`, at);
        return report('archive-unreadable', `the archive ${name} cannot be read (${e.code})`, at);
    }
    if (!stat.isFile()) return report('archive-unreadable', `the archive ${name} is not a file`, at);

    const recorded = Number(game.file_size ?? 0);
    if (stat.size === 0 || (recorded > 0 && stat.size !== recorded))
        return report('archive-size', stat.size === 0 ? `the archive ${name} is empty` : `the archive ${name} is ${stat.size} bytes, the database says ${recorded}`, at);

    const wanted = typeof game.sha256 === 'string' ? game.sha256.toLowerCase() : '';
    if (quick || !isHash(wanted)) return;
    let actual;
    try { actual = await hashFile(file, stat.size, onProgress); }
    catch (e) { return report('archive-unreadable', `the archive ${name} cannot be read (${e.code})`, at); }
    if (actual !== wanted) report('archive-corrupt', `the archive ${name} does not match its SHA-256`, at);
}

// The unused finding of a game in a folder it shares is only reported: the other games' files look unused from here.
const unused = (ctx, game, detail, extra) =>
    ({ ...finding('unused', game.appid, detail, extra), fix: ctx.shared?.has(game.appid.toLowerCase()) ? 'none' : 'prune' });

async function checkImages(ctx, game, depotDir) {
    const rows = ctx.images.get(game.appid) ?? [];
    const known = new Set(rows.map((row) => String(row.filename).toLowerCase()));
    for (const peer of peersOf(ctx, game)) for (const row of ctx.images.get(peer.appid) ?? []) known.add(String(row.filename).toLowerCase());
    const found = [];
    const missing = (type, detail, extra) => found.push(finding('image-missing', game.appid, detail, { ...extra, type }));
    for (const { type, filename } of rows) {
        if (!plainName(filename)) { missing(type, `the ${type} image has a file name that is not a plain name`); continue; }
        const at = { path: `images/${filename}` };
        try {
            if (!(await fs.stat(path.join(depotDir, 'images', filename))).isFile()) missing(type, `the file of the ${type} image is not a file`, at);
        } catch (e) {
            if (gone(e)) missing(type, `the file of the ${type} image is missing`, at);
        }
    }
    for (const e of await entriesOf(path.join(depotDir, 'images'))) {
        if (!e.isFile() || known.has(e.name.toLowerCase())) continue;
        const at = { path: `images/${e.name}` };
        found.push(TMP.test(e.name) ? unused(ctx, game, `${e.name} is a leftover temporary file`, at)
            : finding('image-extra', game.appid, `${e.name} is in the images folder and no image row names it`, at));
    }
    return found;
}

// The file is what depotmeta.write would write now, or the same data: a hand edit that only changes the layout is fine.
// Of depots differing only in case, one file serves all of them on Windows, so it may be any of theirs.
async function checkMeta(ctx, game, depotDir, report) {
    const expected = ctx.meta.get(game.appid);
    const file = metaPath(depotDir, game.appid);
    const name = relative(depotDir, file);
    const bad = (detail) => report('meta-bad', detail, { path: name });
    let text;
    try {
        const stat = await fs.stat(file);
        if (!stat.isFile()) return bad(`${name} is not a file`);
        if (stat.size > MAX_META_BYTES) return bad(`${name} is too large`);
        text = await fs.readFile(file, 'utf8');
    } catch (e) { return bad(gone(e) ? `${name} is missing` : `${name} cannot be read (${e.code})`); }

    let actual;
    try { actual = JSON.parse(text); } catch { return bad(`${name} is not JSON`); }
    const wanted = [expected, ...peersOf(ctx, game).map((peer) => ctx.meta.get(peer.appid))].filter((m) => m !== undefined).map((m) => JSON.parse(m));
    if (wanted.some((w) => isDeepStrictEqual(actual, w))) return;
    const parts = Object.keys(wanted[0]).filter((k) => !isDeepStrictEqual(actual?.[k], wanted[0][k]));
    bad(`${name} differs from the database${parts.length ? ` in ${parts.join(', ')}` : ''}`);
}

// What the builds that stay name, so the rest of the folder is unused: the game's own and its case peers'. Null when a build
// cannot be read, as then nothing can be said to be unused (sharedFolder of src/builds.js does the same).
async function keepers(ctx, game, own) {
    const hashes = new Set(own.keys());
    const lists = new Set(game.build_id ? [`build.${game.build_id}.json`] : []);
    for (const peer of peersOf(ctx, game)) {
        if (!peer.build_id) continue;
        if (!safeAppid(peer.appid) || !isHash(peer.build_id)) return null;
        const read = await readList(ctx.depotDir(peer.appid), peer.build_id);
        if (!read.list) return null;
        lists.add(`build.${peer.build_id}.json`);
        for (const file of read.list.files) for (const [hash] of file.chunks) hashes.add(hash);
    }
    return { hashes, lists };
}

// Leftover temporary files go whatever the builds are; a list or a chunk is only unused once the builds that stay are known.
async function sweepRoot(ctx, game, depotDir, keep) {
    const archive = archiveName(game).toLowerCase();
    const found = [];
    for (const e of await entriesOf(depotDir)) {
        if (!e.isFile() || (archive && e.name.toLowerCase() === archive)) continue;
        if (TMP.test(e.name)) found.push(unused(ctx, game, `${e.name} is a leftover temporary file`, { path: e.name }));
        else if (keep && OLD_LIST.test(e.name) && !keep.lists.has(e.name)) found.push(unused(ctx, game, `${e.name} is a build list the current build does not use`, { path: e.name }));
    }
    return found;
}

// A folder named like a chunk, a link, or whatever is not a plain file is left alone, and so is the quarantine folder.
async function sweepChunks(ctx, game, depotDir, keep, workers) {
    const root = path.join(depotDir, 'chunks');
    const top = await entriesOf(root);
    const rows = new Array(top.length);
    const examine = async (file, rel, name, loose, out) => {
        let size;
        try { size = (await fs.stat(file)).size; } catch { return; }
        const hash = CHUNK_FILE.exec(name)?.[1];
        const extra = { path: rel, ...(hash && { hash }) };
        if (size === 0) out.push(finding('empty', game.appid, `${rel} is an empty file`, extra));
        else if (TMP.test(name)) out.push(unused(ctx, game, `${rel} is a leftover temporary file`, extra));
        else if (!loose && keep && !(hash && keep.hashes.has(hash))) out.push(unused(ctx, game, `${rel} is not used by the current build`, extra));
    };
    await pool(top.length, workers, async (i) => {
        const out = [];
        const entry = top[i];
        if (entry.isFile()) await examine(path.join(root, entry.name), `chunks/${entry.name}`, entry.name, true, out);
        else if (entry.isDirectory()) {
            for (const e of await entriesOf(path.join(root, entry.name)))
                if (e.isFile()) await examine(path.join(root, entry.name, e.name), `chunks/${entry.name}/${e.name}`, e.name, false, out);
        }
        rows[i] = out;
    });
    return rows.flat();
}

// A drive can also be back by the end of a scan. On an extra location what looks missing is looked at twice, as a repair would
// clear the row of an archive that is there.
const ABSENT = new Set(['row-no-folder', 'list-missing', 'list-bad', 'chunk-missing', 'archive-missing', 'image-missing', 'meta-bad']);
const absentKey = (f) => `${f.code} ${f.path ?? ''} ${f.type ?? ''}`;

async function stillAbsent(ctx, game, opts, result) {
    // Once the list was read, list-bad is about the sizes in the chunks, which a quick look does not see.
    const absent = result.findings.filter((f) => ABSENT.has(f.code) && !(f.code === 'list-bad' && result.chunks));
    if (!absent.length) return true;
    const again = new Set((await scanDepot(ctx, game, { ...opts, quick: true, onProgress: undefined })).findings.map(absentKey));
    return absent.every((f) => again.has(absentKey(f)));
}

// The findings plus what the report needs: how many chunks the build has, how many are bad, and which game files they are in.
// ctx.images and ctx.meta hold what the database says (read before it was closed); a ctx without them skips those checks, and
// ctx.all, the rows of every game, tells which depots share a folder. A drive that is lost on the way makes everything on it look
// missing or unreadable, so what was found counts only if the location is still there at the end.
async function scanResult(ctx, game, opts) {
    const lost = () => safeAppid(game.appid) && !ctx.locations.isAvailable(game.appid);
    let back = false;
    if (!lost()) {
        const result = await scanDepot(ctx, game, opts);
        if (ctx.locations.idOf(game.appid) === MAIN_ID) return result;
        if (!lost()) {
            const still = await stillAbsent(ctx, game, opts, result);
            back = !lost();
            if (still && back) return result;
        }
    }
    const root = ctx.locations.rootOf(game.appid);
    const detail = back ? `files on ${root} were missing or unreadable at first and there a moment later, so nothing found counts: scan again`
        : root === null ? 'the depot location of the game is not in the database, so nothing was checked'
        : `the depot location ${root} is not available (its drive is not connected, or its marker file is missing), so nothing was checked`;
    return { game, findings: [finding('storage-unavailable', game.appid, detail)], chunks: 0, badChunks: 0, badBytes: 0, affected: [] };
}

async function scanDepot(ctx, game, { quick = false, workers = 1, onProgress = () => {}, unpack = unzstd } = {}) {
    const result = { game, findings: [], chunks: 0, badChunks: 0, badBytes: 0, affected: [] };
    const report = (code, detail, extra) => { result.findings.push(finding(code, game.appid, detail, extra)); return result; };

    // A name from the database is not a path until it passes this.
    if (!safeAppid(game.appid)) return report('appid-bad', 'the App ID is not one the server accepts, so no folder is looked at');
    const depotDir = ctx.depotDir(game.appid);
    const location = ctx.locations.idOf(game.appid);
    const missing = await folderProblem(depotDir, folderName(location, path.dirname(depotDir), game.appid));
    if (missing) return report('row-no-folder', missing);

    const chunks = await scanBuild(game, depotDir, result, report, { quick, workers, onProgress, unpack });
    await checkArchive(depotDir, game, { quick, onProgress }, report);
    if (ctx.images) append(result.findings, await checkImages(ctx, game, depotDir));
    if (ctx.meta?.has(game.appid)) await checkMeta(ctx, game, depotDir, report);

    const keep = game.build_id && !chunks ? null : await keepers(ctx, game, chunks ?? new Map());
    append(result.findings, await sweepRoot(ctx, game, depotDir, keep));
    append(result.findings, await sweepChunks(ctx, game, depotDir, keep, workers));
    return result;
}

const scanGame = async (ctx, game, opts) => (await scanResult(ctx, game, opts)).findings;

// dirEntries are the names directly under the folder of a location. A game's folder in a location other than its own is a finding of
// that game: the server never looks there. A name starting with a dot is what a delete moved aside (importAll skips
// them too); a file is no depot folder, and a link is neither looked into nor reported.
function scanFolders(ctx, games, dirEntries, location) {
    const rows = new Map(games.map((g) => [g.appid.toLowerCase(), g.appid]));
    const here = new Set(games.filter((g) => ctx.locations.idOf(g.appid) === location.id).map((g) => g.appid.toLowerCase()));
    const found = [];
    for (const name of [...dirEntries].sort()) {
        if (name.startsWith('.') || /[\\/]/.test(name) || here.has(name.toLowerCase())) continue;
        let stat;
        const folder = path.join(location.path, name);
        try { stat = fsSync.lstatSync(folder); } catch { continue; }
        if (!stat.isDirectory()) continue;
        const owner = rows.get(name.toLowerCase());
        const what = owner === undefined ? 'has no game in the database' : 'is not used: the game is recorded in another depot location';
        found.push(finding('folder-no-row', owner ?? name, `the folder ${folderName(location.id, location.path, name)} ${what}`, { folder }));
    }
    return found;
}

module.exports = { scanGame, scanResult, scanFolders, isBadFrame, plainName };
