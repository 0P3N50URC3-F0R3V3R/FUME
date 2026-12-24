'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-acctc-'));

const { openDb, settingSet, settingGet } = require('../core/db');
const { createRemote } = require('../net/remote');
const { createRouter } = require('../core/router');
const { createServerAccount } = require('../core/serveraccount');
const { startRealServer } = require('./helpers/realserver');
const { waitFor } = require('./helpers/fake-server');

let server;
test.before(async () => { server = await startRealServer(); });
test.after(() => server.stop());

// Stand-in for Electron's safeStorage: reversible, and visibly not the plain token.
const secrets = {
  encrypt: (s) => Buffer.from(s, 'utf8').reverse().toString('base64'),
  decrypt: (s) => Buffer.from(s, 'base64').reverse().toString('utf8'),
};

function client({ url = server.url, store = secrets, db } = {}) {
  if (!db) {
    db = openDb(':memory:');
    db.prepare("INSERT INTO users (id, username, password_hash, steam_id, persona_name, is_active) VALUES (1,'local','x','1','Local',1)").run();
    settingSet(db, 'session_user_id', 1);
    settingSet(db, 'server_url', url);
  }
  const remote = createRemote({ db, push: null });
  const account = createServerAccount({ db, remote, secrets: store });
  const router = createRouter({ db, services: { remote, account } });
  require('../api/admin').register(router);
  require('../api/server_account').register(router);
  const call = async (method, p, body) => {
    const r = await router.dispatch(new Request('fume://app' + p, {
      method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
    }));
    return { status: r.status, body: await r.json() };
  };
  return { db, remote, account, call, stop: () => remote.stop() };
}

let owner;

test('creating the first server account signs it in as admin', async () => {
  owner = client();
  const r = await owner.call('POST', '/api/server_account.php', { action: 'register', username: 'owner', password: 'ownerpass' });
  assert.deepEqual([r.status, r.body.success, r.body.signedIn, r.body.role, r.body.username], [200, true, true, 'admin', 'owner']);
});

test('wrong password and unknown action are reported', async () => {
  const c = client();
  let r = await c.call('POST', '/api/server_account.php', { action: 'login', username: 'owner', password: 'nope' });
  assert.deepEqual([r.body.success, r.body.error], [false, 'Invalid credentials']);
  r = await c.call('POST', '/api/server_account.php', { action: 'promote' });
  assert.equal(r.status, 400);
  c.stop();
});

test('a second account is a player and the admin proxy refuses it', async () => {
  const c = client();
  const r = await c.call('POST', '/api/server_account.php', { action: 'register', username: 'player', password: 'playerpass' });
  assert.deepEqual([r.body.signedIn, r.body.role], [true, 'user']);
  const denied = await c.call('POST', '/api/admin.php', { method: 'GET', path: 'users' });
  assert.deepEqual([denied.status, denied.body.error], [403, 'Admin rights required']);
  c.stop();
});

