'use strict';
// The server with its port open to the internet: strangers get nothing but the way to sign in.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const WebSocket = require('ws');
const { forEachServer } = require('./helpers/both');
const { createLoginGuard } = require('../src/ratelimit');
const { isLanAddress } = require('../src/netguard');

const internet = true;

test('only home, VPN and loopback addresses count as the LAN', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.5', '169.254.1.1',
        '100.64.0.1', '100.127.0.1', '25.1.2.3', '26.1.2.3', '::1', '::ffff:192.168.1.5', 'fd00::1', 'fe80::1'])
        assert.ok(isLanAddress(ip), ip);
    for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '203.0.113.9', '::ffff:8.8.8.8', '2001:db8::1', '', 'unknown', undefined])
        assert.ok(!isLanAddress(ip), String(ip));
});

test('an account locks for the range that guesses, not for every outsider', () => {
    const guard = createLoginGuard();
    for (let i = 0; i < 30; i++) guard.fail(`203.0.113.${i}`, 'owner', false);
    for (let i = 0; i < 30; i++) guard.fail(`2001:db8:0:1::${i + 1}`, 'owner', false);
    assert.ok(guard.retryAfter('203.0.113.200', 'owner', false) > 60, 'locked for more than a minute');
    assert.ok(guard.retryAfter('2001:db8:0:1:ffff::9', 'owner', false) > 60, 'one /64 is one range');
    assert.strictEqual(guard.retryAfter('198.51.100.1', 'owner', false), 0);
    assert.strictEqual(guard.retryAfter('2001:db8:0:2::1', 'owner', false), 0);
});

test('guessing spread over many ranges still locks the account for outsiders', () => {
    const guard = createLoginGuard();
    for (let range = 0; range < 30; range++) for (let i = 0; i < 10; i++) guard.fail(`198.51.${range}.${i}`, 'owner', false);
    assert.ok(guard.retryAfter('192.0.2.1', 'owner', false) > 60);
    assert.strictEqual(guard.retryAfter('192.168.1.2', 'owner', true), 0);
});

const CLOSED = ['depot_list', 'store', 'news', 'depot_info&appid=1', 'depot_settings&appid=1',
    'manifest&appid=1', 'filelist&appid=1', 'chunk&appid=1', 'download&appid=1', 'nope'];

forEachServer('a stranger from the internet gets nothing but the sign-in', async (s) => {
    for (const action of CLOSED) {
        const r = await s.raw('GET', `/api.php?action=${action}`, { internet });
        assert.deepStrictEqual([r.status, r.body], [401, { success: false, error: 'Sign in required' }], action);
    }
    assert.strictEqual((await s.raw('GET', '/api/depot_list', { internet })).status, 401);
    assert.strictEqual((await s.raw('GET', '/api.php?action=depot_list', { headers: { Forwarded: 'for=203.0.113.9' } })).status, 401);
    assert.strictEqual((await s.raw('GET', '/api.php?action=ping', { internet })).status, 200);
    assert.strictEqual((await s.raw('GET', '/api.php?action=depot_list', { internet, token: s.token })).status, 200);
    assert.strictEqual((await s.raw('GET', '/api.php?action=depot_list')).status, 200);
    const login = await s.raw('POST', '/api.php?action=login', { internet, body: { username: 'owner', password: 'secret-pass' } });
    assert.ok(login.body.token);
    assert.strictEqual((await s.raw('GET', '/api.php?action=session', { internet, token: login.body.token })).status, 200);
});

const signUp = (s) => s.raw('POST', '/api.php?action=register', { internet, body: { username: 'bot', password: 'password1' } });
const signIn = (s) => s.raw('POST', '/api.php?action=login', { internet, body: { username: 'bot', password: 'password1' } });

forEachServer('open registration lets the internet in at once', async (s) => {
    assert.deepStrictEqual((await signUp(s)).body, { success: true });
    assert.ok((await signIn(s)).body.token);
});

