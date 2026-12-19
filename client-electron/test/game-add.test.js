'use strict';

// "Add to library" in the Black Market: a library entry for a game on the server, nothing downloaded.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-add-'));
const DATA = process.env.FUME_DATA_DIR;

const { createLauncher } = require('../game/launcher');
const { mk, fakeRemote } = require('./helpers/harness');

const BASE = 'http://srv.invalid:7070';
const manifest = (appid, extra = {}) => ({ success: true, appid, name: 'New Game', version: '1.2', build: 'b1', launch_commands: [{ primary: true, exe_name: 'new.exe' }], ...extra });
const routes = (appid, extra) => ({
  [`/api.php?action=manifest&appid=${appid}`]: manifest(appid, extra),
  [`/api.php?action=depot_info&appid=${appid}`]: { depot: { description: 'D', genre: 'Action', dev: 'V', release_year: 2021, images: { cover: '/c.png', icon: '/i.ico' } } },
});
const buffers = { [BASE + '/c.png']: Buffer.from('cover-bytes'), [BASE + '/i.ico']: Buffer.from('icon-bytes') };
const row = (db, appid) => db.prepare('SELECT * FROM games WHERE appid = ?').get(appid);
const add = (t, appid) => t.call('POST', '/api/game_add.php', { appid });

function env() {
  const remote = fakeRemote({ url: BASE, routes: routes('2001'), buffers });
  const downloads = [];
  const services = { remote, downloader: { enqueue: async (a) => downloads.push(a), cancelApp: async () => {} } };
  return { ...mk({ services }), services, remote, downloads };
}

test('game_add needs POST, a signed-in user and a usable appid', async () => {
  assert.equal((await mk().call('GET', '/api/game_add.php')).status, 405);
  const out = await add(mk({ session: false }), '2001');
  assert.deepEqual([out.status, await out.json()], [401, { success: false, error: 'Not authenticated' }]);
  const t = mk();
  assert.equal((await t.call('POST', '/api/game_add.php', {})).status, 400);
  for (const appid of ['../x', 'a b', 'a'.repeat(65)]) assert.equal((await add(t, appid)).status, 400, String(appid));
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM games').get().n, 3);
});

test('game_add makes a library entry from the server\'s data and caches its art, without downloading', async () => {
  const t = env();
  const queued = () => t.db.prepare('SELECT COUNT(*) n FROM downloads').get().n;
  const before = queued();
  const res = await add(t, '2001');
  assert.deepEqual([res.status, await res.json()], [200, { success: true, added: true, cached: true }]);
  const g = row(t.db, '2001');
  const images = path.join(DATA, 'games', '2001', 'images');
  assert.deepEqual(
    { name: g.name, install_path: g.install_path, exe_path: g.exe_path, server_appid: g.server_appid, version: g.version, build_id: g.build_id, install_date: g.install_date, update_available: g.update_available, incomplete: g.incomplete, hidden: g.hidden },
    { name: 'New Game', install_path: '', exe_path: '', server_appid: '2001', version: '1.2', build_id: null, install_date: null, update_available: 0, incomplete: 0, hidden: 0 },
  );
  assert.deepEqual(JSON.parse(g.manifest_json), manifest('2001'));
  assert.deepEqual([g.cover_path, g.icon_path], [path.join(images, 'cover.png'), path.join(images, 'icon.ico')]);
  assert.equal(fs.readFileSync(g.cover_path, 'utf8'), 'cover-bytes');
  assert.deepEqual([g.description, g.genre, g.dev, g.release_year, g.metadata_cached], ['D', 'Action', 'V', 2021, 1]);
  assert.deepEqual(t.downloads, []);
  assert.equal(queued(), before);

  const listed = (await (await t.call('GET', '/api/games.php?appid=2001')).json()).games[0];
  assert.deepEqual([listed.install_path, listed.cover_url], ['', '/data_proxy.php?type=cover&appid=2001']);
});

test('an added game cannot be launched, and Remove from library removes it again', async () => {
  const spawned = [];
  const t = env();
  t.services.launcher = createLauncher({ db: t.db, dataDir: DATA, spawnFn: () => spawned.push(1) });
  await add(t, '2001');
  const launch = await t.call('POST', '/api/launch.php', { appid: '2001' });
  assert.deepEqual([launch.status, await launch.json()], [404, { success: false, error: 'Game executable not found' }]);
  assert.deepEqual(spawned, []);
  t.services.launcher.stop();

  assert.deepEqual(await (await t.call('POST', '/api/game_uninstall.php', { appid: '2001' })).json(), { success: true });
  assert.equal(row(t.db, '2001'), undefined);
});

test('adding a game twice leaves one entry and asks the server nothing the second time', async () => {
  const t = env();
  await add(t, '2001');
  const before = row(t.db, '2001');
  const calls = t.remote.calls.length;
  const again = await add(t, '2001');
  assert.deepEqual([again.status, await again.json()], [200, { success: true, added: false }]);
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM games WHERE appid = '2001'").get().n, 1);
  assert.deepEqual(row(t.db, '2001'), before);
  assert.equal(t.remote.calls.length, calls);
});

test('a game that is already in the library, installed, hidden or not, is left exactly as it is', async () => {
  const t = env();
  t.db.prepare("UPDATE games SET playtime_minutes = 7, favorite = 1, category = 'Race' WHERE appid = '1001'").run();
  const before = ['1001', '1002', '1003'].map((a) => row(t.db, a));
  for (const appid of ['1001', '1002', '1003']) {
    const res = await add(t, appid);
    assert.deepEqual([res.status, await res.json()], [200, { success: true, added: false }], appid);
  }
  assert.deepEqual(['1001', '1002', '1003'].map((a) => row(t.db, a)), before);
  assert.deepEqual(t.remote.calls, []);
});

test('an unknown game, a wrong answer or an unreachable server creates nothing and says why', async () => {
  const served = (answer) => mk({ services: { remote: fakeRemote({ url: BASE, routes: { '/api.php?action=manifest&appid=3001': answer }, buffers }) } });
  const cases = [
    [mk(), 502, /or the server cannot be reached/],
    [mk({ services: { remote: fakeRemote({ url: BASE }) } }), 502, /or the server cannot be reached/],
    [served({ success: false, error: 'Not found' }), 404, /not found/i],
    [served(manifest('9999')), 404, /not found/i],
    [served('junk'), 404, /not found/i],
  ];
  for (const [t, status, message] of cases) {
    const res = await add(t, '3001');
    const body = await res.json();
    assert.equal(res.status, status, JSON.stringify(body));
    assert.equal(body.success, false);
    assert.match(body.error, message);
    assert.equal(row(t.db, '3001'), undefined);
    assert.equal(t.db.prepare('SELECT COUNT(*) n FROM games').get().n, 3);
  }
  assert.ok(!fs.existsSync(path.join(DATA, 'games', '3001')));
});

test('art that cannot be fetched still adds the game and leaves it to be cached again later', async () => {
  const remote = fakeRemote({ url: BASE, routes: routes('2002', { name: '' }), buffers: {} });
  const t = mk({ services: { remote } });
  const res = await add(t, '2002');
  assert.deepEqual([res.status, await res.json()], [200, { success: true, added: true, cached: false }]);
  const g = row(t.db, '2002');
  assert.deepEqual([g.name, g.install_path, g.metadata_cached, g.cover_path], ['App 2002', '', 0, null]);
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM games WHERE metadata_cached = 0 AND appid = '2002'").get().n, 1);
});
