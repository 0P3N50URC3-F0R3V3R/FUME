'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-remote-'));
const DATA = process.env.FUME_DATA_DIR;

const { settingGet, settingSet } = require('../core/db');
const { mk, fakeRemote } = require('./helpers/harness');

const json = async (res) => res.json();
const LIST = '/api.php?action=depot_list';

test('all remote handlers require auth', async () => {
  const { call } = mk({ session: false });
  for (const p of ['server_status', 'sync_games', 'store_list', 'store_detail?appid=1', 'server_news', 'cache_metadata']) {
    const res = await call('GET', `/api/${p.split('?')[0]}.php${p.includes('?') ? '?' + p.split('?')[1] : ''}`);
    assert.equal(res.status, 401, p);
    assert.deepEqual(await res.json(), { success: false, error: 'Not authenticated' });
  }
});

// ---- server_status ---------------------------------------------------------------

test('server_status: online / unreachable (no remote service)', async () => {
  let t = mk({ services: { remote: fakeRemote({ routes: { '/api.php?action=ping': { version: '2.2.0' } } }) } });
  let body = await json(await t.call('GET', '/api/server_status.php'));
  assert.equal(body.success, true);
  assert.equal(body.online, true);
  assert.equal(body.version, '2.2.0');
  assert.equal(typeof body.latency_ms, 'number');

  t = mk({ services: { remote: fakeRemote({ routes: { '/api.php?action=ping': {} } }) } });
  assert.equal((await json(await t.call('GET', '/api/server_status.php'))).version, 'unknown');

  t = mk();
  body = await json(await t.call('GET', '/api/server_status.php'));
  assert.equal(body.success, true);
  assert.equal(body.online, false);
  assert.equal(typeof body.error, 'string');
  assert.equal(typeof body.latency_ms, 'number');
});

// ---- server_news -----------------------------------------------------------------

test('server_news: ok, malformed, unreachable', async () => {
  const route = '/api.php?action=news&limit=20';
  let t = mk({ services: { remote: fakeRemote({ routes: { [route]: { news: [{ t: 1 }] } } }) } });
  assert.deepEqual(await json(await t.call('GET', '/api/server_news.php')), { success: true, news: [{ t: 1 }] });
  t = mk({ services: { remote: fakeRemote({ routes: { [route]: {} } }) } });
  assert.deepEqual(await json(await t.call('GET', '/api/server_news.php')), { success: true, news: [] });
  t = mk({ services: { remote: fakeRemote({ routes: { [route]: 'garbage' } }) } });
  assert.deepEqual(await json(await t.call('GET', '/api/server_news.php')), { success: false, news: [] });
  t = mk();
  assert.deepEqual(await json(await t.call('GET', '/api/server_news.php')), { success: false, online: false, news: [] });
});

// ---- sync_games ------------------------------------------------------------------

test('sync_games: diff against installed, count, errors', async () => {
  const remote = fakeRemote({
    routes: { [LIST]: { games: [{ appid: '1001', name: 'A' }, { appid: 5000, name: 'New' }, { name: 'noappid' }] } },
  });
  let t = mk({ services: { remote } });
  assert.deepEqual(await json(await t.call('GET', '/api/sync_games.php')), {
    success: true,
    new_available: [{ appid: 5000, name: 'New' }],
    installed: [{ appid: '1001' }, { appid: '1002' }, { appid: '1003' }],
    total_remote: 3,
    updates: [],
  });
  assert.equal(remote.calls[0].timeout, 10000);

  t = mk({ services: { remote: fakeRemote({ routes: { [LIST]: [{ appid: '9' }] } }) } });
  assert.equal((await json(await t.call('GET', '/api/sync_games.php'))).total_remote, 1);

  t = mk({ services: { remote: fakeRemote({ routes: { [LIST]: 'junk' } }) } });
  let res = await t.call('GET', '/api/sync_games.php');
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { success: false, error: 'Bad server response' });

  t = mk();
  res = await t.call('GET', '/api/sync_games.php');
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { success: false, error: 'Server unreachable (0)' });
});