forEachServer('under approval an internet registration waits for an admin', async (s) => {
    assert.deepStrictEqual((await signUp(s)).body, { success: true, pending: true });
    assert.strictEqual((await signIn(s)).body.token, undefined);
}, { config: { registration: 'approval' } });

forEachServer('closed registration refuses the internet', async (s) => {
    assert.deepStrictEqual((await signUp(s)).body, { success: false, error: 'Registration closed' });
}, { config: { registration: 'closed' } });

forEachServer('the first account cannot be claimed or spoiled from the internet', async (s) => {
    const made = await s.raw('POST', '/api.php?action=register', { internet, body: { username: 'bot', password: 'password1' } });
    assert.deepStrictEqual(made.body, { success: false, error: 'Registration closed' });
    const first = await s.raw('POST', '/api.php?action=register', { body: { username: 'owner', password: 'password1' } });
    assert.strictEqual(first.body.role, 'admin');
}, { owner: false });

forEachServer('anonymous "all" lets the internet browse', async (s) => {
    assert.strictEqual((await s.raw('GET', '/api.php?action=depot_list', { internet })).status, 200);
}, { config: { anonymous: 'all' } });

forEachServer('anonymous "none" asks even the LAN to sign in', async (s) => {
    assert.strictEqual((await s.raw('GET', '/api.php?action=depot_list')).status, 401);
    const made = await s.raw('POST', '/api.php?action=register', { body: { username: 'bot', password: 'password1' } });
    assert.deepStrictEqual(made.body, { success: false, error: 'Registration closed' });
}, { config: { anonymous: 'none' }, owner: false });

const attach = async (s, headers = {}) => {
    const form = new FormData();
    form.append('file', new Blob(['hi']), 'a.txt');
    const r = await fetch(s.base + '/api/attachment', { method: 'POST', body: form, headers });
    return { status: r.status, body: await r.json() };
};

forEachServer('LAN chat is not internet chat, and only uploaded attachments are served', async (s) => {
    const chat = { message: 'hi', from_name: 'x' };
    assert.strictEqual((await s.raw('POST', '/api/chat_message', { internet, body: chat })).status, 401);
    assert.strictEqual((await attach(s, { 'X-Forwarded-For': '203.0.113.9' })).status, 401);
    assert.strictEqual((await s.raw('POST', '/api/chat_message', { internet, token: s.token, body: chat })).status, 200);
    assert.strictEqual((await s.raw('POST', '/api/chat_message', { body: chat })).status, 200);
    const sent = await attach(s);
    assert.strictEqual(sent.status, 200);
    assert.strictEqual((await fetch(s.base + sent.body.url)).status, 200);
    fs.writeFileSync(path.join(s.dataDir, 'attachments', 'stray.txt'), 'x');
    assert.strictEqual((await fetch(s.base + '/attachments/stray.txt')).status, 404);
});

