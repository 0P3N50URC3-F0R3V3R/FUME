'use strict';
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const { createApp } = require('../../src/app');
const { adminHeaders } = require('./admin');

const CHUNK_SIZE = 8 * 1024 * 1024;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// A closed server leaves its data folder for the tools to read; the folders it made go when the test process ends.
const made = new Set();
process.on('exit', () => {
    for (const dir of made) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
});

async function startServer(dataDir) {
    if (!dataDir) {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-depots-'));
        made.add(dataDir);
    }
    const srv = await createApp({ dataDir });
    let closing;
    return {
        dataDir, srv, base: `http://127.0.0.1:${srv.port}`,
        close: () => closing ??= srv.close(),
    };
}

const chunksOf = (data) => {
    const parts = [];
    for (let at = 0; at < data.length; at += CHUNK_SIZE) parts.push(data.subarray(at, at + CHUNK_SIZE));
    return parts;
};

// root is the depot location the game's row names.
async function makeGame(s, appid, files, root = path.join(s.dataDir, 'depots')) {
    s.srv.db.prepare('INSERT OR IGNORE INTO depots (appid,name,version) VALUES (?,?,?)').run(appid, appid, '1');
    const admin = (tail) => `${s.base}/admin/api/depots/${appid}/${tail}`;
    const octet = () => adminHeaders(s.srv, { 'Content-Type': 'application/octet-stream' });
    // A chunk the server already holds keeps its first encoding, so the list takes the encoding from the answer.
    const sent = new Map();
    const list = { v: 1, chunk_size: CHUNK_SIZE, dirs: [], files: [] };

    for (const { path: rel, data, zstd = false } of files) {
        const plain = Buffer.from(data);
        const chunks = [];
        for (const part of chunksOf(plain)) {
            const hash = sha(part);
            if (!sent.has(hash)) {
                const body = zstd ? zlib.zstdCompressSync(part) : part;
                const r = await fetch(admin(`chunks/${hash}?zstd=${zstd ? 1 : 0}`), { method: 'PUT', headers: octet(), body });
                const text = await r.text();
                assert.strictEqual(r.status, 200, `uploading a chunk of ${rel}: ${text}`);
                const [stored, flag] = JSON.parse(text).stored;
                sent.set(hash, { stored, zstd: flag });
            }
            const { stored, zstd: flag } = sent.get(hash);
            chunks.push([hash, stored, flag]);
        }
        list.files.push({ path: rel, size: plain.length, chunks });
    }

    const body = Buffer.from(JSON.stringify(list));
    const r = await fetch(admin('build'), { method: 'POST', headers: octet(), body });
    const text = await r.text();
    assert.strictEqual(r.status, 200, `finishing the build of ${appid}: ${text}`);
    const done = JSON.parse(text);

    const depot = path.join(root, appid);
    const unique = new Map();
    for (const f of list.files) {
        for (const [hash, , zstd] of f.chunks) {
            if (!unique.has(hash)) unique.set(hash, { hash, zstd, file: path.join(depot, 'chunks', hash.slice(0, 2), `${hash}.${zstd ? 'z' : 'r'}`) });
        }
    }
    return { build: done.build, chunks: [...unique.values()] };
}

// Rows written straight into the database leave depot.<appid>.json behind; starting the server writes it for every row.
async function rewriteMeta(dataDir) {
    const s = await startServer(dataDir);
    await s.close();
}

function flipByte(file, offset = 0) {
    const fd = fs.openSync(file, 'r+');
    try {
        const byte = Buffer.alloc(1);
        assert.strictEqual(fs.readSync(fd, byte, 0, 1, offset), 1, `${file} has no byte ${offset}`);
        byte[0] ^= 0xff;
        fs.writeSync(fd, byte, 0, 1, offset);
    } finally { fs.closeSync(fd); }
}

// No DATA_DIR from the developer's shell, so a tool never lands on a real data folder by accident.
function runTool(script, args, { env = {}, input } = {}) {
    const { DATA_DIR, ...inherited } = process.env;
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'tools', `${script}.js`), ...args], {
        encoding: 'utf8', env: { ...inherited, ...env }, input, maxBuffer: 256 * 1024 * 1024,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, lines: ndjson(r.stdout) };
}

// Every line or none: text mixed into stdout is not NDJSON.
function ndjson(stdout) {
    const rows = stdout.split(/\r?\n/).filter(Boolean);
    try { return rows.map((row) => JSON.parse(row)); } catch { return []; }
}

// What loadLocations answers for a data folder with no extra location.
function mainOnly(dataDir) {
    const root = path.join(dataDir, 'depots');
    return { roots: [{ id: 'main', path: root, available: true }], idOf: () => 'main', rootOf: () => root, isAvailable: () => true };
}

module.exports = { mainOnly, startServer, makeGame, rewriteMeta, flipByte, runTool };
