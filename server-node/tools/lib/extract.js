'use strict';
// The depot extractor as functions: they return what they found and throw where the command line tool used to exit.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { CHUNK_SIZE, sha256, isHash, chunkPath } = require('./format');

const LIST_NAME = /^build\.[0-9a-f]{64}\.json$/;
const META_NAME = /^depot\..+\.json$/;
// A leading slash, a ".." segment or a colon: out of the target folder, or onto another drive.
const OUTSIDE = /^[\\/]|(^|[\\/])\.\.([\\/]|$)|:/;
const PROGRESS_MS = 100;

function pickList(depot, wanted) {
    const names = fs.readdirSync(depot);
    const lists = names.filter((n) => LIST_NAME.test(n));
    if (wanted) {
        const name = `build.${wanted}.json`;
        if (!lists.includes(name)) throw new Error(`no ${name} in ${depot}`);
        return name;
    }
    if (lists.length === 0) throw new Error(`no build.<id>.json in ${depot}: this depot holds no chunked build`);
    const meta = names.find((n) => META_NAME.test(n));
    if (meta) {
        try {
            const id = JSON.parse(fs.readFileSync(path.join(depot, meta), 'utf8'))?.game?.build_id;
            if (id && lists.includes(`build.${id}.json`)) return `build.${id}.json`;
        } catch {}
    }
    return lists.map((n) => ({ n, t: fs.statSync(path.join(depot, n)).mtimeMs })).sort((a, b) => b.t - a.t)[0].n;
}

// One chunk, unpacked and checked against its name. The name is a path segment, so only a hash is looked up.
function readChunk(depot, hash) {
    if (isHash(hash)) {
        for (const zstd of [1, 0]) {
            const file = chunkPath(depot, hash, zstd);
            const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
            if (!size) continue;
            if (!zstd && size > CHUNK_SIZE) throw new Error(`chunk ${hash} is damaged`);
            const data = fs.readFileSync(file);
            const buf = zstd ? zlib.zstdDecompressSync(data, { maxOutputLength: CHUNK_SIZE }) : data;
            if (sha256(buf) !== hash) throw new Error(`chunk ${hash} is damaged`);
            return buf;
        }
    }
    throw new Error(`chunk ${hash} is missing`);
}

function extractDepot({ depot, target, build, check }, emit) {
    if (!fs.statSync(depot, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${depot} is not a folder`);
    const name = pickList(depot, build);
    const text = fs.readFileSync(path.join(depot, name), 'utf8');
    let list = null;
    try { list = JSON.parse(text); } catch {}
    if (list?.v !== 1 || !Array.isArray(list.files)) throw new Error(`${name} is not a file list this tool knows`);

    const root = target && !check ? path.resolve(target) : null;
    const refuse = (rel) => { if (OUTSIDE.test(rel)) throw new Error(`refusing the path ${rel}`); };
    const inside = (rel) => path.join(root, ...rel.split('/'));
    const total = list.files.length;
    emit.text(`${name}: ${total} files${check ? ' (check only)' : ` -> ${root}`}`);
    emit.line('start', { v: 1, tool: 'extract', total });

    let bad = 0, done = 0, bytes = 0, last = 0, high = 0;
    // A file counts when it is finished or failed; the bytes of the file under way are on top of the finished ones.
    const progress = (inFlight, force) => {
        const now = Date.now();
        if (!force && now - last < PROGRESS_MS) return;
        last = now;
        high = Math.max(high, bytes + inFlight);
        emit.line('progress', { done: done + bad, total, bytes: high });
    };

    if (root) {
        for (const dir of list.dirs || []) { refuse(dir); fs.mkdirSync(inside(dir), { recursive: true }); }
    }
    for (const file of list.files) {
        // Outside the try below: a refused path ends the run, it is not one more failed file. A path that is not a string is one.
        if (root && typeof file.path === 'string') refuse(file.path);
        try {
            const out = root ? inside(file.path) : null;
            const fd = out ? (fs.mkdirSync(path.dirname(out), { recursive: true }), fs.openSync(out, 'w')) : null;
            try {
                let written = 0;
                for (const [hash] of file.chunks) {
                    const buf = readChunk(depot, hash);
                    if (fd !== null) fs.writeSync(fd, buf);
                    written += buf.length;
                    progress(written, false);
                }
                if (written !== file.size) throw new Error(`size ${written}, expected ${file.size}`);
                bytes += written;
            } finally {
                if (fd !== null) fs.closeSync(fd);
            }
            done++;
        } catch (e) {
            bad++;
            emit.warn(`  ${file.path}: ${e.message}`);
            emit.line('error', { path: String(file.path), message: e.message });
        }
        if ((done + bad) % 200 === 0) emit.text(`  ${done + bad}/${total}`);
        progress(0, done + bad === total);
    }
    emit.text(`${done} files ${check ? 'checked' : 'written'} (${(bytes / 1048576).toFixed(1)} MB), ${bad} failed`);
    return { files: total, done, bad, bytes };
}

module.exports = { pickList, readChunk, extractDepot };
