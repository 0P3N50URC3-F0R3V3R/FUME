'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('a Node without zstd stops the server with a message before any module loads', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-startup-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const preload = path.join(dir, 'no-zstd.js');
    fs.writeFileSync(preload, "delete require('zlib').zstdDecompress;\n");
    const server = path.join(__dirname, '..', 'server.js');
    for (const args of [[server, '0'], [server, '--make-admin', 'x', 'y']]) {
        const r = spawnSync(process.execPath, ['-r', preload, ...args], {
            env: { ...process.env, DATA_DIR: path.join(dir, 'data') }, encoding: 'utf8', timeout: 20000,
        });
        assert.strictEqual(r.status, 1, r.stderr);
        assert.match(r.stderr, /Node\.js \S+ cannot run the FUME server: it needs Node\.js 22\.15 or later/);
        assert.doesNotMatch(r.stderr, /ERR_INVALID_ARG_TYPE|at /);
        assert.ok(!fs.existsSync(path.join(dir, 'data')));
    }
});

test('package.json names the Node versions that have zstd', () => {
    const { engines } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    assert.strictEqual(engines?.node, '^22.15.0 || >=23.8.0');
});