test('sync_games: refreshes cached manifests and flags update_available on version change', async () => {
  const man = (appid, version) => ({ success: true, appid, version, launch_commands: [{ primary: true, exe_name: 'a.exe' }] });
  const M = (a) => '/api.php?action=manifest&appid=' + a;
  const remote = fakeRemote({
    routes: {
      [LIST]: { games: [{ appid: '1001' }] },
      [M('1001')]: man('1001', '1.1.0'), // installed 1.0.0 -> update
      [M('1002')]: man('1002', '2.1'), // installed 2.1 -> none
      [M('1003')]: { success: false }, // unusable -> untouched
    },
  });
  const t = mk({ services: { remote } });
  t.db.prepare("UPDATE games SET update_available = 1 WHERE appid = '1002'").run();
  t.db.prepare("UPDATE games SET manifest_json = '{\"old\":1}', update_available = 1 WHERE appid = '1003'").run();
  const body = await json(await t.call('GET', '/api/sync_games.php'));
  assert.deepEqual(body.updates, ['1001']);
  assert.equal(body.success, true);
  assert.equal(body.total_remote, 1);
  const row = (a) => t.db.prepare('SELECT manifest_json, update_available FROM games WHERE appid = ?').get(a);
  assert.equal(row('1001').update_available, 1);
  assert.deepEqual(JSON.parse(row('1001').manifest_json), man('1001', '1.1.0'));
  assert.equal(row('1002').update_available, 0);
  assert.equal(JSON.parse(row('1002').manifest_json).version, '2.1');
  assert.equal(row('1003').update_available, 1);
  assert.equal(row('1003').manifest_json, '{"old":1}');

  const again = await json(await t.call('GET', '/api/sync_games.php'));
  assert.deepEqual(again.updates, ['1001']);

  t.db.prepare("UPDATE games SET version = '1.1.0' WHERE appid = '1001'").run();
  const after = await json(await t.call('GET', '/api/sync_games.php'));
  assert.deepEqual(after.updates, []);
  assert.equal(row('1001').update_available, 0);
});

// ---- store_list ------------------------------------------------------------------

test('store_list: fetch, installed flag, cache hit, stale fallback, unreachable', async () => {
  const remote = fakeRemote({ routes: { [LIST]: { games: [{ appid: '1001', name: 'A' }, { appid: '1003', name: 'H' }, { appid: '77' }] } } });
  const t = mk({ services: { remote } });
  let body = await json(await t.call('GET', '/api/store_list.php'));
  assert.deepEqual(body, {
    success: true,
    online: true,
    games: [
      { appid: '1001', name: 'A', installed: true },
      { appid: '1003', name: 'H', installed: false },
      { appid: '77', installed: false },
    ],
  });
  assert.equal(remote.calls.length, 1);
  assert.equal(remote.calls[0].timeout, 3000);
  assert.ok(settingGet(t.db, 'store_cache_data', '') !== '');

  body = await json(await t.call('GET', '/api/store_list.php'));
  assert.equal(body.online, true);
  assert.equal(remote.calls.length, 1, 'served from 60s cache');

  settingSet(t.db, 'store_cache_ts', String(Math.floor(Date.now() / 1000) - 120));
  const dead = mk({ services: {} });
  settingSet(dead.db, 'server_url', 'http://srv.invalid:7070');
  settingSet(dead.db, 'store_cache_url', 'http://srv.invalid:7070');
  settingSet(dead.db, 'store_cache_data', JSON.stringify([{ appid: '1002' }]));
  settingSet(dead.db, 'store_cache_ts', '1');
  body = await json(await dead.call('GET', '/api/store_list.php'));
  assert.deepEqual(body, { success: true, online: false, stale: true, games: [{ appid: '1002', installed: true }] });

  const none = mk();
  assert.deepEqual(await json(await none.call('GET', '/api/store_list.php')), { success: false, online: false, error: 'Server unreachable' });

  const bad = mk({ services: { remote: fakeRemote({ routes: { [LIST]: 'junk' } }) } });
  assert.deepEqual(await json(await bad.call('GET', '/api/store_list.php')), { success: false, online: false, error: 'Bad response' });
});

