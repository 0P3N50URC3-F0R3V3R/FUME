'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createApp } = require('../src/app');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);

// The C# server answers the same requests the same way when FUME_CS_SERVER names its exe.
async function start(dataDir) {
    const exe = process.env.FUME_CS_SERVER;
    if (!exe) {
        const app = await createApp({ dataDir, port: 0, discoveryPort: 47991 });
        return { base: `http://127.0.0.1:${app.port}`, close: () => app.close() };
    }
    const port = 17000 + Math.floor(Math.random() * 900);
    const child = spawn(exe, [String(port)], { env: { ...process.env, DATA_DIR: dataDir, DISCOVERY_PORT: '47992', PORT: String(port) }, stdio: 'ignore' });
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
        try { await fetch(base + '/api.php?action=ping'); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    return { base, close: () => new Promise((r) => { child.on('exit', r); child.kill(); }) };
}

test('profiles: saved per account, searched, shown with the avatar, and only to signed-in players', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-prof-'));
    const server = await start(dataDir);
    t.after(async () => {
        await server.close();
        fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });
    const call = async (url, { token, method = 'GET', json, body } = {}) => {
        const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(json ? { 'Content-Type': 'application/json' } : {}) };
        const r = await fetch(server.base + url, { method, headers, body: json ? JSON.stringify(json) : body });
        const bytes = Buffer.from(await r.arrayBuffer());
        let data = null;
        try { data = JSON.parse(bytes); } catch {}
        return { status: r.status, data, bytes, type: r.headers.get('content-type') };
    };
    const signIn = async (username) => {
        const json = { username, password: 'password123' };
        await call('/api.php?action=register', { method: 'POST', json });
        return (await call('/api.php?action=login', { method: 'POST', json })).data.token;
    };
    const alice = await signIn('alice');
    const bob = await signIn('bob');

    assert.equal((await call('/api/users')).status, 401);
    const profile = {
        persona: 'Alice A', bio: 'hi', steam_id: '76561197960265729', epic_id: 'A'.repeat(32), epic_uid: 'nope',
        games: [{ appid: '480', name: 'Spacewar', minutes: 7, last: 100, secret: 'x' }], total: 7, password: 'x',
    };
    assert.equal((await call('/api/profile', { token: alice, method: 'PUT', json: profile })).data.success, true);
    assert.equal((await call('/api/profile/avatar', { token: alice, method: 'PUT', body: Buffer.from('not an image at all') })).status, 400);
    assert.equal((await call('/api/profile/avatar', { token: alice, method: 'PUT', body: PNG })).status, 200);

    const found = (await call('/api/users?q=alice%20a', { token: bob })).data.users;
    assert.deepEqual(found.map((u) => [u.username, u.persona, u.total, u.avatar > 0]), [['alice', 'Alice A', 7, true]]);
    assert.equal((await call('/api/users?q=%25', { token: bob })).data.users.length, 0);
    assert.equal((await call('/api/users', { token: bob })).data.users.length, 2);

    const user = (await call(`/api/users/${found[0].id}`, { token: bob })).data.user;
    assert.equal(user.bio, 'hi');
    assert.equal(user.epic_id, 'a'.repeat(32));
    assert.equal(user.epic_uid, '');
    assert.deepEqual(user.games, [{ appid: '480', name: 'Spacewar', minutes: 7, last: 100 }]);
    assert.ok(!('password_hash' in user) && !('password' in user));

    // A second PC: the larger playtime stays, what it did not report stays, a hidden game goes.
    const again = (games, hidden) => call('/api/profile', { token: alice, method: 'PUT', json: { ...profile, games, hidden } });
    const list = async () => (await call('/api/profile', { token: alice })).data.profile.games.map((g) => [g.appid, g.minutes]);
    await again([{ appid: '480', name: 'Spacewar', minutes: 3, last: 50 }, { appid: '10', name: 'Other', minutes: 9, last: 1 }]);
    assert.deepEqual(await list(), [['10', 9], ['480', 7]]);
    await again([{ appid: '10', name: 'Other', minutes: 9, last: 1 }], ['480']);
    assert.deepEqual(await list(), [['10', 9]]);

    const avatar = await call(`/api/users/${found[0].id}/avatar`, { token: bob });
    assert.equal(avatar.type, 'image/png');
    assert.deepEqual(avatar.bytes, PNG);
    assert.equal((await call('/api/users/999/avatar', { token: bob })).status, 404);
    assert.equal((await call('/api/profile', { token: bob })).data.profile.bio, '');
});
