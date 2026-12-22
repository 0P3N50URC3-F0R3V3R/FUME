'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Database = require('better-sqlite3');
const { createApp } = require('../src/app');
const { adminHeaders: signedIn } = require('./helpers/admin');
const { loadConfig } = require('../src/config');
const { migrations, runMigrations } = require('../src/migrations');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fume-users-'));
const rm = (d) => fs.rmSync(d, { recursive: true, force: true });

async function start(config) {
    const dataDir = tmp();
    if (config) fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(config));
    const srv = await createApp({ dataDir });
    const adminAuthHeaders = signedIn(srv);
    const base = `http://127.0.0.1:${srv.port}`;
    const call = async (method, url, body, headers = {}) => {
        const r = await fetch(base + url, {
            method,
            headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await r.text();
        return { status: r.status, text, body: text.startsWith('{') ? JSON.parse(text) : null };
    };
    const admin = (method, url, body) => call(method, '/admin/api/' + url, body, adminAuthHeaders);
    return {
        srv, dataDir, base, call, admin,
        db: srv.db,
        register: async (username, password = 'password') => (await call('POST', '/api.php?action=register', { username, password })).body,
        login: async (username, password = 'password') => (await call('POST', '/api.php?action=login', { username, password })).body,
        user: (username) => srv.db.prepare('SELECT * FROM users WHERE username=?').get(username),
        userCount: () => srv.db.prepare("SELECT COUNT(*) AS n FROM users WHERE username<>'_testadmin'").get().n,
        configFile: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')),
        stop: async () => { await srv.close(); rm(dataDir); },
    };
}

async function withServer(config, fn) {
    const s = await start(config);
    try { await fn(s); } finally { await s.stop(); }
}

test('open registration: user is active and can log in, response shapes unchanged', () => withServer(null, async (s) => {
    assert.deepStrictEqual(await s.register('  alice  '), { success: true });
    assert.strictEqual(s.user('alice').status, 'active');
    assert.strictEqual(s.user('alice').role, 'user');
    const r = await s.login('alice');
    assert.deepStrictEqual(Object.keys(r), ['success', 'token', 'user']);
    assert.deepStrictEqual(r.user, { id: s.user('alice').id, username: 'alice', role: 'user' });
    assert.match(r.token, /^[0-9a-f]{64}$/);
    assert.deepStrictEqual(await s.register('alice'), { success: false, error: 'Username taken' });
    assert.deepStrictEqual(await s.login('alice', 'nope'), { success: false, error: 'Invalid credentials' });
    assert.deepStrictEqual(await s.login('ghost'), { success: false, error: 'Invalid credentials' });
    assert.deepStrictEqual(await s.login('', ''), { success: false, error: 'Missing credentials' });
}));

test('registration input limits: strings only, username 3-32 after trim, password 8-128', () => withServer(null, async (s) => {
    const invalid = { success: false, error: 'The username needs 3-32 characters and the password 8-128' };
    const bad = [
        ['ab', 'pw'], ['  ab  ', 'pw'], ['a'.repeat(33), 'pw'], ['bob', ''], ['bob', 'ppppppp'], ['bob', 'p'.repeat(129)],
        [12345, 'pw'], [['bob'], 'pw'], [{ a: 1 }, 'pw'], [null, 'pw'], [true, 'pw'],
        ['bob', 12345], ['bob', ['pw']], ['bob', {}], ['bob', null], [undefined, undefined],
    ];
    for (const [username, password] of bad) {
        const r = await s.call('POST', '/api.php?action=register', { username, password });
        assert.deepStrictEqual(r.body, invalid, JSON.stringify([username, password]));
    }
    assert.strictEqual(s.userCount(), 0);
    assert.deepStrictEqual(await s.register('abc', 'pppppppp'), { success: true });
    assert.deepStrictEqual(await s.register(' ' + 'a'.repeat(32) + ' ', 'p'.repeat(128)), { success: true });
    const l = await s.call('POST', '/api.php?action=login', { username: 5, password: ['x'] });
    assert.deepStrictEqual(l.body, { success: false, error: 'Missing credentials' });
}));

test('closed registration creates nothing', () => withServer({ registration: 'closed' }, async (s) => {
    assert.deepStrictEqual(await s.register('alice'), { success: false, error: 'Registration closed' });
    assert.strictEqual(s.userCount(), 0);
}));

test('unknown registration value is treated as closed, logged, and left in the file', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    await withServer({ registration: 'aproval' }, async (s) => {
        assert.deepStrictEqual(await s.register('alice'), { success: false, error: 'Registration closed' });
        assert.strictEqual(s.userCount(), 0);
        assert.strictEqual((await s.admin('GET', 'settings')).body.registration, 'closed');
        assert.strictEqual(s.configFile().registration, 'aproval');
    });
    assert.ok(warn.mock.calls.some((c) => /aproval/.test(c.arguments.join(' '))));
});

