'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');
const { createApp } = require('../src/app');
const { runMigrations } = require('../src/migrations');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fume-acct-'));

async function withServer(config, fn) {
    const dataDir = tmp();
    if (config) fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(config));
    const srv = await createApp({ dataDir });
    const base = `http://127.0.0.1:${srv.port}`;
    const call = async (method, url, body, token) => {
        const r = await fetch(base + url, {
            method,
            headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await r.text();
        return { status: r.status, body: text.startsWith('{') ? JSON.parse(text) : null };
    };
    const register = async (username, password = 'secret-pass') => (await call('POST', '/api.php?action=register', { username, password })).body;
    const login = async (username, password = 'secret-pass') => (await call('POST', '/api.php?action=login', { username, password })).body;
    try { await fn({ srv, call, register, login, dataDir }); }
    finally { await srv.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
}

const userRow = (srv, name) => srv.db.prepare('SELECT * FROM users WHERE username=?').get(name);

for (const registration of ['open', 'approval', 'closed']) {
    test(`the first account on an empty server is an active admin (registration ${registration})`, () => withServer({ registration }, async (s) => {
        assert.deepStrictEqual(await s.register('owner'), { success: true, role: 'admin' });
        assert.deepStrictEqual([userRow(s.srv, 'owner').role, userRow(s.srv, 'owner').status], ['admin', 'active']);
        const second = await s.register('guest');
        if (registration === 'closed') assert.strictEqual(second.error, 'Registration closed');
        else assert.strictEqual(userRow(s.srv, 'guest').role, 'user');
    }));
}

test('simultaneous first registrations produce exactly one admin', () => withServer(null, async (s) => {
    await Promise.all(['a1x', 'b2x', 'c3x', 'd4x'].map((n) => s.register(n)));
    assert.strictEqual(s.srv.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin'").get().n, 1);
}));

test('admin API: admin token works; player, anonymous, junk and the old password header do not', () => withServer(null, async (s) => {
    await s.register('owner');
    await s.register('guest');
    const owner = await s.login('owner');
    const guest = await s.login('guest');
    assert.strictEqual(owner.user.role, 'admin');
    assert.strictEqual(guest.user.role, 'user');
    assert.strictEqual((await s.call('GET', '/admin/api/depots', undefined, owner.token)).status, 200);
    assert.strictEqual((await s.call('GET', '/admin/api/depots', undefined, guest.token)).status, 403);
    assert.strictEqual((await s.call('GET', '/admin/api/depots')).status, 401);
    assert.strictEqual((await s.call('GET', '/admin/api/depots', undefined, 'f'.repeat(64))).status, 401);
    const old = await fetch(`http://127.0.0.1:${s.srv.port}/admin/api/depots`, { headers: { 'x-admin-pass': 'admin' } });
    assert.strictEqual(old.status, 401);
}));

test('a demotion or ban applies to sessions already open', () => withServer(null, async (s) => {
    await s.register('owner');
    await s.register('helper');
    const owner = (await s.login('owner')).token;
    const helperId = userRow(s.srv, 'helper').id;
    await s.call('PUT', `/admin/api/users/${helperId}/role`, { role: 'admin' }, owner);
    const helper = (await s.login('helper')).token;
    assert.strictEqual((await s.call('GET', '/admin/api/users', undefined, helper)).status, 200);
    await s.call('PUT', `/admin/api/users/${helperId}/role`, { role: 'user' }, owner);
    assert.strictEqual((await s.call('GET', '/admin/api/users', undefined, helper)).status, 403);
    await s.call('POST', `/admin/api/users/${helperId}/ban`, undefined, owner);
    assert.strictEqual((await s.call('GET', '/admin/api/users', undefined, helper)).status, 401);
}));

test('the last active admin cannot be demoted or banned', () => withServer(null, async (s) => {
    await s.register('owner');
    await s.register('helper');
    const owner = (await s.login('owner')).token;
    const [ownerId, helperId] = [userRow(s.srv, 'owner').id, userRow(s.srv, 'helper').id];
    const keep = { success: false, error: 'The server needs at least one active admin' };
    let r = await s.call('PUT', `/admin/api/users/${ownerId}/role`, { role: 'user' }, owner);
    assert.deepStrictEqual([r.status, r.body], [409, keep]);
    r = await s.call('POST', `/admin/api/users/${ownerId}/ban`, undefined, owner);
    assert.deepStrictEqual([r.status, r.body], [409, keep]);
    await s.call('PUT', `/admin/api/users/${helperId}/role`, { role: 'admin' }, owner);
    r = await s.call('PUT', `/admin/api/users/${ownerId}/role`, { role: 'user' }, owner);
    assert.strictEqual(r.status, 200);
}));

test('session reports the signed-in role and logout ends the token', () => withServer(null, async (s) => {
    await s.register('owner');
    const { token } = await s.login('owner');
    assert.deepStrictEqual((await s.call('GET', '/api.php?action=session', undefined, token)).body,
        { success: true, user: { username: 'owner', role: 'admin' } });
    assert.strictEqual((await s.call('POST', '/api.php?action=logout', {}, token)).body.success, true);
    assert.strictEqual((await s.call('GET', '/api.php?action=session', undefined, token)).status, 401);
    assert.strictEqual((await s.call('GET', '/admin/api/depots', undefined, token)).status, 401);
}));

test('repeated wrong passwords from one address are blocked, correct ones are not counted', () => withServer(null, async (s) => {
    await s.register('owner');
    for (let i = 0; i < 12; i++) assert.strictEqual((await s.login('owner')).success, true);
    for (let i = 0; i < 10; i++) assert.strictEqual((await s.login('owner', 'wrong')).error, 'Invalid credentials');
    assert.strictEqual((await s.call('POST', '/api.php?action=login', { username: 'owner', password: 'secret-pass' })).status, 429);
}));

test('new passwords need at least 8 characters', () => withServer(null, async (s) => {
    assert.strictEqual((await s.register('owner', 'abcdefg')).success, false);
    assert.strictEqual((await s.register('owner', 'abcdefgh')).success, true);
}));

test('guessing one account is limited even when the guesses come from many addresses', async () => {
    const { createLoginGuard } = require('../src/ratelimit');
    const guard = createLoginGuard();
    for (let i = 0; i < 300; i++) {
        const ip = `10.${i >> 3}.${i % 8}.1`;
        assert.strictEqual(guard.retryAfter(ip, 'Boss'), 0, String(i));
        guard.fail(ip, 'Boss');
    }
    assert.ok(guard.retryAfter('10.9.9.9', ' boss ') > 0, 'same account, new address');
    assert.strictEqual(guard.retryAfter('10.9.9.9', 'someone-else'), 0);
});

test('ping says whether chat needs a sign-in', () => withServer({ lanChat: false }, async (s) => {
    assert.strictEqual((await s.call('GET', '/api.php?action=ping')).body.lan_chat, false);
}));

test('there is no web admin page', () => withServer(null, async (s) => {
    for (const url of ['/admin', '/admin/', '/admin/index.html', '/admin/vendor/bootstrap/css/bootstrap.min.css']) {
        assert.strictEqual((await fetch(`http://127.0.0.1:${s.srv.port}${url}`)).status, 404, url);
    }
    const root = await (await fetch(`http://127.0.0.1:${s.srv.port}/`)).json();
    assert.strictEqual(root.admin, undefined);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(s.dataDir, 'config.json'), 'utf8')).adminPass, undefined);
}));

