'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { adminHeaders: signedIn } = require('./helpers/admin');

const PASS = 'test-pass-123';
const FILE = Buffer.from('0123456789abcdefghij');
let dataDir, srv, base;

before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-test-'));
    srv = await createApp({ dataDir });
    base = `http://127.0.0.1:${srv.port}`;
    fs.mkdirSync(path.join(dataDir, 'depots', 'a'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'depots', 'a', 'a.rar'), FILE);
    srv.db.prepare("INSERT INTO depots (appid,name,rar_filename,file_size) VALUES ('a','A','a.rar',?)").run(FILE.length);
});

after(async () => {
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const jsonHeaders = () => signedIn(srv, { 'Content-Type': 'application/json' });

test('rejects traversal appid in path param', async () => {
    const r = await fetch(`${base}/admin/api/depots/..%2Fx/images/icon`, { method: 'POST', headers: signedIn(srv) });
    assert.strictEqual(r.status, 400);
});

test('rejects traversal appid in body', async () => {
    const r = await fetch(`${base}/admin/api/depots`, {
        method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ appid: '../x', name: 'x' }),
    });
    assert.strictEqual(r.status, 400);
});

test('rejects unknown image type', async () => {
    const r = await fetch(`${base}/admin/api/depots/a/images/evil`, { method: 'POST', headers: signedIn(srv) });
    assert.strictEqual(r.status, 400);
});

test('admin password in query is not accepted, header is', async () => {
    const q = await fetch(`${base}/admin/api/depots?admin_pass=${PASS}`);
    assert.strictEqual(q.status, 401);
    const h = await fetch(`${base}/admin/api/depots`, { headers: signedIn(srv) });
    assert.strictEqual(h.status, 200);
});

test('admin password in body is not accepted', async () => {
    const r = await fetch(`${base}/admin/api/news`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ admin_pass: PASS, title: 't', body: 'b' }),
    });
    assert.strictEqual(r.status, 401);
});

test('download range handling', async () => {
    const url = `${base}/api.php?action=download&appid=a`;
    const suffix = await fetch(url, { headers: { Range: 'bytes=-5' } });
    assert.strictEqual(suffix.status, 206);
    assert.strictEqual(Buffer.from(await suffix.arrayBuffer()).toString(), 'fghij');

    const one = await fetch(url, { headers: { Range: 'bytes=0-0' } });
    assert.strictEqual(one.status, 206);
    assert.strictEqual(Buffer.from(await one.arrayBuffer()).toString(), '0');

    const bad = await fetch(url, { headers: { Range: 'bytes=999999-' } });
    assert.strictEqual(bad.status, 416);

    const full = await fetch(url);
    assert.strictEqual(full.status, 200);
    assert.strictEqual(Buffer.from(await full.arrayBuffer()).toString(), FILE.toString());
});

const assertInert = (r, label) => {
    assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff', label);
    assert.strictEqual(r.headers.get('content-security-policy'), 'sandbox', label);
};

test('uploaded attachments are served as sandboxed downloads with their own Content-Type', async () => {
    for (const [name, type] of [['x.html', /^text\/html/], ['x.svg', /^image\/svg\+xml/], ['x.xhtml', /xhtml/], ['x.xml', /xml/], ['x.png', /^image\/png/]]) {
        const fd = new FormData();
        fd.append('file', new Blob(['<script>alert(1)</script>']), name);
        const { url } = await (await fetch(`${base}/api/attachment`, { method: 'POST', body: fd })).json();
        for (const [headers, status] of [[{}, 200], [{ Range: 'bytes=0-4' }, 206]]) {
            const r = await fetch(base + url, { headers });
            await r.arrayBuffer();
            assert.strictEqual(r.status, status, name);
            assert.strictEqual(r.headers.get('content-disposition'), 'attachment', name);
            assert.match(r.headers.get('content-type'), type, name);
            assertInert(r, name);
        }
    }
});

async function uploadImage(type, filename) {
    const fd = new FormData();
    fd.append('image', new Blob(['not really an image']), filename);
    const r = await fetch(`${base}/admin/api/depots/a/images/${type}`, { method: 'POST', headers: signedIn(srv), body: fd });
    return { status: r.status, body: await r.json() };
}

test('image upload rejects non-image extensions and writes nothing', async () => {
    const dir = path.join(dataDir, 'depots', 'a', 'images');
    for (const name of ['x.html', 'x.htm', 'x.svg', 'x.xhtml', 'x.xml', 'x.js', 'x.exe', 'x.png.html', 'noext', '.png', 'x.png ']) {
        const r = await uploadImage('icon', name);
        assert.strictEqual(r.status, 400, name);
        assert.strictEqual(r.body.success, false, name);
    }
    assert.ok(!fs.existsSync(dir), 'nothing created');
    assert.strictEqual(srv.db.prepare("SELECT COUNT(*) AS n FROM depot_images WHERE appid='a'").get().n, 0);
});

