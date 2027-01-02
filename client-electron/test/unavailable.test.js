'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-unavailable-'));

const { openDb, settingGet, settingSet } = require('../core/db');
const { refusalMessage } = require('../core/functions');
const { rememberUnavailable, unavailableSet } = require('../core/unavailable');
const { createRemote } = require('../net/remote');
const { mk, fakeRemote } = require('./helpers/harness');
const { startFakeServer, fakePush, waitFor } = require('./helpers/fake-server');

const LIST = '/api.php?action=depot_list';
const off = (db) => [...unavailableSet(db)];
const HOUR = 3_600_000;

test('the list is kept as given; anything but a list empties it', () => {
  const db = openDb(':memory:');
  assert.deepEqual(off(db), []);
  rememberUnavailable(db, ['a', 'b']);
  assert.deepEqual(off(db), ['a', 'b']);
  assert.equal(settingGet(db, 'unavailable_appids'), '["a","b"]');
  rememberUnavailable(db, undefined);
  assert.deepEqual(off(db), []);
});

test('games.php leaves out a game on a missing drive unless it is installed or asked for by appid', async () => {
  const { db, call } = mk();
  db.prepare("INSERT INTO games (appid, name, install_path) VALUES ('50', 'Empty', ''), ('51', 'Null', NULL), ('52', 'Other', '')").run();
  const ids = async (query = '') => (await (await call('GET', '/api/games.php' + query)).json()).games.map((g) => g.appid).sort();
  rememberUnavailable(db, ['50', '51', '1001', '1003']);
  assert.deepEqual(await ids(), ['1001', '1002', '52']);
  assert.deepEqual(await ids('?show_hidden=1'), ['1001', '1002', '52']);
  assert.deepEqual(await ids('?appid=50'), ['50']);
  assert.deepEqual(await ids('?appid=1001'), ['1001']);
  rememberUnavailable(db, []);
  assert.deepEqual(await ids(), ['1001', '1002', '50', '51', '52']);
});

test('store_list stores the list; a reply without one clears it; an unreachable server leaves it', async () => {
  let reply = { success: true, games: [], unavailable: ['7'] };
  const { db, call } = mk({ services: { remote: fakeRemote({ routes: { [LIST]: () => reply } }) } });
  const ask = async () => {
    settingSet(db, 'store_cache_ts', '0');
    await call('GET', '/api/store_list.php');
  };
  await ask();
  assert.deepEqual(off(db), ['7']);
  reply = null;
  await ask();
  assert.deepEqual(off(db), ['7']);
  reply = { success: true, games: [] };
  await ask();
  assert.deepEqual(off(db), []);
});

test('the cached and the stale store leave out a game that became unavailable', async () => {
  let reply = { success: true, games: [{ appid: '7' }, { appid: '8' }] };
  const { db, call } = mk({ services: { remote: fakeRemote({ routes: { [LIST]: () => reply } }) } });
  const list = async () => (await call('GET', '/api/store_list.php')).json();
  assert.equal((await list()).games.length, 2);
  rememberUnavailable(db, ['7']);
  assert.deepEqual((await list()).games.map((g) => g.appid), ['8']);
  settingSet(db, 'store_cache_ts', '0');
  reply = null;
  const stale = await list();
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.games.map((g) => g.appid), ['8']);
});

async function connect(t, { ws, serverId }) {
  const srv = await startFakeServer({ serverId });
  srv.wsEnabled = ws;
  srv.unavailable = ['7'];
  if (ws) srv.depotDelay = 5000;
  const db = openDb(':memory:');
  settingSet(db, 'server_url', srv.url);
  const push = fakePush();
  const seen = [];
  const emit = push.emit;
  push.emit = (type, data) => {
    if (type === 'store') seen.push(off(db));
    emit(type, data);
  };
  const remote = createRemote({ db, push, intervals: { reconnect: 40, handshake: 500, store: HOUR, news: HOUR, identity: 0 } });
  const env = { srv, db, remote, seen };
  t.after(async () => {
    remote.stop();
    await env.srv.close();
  });
  return env;
}

test('a store push stores the list before the pages hear of it; one without a list clears it', async (t) => {
  const { srv, db, seen } = await connect(t, { ws: true });
  assert.ok(await waitFor(() => off(db).length === 1));
  assert.deepEqual(seen.at(-1), ['7']);
  srv.send('store', [], { unavailable: ['8', '9'] });
  assert.ok(await waitFor(() => off(db).length === 2));
  srv.send('store', []);
  assert.ok(await waitFor(() => off(db).length === 0));
});

test('the polled store stores the list; an unreachable server leaves it', async (t) => {
  const { srv, db, remote, seen } = await connect(t, { ws: false });
  await remote.refreshStore();
  assert.deepEqual(off(db), ['7']);
  assert.deepEqual(seen.at(-1), ['7']);
  await srv.close();
  await remote.refreshStore();
  assert.equal(remote.online(), false);
  assert.deepEqual(off(db), ['7']);
});

test('another server address empties the list; the same one again does not', async (t) => {
  const { srv, db, remote } = await connect(t, { ws: false });
  await remote.refreshStore();
  remote.setUrl(srv.url + '/');
  assert.deepEqual(off(db), ['7']);
  remote.setUrl('http://127.0.0.1:1');
  assert.deepEqual(off(db), []);
});

test('another server at the address does not touch the list', async (t) => {
  const env = await connect(t, { ws: true, serverId: 'a'.repeat(32) });
  assert.ok(await waitFor(() => off(env.db).length === 1));
  const { port } = env.srv;
  await env.srv.close();
  env.srv = await startFakeServer({ port, serverId: 'b'.repeat(32) });
  env.srv.unavailable = ['99'];
  assert.ok(await waitFor(() => env.remote.identity() !== null));
  await env.remote.refreshStore({ force: true });
  assert.deepEqual(env.remote.snapshot().storeCache, []);
  assert.deepEqual(off(env.db), ['7']);
});

test('refusalMessage gives the words of a 503 for a missing drive', async () => {
  const answer = (body) => new Response(JSON.stringify(body), { status: 503 });
  assert.equal(await refusalMessage(answer({ success: false, unavailable: true, error: 'Game storage is unavailable' })), 'Game storage is unavailable');
  assert.equal(await refusalMessage(answer({ success: false, error: 'x' })), '');
});