const socket = (s, { token, headers = {} } = {}) => new Promise((resolve) => {
    const ws = new WebSocket(s.base.replace('http', 'ws') + '/ws', { headers: { ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
    ws.once('open', () => resolve(ws));
    ws.once('error', () => resolve(null));
});

forEachServer('an anonymous internet socket is refused', async (s) => {
    const headers = { 'X-Forwarded-For': '203.0.113.9' };
    assert.strictEqual(await socket(s, { headers }), null);
    for (const options of [{ headers, token: s.token }, {}]) {
        const ws = await socket(s, options);
        assert.ok(ws);
        ws.terminate();
    }
});

forEachServer('one address cannot hold sockets without end', async (s) => {
    const open = [];
    for (let i = 0; i < 32; i++) open.push(await socket(s));
    assert.ok(open.every(Boolean));
    assert.strictEqual(await socket(s), null);
    open.forEach((ws) => ws.terminate());
});

forEachServer('a socket that stops answering is dropped', async (s) => {
    const conn = net.connect(Number(new URL(s.base).port), '127.0.0.1');
    conn.on('error', () => {});
    conn.write('GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
    const closed = new Promise((resolve) => conn.on('close', () => resolve(true)));
    conn.on('data', () => {});
    assert.ok(await Promise.race([closed, new Promise((r) => setTimeout(r, 8000, false))]));
    conn.destroy();
}, { env: { FUME_WS_BEAT_MS: '1000' } });

forEachServer('control characters stay out of names and console replies', async (s) => {
    const made = await s.raw('POST', '/api.php?action=register', { body: { username: 'eve\nowner', password: 'password1' } });
    assert.strictEqual(made.body.success, false);
    const added = await s.admin('POST', '/depots', { appid: '7', name: 'Bad\u001b[2Jname\nfake row' });
    assert.strictEqual(added.body.success, true, JSON.stringify(added.body));
    const out = await s.line('list games');
    assert.ok(out.includes('Bad [2Jname fake row'), out);
});

// Another loopback address is another caller to the server.
const loginFrom = (s, localAddress, password, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request(s.base + '/api.php?action=login', { method: 'POST', localAddress, headers: { ...headers, 'Content-Type': 'application/json' } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ username: 'owner', password }));
});

forEachServer('failed sign-ins name the address and do not lock the LAN out', async (s) => {
    for (const host of [2, 3, 4, 5]) for (let i = 0; i < 9; i++) await loginFrom(s, `127.0.0.${host}`, 'wrong-pass');
    assert.match(s.output(), /Failed sign-in for "owner" from 127\.0\.0\.2/);
    assert.strictEqual(await loginFrom(s, '127.0.0.6', 'secret-pass'), 200);
});

forEachServer('garbage does not bring it down', async (s) => {
    const port = Number(new URL(s.base).port);
    const send = (text) => new Promise((resolve) => {
        const conn = net.connect(port, '127.0.0.1', () => conn.end(text));
        conn.on('data', () => {});
        conn.on('error', () => resolve());
        conn.on('close', () => resolve());
        setTimeout(() => conn.destroy(), 2000).unref();
    });
    for (const line of ['GET /%c0%af HTTP/1.1', 'GET /attachments/%00 HTTP/1.1', 'GET /attachments/CON HTTP/1.1', 'GET /attachments/..%5c..%5cfume.db HTTP/1.1',
        'GET /data/depots/1/images/..%5c..%5cfume.db HTTP/1.1', 'GET /api.php?appid[]=1&action=manifest HTTP/1.1', 'GET /api.php?action=download&appid=1 HTTP/1.1\r\nRange: bytes=9-1',
        `GET / HTTP/1.1\r\nX-Big: ${'a'.repeat(100_000)}`, 'BOGUS', 'GET /ws HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade']) await send(`${line}\r\nHost: x\r\nConnection: close\r\n\r\n`);
    await send('POST /api.php?action=login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 5\r\nConnection: close\r\n\r\n{"a":');
    const ws = await socket(s);
    ws._socket.write(Buffer.from([0x8f, 0xff, 0xff, 0xff, 0xff]));
    await new Promise((r) => setTimeout(r, 300));
    ws.terminate();
    for (const url of ['/api.php?action=ping', '/api.php?action=depot_list']) assert.strictEqual((await s.raw('GET', url)).status, 200);
    assert.strictEqual((await fetch(s.base + '/attachments/..%5cfume.db')).status, 404);
});

forEachServer('ping tells an internet caller to sign in', async (s) => {
    const far = (await s.raw('GET', '/api.php?action=ping', { internet })).body;
    assert.deepStrictEqual([far.sign_in, far.lan_chat], [true, false]);
    const near = (await s.raw('GET', '/api.php?action=ping')).body;
    assert.deepStrictEqual([near.sign_in, near.lan_chat], [undefined, true]);
});

const from = (address) => ({ 'X-Forwarded-For': address });
const register = (s, username, headers) => s.raw('POST', '/api.php?action=register', { headers, body: { username, password: 'password1' } });

forEachServer('outsiders cannot fill the approval queue for the LAN', async (s) => {
    for (let n = 0; n < 5; n++) assert.strictEqual((await register(s, `far${n}`, from('203.0.113.1'))).body.pending, true);
    assert.strictEqual((await register(s, 'far5', from('203.0.113.1'))).status, 429, 'per address');
    for (let n = 5; n < 100; n++) assert.strictEqual((await register(s, `far${n}`, from(`203.0.113.${2 + (n % 60)}`))).body.pending, true, `far${n}`);
    assert.strictEqual((await register(s, 'toomany', from('198.51.100.7'))).body.error, 'Too many pending registrations');
    assert.strictEqual((await register(s, 'neighbour')).body.pending, true);
}, { config: { registration: 'approval' } });

const wrong = (s, headers) => s.raw('POST', '/api.php?action=login', { headers, body: { username: 'nobody', password: 'wrong-pass' } });

forEachServer('behind a proxy each caller has an own limit', async (s) => {
    for (let n = 0; n < 10; n++) await wrong(s, from('203.0.113.1'));
    assert.strictEqual((await wrong(s, from('203.0.113.1'))).status, 429);
    assert.strictEqual((await wrong(s, from('203.0.113.2'))).status, 200);
    // Only the entry the proxy added counts.
    assert.strictEqual((await wrong(s, from('198.51.100.1, 203.0.113.1'))).status, 429);
    assert.match(s.output(), /Failed sign-in for "nobody" from 203\.0\.113\.2/);
});

const connectFrom = (s, localAddress) => new Promise((resolve) => {
    const conn = net.connect({ port: Number(new URL(s.base).port), host: '127.0.0.1', localAddress }, () => setTimeout(() => resolve(conn), 20));
    conn.on('error', () => resolve(conn));
    conn.on('data', () => {});
});

forEachServer('one outside address cannot use up the connections', async (s) => {
    const held = [];
    for (let i = 0; i < 80; i++) held.push(await connectFrom(s, '127.0.0.7'));
    await new Promise((r) => setTimeout(r, 500));
    const open = held.filter((c) => !c.destroyed && c.readyState === 'open').length;
    assert.ok(open > 0 && open <= 64, `${open} held`);
    assert.strictEqual((await s.raw('GET', '/api.php?action=ping')).status, 200);
    held.forEach((c) => c.destroy());
}, { env: { FUME_WAN_ADDRESS: '127.0.0.7' } });

const gone = (ws) => new Promise((resolve) => {
    if (ws.readyState === ws.CLOSED) return resolve(true);
    ws.once('close', () => resolve(true));
    setTimeout(resolve, 5000, false);
});

forEachServer('a banned account loses its socket', async (s) => {
    const token = await s.player('rowdy');
    const ws = await socket(s, { token });
    const users = (await s.admin('GET', '/users')).body.users;
    await s.admin('POST', `/users/${users.find((u) => u.username === 'rowdy').id}/ban`);
    assert.ok(await gone(ws), 'still connected after the ban');
}, { env: { FUME_WS_BEAT_MS: '500' } });

forEachServer('outsiders cannot pull images without end', async (s) => {
    const url = '/data/depots/1/images/cover.png';
    let last;
    for (let i = 0; i < 601; i++) last = await s.raw('GET', url, { internet });
    assert.strictEqual(last.status, 429);
    assert.strictEqual((await s.raw('GET', url)).status, 404);
});

forEachServer('one outside range cannot lock an account for the others', async (s) => {
    const guess = (address, password) => s.raw('POST', '/api.php?action=login', { headers: from(address), body: { username: 'owner', password } });
    for (let host = 1; host <= 4; host++) for (let i = 0; i < 9; i++) await guess(`203.0.113.${host}`, 'wrong-pass');
    assert.strictEqual((await guess('203.0.113.9', 'secret-pass')).status, 429);
    assert.ok((await guess('198.51.100.1', 'secret-pass')).body.token);
});
