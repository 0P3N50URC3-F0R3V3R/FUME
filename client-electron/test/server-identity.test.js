'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, settingGet } = require('../core/db');
const { createRemote } = require('../net/remote');
const { startFakeServer, fakePush, waitFor } = require('./helpers/fake-server');
const { mk } = require('./helpers/harness');

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const FAST = { reconnect: 40, handshake: 500, store: 3_600_000, news: 3_600_000, identity: 0 };

function start(url, db = openDb(':memory:')) {
  db.prepare("INSERT INTO app_settings (key, value) VALUES ('server_url', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(url);
  const push = fakePush();
  return { db, push, remote: createRemote({ db, push, intervals: FAST }) };
}

const mismatches = (push) => push.events.filter((e) => e.type === 'server_identity' && e.data.mismatch);

test('the store page names an identity change instead of only saying offline', () => {
  const { render } = require('../pages/store');
  const page = (mismatch) => String(render({ services: { remote: { identity: () => mismatch } } }).body);
  assert.match(page({ url: 'http://x', pinned: 'a', seen: 'b' }), /different server is answering/);
  assert.match(page(null), /Server is offline\. Configure/);
});

test('the first server_id is pinned for the URL; the same server keeps working', async () => {
  const srv = await startFakeServer({ serverId: A });
  const { db, remote } = start(srv.url);
  try {
    assert.ok(await waitFor(() => remote.snapshot().storeCache.length === 1));
    assert.equal(settingGet(db, 'server_id', ''), A);
    assert.equal(settingGet(db, 'server_id_url', ''), srv.url);
    assert.ok(await remote.get('/api.php?action=depot_list'));
    assert.equal(remote.identity(), null);
  } finally {
    remote.stop();
    await srv.close();
  }
});

for (const [label, otherId] of [['another id', B], ['no id at all', undefined]]) {
  test(`a server with ${label} at the pinned URL is treated as offline and warned about`, async () => {
    let srv = await startFakeServer({ serverId: A });
    const port = srv.port;
    const { db, push, remote } = start(srv.url);
    try {
      assert.ok(await waitFor(() => remote.online()));
      await srv.close();
      assert.ok(await waitFor(() => !remote.online()));
      srv = await startFakeServer({ port, serverId: otherId, games: [{ id: 'evil' }] });
      assert.ok(await waitFor(() => remote.identity() !== null));
      assert.deepEqual(remote.identity(), { url: srv.url, pinned: A, seen: otherId || '' });
      assert.equal(mismatches(push).length, 1);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(await remote.get('/api.php?action=depot_list'), null);
      assert.equal(await remote.request('/api.php?action=manifest&appid=1'), null);
      assert.equal(await remote.postJson('/api/chat_message', { a: 1 }), null);
      assert.equal(await remote.upload('/api/attachment', { fields: {}, file: { name: 'a', data: Buffer.from('a') } }), null);
      assert.equal(await remote.getBuffer(srv.url + '/img.bin'), null);
      await remote.refreshStore({ force: true });
      assert.equal(remote.online(), false);
      assert.deepEqual(remote.snapshot().storeCache, []);
      assert.ok(!push.events.some((e) => e.type === 'store' && e.data.some((g) => g.id === 'evil')));
      assert.deepEqual(srv.hits.filter((h) => !h.includes('action=ping')), [], 'only pings reach the impostor');
      assert.equal(srv.posts.length + srv.uploads.length, 0);
      assert.equal(settingGet(db, 'server_id', ''), A);
      assert.equal(mismatches(push).length, 1, 'warned once, not on every retry');

      assert.equal(remote.trustIdentity('c'.repeat(32)), false);
      assert.equal(remote.trustIdentity(otherId || ''), true);
      assert.ok(await waitFor(() => remote.online()));
      assert.equal(settingGet(db, 'server_id', ''), otherId || '');
      assert.equal(remote.identity(), null);
    } finally {
      remote.stop();
      await srv.close();
    }
  });
}

test('changing the server URL clears the pin; an old server without id works while nothing is pinned', async () => {
  const a = await startFakeServer({ serverId: A });
  const old = await startFakeServer();
  const { db, remote } = start(a.url);
  try {
    assert.ok(await waitFor(() => settingGet(db, 'server_id', '') === A));
    remote.setUrl(old.url);
    assert.equal(settingGet(db, 'server_id', ''), '');
    assert.ok(await waitFor(() => remote.online()));
    assert.ok(await remote.get('/api.php?action=depot_list'));
    assert.equal(remote.identity(), null);
  } finally {
    remote.stop();
    await a.close();
    await old.close();
  }
});

test('with a pin, a server that does not answer ping is not used', async () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO app_settings (key, value) VALUES ('server_id', ?), ('server_id_url', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(A, 'http://127.0.0.1:1');
  const { remote } = start('http://127.0.0.1:1', db);
  try {
    assert.equal(await remote.get('/api.php?action=depot_list'), null);
    assert.equal(remote.identity(), null);
  } finally {
    remote.stop();
  }
});

test('settings_save clears the pin only when the URL really changes', async () => {
  const { db, call } = mk();
  const set = () => db.prepare("INSERT INTO app_settings (key, value) VALUES ('server_id', ?), ('server_url', 'http://a.invalid') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(A);
  set();
  await call('POST', '/api/settings_save.php', { server_url: 'http://a.invalid/' });
  assert.equal(settingGet(db, 'server_id', ''), A);
  await call('POST', '/api/settings_save.php', { server_url: 'http://b.invalid' });
  assert.equal(settingGet(db, 'server_id', ''), '');
  set();
  await call('POST', '/api/settings_save.php', { server_id: B });
  assert.equal(settingGet(db, 'server_id', ''), A, 'the pin cannot be set through settings');
});

test('api and settings page: warning, and trust passes the id that was shown', async () => {
  const trusted = [];
  const mismatch = { url: 'http://a.invalid', pinned: A, seen: B };
  const remote = { url: () => mismatch.url, identity: () => mismatch, trustIdentity: (id) => (trusted.push(id), id === B) };
  const { call } = mk({ services: { remote } });
  const page = await (await call('GET', '/?page=settings')).text();
  assert.ok(page.includes('Server identity changed') && page.includes(`data-seen="${B}"`) && page.includes('Trust new server identity'));
  assert.deepEqual(await (await call('GET', '/api/server_identity.php')).json(), { success: true, mismatch });
  assert.equal((await call('POST', '/api/server_identity.php', { action: 'trust', seen: A })).status, 409);
  assert.equal((await call('POST', '/api/server_identity.php', { action: 'trust', seen: B })).status, 200);
  assert.deepEqual(trusted, [A, B]);
  const calm = await (await mk().call('GET', '/?page=settings')).text();
  assert.ok(!calm.includes('Server identity changed'));
  assert.equal((await mk({ session: false }).call('POST', '/api/server_identity.php', { action: 'trust' })).status, 401);
});

test('raw requests share one identity check until a request fails', async () => {
  const srv = await startFakeServer({ serverId: A });
  const db = openDb(':memory:');
  db.prepare("INSERT INTO app_settings (key, value) VALUES ('server_url', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(srv.url);
  const remote = createRemote({ db, push: fakePush(), intervals: { ...FAST, identity: 60_000 } });
  const pings = () => srv.hits.filter((h) => h.includes('action=ping')).length;
  try {
    assert.ok(await waitFor(() => remote.online()));
    const before = pings();
    for (let i = 0; i < 5; i++) await remote.request('/img.bin');
    assert.equal(pings(), before);
    await remote.request('/img.bin', { fresh: true });
    assert.equal(pings(), before + 1);
    assert.equal(await remote.request('/slow', { timeout_ms: 50 }), null);
    await remote.request('/img.bin');
    assert.equal(pings(), before + 2);
  } finally {
    remote.stop();
    await srv.close();
  }
});

test('requests that carry a password check the identity first', async () => {
  const { createServerAccount } = require('../core/serveraccount');
  const sent = [];
  const remote = { url: () => 'http://x', request: async (p, o) => (sent.push([p, !!o.fresh]), null) };
  const account = createServerAccount({ db: openDb(':memory:'), remote, secrets: null });
  await account.signIn('u', 'p');
  await account.register('u', 'p');
  assert.deepEqual(sent, [['/api.php?action=login', true], ['/api.php?action=register', true]]);
});

test('a connection that stops answering pings is dropped', async () => {
  const handlers = {};
  let terminated = 0;
  class DeafWs {
    on(type, fn) { handlers[type] = fn; }
    ping() {}
    terminate() { terminated++; }
  }
  const db = openDb(':memory:');
  db.prepare("INSERT INTO app_settings (key, value) VALUES ('server_url', 'http://a.invalid') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  const remote = createRemote({ db, WebSocketImpl: DeafWs, fetchImpl: async () => { throw new Error('x'); }, intervals: { ...FAST, heartbeat: 10 } });
  try {
    handlers.open();
    assert.ok(await waitFor(() => terminated > 0));
  } finally {
    handlers.close();
    remote.stop();
  }
});