test('config: missing lanChat/registration default to open/true; a non-boolean lanChat is not true', () => {
    const d = tmp();
    try {
        const a = loadConfig(d);
        assert.deepStrictEqual([a.registration, a.lanChat], ['open', true]);
        fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ adminPass: 'a', lanChat: 'false' }));
        assert.strictEqual(loadConfig(d).lanChat, false);
    } finally { rm(d); }
});

test('approval: pending until approved; only the right password learns that', () => withServer({ registration: 'approval' }, async (s) => {
    assert.deepStrictEqual(await s.register('alice'), { success: true, pending: true });
    assert.strictEqual(s.user('alice').status, 'pending');
    assert.deepStrictEqual(await s.login('alice', 'wrong'), { success: false, error: 'Invalid credentials' });
    assert.deepStrictEqual(await s.login('alice'), { success: false, error: 'Account pending approval' });
    assert.strictEqual(s.db.prepare("SELECT COUNT(*) AS n FROM sessions s JOIN users u ON u.id=s.user_id WHERE u.username='alice'").get().n, 0);
    assert.strictEqual(s.user('alice').last_login, null);

    const id = s.user('alice').id;
    const r = await s.admin('POST', `users/${id}/approve`);
    assert.deepStrictEqual([r.status, r.body], [200, { success: true }]);
    assert.strictEqual(s.user('alice').status, 'active');
    assert.strictEqual((await s.login('alice')).success, true);
}));

test('banned user still gets Banned, also when pending', () => withServer({ registration: 'approval' }, async (s) => {
    await s.register('alice');
    await s.admin('POST', `users/${s.user('alice').id}/ban`);
    assert.deepStrictEqual(await s.login('alice'), { success: false, error: 'Banned' });
    assert.deepStrictEqual(await s.login('alice', 'wrong'), { success: false, error: 'Invalid credentials' });
}));

test('approve and reject only act on pending users; unknown ids are 404', () => withServer({ registration: 'approval' }, async (s) => {
    await s.register('alice');
    await s.register('mallory');
    const alice = s.user('alice').id;
    await s.admin('POST', `users/${alice}/approve`);
    for (const action of ['approve', 'reject']) {
        const r = await s.admin('POST', `users/${alice}/${action}`);
        assert.strictEqual(r.status, 400, action);
        assert.strictEqual(r.body.success, false, action);
        for (const id of ['999999', 'abc']) assert.strictEqual((await s.admin('POST', `users/${id}/${action}`)).status, 404, action);
    }
    assert.strictEqual(s.user('alice').status, 'active');

    const mallory = s.user('mallory').id;
    assert.strictEqual((await s.call('POST', `/admin/api/users/${mallory}/reject`)).status, 401);
    const r = await s.admin('POST', `users/${mallory}/reject`);
    assert.deepStrictEqual([r.status, r.body], [200, { success: true }]);
    assert.strictEqual(s.user('mallory'), undefined);
    assert.strictEqual(s.userCount(), 1);
}));

test('role endpoint and users listing', () => withServer(null, async (s) => {
    await s.register('alice');
    const id = s.user('alice').id;
    assert.deepStrictEqual((await s.admin('PUT', `users/${id}/role`, { role: 'admin' })).body, { success: true });
    const list = (await s.admin('GET', 'users')).body.users;
    assert.deepStrictEqual(Object.keys(list[0]).sort(),
        ['email', 'id', 'is_banned', 'last_login', 'register_date', 'role', 'status', 'steam_id', 'username']);
    const listed = list.find((u) => u.id === id);
    assert.deepStrictEqual([listed.role, listed.status], ['admin', 'active']);
    for (const body of [{ role: 'root' }, { role: ['admin'] }, { role: null }, {}, undefined]) {
        assert.strictEqual((await s.admin('PUT', `users/${id}/role`, body)).status, 400, JSON.stringify(body));
    }
    assert.strictEqual(s.user('alice').role, 'admin');
    assert.strictEqual((await s.admin('PUT', 'users/999999/role', { role: 'user' })).status, 404);
    assert.strictEqual((await s.admin('PUT', `users/${id}/role`, { role: 'user' })).status, 200);
    assert.strictEqual(s.user('alice').role, 'user');
}));

