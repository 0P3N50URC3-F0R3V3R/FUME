'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

function depotWith(chunks) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-xd-'));
    const files = [];
    const put = (name, data, zstd) => {
        const hash = sha(data);
        const stored = zstd ? zlib.zstdCompressSync(data) : data;
        fs.mkdirSync(path.join(dir, 'chunks', hash.slice(0, 2)), { recursive: true });
        fs.writeFileSync(path.join(dir, 'chunks', hash.slice(0, 2), `${hash}.${zstd ? 'z' : 'r'}`), stored);
        files.push({ path: name, size: data.length, chunks: [[hash, stored.length, zstd ? 1 : 0]] });
    };
    for (const [name, data, zstd] of chunks) put(name, data, zstd);
    fs.writeFileSync(path.join(dir, `build.${'a'.repeat(64)}.json`), JSON.stringify({ v: 1, chunk_size: 8 * 1024 * 1024, dirs: ['empty'], files }));
    return dir;
}

const run = (...a) => spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'extract-depot.js'), ...a], { encoding: 'utf8' });

test('files come back byte for byte, also compressed ones and empty folders', () => {
    const big = Buffer.alloc(5000, 'x');
    const depot = depotWith([['bin/game.exe', Buffer.from('MZ-game'), false], ['data/big.bin', big, true]]);
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-xo-'));
    const r = run(depot, out);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(fs.readFileSync(path.join(out, 'bin', 'game.exe'), 'utf8'), 'MZ-game');
    assert.ok(fs.readFileSync(path.join(out, 'data', 'big.bin')).equals(big));
    assert.ok(fs.statSync(path.join(out, 'empty')).isDirectory());
});

test('a missing or damaged chunk is reported and the exit code says so', () => {
    const depot = depotWith([['a.txt', Buffer.from('one'), false], ['b.txt', Buffer.from('two'), false]]);
    const hash = sha(Buffer.from('two'));
    fs.writeFileSync(path.join(depot, 'chunks', hash.slice(0, 2), `${hash}.r`), 'tampered');
    const r = run(depot, '--check');
    assert.strictEqual(r.status, 2);
    assert.match(r.stderr, /b\.txt: chunk .* is damaged/);
    assert.match(r.stdout, /1 files checked/);
});