test('allowed images upload and are served with nosniff and sandbox, displayable inline', async () => {
    const types = { png: 'image/png', JPG: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: /bmp/, ico: /icon/ };
    for (const [ext, type] of Object.entries(types)) {
        const up = await uploadImage('cover', `pic.${ext}`);
        assert.strictEqual(up.status, 200, ext);
        assert.strictEqual(up.body.filename, `cover.${ext.toLowerCase()}`);
        const r = await fetch(base + up.body.url);
        assert.strictEqual(await r.text(), 'not really an image');
        assert.match(r.headers.get('content-type'), new RegExp(type), ext);
        assert.strictEqual(r.headers.get('content-disposition'), null, ext);
        assertInert(r, ext);
    }
});

test('the depots tree serves only images in the images folder of an active depot', async () => {
    const put = (file, content = 'x') => {
        const p = path.join(dataDir, 'depots', ...file.split('/'));
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
    };
    for (const f of ['a/legacy.html', 'a/root.png', 'a/images/page.html', 'a/images/hidden.rar', 'a/images/.x.png',
        'a/images/sub/deep.png', 'off/images/icon.png', 'off/off.rar', 'orphan/images/icon.png']) put(f);
    put('a/images/shot.png', '0123456789');
    srv.db.prepare("INSERT INTO depots (appid,name,is_active) VALUES ('off','Off',0)").run();

    const status = async (url) => {
        const r = await fetch(`${base}/data/depots/${url}`);
        await r.arrayBuffer();
        return r.status;
    };
    for (const url of ['a/a.rar', 'a/legacy.html', 'a/root.png', 'a/images/page.html', 'a/images/hidden.rar',
        'a/images/.x.png', 'a/images/sub/deep.png', 'a/images/..%2Froot.png', 'a/images/..%5Croot.png',
        'a/images/missing.png', 'a/images/shot.png%3A%3A%24DATA', 'a/images/', 'off/images/icon.png', 'off/off.rar',
        'orphan/images/icon.png', 'nope/images/icon.png', '..%2Fx/images/icon.png']) {
        assert.strictEqual(await status(url), 404, url);
    }
    const ranged = await fetch(`${base}/data/depots/a/images/shot.png`, { headers: { Range: 'bytes=2-4' } });
    assert.strictEqual(ranged.status, 206);
    assert.strictEqual(await ranged.text(), '234');
    assertInert(ranged, 'range');

    srv.db.prepare("UPDATE depots SET is_active=1 WHERE appid='off'").run();
    assert.strictEqual(await status('off/images/icon.png'), 200);
});

const configDir = (content) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-badcfg-'));
    const file = path.join(d, 'config.json');
    if (content !== undefined) fs.writeFileSync(file, content);
    return { d, file, drop: () => fs.rmSync(d, { recursive: true, force: true }) };
};
const CLOSED = { adminPass: 'keep-me', registration: 'closed', lanChat: false, discovery_port: 5002, server_name: 'Box', attachment_max_total_mb: 2048,
    server_id: '0123456789abcdef0123456789abcdef', log_level: 'info', save_max_upload_mb: 256, save_max_account_mb: 1024, save_max_total_mb: 20480, update_mode: 'ask', update_prerelease: 0 };

test('a BOM-prefixed config keeps registration closed and the password', async () => {
    const { loadConfig, discoveryPortSetting, saveSettings } = require('../src/config');
    const c = configDir('﻿' + JSON.stringify(CLOSED));
    try {
        const bytes = fs.readFileSync(c.file);
        assert.strictEqual(discoveryPortSetting(c.d), 5002);
        const cfg = loadConfig(c.d);
        assert.deepStrictEqual([cfg.registration, cfg.lanChat], ['closed', false]);
        saveSettings(c.d, { lanChat: true });
        const { adminPass, ...kept } = CLOSED;
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(c.file, 'utf8')), { ...kept, lanChat: true });
    } finally { c.drop(); }
});

const BROKEN = ['{ broken', '', JSON.stringify(CLOSED) + ',', '{"adminPass":"keep-me","registration":"closed",}',
    '[]', '[{"adminPass":"keep-me"}]', '"text"', '5', 'null', 'true'];

test('an existing config that is not a JSON object stops startup and stays byte-identical', async () => {
    const { loadConfig, discoveryPortSetting, saveSettings } = require('../src/config');
    for (const content of BROKEN) {
        const c = configDir(content);
        try {
            const namesFile = (e) => e.message.includes(c.file) && !e.message.includes('keep-me');
            assert.throws(() => loadConfig(c.d), namesFile, content);
            await assert.rejects(createApp({ dataDir: c.d }), namesFile, content);
            assert.throws(() => saveSettings(c.d, { lanChat: true }), namesFile, content);
            assert.strictEqual(discoveryPortSetting(c.d), 47586, 'must not throw outside createApp');
            assert.strictEqual(fs.readFileSync(c.file, 'utf8'), content);
            assert.deepStrictEqual(fs.readdirSync(c.d), ['config.json']);
        } finally { c.drop(); }
    }
});