const chat = (s, token) => s.call('POST', '/api/chat_message', { message: 'hi' },
    token === undefined ? {} : { Authorization: `Bearer ${token}` });

async function attach(s, authorization) {
    const fd = new FormData();
    fd.append('uploader', 'someone');
    fd.append('file', new Blob([Buffer.alloc(256 * 1024, 1)]), 'a.bin');
    const r = await fetch(`${s.base}/api/attachment`, {
        method: 'POST', body: fd, headers: authorization === undefined ? {} : { Authorization: authorization },
    });
    return { status: r.status, body: await r.json() };
}
const filesOnDisk = (s) => fs.readdirSync(path.join(s.dataDir, 'attachments')).length;
const rowCount = (s, table) => s.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test('lanChat true (default): chat and attachments work without a token', () => withServer(null, async (s) => {
    assert.strictEqual((await chat(s)).body.success, true);
    const a = await attach(s);
    assert.deepStrictEqual([a.status, a.body.success], [200, true]);
    assert.strictEqual(filesOnDisk(s), 1);
}));

test('lanChat false: a valid token is required and a 401 writes nothing', () => withServer({ lanChat: false }, async (s) => {
    await s.register('alice');
    const { token } = await s.login('alice');
    const denied = { success: false, error: 'Unauthorized' };
    for (const auth of [undefined, 'Bearer nope', token, `Basic ${token}`, 'Bearer ']) {
        const c = await s.call('POST', '/api/chat_message', { message: 'hi' }, auth === undefined ? {} : { Authorization: auth });
        assert.deepStrictEqual([c.status, c.body], [401, denied], String(auth));
        const a = await attach(s, auth);
        assert.deepStrictEqual([a.status, a.body], [401, denied], String(auth));
    }
    assert.strictEqual(filesOnDisk(s), 0);
    assert.strictEqual(rowCount(s, 'chat_attachments'), 0);
    assert.strictEqual(rowCount(s, 'chat_messages'), 0);

    assert.strictEqual((await chat(s, token)).body.success, true);
    assert.strictEqual((await attach(s, `Bearer ${token}`)).body.success, true);
    assert.strictEqual(filesOnDisk(s), 1);

    s.db.prepare('UPDATE sessions SET expires_at=?').run((Date.now() / 1000 | 0) - 1);
    assert.strictEqual((await chat(s, token)).status, 401);
}));