test('store_list: the cache is only served for the server URL it came from', async () => {
  const state = { url: 'http://a.invalid:7070', games: [{ appid: 'a1' }] };
  const calls = [];
  const remote = {
    url: () => state.url,
    get: async () => {
      calls.push(state.url);
      return state.games ? { games: state.games.map((g) => ({ ...g })) } : null;
    },
  };
  const t = mk({ services: { remote } });
  const list = async () => json(await t.call('GET', '/api/store_list.php'));
  const unreachable = { success: false, online: false, error: 'Server unreachable' };
  assert.equal((await list()).games[0].appid, 'a1');

  // Switched while the old cache is still fresh: refetch, never the old store.
  state.url = 'http://b.invalid:7070';
  state.games = null;
  assert.deepEqual(await list(), unreachable);
  state.url = '';
  assert.deepEqual(await list(), unreachable);
  settingSet(t.db, 'store_cache_ts', '1');
  assert.deepEqual(await list(), unreachable);

  state.url = 'http://a.invalid:7070';
  assert.deepEqual(await list(), { success: true, online: false, stale: true, games: [{ appid: 'a1', installed: false }] });

  state.url = 'http://b.invalid:7070';
  state.games = [{ appid: 'b1' }];
  assert.equal((await list()).games[0].appid, 'b1');
  const before = calls.length;
  assert.equal((await list()).games[0].appid, 'b1');
  assert.equal(calls.length, before, 'same URL: served from cache');

  // A cache written before the URL was recorded belongs to an unknown server.
  t.db.prepare("DELETE FROM app_settings WHERE key = 'store_cache_url'").run();
  state.games = null;
  assert.deepEqual(await list(), unreachable);

  // The URL changes while the request is in flight: the reply stays tied to the server it came from.
  state.games = [{ appid: 'b2' }];
  const get = remote.get;
  remote.get = async () => {
    const r = await get();
    state.url = 'http://c.invalid:7070';
    return r;
  };
  await list();
  remote.get = get;
  state.games = null;
  assert.deepEqual(await list(), unreachable);
});

// ---- store_detail ----------------------------------------------------------------

test('store_detail: builds the game object like PHP; null when server says no / unreachable', async () => {
  let t = mk();
  let res = await t.call('GET', '/api/store_detail.php');
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { success: false, error: 'Missing appid' });

  const info = '/api.php?action=depot_info&appid=42';
  const sett = '/api.php?action=depot_settings&appid=42';
  const remote = fakeRemote({
    url: 'http://srv.invalid:7070/',
    routes: {
      [info]: { success: true, depot: { appid: '42', name: 'Answer', file_size: '1536', images: { cover: '/img/c.jpg', icon: null }, release_year: 2001 } },
      [sett]: { success: true, multiplayer: true, engine: 'X', launch_commands: [{ a: 1 }] },
    },
  });
  t = mk({ services: { remote } });
  assert.deepEqual(await json(await t.call('GET', '/api/store_detail.php?appid=42')), {
    success: true,
    game: {
      appid: '42', name: 'Answer', version: '', description: '', file_size: 1536, size_formatted: '1.5 KB',
      rar_filename: '', dev: '', genre: '', release_year: 2001, multiplayer: true, multiplayer_type: '',
      creators: '', collection: '', engine: 'X', launch_commands: [{ a: 1 }], gbe_settings_path: '',
      cover_url: 'http://srv.invalid:7070/img/c.jpg',
    },
  });

  t = mk({ services: { remote: fakeRemote({ routes: { [info]: { success: false } } }) } });
  assert.deepEqual(await json(await t.call('GET', '/api/store_detail.php?appid=42')), { success: true, game: null });
  t = mk();
  assert.deepEqual(await json(await t.call('GET', '/api/store_detail.php?appid=42')), { success: true, game: null });
});

// ---- game_settings (server part) --------------------------------------------------

test('game_settings GET: server block only with server_url + success flag', async () => {
  const sett = '/api.php?action=depot_settings&appid=1001';
  let t = mk({ services: { remote: fakeRemote({ routes: { [sett]: { success: true, engine: 'E' } } }) } });
  let body = await json(await t.call('GET', '/api/game_settings.php?appid=1001'));
  assert.deepEqual(body.server, { success: true, engine: 'E' });
  assert.equal(body.local.launch_preset, 'default');

  t = mk({ services: { remote: fakeRemote({ routes: { [sett]: { success: false } } }) } });
  assert.equal((await json(await t.call('GET', '/api/game_settings.php?appid=1001'))).server, null);

  t = mk({ services: { remote: fakeRemote({ url: '', routes: { [sett]: { success: true } } }) } });
  assert.equal((await json(await t.call('GET', '/api/game_settings.php?appid=1001'))).server, null);
});

// ---- cache_metadata --------------------------------------------------------------

