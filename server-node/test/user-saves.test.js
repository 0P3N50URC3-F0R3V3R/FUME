'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const { adminHeaders } = require('./helpers/admin');

const MB = 1024 * 1024;
let dataDir, srv, base;

async function start() {
    srv = await createApp({ dataDir });
    base = `http://127.0.0.1:${srv.port}`;
}

before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-usaves-'));
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ save_max_upload_mb: 1, save_max_account_mb: 2 }));
    await start();
    for (const appid of ['10', '20', '30']) srv.db.prepare('INSERT INTO depots (appid,name) VALUES (?,?)').run(appid, 'Game ' + appid);
});

after(async () => {
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

function account(name, status = 'active') {
    const id = srv.db.prepare('INSERT INTO users (username,password_hash,steam_id,register_date,status) VALUES (?,?,?,0,?)')
        .run(name, 'x', name, status).lastInsertRowid;
    const token = crypto.randomBytes(32).toString('hex');
    srv.db.prepare('INSERT INTO sessions (token,user_id,expires_at) VALUES (?,?,?)').run(token, id, Math.floor(Date.now() / 1000) + 3600);
    return { id, auth: { Authorization: `Bearer ${token}` } };
}

const put = async (who, appid, body) => {
    const r = await fetch(`${base}/api/saves/${appid}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', ...who.auth }, body, duplex: 'half' });
    return { status: r.status, ...(await r.json()) };
};
const info = async (who, appid) => {
    const r = await fetch(`${base}/api/saves/${appid}`, { headers: who.auth });
    return { status: r.status, ...(await r.json()) };
};
const data = async (who, appid, which = 'current') => {
    const r = await fetch(`${base}/api/saves/${appid}/data?which=${which}`, { headers: who.auth });
    return r.ok ? r.text() : r.status;
};
const stored = () => fs.readdirSync(path.join(dataDir, 'saves'));
const nobody = { auth: {} };

test('every save route needs a signed-in account', async () => {
    assert.strictEqual((await put(nobody, '10', 'x')).status, 401);
    assert.strictEqual((await info(nobody, '10')).status, 401);
    assert.strictEqual(await data(nobody, '10'), 401);
    assert.deepStrictEqual(stored(), []);
});

test('the current and the previous save are kept, per account and game, under server names', async () => {
    const a = account('anna');
    const b = account('bert');
    assert.deepStrictEqual([(await info(a, '10')).current, await data(a, '10')], [null, 404]);
    for (const body of ['one', 'two', 'three']) assert.strictEqual((await put(a, '10', body)).success, true);
    await put(b, '10', 'bert save');
    const i = await info(a, '10');
    assert.strictEqual(i.current.size, 5);
    assert.strictEqual(i.previous.size, 3);
    assert.ok(i.current.created_at > 0 && i.current.id > i.previous.id);
    assert.deepStrictEqual([await data(a, '10'), await data(a, '10', 'previous'), await data(b, '10')], ['three', 'two', 'bert save']);
    assert.strictEqual(stored().length, 3);
    assert.ok(stored().every((n) => /^[0-9a-f]{32}\.sav$/.test(n)));
});

test('bad app ids and unknown games are refused', async () => {
    const a = account('cleo');
    assert.strictEqual((await put(a, 'nope', 'x')).status, 404);
    assert.strictEqual((await put(a, '..%2F..', 'x')).status, 400);
    assert.strictEqual((await put(a, '10', '')).status, 400);
});

test('the size limits hold, also without a declared length, and nothing is left behind', async () => {
    const a = account('dora');
    const before = stored().length;
    assert.strictEqual((await put(a, '10', Buffer.alloc(MB + 1))).status, 413);
    const stream = new ReadableStream({
        start(c) {
            for (let i = 0; i < 20; i++) c.enqueue(Buffer.alloc(MB / 10));
            c.close();
        },
    });
    assert.strictEqual((await put(a, '10', stream)).status, 413);
    assert.strictEqual(stored().length, before);
    assert.strictEqual((await put(a, '10', Buffer.alloc(MB))).success, true);
    assert.strictEqual((await put(a, '20', Buffer.alloc(MB))).success, true);
    const full = await put(a, '30', 'x');
    assert.deepStrictEqual([full.status, /full/.test(full.error)], [413, true]);
    // A new version frees the one that stops being kept.
    assert.strictEqual((await put(a, '10', 'small')).status, 413);
    assert.strictEqual(stored().length, before + 2);
});

test('deleting a game keeps the players saves; deleting an account removes them', async () => {
    const a = account('emil');
    await put(a, '20', 'keep me');
    await fetch(`${base}/admin/api/depots/20`, { method: 'DELETE', headers: adminHeaders(srv) });
    assert.strictEqual(await data(a, '20'), 'keep me');

    const gone = account('fina', 'pending');
    srv.db.prepare('INSERT INTO user_saves (user_id,appid,file,size,created_at) VALUES (?,?,?,?,?)').run(gone.id, '10', 'f'.repeat(32) + '.sav', 1, 1);
    fs.writeFileSync(path.join(dataDir, 'saves', 'f'.repeat(32) + '.sav'), 'x');
    await fetch(`${base}/admin/api/users/${gone.id}/reject`, { method: 'POST', headers: adminHeaders(srv) });
    assert.ok(!stored().includes('f'.repeat(32) + '.sav'));
    assert.strictEqual(srv.db.prepare('SELECT COUNT(*) AS n FROM user_saves WHERE user_id=?').get(gone.id).n, 0);
});

test('a restart removes unfinished uploads and files without a record, and keeps saves', async () => {
    const a = account('gus');
    await put(a, '10', 'survives');
    fs.writeFileSync(path.join(dataDir, 'saves', 'abc.part'), 'x');
    fs.writeFileSync(path.join(dataDir, 'saves', 'e'.repeat(32) + '.sav'), 'x');
    await srv.close();
    await start();
    assert.ok(!stored().includes('abc.part') && !stored().includes('e'.repeat(32) + '.sav'));
    assert.strictEqual(await data(a, '10'), 'survives');
});

test('save path validation knows the Documents and Saved Games tokens', () => {
    const { normalizeJsonField } = require('../src/manifest');
    const ok = JSON.stringify(['%DOCUMENTS%\\My Games\\X', '%savedgames%/X']);
    assert.deepStrictEqual(normalizeJsonField('save_paths_json', ok), { value: ok });
    for (const bad of ['%DOCUMENTS%', '%SAVEDGAMES%\\', '%DOCUMENTSX%\\a', '%TEMP%\\a']) {
        assert.ok(normalizeJsonField('save_paths_json', JSON.stringify([bad])).error, bad);
    }
});