test('banning deletes that user\'s sessions and the token stops working', () => withServer({ lanChat: false }, async (s) => {
    await s.register('alice');
    await s.register('bob');
    const a = (await s.login('alice')).token;
    const b = (await s.login('bob')).token;
    const id = s.user('alice').id;
    await s.admin('POST', `users/${id}/ban`);
    assert.strictEqual(s.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?').get(id).n, 0);
    assert.strictEqual((await chat(s, a)).status, 401);
    assert.strictEqual((await chat(s, b)).status, 200);
    await s.admin('POST', `users/${id}/unban`);
    assert.strictEqual((await chat(s, a)).status, 401);
    assert.strictEqual((await chat(s, (await s.login('alice')).token)).status, 200);
}));

test('a surviving session of a banned or non-active user is not valid', () => withServer({ lanChat: false }, async (s) => {
    await s.register('alice');
    const { token } = await s.login('alice');
    for (const [sql, want] of [['is_banned=1', 401], ["is_banned=0, status='pending'", 401], ["status='active'", 200]]) {
        s.db.exec(`UPDATE users SET ${sql}`);
        assert.strictEqual((await chat(s, token)).status, want, sql);
    }
}));

test('settings: read, change without restart, persist and keep other keys', () => withServer(
    { adminPass: 'stored-secret', discovery_port: 5001, server_name: 'Box', custom: { a: 1 },
        server_id: 'f'.repeat(32) }, async (s) => {
        assert.strictEqual((await s.call('GET', '/admin/api/settings')).status, 401);
        assert.strictEqual((await s.call('PUT', '/admin/api/settings', { lanChat: false })).status, 401);
        const got = await s.admin('GET', 'settings');
        assert.deepStrictEqual(got.body, { success: true, registration: 'open', lanChat: true });

        const put = await s.admin('PUT', 'settings', { registration: 'closed' });
        assert.deepStrictEqual(put.body, { success: true, registration: 'closed', lanChat: true });
        assert.strictEqual((await s.register('alice')).error, 'Registration closed');
        await s.admin('PUT', 'settings', { registration: 'approval', lanChat: false });
        assert.deepStrictEqual(await s.register('alice'), { success: true, pending: true });
        assert.strictEqual((await chat(s)).status, 401);
        await s.admin('PUT', 'settings', { lanChat: true });
        assert.strictEqual((await chat(s)).status, 200);

        assert.deepStrictEqual(s.configFile(), {
            discovery_port: 5001, server_name: 'Box', custom: { a: 1 },
            registration: 'approval', lanChat: true, attachment_max_total_mb: 2048, server_id: 'f'.repeat(32), log_level: 'info', save_max_upload_mb: 256, save_max_account_mb: 1024, save_max_total_mb: 20480, update_mode: 'ask', update_prerelease: 0,
        });
        assert.deepStrictEqual(fs.readdirSync(s.dataDir).filter((f) => f.startsWith('config.json')), ['config.json']);
        assert.deepStrictEqual(loadConfig(s.dataDir).registration, 'approval');
        for (const r of [got, put, await s.admin('GET', 'settings'), await s.admin('GET', 'users')]) {
            assert.ok(!r.text.includes('stored-secret') && !r.text.includes('adminPass'));
        }
    }));

test('settings: invalid requests are 400 and write nothing', () => withServer(null, async (s) => {
    const file = path.join(s.dataDir, 'config.json');
    const before = fs.readFileSync(file, 'utf8');
    const bad = [
        {}, [], undefined, { registration: 'maybe' }, { registration: null }, { registration: ['open'] },
        { lanChat: 'false' }, { lanChat: 0 }, { lanChat: null },
        { registration: 'closed', lanChat: 'no' }, { registration: 'nope', lanChat: false },
        { adminPass: 'x' }, { lanChat: false, discovery_port: 1 },
    ];
    for (const body of bad) {
        const r = await s.admin('PUT', 'settings', body);
        assert.strictEqual(r.status, 400, JSON.stringify(body));
        assert.strictEqual(r.body.success, false, JSON.stringify(body));
    }
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    assert.deepStrictEqual((await s.admin('GET', 'settings')).body, { success: true, registration: 'open', lanChat: true });
}));

test('settings: an unreadable config.json is not overwritten', () => withServer(null, async (s) => {
    const file = path.join(s.dataDir, 'config.json');
    fs.writeFileSync(file, '{ broken');
    const r = await s.admin('PUT', 'settings', { registration: 'closed' });
    assert.strictEqual(r.status, 500);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ broken');
    assert.strictEqual((await s.admin('GET', 'settings')).body.registration, 'open');
}));

test('migration upgrades an old users table; existing users are active/user and can log in', async () => {
    const dataDir = tmp();
    try {
        const old = new Database(path.join(dataDir, 'fume.db'));
        old.exec(`CREATE TABLE users (
            id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
            email TEXT DEFAULT '', steam_id TEXT UNIQUE, is_banned INTEGER DEFAULT 0,
            register_date INTEGER NOT NULL, last_login INTEGER)`);
        const crypto = require('node:crypto');
        const hash = `pbkdf2:salt:${crypto.pbkdf2Sync('pw', 'salt', 100000, 64, 'sha512').toString('hex')}`;
        old.prepare('INSERT INTO users (username,password_hash,steam_id,register_date) VALUES (?,?,?,1)').run('veteran', hash, '1');
        old.close();

        const srv = await createApp({ dataDir });
        try {
            const u = srv.db.prepare('SELECT role,status FROM users').get();
            assert.deepStrictEqual(u, { role: 'user', status: 'active' });
            assert.strictEqual(srv.db.pragma('user_version', { simple: true }), migrations.length);
            const r = await (await fetch(`http://127.0.0.1:${srv.port}/api.php?action=login`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: 'veteran', password: 'pw' }),
            })).json();
            assert.strictEqual(r.success, true);

            srv.db.exec("UPDATE users SET role='admin', status='pending'");
            srv.db.pragma('user_version = 0');
            runMigrations(srv.db);
            assert.deepStrictEqual(srv.db.prepare('SELECT role,status FROM users').get(), { role: 'admin', status: 'pending' });
        } finally { await srv.close(); }
    } finally { rm(dataDir); }
});
