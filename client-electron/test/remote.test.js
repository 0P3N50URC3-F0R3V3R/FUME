'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { openDb, settingSet } = require('../core/db');
const { createRemote } = require('../net/remote');
const { seedDb } = require('./helpers/seed');
const { startFakeServer, fakePush, waitFor } = require('./helpers/fake-server');

const FAST = { reconnect: 50, handshake: 500, store: 60, news: 90 };
const SLOW = { reconnect: 50, handshake: 500, store: 3_600_000, news: 3_600_000 };

function mkRemote({ url = '', intervals = SLOW, db, ...rest } = {}) {
  db = db || openDb(':memory:');
  if (url) settingSet(db, 'server_url', url);
  const push = fakePush();
  const remote = createRemote({ db, push, intervals, ...rest });
  return { remote, push, db };
}

test('empty server_url: zero network attempts', async () => {
  const listener = net.createServer();
  let conns = 0;
  listener.on('connection', (s) => { conns++; s.destroy(); });
  await new Promise((r) => listener.listen(0, '127.0.0.1', r));
  let fetches = 0;
  let sockets = 0;
  const { remote } = mkRemote({
    intervals: FAST,
    fetchImpl: async () => { fetches++; throw new Error('no'); },
    WebSocketImpl: class { constructor() { sockets++; } },
  });
  assert.equal(remote.url(), '');
  assert.equal(remote.online(), false);
  assert.equal(await remote.get('/api.php?action=ping'), null);
  assert.equal(await remote.postJson('/x', {}), null);
  assert.equal(await remote.upload('/x', { fields: {}, file: { name: 'a', type: 'text/plain', data: Buffer.from('a') } }), null);
  await remote.refreshStore({ force: true });
  await remote.refreshNews({ force: true });
  await new Promise((r) => setTimeout(r, 250));
  remote.stop();
  listener.close();
  assert.equal(fetches, 0);
  assert.equal(sockets, 0);
  assert.equal(conns, 0);
  assert.deepEqual(remote.snapshot(), { remoteUrl: '', storeCache: [], newsCache: [], lastOnline: false });
});

test('store/news push on connect updates caches and emits push events', async () => {
  const srv = await startFakeServer();
  const { remote, push } = mkRemote({ url: srv.url + '/' });
  try {
    assert.equal(remote.url(), srv.url);
    assert.ok(await waitFor(() => remote.online()));
    assert.ok(await waitFor(() => remote.snapshot().newsCache.length === 1));
    assert.deepEqual(remote.snapshot(), { remoteUrl: srv.url, storeCache: srv.games, newsCache: srv.news, lastOnline: true });
    assert.ok(push.events.some((e) => e.type === 'status' && e.data.online === true));
    assert.ok(push.events.some((e) => e.type === 'remote_url' && e.data === srv.url));
    assert.deepEqual(push.events.find((e) => e.type === 'store').data, srv.games);
    assert.deepEqual(push.events.find((e) => e.type === 'news').data, srv.news);

    srv.send('store', [{ id: 9 }]);
    assert.ok(await waitFor(() => remote.snapshot().storeCache[0] && remote.snapshot().storeCache[0].id === 9));
    srv.send('status', { online: false });
    assert.ok(await waitFor(() => !remote.online()));
    srv.send('server_broadcast', { msg: 'hi' });
    assert.ok(await waitFor(() => push.events.some((e) => e.type === 'server_broadcast' && e.data.msg === 'hi')));
  } finally {
    remote.stop();
    await srv.close();
  }
});

test('server death flips online false within 8s; reconnect restores it', async () => {
  let srv = await startFakeServer();
  const port = srv.port;
  const { remote, push } = mkRemote({ url: srv.url });
  try {
    assert.ok(await waitFor(() => remote.online()));
    await srv.close();
    assert.ok(await waitFor(() => !remote.online(), 8000));
    assert.ok(push.events.some((e) => e.type === 'status' && e.data.online === false));
    srv = await startFakeServer({ port });
    assert.ok(await waitFor(() => remote.online(), 5000));
  } finally {
    remote.stop();
    await srv.close();
  }
});