test('a config read error throws and leaves the file alone; a missing file still generates', (t) => {
    const { loadConfig } = require('../src/config');
    const c = configDir(JSON.stringify(CLOSED));
    const fresh = configDir();
    try {
        const real = fs.readFileSync;
        const mock = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
            if (file === c.file) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
            return real(file, ...rest);
        });
        assert.throws(() => loadConfig(c.d), (e) => e.message.includes(c.file) && /EACCES/.test(e.message));
        mock.mock.restore();
        assert.strictEqual(fs.readFileSync(c.file, 'utf8'), JSON.stringify(CLOSED));

        const cfg = loadConfig(fresh.d);
        assert.deepStrictEqual([cfg.registration, cfg.lanChat], ['open', true]);
        assert.ok(fs.existsSync(fresh.file));
    } finally { c.drop(); fresh.drop(); }
});

test('server.js prints the config error and exits 1 without a stack trace', () => {
    const { spawnSync } = require('node:child_process');
    const c = configDir('{ broken');
    try {
        for (const DISCOVERY_PORT of ['', '0']) {
            const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
                env: { ...process.env, DATA_DIR: c.d, PORT: '0', DISCOVERY_PORT },
                encoding: 'utf8', timeout: 20000,
            });
            assert.strictEqual(r.status, 1, r.stderr);
            assert.ok(r.stderr.includes(c.file), r.stderr);
            assert.strictEqual(r.stderr.trim().split(/\r?\n/).length, 1, r.stderr);
            assert.strictEqual(r.stdout, '');
        }
        assert.strictEqual(fs.readFileSync(c.file, 'utf8'), '{ broken');
    } finally { c.drop(); }
});

test('loadConfig writes defaults and no admin password', () => {
    const { loadConfig } = require('../src/config');
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-cfg-'));
    try {
        const a = loadConfig(d);
        assert.strictEqual(a.registration, 'open');
        assert.strictEqual(loadConfig(d).server_id, a.server_id);
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(d, 'config.json'), 'utf8')).adminPass, undefined);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

// ws re-emits the HTTP server's 'error'; unheard, it crashed before server.js could print "Port in use".
test('a port in use rejects createApp with EADDRINUSE', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-busy-'));
    await assert.rejects(createApp({ dataDir: d, port: srv.port }), { code: 'EADDRINUSE' });
});

test('server.js on a busy port names both ways to pick another one', () => {
    const { spawnSync } = require('node:child_process');
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-busy-msg-'));
    try {
        const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
            env: { ...process.env, DATA_DIR: d, PORT: String(srv.port), DISCOVERY_PORT: '0' },
            encoding: 'utf8', timeout: 20000,
        });
        assert.strictEqual(r.status, 1, r.stderr);
        assert.ok(r.stderr.includes(`start.bat ${srv.port + 1}`), r.stderr);
        assert.ok(r.stderr.includes(`node server.js ${srv.port + 1}`), r.stderr);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('ban refuses the last admin however the id is spelled', async () => {
    const headers = signedIn(srv);
    const { id } = srv.db.prepare("SELECT id FROM users WHERE username='_testadmin'").get();
    const r = await fetch(`${base}/admin/api/users/${id}.0/ban`, { method: 'POST', headers });
    assert.strictEqual(r.status, 409);
});

test('an image upload replaces the file only when complete and keeps its extension name', async () => {
    srv.db.prepare("INSERT INTO depots (appid,name) VALUES ('img','I')").run();
    const upload = (name, text) => {
        const form = new FormData();
        form.append('image', new Blob([text]), name);
        return fetch(`${base}/admin/api/depots/img/images/icon`, { method: 'POST', headers: signedIn(srv), body: form });
    };
    assert.strictEqual((await (await upload('x.PNG', 'one')).json()).filename, 'icon.png');
    await upload('y.png', 'two');
    const dir = path.join(dataDir, 'depots', 'img', 'images');
    assert.deepStrictEqual(fs.readdirSync(dir), ['icon.png']);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'icon.png'), 'utf8'), 'two');
});

test('attachments: an unsafe extension is dropped and a non-ASCII name survives', async () => {
    const form = new FormData();
    form.append('file', new Blob(['x']), 'árvíztűrő.c#');
    const r = await (await fetch(`${base}/api/attachment`, { method: 'POST', body: form })).json();
    assert.match(r.url, /^\/attachments\/\d+_[0-9a-f]{8}$/);
    assert.strictEqual(srv.db.prepare('SELECT original_name n FROM chat_attachments WHERE id=?').get(r.id).n, 'árvíztűrő.c#');
});
