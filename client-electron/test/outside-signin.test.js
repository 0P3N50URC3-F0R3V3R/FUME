'use strict';

const test = require('node:test');
const WebSocket = require('ws');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-outside-'));

const { openDb, settingSet, settingGet } = require('../core/db');
const { createRemote } = require('../net/remote');
const { createApp } = require('../core/protocol');
const { createServerAccount } = require('../core/serveraccount');
const { startRealServer } = require('./helpers/realserver');
const { waitFor } = require('./helpers/fake-server');

const secrets = { encrypt: (s) => Buffer.from(s, 'utf8').toString('base64'), decrypt: (s) => Buffer.from(s, 'base64').toString('utf8') };
// A proxy header makes the server count a request as coming from the internet.
const fromOutside = (url, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set('X-Forwarded-For', '203.0.113.9');
  return fetch(url, { ...init, headers });
};
class OutsideSocket extends WebSocket {
  constructor(url, options) {
    super(url, { ...options, headers: { ...options.headers, 'X-Forwarded-For': '203.0.113.9' } });
  }
}

let server;
test.before(async () => {
  server = await startRealServer();
  // The owner registers on the LAN, as on a real server.
  const r = await fetch(server.url + '/api.php?action=register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'ownerpass' }) });
  assert.equal((await r.json()).success, true);
  const login = await fetch(server.url + '/api.php?action=login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'ownerpass' }) });
  const put = await fetch(server.url + '/admin/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${(await login.json()).token}` }, body: JSON.stringify({ registration: 'approval' }) });
  assert.equal((await put.json()).registration, 'approval');
});
test.after(() => server.stop());

function client({ outside = true, url = server.url } = {}) {
  const db = openDb(':memory:');
  if (url) settingSet(db, 'server_url', url);
  const pushes = [];
  const remote = createRemote({ db, push: { emit: (type, data) => pushes.push([type, data]) }, fetchImpl: outside ? fromOutside : undefined, WebSocketImpl: outside ? OutsideSocket : undefined });
  const account = createServerAccount({ db, remote, secrets });
  const app = createApp({ db, services: { remote, account } });
  const call = (method, p, form) => app.fetch(new Request('fume://app' + p, {
    method, ...(form ? { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: String(new URLSearchParams(form)) } : {}),
  }));
  return { db, remote, account, call, pushes, stop: () => remote.stop() };
}
const setup = (c, fields) => c.call('POST', '/?page=register', { username: 'newbie', password: 'longenough1', confirm: 'longenough1', language: 'english', mode: 'full', ...fields });
const localUsers = (c) => c.db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
const signInBanner = (page) => /<div id="store-signin"[^>]*style="display:(\w+);"/.exec(page)?.[1];
const signedInLocally = (c) => {
  c.db.prepare("INSERT INTO users (id, username, password_hash, steam_id, persona_name, is_active) VALUES (1,'local','x','1','Local',1)").run();
  settingSet(c.db, 'session_user_id', 1);
};

test('a server that wants a sign-in says so instead of looking offline, until there is one', async () => {
  const c = client();
  signedInLocally(c);
  try {
    assert.ok(await waitFor(() => c.pushes.some(([t, d]) => t === 'status' && d.sign_in === true)));
    assert.equal(c.remote.needsSignIn(), true);
    const page = await (await c.call('GET', '/?page=store')).text();
    assert.equal(signInBanner(page), 'block');
    assert.match(page, /This server needs a sign-in\./);
    assert.match(page, /id="store-signin"[\s\S]*?href="\/\?page=admin"/);
    assert.equal((await c.account.signIn('owner', 'ownerpass')).ok, true);
    assert.equal(c.remote.needsSignIn(), false);
    assert.equal(signInBanner(await (await c.call('GET', '/?page=store')).text()), 'none');
  } finally {
    c.stop();
  }
});

test('on the LAN nothing asks for a sign-in', async () => {
  const c = client({ outside: false });
  signedInLocally(c);
  try {
    assert.ok(await waitFor(() => c.remote.online()));
    assert.equal(c.remote.needsSignIn(), false);
    assert.equal(signInBanner(await (await c.call('GET', '/?page=store')).text()), 'none');
    assert.ok(c.pushes.every(([t, d]) => t !== 'status' || d.sign_in === undefined));
  } finally {
    c.stop();
  }
});

test('first start outside the LAN: a new account is made on the server too and waits for approval', async () => {
  const c = client({ url: '' });
  try {
    const r = await setup(c, { server_url: server.url });
    assert.equal(r.status, 302);
    assert.match(r.headers.get('location'), /\/\?page=admin&pending=1$/);
    assert.equal(localUsers(c), 1);
    const page = await (await c.call('GET', '/?page=admin&pending=1')).text();
    assert.match(page, /Account created\. An admin has to approve it before you can sign in\./);
    const taken = client({ url: '' });
    const again = await (await setup(taken, { server_url: server.url })).text();
    assert.match(again, /class="error">Account pending approval/);
    assert.equal(localUsers(taken), 0);
    taken.stop();
  } finally {
    c.stop();
  }
});

test('first start outside the LAN: the server rules apply before anything is made here', async () => {
  const c = client({ url: '' });
  try {
    const page = await (await setup(c, { username: 'short', password: 'abcd', confirm: 'abcd', server_url: server.url })).text();
    assert.match(page, /class="error">The username needs 3-32 characters and the password 8-128/);
    assert.equal(localUsers(c), 0);
  } finally {
    c.stop();
  }
});

for (const [name, outside, mode] of [['on the LAN', false, 'full'], ['for a read-only profile', true, 'read_only']]) {
  test(`first start ${name} makes no server account`, async () => {
    const c = client({ url: '', outside });
    try {
      const r = await setup(c, { username: 'local', password: 'abcd', confirm: 'abcd', mode, server_url: server.url });
      assert.match(r.headers.get('location'), /\/\?page=library$/);
      assert.equal(c.account.status().signedIn, false);
    } finally {
      c.stop();
    }
  });
}

test('an address typed with backslashes is taken as the slashes meant', async () => {
  const typed = server.url.replace(/\//g, '\\') + '\\';
  const reg = client({ url: '', outside: false });
  const login = client({ url: '', outside: false });
  const settings = client({ url: '', outside: false });
  try {
    assert.equal((await setup(reg, { server_url: typed, username: 'typist' })).status, 302);
    assert.equal(settingGet(reg.db, 'server_url', ''), server.url);
    assert.equal((await login.call('POST', '/?page=login', { server_url: typed, username: 'owner', password: 'ownerpass' })).status, 302);
    assert.equal(settingGet(login.db, 'server_url', ''), server.url);
    signedInLocally(settings);
    const saved = await (await settings.call('POST', '/api/settings_save.php', { server_url: typed })).json();
    assert.equal(saved.success, true);
    assert.equal(settingGet(settings.db, 'server_url', ''), server.url);
    assert.equal(settings.remote.url(), server.url);
  } finally {
    reg.stop();
    login.stop();
    settings.stop();
  }
});

test('setup with a name the server already has needs its password, and then signs in as that account', async () => {
  const c = client({ outside: false, url: '' });
  try {
    const refused = await (await setup(c, { username: 'owner', server_url: server.url })).text();
    assert.match(refused, /taken on the server/);
    assert.equal(localUsers(c), 0);
    const made = await c.call('POST', '/?page=register', { username: 'owner', password: 'ownerpass', confirm: 'ownerpass', language: 'english', mode: 'full', server_url: server.url });
    assert.equal(made.status, 302);
    assert.equal(localUsers(c), 1);
    assert.equal(c.account.status().username, 'owner');
  } finally {
    c.stop();
  }
});

test('a server added later warns about a taken name until this player signs in there', async () => {
  const c = client({ outside: false, url: '' });
  signedInLocally(c);
  c.db.prepare("UPDATE users SET username = 'owner'").run();
  const check = async () => (await c.call('GET', '/api/server_account.php?check=name')).json();
  try {
    assert.deepEqual(await check(), { success: true, taken: false });
    settingSet(c.db, 'server_url', server.url);
    c.remote.setUrl(server.url);
    assert.deepEqual(await check(), { success: true, taken: true, url: server.url, name: 'owner' });
    c.db.prepare("UPDATE users SET username = 'somebody'").run();
    assert.equal((await check()).taken, false);
    c.db.prepare("UPDATE users SET username = 'owner'").run();
    await c.account.signIn('owner', 'ownerpass');
    assert.equal((await check()).taken, false);
    await c.account.signOut();
    assert.equal((await check()).taken, false);
  } finally {
    c.stop();
  }
});

test('an account waiting for approval is this player\'s own, not a taken name', async () => {
  const c = client({ url: '' });
  try {
    const made = await setup(c, { username: 'waiting', server_url: server.url });
    assert.match(made.headers.get('location'), /page=admin&pending=1$/);
    assert.deepEqual(await (await c.call('GET', '/api/server_account.php?check=name')).json(), { success: true, taken: false });
  } finally {
    c.stop();
  }
});