test('get: success, non-2xx, non-JSON, timeout, refused', async () => {
  const srv = await startFakeServer();
  const { remote } = mkRemote({ url: srv.url });
  try {
    assert.deepEqual(await remote.get('/api.php?action=ping'), { success: true, version: '2.2.0' });
    assert.equal(await remote.get('/api.php?action=bad'), null);
    assert.equal(await remote.get('/api.php?action=html'), null);
    const t0 = Date.now();
    assert.equal(await remote.get('/slow', { timeout: 200 }), null);
    const dt = Date.now() - t0;
    assert.ok(dt >= 150 && dt < 1500, 'timeout ms ' + dt);
    remote.setUrl('http://127.0.0.1:1');
    assert.equal(await remote.get('/api.php?action=ping', { timeout: 500 }), null);
  } finally {
    remote.stop();
    await srv.close();
  }
});

test('getBuffer: http(s) only, success and failure', async () => {
  const srv = await startFakeServer();
  const { remote } = mkRemote({ url: srv.url });
  try {
    const b = await remote.getBuffer(srv.url + '/img.bin', { timeout_ms: 2000 });
    assert.ok(Buffer.isBuffer(b));
    assert.deepEqual([...b], [1, 2, 3, 250]);
    assert.equal(await remote.getBuffer(srv.url + '/nope', { timeout_ms: 2000 }), null);
    assert.equal(await remote.getBuffer(srv.url + '/slow', { timeout_ms: 200 }), null);
    assert.equal(await remote.getBuffer('file:///etc/passwd'), null);
    assert.equal(await remote.getBuffer('/relative'), null);
    assert.equal(await remote.getBuffer('ftp://x/y'), null);
  } finally {
    remote.stop();
    await srv.close();
  }
});

test('postJson sends JSON; failures give null', async () => {
  const srv = await startFakeServer();
  const { remote } = mkRemote({ url: srv.url });
  try {
    assert.deepEqual(await remote.postJson('/api/chat_message', { a: 1, b: 'x' }, { timeout: 2000 }), { success: true });
    assert.deepEqual(srv.posts[0].body, { a: 1, b: 'x' });
    assert.match(srv.posts[0].ctype, /^application\/json/);
    assert.equal(await remote.postJson('/slow', {}, { timeout: 200 }), null);
    assert.equal(await remote.postJson('/missing', {}, { timeout: 2000 }), null);
  } finally {
    remote.stop();
    await srv.close();
  }
});

test('upload sends multipart with fields and a file part', async () => {
  const srv = await startFakeServer();
  const { remote } = mkRemote({ url: srv.url });
  try {
    const data = Buffer.from([0, 1, 2, 255, 254, 10, 13]);
    const r = await remote.upload(
      '/api/attachment',
      { fields: { uploader: '7656119' }, file: { name: 'pic.png', type: 'image/png', data } },
      { timeout: 3000 }
    );
    assert.deepEqual(r, { success: true, url: '/uploads/x.bin' });
    const u = srv.uploads[0];
    assert.match(u.ctype, /^multipart\/form-data; boundary=/);
    assert.deepEqual(u.fields, { uploader: '7656119' });
    assert.equal(u.name, 'pic.png');
    assert.equal(u.type, 'image/png');
    assert.deepEqual(u.data, data);
    const tiny = { name: 'a', type: 'text/plain', data: Buffer.from('a') };
    assert.equal(await remote.upload('/slow', { fields: {}, file: tiny }, { timeout: 200 }), null);
  } finally {
    remote.stop();
    await srv.close();
  }
});