test('cache_metadata: caches uncached games, writes images, updates row; errors collected', async () => {
  const info = (a) => `/api.php?action=depot_info&appid=${a}`;
  const sett = (a) => `/api.php?action=depot_settings&appid=${a}`;
  const base = 'http://srv.invalid:7070';
  const remote = fakeRemote({
    url: base,
    routes: {
      [info('1002')]: { depot: { description: 'D', genre: 'G', dev: 'V', release_year: 2019, images: { cover: '/c/x.PNG', background_url: base + '/b/y.webp' } } },
      [sett('1002')]: { success: true, gbe_settings_path: 'steam_settings' },
      [info('1003')]: null,
    },
    buffers: { [base + '/c/x.PNG']: Buffer.from('cover-bytes'), [base + '/b/y.webp']: Buffer.from('bg-bytes') },
  });
  const t = mk({ services: { remote } });
  const body = await json(await t.call('GET', '/api/cache_metadata.php'));
  assert.deepEqual(body, { success: true, cached: 1, errors: ['1003: depot_info HTTP 0'], total: 2 });

  const row = t.db.prepare("SELECT * FROM games WHERE appid = '1002'").get();
  const imgDir = path.join(DATA, 'games', '1002', 'images');
  assert.equal(row.cover_path, path.join(imgDir, 'cover.png'));
  assert.equal(row.background_path, path.join(imgDir, 'background.webp'));
  assert.equal(row.icon_path, null);
  assert.equal(fs.readFileSync(row.cover_path, 'utf8'), 'cover-bytes');
  assert.equal(row.description, 'D');
  assert.equal(row.genre, 'G');
  assert.equal(row.dev, 'V');
  assert.equal(row.release_year, 2019);
  assert.equal(row.gbe_settings_path, 'steam_settings');
  assert.equal(row.metadata_cached, 1);

  const again = await json(await t.call('GET', '/api/cache_metadata.php?appid=1002'));
  assert.equal(again.total, 1);
  assert.equal(again.cached, 1);
});

test('cache_metadata: unreachable server and bad depot_info are reported, rows untouched', async () => {
  let t = mk();
  assert.deepEqual(await json(await t.call('GET', '/api/cache_metadata.php?appid=1001')), {
    success: true, cached: 0, errors: ['1001: depot_info HTTP 0'], total: 1,
  });
  assert.equal(t.db.prepare("SELECT description FROM games WHERE appid='1001'").get().description, 'Synthetic arena shooter');

  t = mk({ services: { remote: fakeRemote({ routes: { '/api.php?action=depot_info&appid=1001': [] } }) } });
  assert.deepEqual((await json(await t.call('GET', '/api/cache_metadata.php?appid=1001'))).errors, ['1001: bad depot_info']);
});

// ---- cache_metadata: image failures keep the game retryable ----------------------

function cacheSetup(buffers, { withGetBuffer = true } = {}) {
  const base = 'http://srv.invalid:7070';
  const remote = fakeRemote({
    url: base,
    routes: {
      '/api.php?action=depot_info&appid=1002': { depot: { description: 'D2', images: { cover: '/c.png', icon: '/i.png' } } },
    },
    buffers: Object.fromEntries(Object.entries(buffers).map(([k, v]) => [base + k, v])),
  });
  if (!withGetBuffer) delete remote.getBuffer;
  return mk({ services: { remote } });
}

test('cache_metadata: all images fetched -> metadata_cached = 1', async () => {
  const t = cacheSetup({ '/c.png': Buffer.from('c'), '/i.png': Buffer.from('i') });
  const body = await json(await t.call('GET', '/api/cache_metadata.php?appid=1002'));
  assert.deepEqual(body, { success: true, cached: 1, errors: [], total: 1 });
  assert.equal(t.db.prepare("SELECT metadata_cached m FROM games WHERE appid='1002'").get().m, 1);
});

test('cache_metadata: one image fails -> text + good image stored, metadata_cached stays 0, failure reported', async () => {
  const t = cacheSetup({ '/c.png': Buffer.from('c') });
  const body = await json(await t.call('GET', '/api/cache_metadata.php?appid=1002'));
  assert.deepEqual(body, { success: true, cached: 0, errors: ['1002: image download failed: icon'], total: 1 });
  const row = t.db.prepare("SELECT * FROM games WHERE appid='1002'").get();
  assert.equal(row.metadata_cached, 0);
  assert.equal(row.description, 'D2');
  assert.ok(row.cover_path && fs.existsSync(row.cover_path));
  assert.equal(row.icon_path, null);
  const again = await json(await t.call('GET', '/api/cache_metadata.php'));
  assert.equal(again.total, 2, 'game 1002 is retried on the next run');
});