// What a server of the previous release left on disk: its tables, user_version 2, maybe some players.
function oldServer(players) {
    const dataDir = tmp();
    const db = new Database(path.join(dataDir, 'fume.db'));
    db.exec(`CREATE TABLE depots (id INTEGER PRIMARY KEY AUTOINCREMENT, appid TEXT UNIQUE NOT NULL, name TEXT NOT NULL, version TEXT DEFAULT '', description TEXT DEFAULT '', file_size INTEGER DEFAULT 0, rar_filename TEXT DEFAULT '', upload_date INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1, dev TEXT DEFAULT '', genre TEXT DEFAULT '', release_year INTEGER, launch_commands_json TEXT DEFAULT '[]', gbe_settings_path TEXT DEFAULT '', gbe_listen_port INTEGER DEFAULT 47584, gbe_offline INTEGER DEFAULT 0, multiplayer INTEGER DEFAULT 0, multiplayer_type TEXT DEFAULT '', creators TEXT DEFAULT '', collection TEXT DEFAULT '', engine TEXT DEFAULT '', sha256 TEXT, install_steps_json TEXT DEFAULT '[]', save_paths_json TEXT DEFAULT '[]');
             CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, email TEXT DEFAULT '', steam_id TEXT UNIQUE, is_banned INTEGER DEFAULT 0, register_date INTEGER NOT NULL, last_login INTEGER)`);
    const add = db.prepare("INSERT INTO users (username, password_hash, steam_id, register_date) VALUES (?, 'x', ?, 1)");
    players.forEach((name) => add.run(name, name));
    db.close();
    return dataDir;
}