test('WS chat_delete removes only the local user\'s own outgoing row with the given id', async () => {
  const srv = await startFakeServer();
  const db = openDb(':memory:');
  seedDb(db);
  settingSet(db, 'session_user_id', '1');
  const me = String(db.prepare('SELECT steam_id FROM users WHERE id = 1').get().steam_id);
  const other = '76561197960265999';
  db.exec('DELETE FROM chat_messages');
  const ins = db.prepare("INSERT INTO chat_messages (from_steam_id, message, timestamp, is_outgoing) VALUES (?,'m',1,?)");
  const add = (from, out) => Number(ins.run(from, out).lastInsertRowid);
  const mine = add(me, 1);
  const incoming = add(other, 0);
  const incomingAsMe = add(me, 0);
  const otherAccount = add(other, 1);
  const kept = add(me, 1);
  const ids = () => db.prepare('SELECT id FROM chat_messages ORDER BY id').all().map((r) => r.id);
  const { remote, push } = mkRemote({ url: srv.url, db });
  try {
    assert.ok(await waitFor(() => remote.online()));
    // Another client's row ids collide with unrelated rows here.
    srv.send('chat_delete', { client_id: incoming, from_steam_id: other });
    srv.send('chat_delete', { client_id: incoming, from_steam_id: me });
    srv.send('chat_delete', { client_id: incomingAsMe, from_steam_id: me });
    srv.send('chat_delete', { client_id: otherAccount, from_steam_id: other });
    srv.send('chat_delete', { client_id: otherAccount, from_steam_id: me });
    srv.send('chat_delete', { client_id: mine, from_steam_id: other });
    srv.send('chat_delete', { client_id: mine });
    srv.send('chat_delete', { client_id: mine, from_steam_id: '' });
    srv.send('chat_delete', { other: 1 });
    srv.send('server_broadcast', { msg: 'done' });
    assert.ok(await waitFor(() => push.events.some((e) => e.type === 'server_broadcast')));
    assert.deepEqual(ids(), [mine, incoming, incomingAsMe, otherAccount, kept]);
    assert.equal(push.events.filter((e) => e.type === 'chat_delete').length, 0);

    srv.send('chat_delete', { client_id: mine, from_steam_id: me });
    assert.ok(await waitFor(() => push.events.some((e) => e.type === 'chat_delete')));
    assert.deepEqual(push.events.filter((e) => e.type === 'chat_delete').map((e) => e.data), [{ id: mine }]);
    assert.deepEqual(ids(), [incoming, incomingAsMe, otherAccount, kept]);

    settingSet(db, 'session_user_id', '');
    srv.send('chat_delete', { client_id: kept, from_steam_id: me });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(ids().includes(kept), 'signed out: nothing is deleted');
  } finally {
    remote.stop();
    await srv.close();
  }
});

test('setUrl reconnects to the new server; empty string disconnects', async () => {
  const a = await startFakeServer({ games: [{ id: 'a' }] });
  const b = await startFakeServer({ games: [{ id: 'b' }] });
  const { remote, push } = mkRemote({ url: a.url });
  try {
    assert.ok(await waitFor(() => remote.online() && remote.snapshot().storeCache[0] && remote.snapshot().storeCache[0].id === 'a'));
    remote.setUrl(b.url + '//');
    assert.equal(remote.url(), b.url);
    assert.ok(await waitFor(() => b.wsConnections === 1 && remote.snapshot().storeCache[0]?.id === 'b'));
    assert.ok(await waitFor(() => a.clients.size === 0));
    assert.ok(push.events.some((e) => e.type === 'remote_url' && e.data === b.url));

    remote.setUrl('');
    assert.equal(remote.url(), '');
    assert.equal(remote.online(), false);
    assert.ok(await waitFor(() => b.clients.size === 0));
    const hits = b.hits.length;
    const conns = b.wsConnections;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(b.wsConnections, conns);
    assert.equal(b.hits.length, hits);
  } finally {
    remote.stop();
    await a.close();
    await b.close();
  }
});

test('HTTP fallback polling runs only while the WS is down', async () => {
  const srv = await startFakeServer();
  const { remote } = mkRemote({ url: srv.url, intervals: { ...FAST, reconnect: 60_000 } });
  try {
    assert.ok(await waitFor(() => remote.online()));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(srv.hits.filter((h) => h.includes('depot_list') || h.includes('action=news')).length, 0);
    srv.wsEnabled = false;
    srv.dropWs();
    assert.ok(await waitFor(() => srv.hits.some((h) => h.includes('depot_list')) && srv.hits.some((h) => h.includes('action=news&limit=20')), 10000));
    assert.equal(remote.online(), true);
  } finally {
    remote.stop();
    await srv.close();
  }
});

test('refreshStore only fetches while WS is down unless forced; failed store fetch sets offline', async () => {
  const srv = await startFakeServer();
  const { remote, push } = mkRemote({ url: srv.url });
  try {
    assert.ok(await waitFor(() => remote.online()));
    const n = () => srv.hits.filter((h) => h.includes('depot_list')).length;
    await remote.refreshStore();
    assert.equal(n(), 0);
    await remote.refreshStore({ force: true });
    assert.equal(n(), 1);
    await remote.refreshNews({ force: true });
    assert.ok(srv.hits.some((h) => h.includes('action=news&limit=20')));
    await srv.close();
    await remote.refreshStore({ force: true });
    assert.equal(remote.online(), false);
    assert.deepEqual(push.events.at(-1), { type: 'status', data: { online: false } });
  } finally {
    remote.stop();
  }
});

