'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createApp } = require('../src/app');
const { adminHeaders: signedIn } = require('./helpers/admin');


async function withApp(config, fn) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-sec-'));
    if (config) fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(config));
    const srv = await createApp({ dataDir });
    const base = `http://127.0.0.1:${srv.port}`;
    const post = async (url, body, headers = {}) => {
        const r = await fetch(base + url, {
            method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
        });
        return { status: r.status, headers: r.headers, body: await r.json() };
    };
    try { await fn({ srv, dataDir, base, post, db: srv.db }); } finally {
        await srv.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

const LIMITED = { success: false, error: 'Too many requests, try again later' };

const assertLimited = (r) => {
    assert.deepStrictEqual([r.status, r.body], [429, LIMITED]);
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
};

// ---- #7 password hashing and auth rate limit -------------------------------------

test('rate limiter: sliding window per key, bounded key count', () => {
    const { createRateLimiter } = require('../src/ratelimit');
    let t = 1000;
    const l = createRateLimiter({ max: 2, windowMs: 1000, maxKeys: 2, now: () => t });
    assert.strictEqual(l.take('a'), 0);
    t += 600;
    assert.strictEqual(l.take('a'), 0);
    assert.strictEqual(l.take('a'), 1);
    assert.strictEqual(l.take('b'), 0);
    t += 401;
    assert.strictEqual(l.take('a'), 0, 'the first hit left the window');
    assert.ok(l.take('a') > 0, 'the second one has not');
    l.take('c');
    l.take('d');
    assert.strictEqual(l.size(), 2);
});

test('register and login hash off the event loop, and a concurrent duplicate name is refused cleanly', (t) => withApp(null, async (s) => {
    const sync = t.mock.method(crypto, 'pbkdf2Sync');
    const both = await Promise.all([0, 1].map(() => s.post('/api.php?action=register', { username: 'alice', password: 'password' })));
    assert.deepStrictEqual(both.map((r) => r.body.success).sort(), [false, true]);
    assert.strictEqual(both.find((r) => !r.body.success).body.error, 'Username taken');
    assert.strictEqual((await s.post('/api.php?action=login', { username: 'alice', password: 'password' })).body.success, true);
    assert.strictEqual(sync.mock.callCount(), 0);
    assert.match(s.db.prepare('SELECT password_hash FROM users').get().password_hash, /^pbkdf2:[0-9a-f]{32}:[0-9a-f]{128}$/);
}));

test('login and register are rate limited per IP, through every route form', () => withApp(null, async (s) => {
    for (const action of ['login', 'register']) {
        for (let i = 0; i < 30; i++) assert.strictEqual((await s.post(`/api.php?action=${action}`, {})).status, 200, `${action} ${i}`);
        assertLimited(await s.post(`/api.php?action=${action}`, {}));
        assertLimited(await s.post('/api.php', { action }));
        assert.strictEqual((await fetch(`${s.base}/api/${action}`)).status, 429);
    }
    assert.strictEqual((await fetch(`${s.base}/api.php?action=ping`)).status, 200);
}));

// ---- #8 anonymous storage ---------------------------------------------------------

const attach = async (s, bytes, { name = 'a.bin', fields = {} } = {}) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    fd.append('file', new Blob([Buffer.alloc(bytes, 1)]), name);
    const r = await fetch(`${s.base}/api/attachment`, { method: 'POST', body: fd });
    return { status: r.status, headers: r.headers, body: await r.json() };
};
const onDisk = (s) => fs.readdirSync(path.join(s.dataDir, 'attachments')).length;
const count = (s, table) => s.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test('public JSON and form bodies are limited to 64 KB; admin bodies are not', () => withApp(null, async (s) => {
    const big = 'x'.repeat(70 * 1024);
    for (const url of ['/api/chat_message', '/api.php?action=login']) {
        const r = await s.post(url, { message: big });
        assert.deepStrictEqual([r.status, r.body.success], [413, false], url);
        const form = await fetch(s.base + url, { method: 'POST', body: new URLSearchParams({ message: big }) });
        assert.strictEqual(form.status, 413, url);
    }
    assert.strictEqual(count(s, 'chat_messages'), 0);
    const news = await s.post('/admin/api/news', { title: 't', body: big }, signedIn(s.srv || s));
    assert.deepStrictEqual([news.status, news.body.success], [200, true]);
    const form = await fetch(`${s.base}/api/chat_message`, { method: 'POST', body: new URLSearchParams({ message: 'hi', client_id: '3' }) });
    assert.strictEqual((await form.json()).success, true);
    assert.strictEqual(s.db.prepare('SELECT client_id FROM chat_messages').get().client_id, 3);
}));

test('stored chat fields are capped and non-strings are not stored', () => withApp(null, async (s) => {
    const long = 'y'.repeat(5000);
    const r = await s.post('/api/chat_message', {
        message: long, from_name: long, from_steam_id: long, to_steam_id: long,
        attachment_url: long, attachment_name: long, client_id: { a: 1 },
    });
    assert.strictEqual(r.body.success, true);
    const row = s.db.prepare('SELECT * FROM chat_messages').get();
    assert.deepStrictEqual(
        [row.message.length, row.from_name.length, row.from_steam_id.length, row.to_steam_id.length,
            row.attachment_url.length, row.attachment_name.length, row.client_id],
        [4000, 64, 32, 32, 1024, 255, 0]);
    assert.deepStrictEqual((await s.post('/api/chat_message', { message: ['x'] })).body, { success: false, error: 'Empty message' });
    const a = await attach(s, 10, { name: 'n'.repeat(400) + '.bin', fields: { uploader: long.slice(0, 3000) } });
    assert.strictEqual(a.body.success, true);
    const file = s.db.prepare('SELECT * FROM chat_attachments').get();
    assert.deepStrictEqual([file.original_name.length, file.uploader.length], [255, 64]);
}));

