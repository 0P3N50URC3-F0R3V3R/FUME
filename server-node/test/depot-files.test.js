'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { adminHeaders: signedIn } = require('./helpers/admin');

let dataDir, srv, base;

before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-files-'));
    srv = await createApp({ dataDir });
    base = `http://127.0.0.1:${srv.port}`;
    srv.db.prepare("INSERT INTO depots (appid,name) VALUES ('g','G')").run();
});

after(async () => {
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => srv.db.prepare('DELETE FROM depot_files').run());

const api = async (method, url, body, headers = signedIn(srv)) => {
    const r = await fetch(`${base}/admin/api/${url}`, {
        method, headers: { ...headers, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
};
const files = (method, body, appid = 'g') => api(method, `depots/${appid}/files`, body);
const manifest = async (appid = 'g') => (await fetch(`${base}/api.php?action=manifest&appid=${appid}`)).json();
const count = (appid = 'g') => srv.db.prepare('SELECT COUNT(*) AS n FROM depot_files WHERE appid=?').get(appid).n;

test('saved files reach the manifest; same path in another case replaces', async () => {
    const first = '\uFEFFa=1\r\n';
    assert.equal((await files('PUT', { path: 'bin\\steam_settings\\configs.app.ini', content: first })).status, 200);
    assert.deepStrictEqual((await manifest()).file_overrides, [{ path: 'bin/steam_settings/configs.app.ini', content: first }]);
    await files('PUT', { path: 'BIN/steam_settings/configs.app.ini', content: 'a=2\n' });
    const m = await manifest();
    assert.equal(m.file_overrides.length, 1);
    assert.equal(m.file_overrides[0].content, 'a=2\n');
    assert.ok(!m.file_overrides[0].path.includes('\\'));
    assert.deepStrictEqual((await files('GET')).body, { success: true, files: m.file_overrides });
});

test('case is ignored beyond ASCII, for replacing and deleting', async () => {
    await files('PUT', { path: 'Ékezet.ini', content: '1' });
    await files('PUT', { path: 'ékezet.ini', content: '2' });
    assert.deepStrictEqual((await files('GET')).body.files, [{ path: 'ékezet.ini', content: '2' }]);
    assert.equal((await files('DELETE', { path: 'ÉKEZET.INI' })).status, 200);
    assert.equal(count(), 0);
});

test('bad paths, types and sizes are refused', async () => {
    const bad = ['../a.ini', 'a/../b.ini', '/a.ini', '\\a.ini', 'C:/a.ini', 'a.exe', 'a.ini ', 'a.ini.', 'a./b.ini', 'a /b.ini',
        './a.ini', 'a//b.ini', 'a\n.ini', 'a\x7f.ini', '', 'x'.repeat(257) + '.ini', 5, undefined, ['a.ini']];
    for (const p of bad) assert.equal((await files('PUT', { path: p, content: '' })).status, 400, String(p));
    for (const content of ['x'.repeat(262145), 'é'.repeat(131073), 'a\0', 'a\ud800', 5, undefined, null])
        assert.equal((await files('PUT', { path: 'a.ini', content })).status, 400, String(content).slice(0, 20));
    assert.equal((await files('DELETE', {})).status, 400);
    assert.equal(count(), 0);
});

test('every allowed type and the size limits are accepted', async () => {
    for (const p of ['a.ini', 'a.JSON', 'a.txt', 'a.cfg', 'a.bat', 'a.cmd', 'x'.repeat(256) + '.ini'])
        assert.equal((await files('PUT', { path: p, content: '' })).status, 200, p);
    assert.equal((await files('PUT', { path: 'big.ini', content: 'é'.repeat(131072) })).status, 200);
});

test('limit of 30; replacing at the limit works; delete frees a slot and depot delete removes all', async () => {
    assert.equal((await api('POST', 'depots', { appid: 'full', name: 'Full' })).status, 200);
    const put = (p, content = '') => files('PUT', { path: p, content }, 'full');
    for (let i = 0; i < 30; i++) assert.equal((await put(`${i}.ini`)).status, 200, String(i));
    const over = await put('30.ini');
    assert.equal(over.status, 400);
    assert.match(over.body.error, /30/);
    assert.equal((await put('0.INI', 'new')).status, 200);
    assert.equal(count('full'), 30);
    assert.equal((await files('DELETE', { path: '1.ini' }, 'full')).status, 200);
    assert.equal((await put('30.ini')).status, 200);
    await files('PUT', { path: 'kept.ini', content: '' });
    assert.equal((await api('DELETE', 'depots/full')).status, 200);
    assert.equal(count('full'), 0);
    assert.equal(count(), 1);
});

test('files of an unknown depot are refused', async () => {
    assert.equal((await files('GET', undefined, 'nope')).status, 404);
    assert.equal((await files('PUT', { path: 'a.ini', content: '' }, 'nope')).status, 404);
    assert.equal(count('nope'), 0);
});

test('players cannot read or write files', async () => {
    for (const [method, body] of [['GET'], ['PUT', { path: 'a.ini', content: '' }], ['DELETE', { path: 'a.ini' }]])
        assert.equal((await api(method, 'depots/g/files', body, {})).status, 401, method);
    assert.equal(count(), 0);
});

test('a depot can be created hidden', async () => {
    const active = (appid) => srv.db.prepare('SELECT is_active FROM depots WHERE appid=?').get(appid)?.is_active;
    assert.equal((await api('POST', 'depots', { appid: 'hid', name: 'H', is_active: 0 })).status, 200);
    assert.equal((await api('POST', 'depots', { appid: 'vis', name: 'V' })).status, 200);
    assert.equal((await api('POST', 'depots', { appid: 'one', name: 'O', is_active: 1 })).status, 200);
    assert.deepStrictEqual(['hid', 'vis', 'one'].map(active), [0, 1, 1]);
    for (const is_active of [2, -1, '0', null, true])
        assert.equal((await api('POST', 'depots', { appid: 'bad', name: 'B', is_active })).status, 400, String(is_active));
    assert.equal(active('bad'), undefined);
});

test('Nemir folder is validated, listed and carried by the manifest', async () => {
    assert.equal((await manifest()).nemir_settings_path, '');
    for (const p of ['a/b', 'a\\b', 'My Game/.cfg', 'console', '.', '']) {
        assert.equal((await api('PUT', 'depots/g', { nemir_settings_path: p })).status, 200, p);
        assert.equal((await manifest()).nemir_settings_path, p);
        assert.equal((await api('GET', 'depots')).body.depots.find(d => d.appid === 'g').nemir_settings_path, p);
    }
    await api('PUT', 'depots/g', { nemir_settings_path: 'keep' });
    for (const p of ['../x', 'a/../b', 'a\\..', '.. /x', '/a', '\\\\srv\\s', 'C:/a', 'a:b', 'a\nb', 'x'.repeat(261), 5, null,
        'My Game/epic ', './epic', 'a//b', 'epic.', 'bin/', '. ', 'a/./b', 'con', 'a/NUL.d/b', 'COM1']) {
        const r = await api('PUT', 'depots/g', { name: 'changed', nemir_settings_path: p });
        assert.equal(r.status, 400, String(p));
        assert.match(r.body.error, /nemir_settings_path/);
    }
    assert.deepStrictEqual(srv.db.prepare("SELECT name, nemir_settings_path FROM depots WHERE appid='g'").get(),
        { name: 'G', nemir_settings_path: 'keep' });
});

test('Windows device names are refused as file paths', async () => {
    for (const p of ['CON.ini', 'nul.txt', 'COM1.cfg', 'lpt9.json', 'aux/x.ini', 'a\\PRN .ini', 'conout$.bat', 'com\u00b9.cmd'])
        assert.equal((await files('PUT', { path: p, content: '' })).status, 400, p);
    for (const p of ['console.ini', 'com10.cfg'])
        assert.equal((await files('PUT', { path: p, content: '' })).status, 200, p);
});
