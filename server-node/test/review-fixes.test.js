'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { createCommands } = require('../src/commands');
const { adminHeaders } = require('./helpers/admin');

const MB = 1024 * 1024;
let dataDir, srv, base;

before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-review-'));
    fs.writeFileSync(path.join(dataDir, 'config.json'),
        JSON.stringify({ save_max_upload_mb: 1, save_max_account_mb: 2, save_max_total_mb: 3 }));
    srv = await createApp({ dataDir });
    base = `http://127.0.0.1:${srv.port}`;
});

after(async () => {
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const game = (appid) => srv.db.prepare('INSERT INTO depots (appid,name) VALUES (?,?)').run(appid, 'Game ' + appid);
function account(name) {
    const id = srv.db.prepare("INSERT INTO users (username,password_hash,steam_id,register_date,status) VALUES (?,'x',?,0,'active')")
        .run(name, name).lastInsertRowid;
    const token = crypto.randomBytes(32).toString('hex');
    srv.db.prepare('INSERT INTO sessions (token,user_id,expires_at) VALUES (?,?,?)').run(token, id, Math.floor(Date.now() / 1000) + 3600);
    return { Authorization: `Bearer ${token}` };
}
const put = async (auth, appid, body) => (await fetch(`${base}/api/saves/${appid}`,
    { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', ...auth }, body })).status;
const remove = (appid) => fetch(`${base}/admin/api/depots/${appid}`, { method: 'DELETE', headers: adminHeaders(srv) });
const depotDir = (...p) => path.join(dataDir, 'depots', ...p);

test('saves of all accounts together have a limit', async () => {
    game('1');
    for (const name of ['a', 'b', 'c']) assert.strictEqual(await put(account(name), '1', Buffer.alloc(MB)), 200);
    assert.strictEqual(await put(account('d'), '1', Buffer.alloc(MB)), 413);
    srv.db.prepare('DELETE FROM user_saves').run();
});

test('saves of deleted games do not count against the account', async () => {
    for (const appid of ['2', '3', '4']) game(appid);
    const auth = account('e');
    assert.strictEqual(await put(auth, '2', Buffer.alloc(MB)), 200);
    assert.strictEqual(await put(auth, '3', Buffer.alloc(MB)), 200);
    assert.strictEqual(await put(auth, '4', Buffer.alloc(MB)), 413);
    await remove('2');
    assert.strictEqual(await put(auth, '4', Buffer.alloc(MB)), 200);
    srv.db.prepare('DELETE FROM user_saves').run();
});

test('one account uploads one save at a time', async () => {
    game('5');
    const auth = account('f');
    const first = http.request(`${base}/api/saves/5`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', ...auth } });
    const answered = new Promise((resolve) => first.on('response', (res) => { res.resume(); resolve(res.statusCode); }));
    first.write('part');
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(await put(auth, '5', 'x'), 429);
    first.end();
    assert.strictEqual(await answered, 200);
    assert.strictEqual(await put(auth, '5', 'x'), 200);
});

test('deleting a game that does not exist leaves a folder of that name alone', async () => {
    fs.mkdirSync(depotDir('999'), { recursive: true });
    assert.strictEqual((await remove('999')).status, 404);
    assert.ok(fs.existsSync(depotDir('999')));
});

test('a picture for a game deleted meanwhile is refused and brings nothing back', async () => {
    const form = new FormData();
    form.append('image', new Blob(['png']), 'cover.png');
    const r = await fetch(`${base}/admin/api/depots/998/images/cover`, { method: 'POST', headers: adminHeaders(srv), body: form });
    assert.strictEqual(r.status, 404);
    assert.ok(!fs.existsSync(depotDir('998')));
    assert.ok(!srv.db.prepare("SELECT 1 FROM depot_images WHERE appid='998'").get());
});

test('a folder that cannot be moved is emptied without blocking the server', async (t) => {
    game('6');
    fs.mkdirSync(depotDir('6'), { recursive: true });
    const real = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
        if (from === depotDir('6')) throw Object.assign(new Error('locked'), { code: 'EPERM' });
        return real(from, to);
    });
    const sync = t.mock.method(fs, 'rmSync');
    assert.strictEqual((await remove('6')).status, 200);
    assert.ok(!sync.mock.calls.some((c) => c.arguments[0] === depotDir('6')));
    assert.ok(!fs.existsSync(depotDir('6')));
});

test('the console takes a password with spaces whole', async () => {
    const run = createCommands(srv, { stop: () => {} });
    assert.match(await run('admin  greta  correct horse battery'), /greta is now an admin/);
    const r = await fetch(`${base}/api.php?action=login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'greta', password: 'correct horse battery' }),
    });
    assert.strictEqual((await r.json()).success, true);
});