test('cache_metadata: getBuffer absent -> metadata_cached stays 0', async () => {
  const t = cacheSetup({}, { withGetBuffer: false });
  const body = await json(await t.call('GET', '/api/cache_metadata.php?appid=1002'));
  assert.equal(body.cached, 0);
  assert.deepEqual(body.errors, ['1002: image download failed: cover,icon']);
  const row = t.db.prepare("SELECT metadata_cached m, description d FROM games WHERE appid='1002'").get();
  assert.equal(row.m, 0);
  assert.equal(row.d, 'D2');
});

test('sync_games with an appid refreshes only that game', async () => {
  const M = (a) => '/api.php?action=manifest&appid=' + a;
  const remote = fakeRemote({ routes: { [M('1001')]: { success: true, appid: '1001', version: '9' } } });
  const t = mk({ services: { remote } });
  const body = await json(await t.call('GET', '/api/sync_games.php?appid=1001'));
  assert.deepEqual(body, { success: true, updates: ['1001'] });
  assert.deepEqual(remote.calls.map((c) => c.path), [M('1001')]);
});

test('cache_metadata keeps screenshots like the other art and drops what the server no longer has', async () => {
  const base = 'http://srv.invalid:7070';
  const info = '/api.php?action=depot_info&appid=1002';
  const routes = { [info]: { depot: { images: { screenshot1: '/s1.jpg', screenshot3: '/s3.png' } } } };
  const buffers = { [base + '/s1.jpg']: Buffer.from('one'), [base + '/s3.png']: Buffer.from('three'), [base + '/s1.png']: Buffer.from('new') };
  const t = mk({ services: { remote: fakeRemote({ url: base, routes, buffers }) } });
  const dir = path.join(DATA, 'games', '1002', 'images');
  const shots = () => fs.readdirSync(dir).filter((f) => f.startsWith('screenshot')).sort();
  const listed = async () => (await json(await t.call('GET', '/api/games.php?appid=1002'))).games[0].screenshots;
  const url = (n) => `/data_proxy.php?type=screenshot${n}&appid=1002`;

  assert.equal((await json(await t.call('GET', '/api/cache_metadata.php?appid=1002'))).cached, 1);
  assert.deepEqual(shots(), ['screenshot1.jpg', 'screenshot3.png']);
  assert.deepEqual(await listed(), [url(1), url(3)]);

  routes[info] = { depot: { images: { screenshot1: '/s1.png' } } };
  await t.call('GET', '/api/cache_metadata.php?appid=1002');
  assert.deepEqual(shots(), ['screenshot1.png']);
  assert.deepEqual(await listed(), [url(1)]);

  routes[info] = { depot: { description: 'no image list' } };
  await t.call('GET', '/api/cache_metadata.php?appid=1002');
  assert.deepEqual(shots(), ['screenshot1.png']);
});

test('store_detail passes screenshot addresses on', async () => {
  const remote = fakeRemote({
    url: 'http://srv.invalid:7070',
    routes: { '/api.php?action=depot_info&appid=42': { success: true, depot: { images: { screenshot2: '/s2.jpg' } } } },
  });
  const t = mk({ services: { remote } });
  const { game } = await json(await t.call('GET', '/api/store_detail.php?appid=42'));
  assert.equal(game.screenshot2_url, 'http://srv.invalid:7070/s2.jpg');
});

test('sync_games: an installed game follows the server between game and tool; an older server says nothing', async () => {
  const routes = { [LIST]: { games: [{ appid: '1001', kind: 'tool' }] } };
  const t = mk({ services: { remote: fakeRemote({ routes }) } });
  const kind = () => t.db.prepare("SELECT kind FROM games WHERE appid = '1001'").get().kind;
  await t.call('GET', '/api/sync_games.php');
  assert.equal(kind(), 'tool');
  routes[LIST] = { games: [{ appid: '1001' }] };
  await t.call('GET', '/api/sync_games.php');
  assert.equal(kind(), 'tool');
  routes[LIST] = { games: [{ appid: '1001', kind: 'game' }] };
  await t.call('GET', '/api/sync_games.php');
  assert.equal(kind(), 'game');
});
