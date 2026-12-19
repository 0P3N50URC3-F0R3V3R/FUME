'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { adminHeaders } = require('./helpers/admin');

let dataDir, srv, base;

before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-shots-'));
    srv = await createApp({ dataDir });
    base = `http://127.0.0.1:${srv.port}`;
    srv.db.prepare('INSERT INTO depots (appid,name) VALUES (?,?)').run('10', 'Ten');
});

after(async () => {
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

async function upload(type, name = 'a.png', bytes = type) {
    const form = new FormData();
    form.append('image', new Blob([bytes]), name);
    const r = await fetch(`${base}/admin/api/depots/10/images/${type}`, { method: 'POST', body: form, headers: adminHeaders(srv) });
    return { status: r.status, ...(await r.json()) };
}
const remove = async (type, headers = adminHeaders(srv)) => {
    const r = await fetch(`${base}/admin/api/depots/10/images/${type}`, { method: 'DELETE', headers });
    return { status: r.status, ...(await r.json()) };
};
const info = async () => (await (await fetch(`${base}/api.php?action=depot_info&appid=10`)).json()).depot;
const file = (name) => path.join(dataDir, 'depots', '10', 'images', name);

test('six screenshots can be stored and are listed like the other art', async () => {
    for (let i = 1; i <= 6; i++) assert.strictEqual((await upload('screenshot' + i)).success, true);
    assert.strictEqual((await upload('screenshot7')).status, 400);
    const d = await info();
    assert.strictEqual(d.screenshot5_url, '/data/depots/10/images/screenshot5.png');
    assert.strictEqual(d.images.screenshot1, '/data/depots/10/images/screenshot1.png');
    assert.strictEqual(await (await fetch(base + d.screenshot1_url)).text(), 'screenshot1');
});

test('deleting an image removes its row and file and nothing else', async () => {
    await upload('cover');
    await upload('screenshot2');
    assert.deepStrictEqual(await remove('screenshot2'), { status: 200, success: true });
    const d = await info();
    assert.strictEqual(d.screenshot2_url, undefined);
    assert.strictEqual(d.images.screenshot2, undefined);
    assert.ok(!fs.existsSync(file('screenshot2.png')));
    assert.ok(fs.existsSync(file('screenshot1.png')) && fs.existsSync(file('cover.png')));
    assert.ok(d.cover_url && d.screenshot1_url);
    assert.deepStrictEqual(await remove('screenshot2'), { status: 200, success: true });

    assert.strictEqual((await remove('cover')).success, true);
    assert.strictEqual((await info()).images.cover, null);
});

test('deleting an image needs an admin and a known type', async () => {
    assert.strictEqual((await remove('screenshot1', {})).status, 401);
    assert.strictEqual((await remove('wallpaper')).status, 400);
    assert.ok(fs.existsSync(file('screenshot1.png')));
});

test('pictures may be read cross-origin; the rest of the API may not', async () => {
    await upload('cover');
    const picture = await fetch(base + (await info()).cover_url);
    assert.strictEqual(picture.headers.get('access-control-allow-origin'), '*');
    assert.strictEqual(picture.headers.get('content-security-policy'), 'sandbox');
    const api = await fetch(`${base}/api.php?action=depot_list`);
    assert.strictEqual(api.headers.get('access-control-allow-origin'), null);
});