test('stop is idempotent, terminates the WS and stops reconnecting', async () => {
  const srv = await startFakeServer();
  const { remote } = mkRemote({ url: srv.url, intervals: FAST });
  assert.ok(await waitFor(() => remote.online()));
  remote.stop();
  remote.stop();
  assert.ok(await waitFor(() => srv.clients.size === 0));
  assert.equal(remote.online(), false);
  const hits = srv.hits.length;
  const conns = srv.wsConnections;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(srv.wsConnections, conns);
  assert.equal(srv.hits.length, hits);
  assert.equal(await remote.get('/api.php?action=ping'), null);
  await srv.close();
});

test('settings_save of server_url reaches remote.setUrl', async () => {
  const { mk } = require('./helpers/harness');
  const calls = [];
  const t = mk({ services: { remote: { setUrl: (u) => calls.push(u), url: () => '', get: async () => null } } });
  let res = await t.call('POST', '/api/settings_save.php', { server_url: 'http://example.invalid:7070/' });
  assert.equal((await res.json()).success, true);
  assert.deepEqual(calls, ['http://example.invalid:7070/']);
  res = await t.call('POST', '/api/settings_save.php', { theme: 'dark' });
  assert.equal((await res.json()).success, true);
  assert.equal(calls.length, 1);
  res = await t.call('POST', '/api/settings_save.php', { server_url: '' });
  assert.deepEqual(calls, ['http://example.invalid:7070/', '']);
});

test('setUrl: a late response from the old server cannot corrupt state', async () => {
  const a = await startFakeServer({ games: [{ id: 'a' }] });
  const b = await startFakeServer({ games: [{ id: 'b' }] });
  a.wsEnabled = false;
  a.depotDelay = 300;
  const noAbort = (u, init) => globalThis.fetch(u, { ...init, signal: undefined });
  const { remote, push } = mkRemote({ url: a.url, fetchImpl: noAbort });
  try {
    const late = remote.refreshStore({ force: true });
    remote.setUrl(b.url);
    assert.ok(await waitFor(() => remote.online() && remote.snapshot().storeCache[0] && remote.snapshot().storeCache[0].id === 'b'));
    await late;
    await new Promise((r) => setTimeout(r, 400));
    const s = remote.snapshot();
    assert.deepEqual(s.storeCache, b.games);
    assert.equal(s.lastOnline, true);
    assert.equal(s.remoteUrl, b.url);
    assert.ok(!push.events.some((e) => e.type === 'store' && Array.isArray(e.data) && e.data.some((g) => g.id === 'a')));
  } finally {
    remote.stop();
    await a.close();
    await b.close();
  }
});

test('setUrl clears caches/online (A->B unreachable and A->empty) and pushes the cleared state', async () => {
  const a = await startFakeServer();
  const { remote, push } = mkRemote({ url: a.url });
  try {
    assert.ok(await waitFor(() => remote.online() && remote.snapshot().newsCache.length === 1));
    let n = push.events.length;
    remote.setUrl('http://127.0.0.1:1');
    assert.deepEqual(push.events.slice(n), [
      { type: 'store', data: [] },
      { type: 'news', data: [] },
      { type: 'status', data: { online: false } },
      { type: 'remote_url', data: 'http://127.0.0.1:1' },
    ]);
    assert.deepEqual(remote.snapshot(), { remoteUrl: 'http://127.0.0.1:1', storeCache: [], newsCache: [], lastOnline: false });

    remote.setUrl(a.url);
    assert.ok(await waitFor(() => remote.online() && remote.snapshot().newsCache.length === 1));
    n = push.events.length;
    remote.setUrl('');
    assert.deepEqual(push.events.slice(n), [
      { type: 'store', data: [] },
      { type: 'news', data: [] },
      { type: 'status', data: { online: false } },
      { type: 'remote_url', data: '' },
    ]);
    assert.deepEqual(remote.snapshot(), { remoteUrl: '', storeCache: [], newsCache: [], lastOnline: false });
  } finally {
    remote.stop();
    await a.close();
  }
});