test('admin proxy: needs a sign-in, passes server answers through, rejects other paths', async () => {
  const anon = client();
  assert.equal((await anon.call('POST', '/api/admin.php', { method: 'GET', path: 'users' })).status, 401);
  anon.stop();

  const made = await owner.call('POST', '/api/admin.php', { method: 'POST', path: 'depots', body: { appid: '555', name: 'Proxy Game' } });
  assert.deepEqual([made.status, made.body.success], [200, true]);
  const list = await owner.call('POST', '/api/admin.php', { method: 'GET', path: 'depots' });
  assert.deepEqual(list.body.depots.map((d) => d.name), ['Proxy Game']);
  const bad = await owner.call('POST', '/api/admin.php', { method: 'PUT', path: 'depots/555', body: { install_steps_json: 'nope' } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /install_steps_json/);

  for (const p of ['../api.php', 'depots/../../x', 'depots?x=1', 'depots/%2e%2e', 'other', '', 'depots/a/b/c/d', '//evil.example/x']) {
    const r = await owner.call('POST', '/api/admin.php', { method: 'GET', path: p });
    assert.deepEqual([r.status, r.body.error], [400, 'Unknown admin request'], p);
  }
  const upd = await owner.call('POST', '/api/admin.php', { method: 'GET', path: 'update' });
  assert.deepEqual([upd.status, upd.body.success], [200, true]);
  assert.equal((await owner.call('POST', '/api/admin.php', { method: 'PATCH', path: 'depots' })).status, 400);
});

test('image upload reaches the depot; a bad type is refused', async () => {
  const send = async (type, name) => {
    const form = new FormData();
    form.append('appid', '555');
    form.append('type', type);
    form.append('image', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])], { type: 'image/png' }), name);
    const router = createRouter({ db: owner.db, services: { remote: owner.remote, account: owner.account } });
    require('../api/admin').register(router);
    const r = await router.dispatch(new Request('fume://app/api/admin_image.php', { method: 'POST', body: form }));
    return { status: r.status, body: await r.json() };
  };
  const ok = await send('icon', 'a.png');
  assert.deepEqual([ok.status, ok.body.success], [200, true]);
  assert.equal((await send('../x', 'a.png')).status, 400);
  assert.equal((await send('icon', 'a.exe')).body.success, false);

  assert.equal((await send('screenshot3', 'a.png')).body.success, true);
  const art = async () => (await owner.call('POST', '/api/admin.php', { method: 'GET', path: 'depots' })).body.depots.find((d) => d.appid === '555');
  assert.ok((await art()).screenshot3_url);
  const path = 'depots/555/images/screenshot3';
  assert.equal((await owner.call('POST', '/api/admin.php', { method: 'GET', path })).status, 400);
  assert.deepEqual((await owner.call('POST', '/api/admin.php', { method: 'DELETE', path })).body, { success: true });
  assert.equal((await art()).screenshot3_url, undefined);
});

test('an admin imports depot folders through the client', async () => {
  const r = await owner.call('POST', '/api/admin.php', { method: 'POST', path: 'depots/import' });
  assert.equal(r.body.success, true);
  assert.deepEqual([r.body.imported, r.body.skipped], [[], []]);
});

test('the session survives a restart, but only encrypted', () => {
  const saved = settingGet(owner.db, 'server_account', '');
  const token = secrets.decrypt(JSON.parse(saved).secret);
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.ok(!saved.includes(token));
  const again = createServerAccount({ db: owner.db, remote: owner.remote, secrets });
  assert.equal(again.status().role, 'admin');
});

test('without a secret store nothing is written to disk', async () => {
  const c = client({ store: null });
  await c.call('POST', '/api/server_account.php', { action: 'login', username: 'player', password: 'playerpass' });
  assert.equal(c.account.status().signedIn, true);
  assert.equal(settingGet(c.db, 'server_account', ''), '');
  c.stop();
});

test('the token is not offered to another local user, server address or server identity', () => {
  const headers = () => owner.account.authHeaders();
  assert.match(headers().Authorization, /^Bearer [0-9a-f]{64}$/);

  settingSet(owner.db, 'session_user_id', 2);
  assert.deepEqual(headers(), {});
  settingSet(owner.db, 'session_user_id', 1);

  const elsewhere = createServerAccount({ db: owner.db, remote: { url: () => 'http://127.0.0.1:1' }, secrets });
  assert.deepEqual(elsewhere.authHeaders(), {});

  const { pinServer, pinnedId } = require('../core/serveridentity');
  const real = pinnedId(owner.db, server.url);
  assert.ok(real, 'the identity is pinned by the first contact');
  pinServer(owner.db, server.url, 'e'.repeat(32));
  assert.deepEqual(headers(), {});
  pinServer(owner.db, server.url, real);
  assert.ok(headers().Authorization);
});

test('each server keeps its own sign-in, and only a known one can be switched to', () => {
  let url = server.url;
  const remote = { url: () => url, setUrl: (u) => { url = u; } };
  const account = createServerAccount({ db: owner.db, remote, secrets });
  assert.deepEqual(account.list().map((s) => [s.url, s.username, s.active]), [[server.url, 'owner', true]]);
  url = 'http://127.0.0.1:1';
  assert.deepEqual(account.authHeaders(), {});
  assert.equal(account.switchTo('http://unknown.invalid'), false);
  assert.equal(account.switchTo(server.url), true);
  assert.ok(account.authHeaders().Authorization);
  settingSet(owner.db, 'server_url', '');
});