test('multipart fields on the anonymous route are limited and leave no file behind', () => withApp(null, async (s) => {
    for (const fields of [{ uploader: 'u'.repeat(5000) }, { a: '', b: '', c: '', d: '', e: '', f: '' }]) {
        const r = await attach(s, 10, { fields });
        assert.ok(r.status >= 400 && !r.body.success, JSON.stringify(r.body));
    }
    assert.strictEqual(onDisk(s), 0);
    assert.strictEqual(count(s, 'chat_attachments'), 0);
}));

test('an attachment extension cannot make the stored file name unbounded', () => withApp(null, async (s) => {
    const r = await attach(s, 10, { name: 'a.' + 'e'.repeat(300) });
    assert.strictEqual(r.body.success, true, r.body.error);
    assert.ok(fs.readdirSync(path.join(s.dataDir, 'attachments'))[0].length < 64);
}));

test('chat_message and attachment are rate limited per IP before anything is stored', () => withApp(null, async (s) => {
    for (let i = 0; i < 120; i++) assert.strictEqual((await s.post('/api/chat_message', { message: 'm' })).status, 200);
    assertLimited(await s.post('/api/chat_message', { message: 'm' }));
    assert.strictEqual(count(s, 'chat_messages'), 120);
    for (let i = 0; i < 20; i++) assert.strictEqual((await attach(s, 1)).status, 200);
    assertLimited(await attach(s, 1));
    assert.strictEqual(onDisk(s), 20);
}));

test('attachments beyond the total storage cap are refused and removed; deleting frees space', () =>
    withApp({ attachment_max_total_mb: 1 }, async (s) => {
        const first = await attach(s, 700 * 1024);
        assert.strictEqual(first.body.success, true);
        const over = await attach(s, 400 * 1024);
        assert.deepStrictEqual([over.status, over.body], [413, { success: false, error: 'Attachment storage is full' }]);
        assert.deepStrictEqual([onDisk(s), count(s, 'chat_attachments')], [1, 1]);
        assert.strictEqual((await attach(s, 300 * 1024)).body.success, true);
        await fetch(`${s.base}/admin/api/attachments/${first.body.id}`, { method: 'DELETE', headers: signedIn(s.srv || s) });
        assert.strictEqual((await attach(s, 400 * 1024)).body.success, true);
    }));

test('config: the attachment cap defaults to 2048 MB; a bad value falls back and is left in the file', (t) => {
    const { loadConfig } = require('../src/config');
    t.mock.method(console, 'warn', () => {});
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-quota-'));
    const file = path.join(d, 'config.json');
    try {
        assert.strictEqual(loadConfig(d).attachment_max_total_mb, 2048);
        assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).attachment_max_total_mb, 2048);
        for (const bad of [-1, '5', 1.5, null]) {
            fs.writeFileSync(file, JSON.stringify({ attachment_max_total_mb: bad }));
            assert.strictEqual(loadConfig(d).attachment_max_total_mb, 2048);
            assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).attachment_max_total_mb, bad);
        }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('pending registrations are capped', () => withApp({ registration: 'approval' }, async (s) => {
    const add = s.db.prepare("INSERT INTO users (username,password_hash,steam_id,register_date,status) VALUES (?,'x',?,1,'pending')");
    for (let i = 0; i < 199; i++) add.run(`p${i}`, String(i));
    const register = async (username) => (await s.post('/api.php?action=register', { username, password: 'password' })).body;
    const both = await Promise.all([register('last-a'), register('last-b')]);
    assert.deepStrictEqual(both.map((r) => r.success).sort(), [false, true]);
    assert.deepStrictEqual(await register('extra'), { success: false, error: 'Too many pending registrations' });
    assert.strictEqual(count(s, 'users'), 200);
}));

test('no CORS headers are sent', () => withApp(null, async (s) => {
    for (const [method, url] of [['GET', '/api.php?action=ping'], ['OPTIONS', '/api/chat_message'], ['OPTIONS', '/admin/api/depots']]) {
        const r = await fetch(s.base + url, { method, headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST' } });
        await r.arrayBuffer();
        assert.deepStrictEqual([...r.headers.keys()].filter((k) => k.startsWith('access-control-')), [], `${method} ${url}`);
    }
}));

// ---- #12 admin ----------------------------------------------------------------------

// ---- #13 WebSocket -------------------------------------------------------------------

test('WebSocket refuses foreign browser origins and large client frames', () => withApp(null, async (s) => {
    const WebSocket = require('ws');
    const url = `ws://127.0.0.1:${s.srv.port}/ws`;
    const connect = (options) => new Promise((resolve) => {
        const ws = new WebSocket(url, options);
        ws.once('open', () => resolve({ ws, status: 101 }));
        ws.once('unexpected-response', (req, res) => { req.destroy(); resolve({ ws, status: res.statusCode }); });
        ws.on('error', () => {});
    });
    for (const origin of ['http://evil.example', `http://evil.example:${s.srv.port}`, `http://127.0.0.1:1`, 'null', 'garbage']) {
        const c = await connect({ origin });
        assert.strictEqual(c.status, 401, origin);
        c.ws.terminate();
    }
    for (const options of [undefined, { origin: `http://127.0.0.1:${s.srv.port}` }]) {
        const c = await connect(options);
        assert.strictEqual(c.status, 101);
        c.ws.terminate();
    }
    const c = await connect();
    const closed = new Promise((resolve) => c.ws.once('close', resolve));
    c.ws.send(Buffer.alloc(64 * 1024 + 1));
    assert.strictEqual(await closed, 1009);
    assert.strictEqual((await fetch(`${s.base}/api.php?action=ping`)).status, 200);
}));
