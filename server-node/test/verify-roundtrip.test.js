'use strict';
// The whole loop on the server's own upload flow: a chunk goes bad, repair moves it aside and hides the game, the admin client
// asks which chunks are missing, uploads that one and finishes the build again. The tool is only ever run as a child process.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { adminHeaders } = require('./helpers/admin');
const { startServer, makeGame, flipByte, runTool } = require('./helpers/depots');

const APPID = '2020860';
const FILES = [
    { path: 'game.exe', data: Buffer.from('MZ-game-binary') },
    { path: 'data/level1.pak', data: Buffer.alloc(3000, 'p'), zstd: true },
];
const tool = (command, dir, ...args) => runTool('verify-depots', [command, '--ndjson', '--data', dir, ...args]);
const kind = (r, t) => r.lines.filter((l) => l.t === t);
const isActive = (db) => db.prepare('SELECT is_active FROM depots WHERE appid=?').get(APPID).is_active;

function walk(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

for (const [label, zstd] of [['a .z chunk', true], ['a .r chunk', false]]) {
    test(`repair then re-upload fixes it (${label})`, async () => {
        const first = await startServer();
        let game;
        try { game = await makeGame(first, APPID, FILES); } finally { await first.close(); }
        const dir = first.dataDir;
        const depotDir = path.join(dir, 'depots', APPID);
        const hit = game.chunks.find((c) => Boolean(c.zstd) === zstd);
        const good = fs.readFileSync(hit.file);
        const list = fs.readFileSync(path.join(depotDir, `build.${game.build}.json`));
        const hashes = JSON.parse(list).files.flatMap((f) => f.chunks.map(([h]) => h));
        assert.ok(hashes.length >= 2 && hashes.includes(hit.hash));

        flipByte(hit.file);
        const before = tool('scan', dir);
        assert.strictEqual(before.status, 1, before.stderr);
        assert.deepStrictEqual(kind(before, 'finding').map((f) => [f.code, f.hash]), [['chunk-corrupt', hit.hash]]);

        const repaired = tool('repair', dir, '--yes');
        assert.strictEqual(repaired.status, 1, 'the damage stays until the chunk is uploaded again');
        assert.ok(!fs.existsSync(hit.file));
        const parked = walk(path.join(depotDir, 'quarantine')).filter((f) => path.basename(f) === path.basename(hit.file));
        assert.strictEqual(parked.length, 1, 'the bad chunk is kept in quarantine, not deleted');
        assert.strictEqual(fs.readFileSync(parked[0]).equals(good), false);
        assert.deepStrictEqual(tool('list', dir).lines.filter((l) => l.t === 'game').map((g) => [g.appid, g.active, g.kind]), [[APPID, false, 'chunks']]);

        const s = await startServer(dir);
        try {
            // The first server of this folder left its test admin behind, and adminHeaders makes one per server.
            s.srv.db.prepare("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username='_testadmin')").run();
            s.srv.db.prepare("DELETE FROM users WHERE username='_testadmin'").run();
            assert.strictEqual(isActive(s.srv.db), 0);
            const admin = (tail, init) => fetch(`${s.base}/admin/api/depots/${APPID}/${tail}`, { ...init, headers: adminHeaders(s.srv, init.headers) });
            const ask = async () => (await admin('chunks/missing', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hashes }) })).json();

            const asked = await ask();
            assert.deepStrictEqual(asked.missing, [hit.hash], 'exactly the quarantined chunk is asked for');
            assert.deepStrictEqual(Object.keys(asked.have).sort(), hashes.filter((h) => h !== hit.hash).sort());

            const sent = await admin(`chunks/${hit.hash}?zstd=${zstd ? 1 : 0}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: good });
            assert.strictEqual(sent.status, 200, await sent.text());
            assert.deepStrictEqual((await ask()).missing, []);

            const built = await admin('build', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: list });
            const answer = await built.json();
            assert.strictEqual(built.status, 200, JSON.stringify(answer));
            assert.strictEqual(answer.build, game.build, 'the same list is the same build');
            assert.ok(fs.readFileSync(path.join(depotDir, `build.${game.build}.json`)).equals(list));
            assert.strictEqual(isActive(s.srv.db), 0, 'hidden until the admin publishes');
        } finally { await s.close(); }

        const after = tool('scan', dir);
        assert.strictEqual(after.status, 0, after.stderr + JSON.stringify(kind(after, 'finding')));
        assert.deepStrictEqual(kind(after, 'finding'), []);
        const again = tool('repair', dir, '--yes');
        assert.strictEqual(again.status, 0, again.stderr);
        assert.strictEqual(kind(again, 'plan').length, 0, 'nothing is left to repair');
        assert.deepStrictEqual(tool('list', dir).lines.filter((l) => l.t === 'game').map((g) => g.active), [false]);

        const out = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-roundtrip-'));
        try {
            const x = spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'extract-depot.js'), depotDir, out], { encoding: 'utf8' });
            assert.strictEqual(x.status, 0, x.stderr);
            for (const f of FILES) assert.ok(fs.readFileSync(path.join(out, ...f.path.split('/'))).equals(Buffer.from(f.data)), `${f.path} is back byte for byte`);
        } finally { fs.rmSync(out, { recursive: true, force: true }); }
    });
}
