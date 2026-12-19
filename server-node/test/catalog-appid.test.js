'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { adminHeaders } = require('./helpers/admin');

let dataDir, srv, base;
const saved = process.env.FUME_ANY_APPID;

before(async () => {
    delete process.env.FUME_ANY_APPID;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-catalog-'));
    srv = await createApp({ dataDir });
    base = `http://127.0.0.1:${srv.port}`;
});

after(async () => {
    await srv.close();
    if (saved !== undefined) process.env.FUME_ANY_APPID = saved;
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const create = async (appid) => (await fetch(`${base}/admin/api/depots`, {
    method: 'POST', headers: adminHeaders(srv, { 'Content-Type': 'application/json' }), body: JSON.stringify({ appid, name: 'G ' + appid }),
})).status;

test('a new game needs a Steam App ID or PREFIX_number', async () => {
    for (const ok of ['480', 'noid_1', 'GOG_1207658930', 'UBI_2', 'Epic_3', 'Origin_4', 'Blizz_5']) assert.strictEqual(await create(ok), 200, ok);
    for (const bad of ['portal', 'noid', 'noid_', '12ab', 'a_b', '../1', 'x_1_2', '']) assert.strictEqual(await create(bad), 400, bad);
});