test('malformed store/news WS pushes become empty arrays', async () => {
  const srv = await startFakeServer();
  const { remote } = mkRemote({ url: srv.url });
  try {
    assert.ok(await waitFor(() => remote.snapshot().newsCache.length === 1));
    srv.send('store', { not: 'an array' });
    srv.send('news', 'oops');
    assert.ok(await waitFor(() => remote.snapshot().storeCache.length === 0 && remote.snapshot().newsCache.length === 0));
    assert.ok(Array.isArray(remote.snapshot().storeCache) && Array.isArray(remote.snapshot().newsCache));
  } finally {
    remote.stop();
    await srv.close();
  }
});

test('request: raw Response, honors headers/signal, non-2xx returned, null when offline/unreachable', async () => {
  const seen = [];
  const http = require('node:http');
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, range: req.headers.range, method: req.method });
    if (req.url.startsWith('/missing')) { res.writeHead(404); return res.end('no'); }
    if (req.url.startsWith('/hang')) return;
    res.writeHead(206, { 'Content-Type': 'application/octet-stream' });
    res.end(Buffer.from([1, 2, 3]));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;

  const off = mkRemote();
  assert.equal(await off.remote.request('/x'), null);
  off.remote.stop();

  const { remote } = mkRemote({ url });
  const r = await remote.request('/file', { headers: { Range: 'bytes=5-' } });
  assert.equal(r.status, 206);
  assert.deepEqual([...Buffer.from(await r.arrayBuffer())], [1, 2, 3]);
  assert.equal(seen.find((s) => s.url === '/file').range, 'bytes=5-');

  const nf = await remote.request('/missing');
  assert.equal(nf.status, 404);
  await nf.arrayBuffer();

  const ctrl = new AbortController();
  const p = remote.request('/hang', { signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 30);
  assert.equal(await p, null);
  assert.equal(await remote.request('/hang', { timeout_ms: 50 }), null);

  // setUrl must not kill a body that is already streaming to the caller
  const slow = http.createServer((req, res) => {
    res.writeHead(200);
    res.write('a');
    setTimeout(() => res.end('b'), 150);
  });
  await new Promise((r) => slow.listen(0, '127.0.0.1', r));
  remote.setUrl(`http://127.0.0.1:${slow.address().port}`);
  const s = await remote.request('/');
  remote.setUrl(url);
  assert.equal(await s.text(), 'ab');

  remote.stop();
  assert.equal(await remote.request('/file'), null);
  srv.closeAllConnections();
  slow.closeAllConnections();
  srv.close();
  slow.close();
});

test('onOnline fires on offline -> online transitions only, and can be unsubscribed', async () => {
  const srv = await startFakeServer();
  const srv2 = await startFakeServer();
  const { remote } = mkRemote({ url: srv.url });
  let n = 0;
  const off = remote.onOnline(() => { n++; });
  try {
    assert.ok(await waitFor(() => remote.online()));
    assert.equal(n, 1);
    await remote.refreshStore({ force: true });
    assert.equal(n, 1, 'online -> online is not a transition');
    remote.setUrl(srv2.url); // resets to offline, reconnects
    assert.ok(await waitFor(() => n === 2 && remote.online()));
    off();
    remote.setUrl(srv.url);
    assert.ok(await waitFor(() => remote.online()));
    assert.equal(n, 2);
  } finally {
    remote.stop();
    await srv.close();
    await srv2.close();
  }
});

test('websocket: the sign-in travels in the handshake, only when there is one', async () => {
  const srv = await startFakeServer({ serverId: 'a'.repeat(32) });
  const { remote } = mkRemote({ url: srv.url });
  assert.ok(await waitFor(() => srv.wsAuth.length === 1));
  remote.setAuth(() => ({ Authorization: 'Bearer one' }));
  assert.ok(await waitFor(() => srv.wsAuth.length === 2));
  assert.deepEqual(srv.wsAuth, ['', 'Bearer one']);
  assert.ok(await waitFor(() => srv.clients.size === 1));
  remote.stop();
  await srv.close();
});

test('websocket: a server with another identity never gets the sign-in', async () => {
  const srv = await startFakeServer({ serverId: 'b'.repeat(32) });
  const db = openDb(':memory:');
  settingSet(db, 'server_id', 'a'.repeat(32));
  settingSet(db, 'server_id_url', srv.url);
  const { remote } = mkRemote({ url: srv.url, db });
  remote.setAuth(() => ({ Authorization: 'Bearer secret' }));
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(srv.wsAuth.filter(Boolean), []);
  remote.stop();
  await srv.close();
});

