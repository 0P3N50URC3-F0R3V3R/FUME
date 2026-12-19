'use strict';
// Copies of the server's depot rules (src/builds.js, src/depotfiles.js): a tool is one exe and cannot require the
// server. test/verify-format.test.js runs both against the same lists so the copies cannot drift.
const path = require('node:path');
const crypto = require('node:crypto');

const CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_FILES = 200000;
const MAX_DEPTH = 64;
const MAX_LIST_BYTES = 64 * 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;
const OLD_LIST = /^build\.[0-9a-f]{64}\.json(\.[0-9a-f]{12}\.tmp)?$/;
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9\u00b9\u00b2\u00b3]) *(\.|$)/i;

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const isHash = v => typeof v === 'string' && HASH.test(v);

// An empty first segment is a leading slash; a segment ending in a dot covers "..".
const badSegments = p => /[:\p{Cc}]/u.test(p) || p.split(/[\\/]/).some(s => !s || /[. ]$/.test(s) || DEVICE.test(s));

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

// The server's rule for an App ID (src/app.js) plus device names, which are no folder on Windows. The one test every App ID
// from the database passes before it becomes a path segment.
const safeAppid = v => typeof v === 'string' && /^[A-Za-z0-9_-]+$/.test(v) && !badSegments(v);

const chunkName = (hash, zstd) => `${hash}.${zstd ? 'z' : 'r'}`;
const chunkPath = (depotDir, hash, zstd) => path.join(depotDir, 'chunks', hash.slice(0, 2), chunkName(hash, zstd));
// A zstd frame need not say how long its content is, so the length measured on upload is kept beside the chunk.
const lengthPath = (depotDir, hash) => path.join(depotDir, 'chunks', hash.slice(0, 2), `${hash}.n`);
const listPath = (depotDir, build) => path.join(depotDir, `build.${build}.json`);
// Per appid, as depots differing only in case share a folder.
const metaPath = (depotDir, appid) => path.join(depotDir, `depot.${appid}.json`);

module.exports = {
    CHUNK_SIZE, MAX_FILES, MAX_DEPTH, MAX_LIST_BYTES, OLD_LIST,
    sha256, isHash, badSegments, safeAppid, listError, chunkName, chunkPath, lengthPath, listPath, metaPath,
};