test('signing out ends the session on the server too', async () => {
  const { Authorization } = owner.account.authHeaders();
  const r = await owner.call('POST', '/api/server_account.php', { action: 'logout' });
  assert.equal(r.body.signedIn, false);
  assert.equal(settingGet(owner.db, 'server_account', ''), '');
  const after = await fetch(server.url + '/admin/api/users', { headers: { Authorization } });
  assert.equal(after.status, 401);
  owner.stop();
});

test('a session the server no longer knows is dropped; a demotion is picked up', async () => {
  const c = client();
  await c.call('POST', '/api/server_account.php', { action: 'login', username: 'owner', password: 'ownerpass' });
  const { Authorization } = c.account.authHeaders();
  await fetch(server.url + '/api.php?action=logout', { method: 'POST', headers: { Authorization } });
  const r = await c.call('GET', '/api/server_account.php');
  assert.deepEqual([r.body.signedIn, r.body.role], [false, null]);
  c.stop();
});

test('chat carries the sign-in only when the server demands one', async () => {
  const c = client();
  await c.call('POST', '/api/server_account.php', { action: 'login', username: 'owner', password: 'ownerpass' });
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (String(url).includes('/api/chat_message')) seen.push(!!init.headers?.Authorization);
    return realFetch(url, init);
  };
  try {
    const router = createRouter({ db: c.db, services: { remote: c.remote, account: c.account } });
    require('../api/chat_send').register(router);
    const send = () => router.dispatch(new Request('fume://app/api/chat_send.php', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'hi ' + seen.length }),
    }));
    await send();
    await c.call('POST', '/api/admin.php', { method: 'PUT', path: 'settings', body: { lanChat: false } });
    // A restarted FUME, so the setting is read afresh rather than after the 10 s identity cache.
    const later = client({ db: c.db });
    const router2 = createRouter({ db: c.db, services: { remote: later.remote, account: later.account } });
    require('../api/chat_send').register(router2);
    await router2.dispatch(new Request('fume://app/api/chat_send.php', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'closed' }),
    }));
    later.stop();
  } finally {
    globalThis.fetch = realFetch;
    await c.call('POST', '/api/admin.php', { method: 'PUT', path: 'settings', body: { lanChat: true } });
    c.stop();
  }
  assert.deepEqual(seen, [false, true]);
});

test('a remembered sign-in replaces an ended session, and survives a server that cannot answer', async () => {
  const c = client();
  await c.call('POST', '/api/server_account.php', { action: 'login', username: 'owner', password: 'ownerpass', remember: true });
  const end = () => fetch(server.url + '/api.php?action=logout', { method: 'POST', headers: c.account.authHeaders() });
  const old = c.account.authHeaders().Authorization;

  await end();
  assert.equal((await c.account.call('/api.php?action=session')).status, 200);
  assert.notEqual(c.account.authHeaders().Authorization, old);

  await end();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => (String(url).includes('action=login') ? Promise.reject(new Error('down')) : realFetch(url, init));
  try {
    assert.equal((await c.account.call('/api.php?action=session')).status, 401);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal((await c.account.call('/api.php?action=session')).status, 200, 'the password was kept');
  c.stop();
});

test('signing in names the socket in the server console', async () => {
  const c = client();
  await c.call('POST', '/api/server_account.php', { action: 'login', username: 'owner', password: 'ownerpass' });
  const players = async () => (await c.call('POST', '/api/admin.php', { method: 'POST', path: 'console', body: { line: 'players' } })).body.output ?? '';
  const seen = await waitFor(async () => / owner /.test(await players()));
  c.stop();
  assert.ok(seen, await players());
});

test('renew starts the next session with the remembered password', async () => {
  const c = client();
  try {
    await c.call('POST', '/api/server_account.php', { action: 'login', username: 'owner', password: 'ownerpass', remember: true });
    const old = c.account.authHeaders().Authorization;
    await fetch(server.url + '/api.php?action=logout', { method: 'POST', headers: c.account.authHeaders() });
    await Promise.all([c.account.renew(), c.account.renew()]);
    assert.notEqual(c.account.authHeaders().Authorization, old);
  } finally {
    c.stop();
  }
});