test('websocket: a signed-in client started before the server connects once it is up', async () => {
  const probe = await startFakeServer({ serverId: 'a'.repeat(32) });
  const { url, port } = probe;
  await probe.close();
  const db = openDb(':memory:');
  settingSet(db, 'server_id', 'a'.repeat(32));
  settingSet(db, 'server_id_url', url);
  const { remote } = mkRemote({ url, db });
  remote.setAuth(() => ({ Authorization: 'Bearer one' }));
  await new Promise((r) => setTimeout(r, 200));
  const srv = await startFakeServer({ port, serverId: 'a'.repeat(32) });
  assert.ok(await waitFor(() => srv.wsAuth.includes('Bearer one')));
  remote.stop();
  await srv.close();
});

test('websocket: reconnecting while the identity is being checked leaves one socket', async () => {
  const srv = await startFakeServer({ serverId: 'a'.repeat(32) });
  const { remote } = mkRemote({ url: srv.url });
  remote.setAuth(() => ({ Authorization: 'Bearer one' }));
  remote.reconnect();
  remote.reconnect();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(srv.clients.size, 1);
  assert.equal(srv.wsConnections, 1);
  remote.stop();
  await srv.close();
});

for (const demanded of [true, false]) test(`a sign-in ${demanded ? 'the server asks for goes with every call, but not with the identity ping' : 'nothing asks for stays home'}`, async () => {
  const srv = await startFakeServer();
  srv.signIn = demanded;
  const sent = [];
  const { remote } = mkRemote({
    url: srv.url,
    fetchImpl: (url, init) => {
      sent.push({ url: String(url), auth: init?.headers?.Authorization ?? '' });
      return fetch(url, init);
    },
  });
  try {
    remote.setAuth(() => ({ Authorization: 'Bearer abc' }));
    sent.length = 0;
    await remote.get('/api.php?action=news');
    await remote.getBuffer(srv.url + '/img.bin');
    await (await remote.request('/img.bin')).arrayBuffer();
    await remote.postJson('/api/chat_message', {});
    await remote.upload('/api/attachment', { fields: {}, file: { name: 'a', type: 'text/plain', data: Buffer.from('a') } });
    const calls = sent.filter((c) => !c.url.includes('action=ping'));
    assert.equal(calls.length, 5);
    assert.ok(calls.every((c) => c.auth === (demanded ? 'Bearer abc' : '')), JSON.stringify(calls));
    assert.ok(sent.filter((c) => c.url.includes('action=ping')).every((c) => c.auth === ''));
  } finally {
    remote.stop();
    await srv.close();
  }
});

const session = async (srv, renews = true) => {
  srv.signIn = true;
  const s = { token: 'live', renewals: 0 };
  srv.token = 'live';
  const { remote } = mkRemote({ url: srv.url, intervals: { ...SLOW, reconnect: 30 } });
  remote.setAuth(() => ({ Authorization: `Bearer ${s.token}` }), async () => {
    s.renewals++;
    if (renews) s.token = srv.token;
  });
  assert.ok(await waitFor(() => remote.online()));
  return { remote, s };
};

test('an ended session: a call signs in again and goes through', async () => {
  const srv = await startFakeServer();
  const { remote, s } = await session(srv);
  try {
    srv.token = 'next';
    assert.ok(await remote.get('/api.php?action=news'));
    srv.token = 'third';
    const r = await remote.request('/img.bin');
    assert.equal(r.status, 200);
    await r.arrayBuffer();
    assert.equal(s.renewals, 2);
  } finally {
    remote.stop();
    await srv.close();
  }
});

test('an ended session: the socket signs in again and reconnects', async () => {
  const srv = await startFakeServer();
  const { remote, s } = await session(srv);
  try {
    srv.token = 'next';
    for (const c of srv.clients) c.terminate();
    assert.ok(await waitFor(() => srv.wsAuth.at(-1) === 'Bearer next'));
    assert.ok(s.renewals >= 1);
  } finally {
    remote.stop();
    await srv.close();
  }
});

test('a sign-in that cannot be renewed is not retried without end', async () => {
  const srv = await startFakeServer();
  const { remote, s } = await session(srv, false);
  try {
    srv.token = 'next';
    assert.equal(await remote.get('/api.php?action=news'), null);
    assert.equal(s.renewals, 1);
  } finally {
    remote.stop();
    await srv.close();
  }
});