const admins = (db) => db.prepare("SELECT username FROM users WHERE role='admin'").all().map((u) => u.username);

async function started(dataDir, fn) {
    const srv = await createApp({ dataDir });
    const register = async () => (await fetch(`http://127.0.0.1:${srv.port}/api.php?action=register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'racer', password: 'secret-pass' }),
    })).json();
    try { await fn(srv, register); }
    finally { await srv.close(); }
}

test('upgrade: no existing player is made admin', async () => {
    const dataDir = oldServer(['veteran', 'newer']);
    try { await started(dataDir, (srv) => assert.deepStrictEqual(admins(srv.db), [])); }
    finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('upgrade: on a server that had no accounts, registering does not hand out admin, now or after a restart', async () => {
    const dataDir = oldServer([]);
    const config = path.join(dataDir, 'config.json');
    fs.writeFileSync(config, JSON.stringify({ adminPass: 'old', registration: 'closed' }));
    try {
        for (let start = 0; start < 2; start++) {
            await started(dataDir, async (srv, register) => {
                assert.strictEqual((await register()).error, 'Registration closed');
                assert.strictEqual(srv.needsConsoleAdmin, true);
            });
        }
        fs.writeFileSync(config, JSON.stringify({ registration: 'open' }));
        await started(dataDir, async (srv, register) => {
            assert.deepStrictEqual(await register(), { success: true });
            assert.deepStrictEqual(admins(srv.db), []);
        });
    } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('a new server stays claimable across a restart until its first account exists', async () => {
    const dataDir = tmp();
    try {
        await started(dataDir, () => {});
        await started(dataDir, async (srv, register) => {
            assert.strictEqual(srv.needsConsoleAdmin, false);
            assert.deepStrictEqual(await register(), { success: true, role: 'admin' });
        });
    } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('console recovery works on a database the new server has not opened yet', async () => {
    const dataDir = oldServer(['operator']);
    try {
        const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'server.js'), '--make-admin', 'operator', 'longpassword'],
            { env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        assert.match(out, /operator is now an admin/);
        await started(dataDir, (srv) => assert.deepStrictEqual(admins(srv.db), ['operator']));
    } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('--make-admin with a password creates the account when there is none, even with registration closed', async () => {
    const dataDir = oldServer([]);
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ registration: 'closed' }));
    const run = (...args) => execFileSync(process.execPath, [path.join(__dirname, '..', 'server.js'), ...args],
        { env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    try {
        assert.throws(() => run('--make-admin', 'op'), /No such user\. Give a password/);
        assert.throws(() => run('--make-admin', 'ab', 'longpassword'), /3-32/);
        assert.match(run('--make-admin', 'operator', 'longpassword'), /Created account operator.*operator is now an admin/s);
        await started(dataDir, async (srv) => {
            assert.deepStrictEqual(admins(srv.db), ['operator']);
            const r = await (await fetch(`http://127.0.0.1:${srv.port}/api.php?action=login`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'operator', password: 'longpassword' }),
            })).json();
            assert.strictEqual(r.user.role, 'admin');
        });
        assert.match(run('--make-admin', 'operator'), /registered \d{4}-\d\d-\d\d, last sign-in \d{4}-\d\d-\d\d/);
    } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('a database left at user_version 3 by an interim build still starts', async () => {
    const dataDir = oldServer(['someone']);
    try {
        const db = new Database(path.join(dataDir, 'fume.db'));
        db.exec("ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'user'; ALTER TABLE users ADD COLUMN status TEXT DEFAULT 'active'");
        db.pragma('user_version = 3');
        db.close();
        await started(dataDir, (srv) => assert.strictEqual(srv.needsConsoleAdmin, true));
    } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('console recovery: --make-admin promotes, unbans and can reset the password', () => withServer(null, async (s) => {
    await s.register('owner');
    await s.register('guest');
    s.srv.db.prepare("UPDATE users SET is_banned=1 WHERE username='guest'").run();
    const run = (...args) => execFileSync(process.execPath, [path.join(__dirname, '..', 'server.js'), ...args],
        { env: { ...process.env, DATA_DIR: s.dataDir }, encoding: 'utf8' });
    assert.throws(() => run('--make-admin', 'guest', 'short'), /at least 8/);
    assert.match(run('--make-admin', 'guest', 'newpassword'), /guest is now an admin/);
    assert.strictEqual((await s.login('guest', 'newpassword')).user.role, 'admin');
    assert.throws(() => run('--make-admin', 'nobody'), /No such user/);
}));
