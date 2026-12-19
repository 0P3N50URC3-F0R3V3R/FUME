'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createApp } = require('../src/app');
const { adminHeaders: signedIn } = require('./helpers/admin');
const { migrations, runMigrations } = require('../src/migrations');

// Archives uploaded before builds existed: they are still served.
const SOURCE = crypto.randomBytes(4321);
const SHA = crypto.createHash('sha256').update(SOURCE).digest('hex');
let dataDir, srv, base;

before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-dl-'));
    srv = await createApp({ dataDir });
    base = `http://127.0.0.1:${srv.port}`;
    fs.mkdirSync(path.join(dataDir, 'depots', 'g'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'depots', 'g', 'game.rar'), SOURCE);
    srv.db.prepare("INSERT INTO depots (appid,name,version,rar_filename,file_size,sha256) VALUES ('g','G','1.2.3','game.rar',?,?)")
        .run(SOURCE.length, SHA);
});

after(async () => {
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const download = (headers) => fetch(`${base}/api.php?action=download&appid=g`, { headers });
const body = async (r) => Buffer.from(await r.arrayBuffer());

test('manifest returns sha256 and version, download carries the file and its ETag', async () => {
    const m = await (await fetch(`${base}/api.php?action=manifest&appid=g`)).json();
    assert.strictEqual(m.success, true);
    assert.strictEqual(m.sha256, SHA);
    assert.strictEqual(m.version, '1.2.3');
    assert.strictEqual(m.size, SOURCE.length);
    assert.ok(!m.build);
    assert.deepStrictEqual(m.install_steps, []);
    assert.deepStrictEqual(m.save_paths, []);
    assert.ok(Array.isArray(m.launch_commands));
    const d = await download();
    assert.strictEqual(d.headers.get('etag'), `"${SHA}"`);
    assert.strictEqual(d.headers.get('accept-ranges'), 'bytes');
    assert.ok((await body(d)).equals(SOURCE));
    assert.strictEqual((await fetch(`${base}/api.php?action=manifest&appid=zzz`)).status, 404);
    assert.strictEqual((await fetch(`${base}/api.php?action=manifest&appid=..%2Fx`)).status, 400);
});

test('an interrupted download resumes with a Range request', async () => {
    const r = await download({ Range: 'bytes=1000-' });
    assert.strictEqual(r.status, 206);
    assert.strictEqual(r.headers.get('content-range'), `bytes 1000-${SOURCE.length - 1}/${SOURCE.length}`);
    assert.ok((await body(r)).equals(SOURCE.subarray(1000)));
    const past = await download({ Range: `bytes=${SOURCE.length}-` });
    assert.strictEqual(past.status, 416);
    assert.strictEqual(past.headers.get('content-range'), `bytes */${SOURCE.length}`);
});

test('download rejects traversal-looking appid', async () => {
    for (const a of ['..%2F..%2Fetc', '..', 'a%2Fb']) {
        const r = await fetch(`${base}/api.php?action=download&appid=${a}`);
        assert.strictEqual(r.status, 400, a);
        await r.arrayBuffer();
    }
});

test('the archive upload routes are gone', async () => {
    const qs = 'upload_id=u1&filename=game.rar&chunk_index=0&total_chunks=1&offset=0';
    const post = await fetch(`${base}/admin/api/depots/g/upload?${qs}`, {
        method: 'POST', headers: signedIn(srv, { 'Content-Type': 'application/octet-stream' }), body: Buffer.from('x'),
    });
    assert.strictEqual(post.status, 404);
    const status = await fetch(`${base}/admin/api/depots/g/upload/status?upload_id=u1`, { headers: signedIn(srv) });
    assert.strictEqual(status.status, 404);
    assert.ok(fs.readFileSync(path.join(dataDir, 'depots', 'g', 'game.rar')).equals(SOURCE));
    assert.ok(!fs.existsSync(path.join(dataDir, 'depots', 'g', '.uploads')));
});

test('migration is idempotent on a db that already has the columns', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE depots (id INTEGER PRIMARY KEY, appid TEXT, sha256 TEXT); CREATE TABLE users (id INTEGER PRIMARY KEY, is_banned INTEGER DEFAULT 0, register_date INTEGER)');
    runMigrations(db);
    runMigrations(db);
    const cols = db.prepare('PRAGMA table_info(depots)').all().map(c => c.name);
    assert.ok(cols.includes('install_steps_json') && cols.includes('save_paths_json'));
    assert.strictEqual(db.pragma('user_version', { simple: true }), migrations.length);
});
