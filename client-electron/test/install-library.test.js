'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

process.env.FUME_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'fume-lib-data-'));

const { openDb, settingGet, settingSet } = require('../core/db');
const { listLocations, addLocation, removeLocation, setDefaultLocation } = require('../core/locations');
const { createSourceHandlers } = require('../core/ipc');
const { mk, fakeRemote } = require('./helpers/harness');
const { exeMissing } = require('../game/launcher');

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-loc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('the old download_path is the first location and the default', (t) => {
  const db = openDb(':memory:');
  assert.deepEqual(listLocations(db), ['C:\\Games']);
  const a = tmp(t);
  settingSet(db, 'download_path', a + '\\');
  assert.deepEqual(listLocations(db), [a]);
  const b = path.join(a, 'b');
  assert.equal(addLocation(db, b + '\\'), b);
  addLocation(db, b.toUpperCase());
  assert.deepEqual(listLocations(db), [a, b]);
  setDefaultLocation(db, b);
  assert.equal(settingGet(db, 'download_path'), b);
  assert.deepEqual(listLocations(db), [a, b]);
});

test('system folders cannot be added; only configured folders can be removed or made default', (t) => {
  const db = openDb(':memory:');
  const a = tmp(t);
  fs.writeFileSync(path.join(a, 'keep.txt'), 'x');
  settingSet(db, 'download_path', a);
  for (const bad of [process.env.SystemRoot, 'C:\\', 'relative']) assert.throws(() => addLocation(db, bad), { status: 400 }, bad);
  assert.throws(() => removeLocation(db, 'D:\\Nope'), { status: 400 });
  assert.throws(() => setDefaultLocation(db, 'D:\\Nope'), { status: 400 });
  assert.throws(() => removeLocation(db, a), { status: 409 });
  const b = path.join(a, 'b');
  addLocation(db, b);
  setDefaultLocation(db, b);
  removeLocation(db, a);
  assert.deepEqual(listLocations(db), [b]);
  assert.ok(fs.existsSync(path.join(a, 'keep.txt')), 'removing a location deletes nothing');
});

test('adding a location goes through the dialog of the main process', async (t) => {
  const db = openDb(':memory:');
  const a = tmp(t);
  let answer = { canceled: true, filePaths: [] };
  const sources = createSourceHandlers({ services: {}, db, showFolderDialog: async () => answer });
  assert.deepEqual(await sources.addLocation('https://evil.invalid/'), { ok: false, error: 'Not allowed' });
  assert.deepEqual(await sources.addLocation('fume://app/?page=settings'), { ok: false, error: 'Cancelled' });
  answer = { canceled: false, filePaths: [a] };
  assert.deepEqual(await sources.addLocation('fume://app/?page=settings'), { ok: true, path: a });
  assert.deepEqual(listLocations(db), ['C:\\Games', a]);
  answer = { canceled: false, filePaths: [process.env.SystemRoot] };
  assert.equal((await sources.addLocation('fume://app/?page=settings')).ok, false);
});

test('the locations API lists, removes and sets the default; a page cannot name a new folder', async (t) => {
  const { db, call } = mk();
  const a = tmp(t);
  const b = path.join(a, 'b');
  settingSet(db, 'download_path', a);
  addLocation(db, b);
  let j = await (await call('GET', '/api/locations.php')).json();
  assert.deepEqual(j.locations.map((l) => [l.path, l.default]), [[a, true], [b, false]]);
  await call('POST', '/api/settings_save.php', { download_path: 'D:\\Chosen\\By\\Page', install_locations: '["D:\\\\x"]' });
  assert.deepEqual(listLocations(db), [a, b]);
  assert.equal((await call('POST', '/api/locations.php', { action: 'add', path: 'D:\\x' })).status, 400);
  assert.equal((await call('POST', '/api/locations.php', { action: 'default', path: 'D:\\x' })).status, 400);
  j = await (await call('POST', '/api/locations.php', { action: 'default', path: b })).json();
  assert.equal(j.success, true);
  await call('POST', '/api/locations.php', { action: 'remove', path: a });
  assert.deepEqual(listLocations(db), [b]);
});

test('uninstall never deletes a location itself, default or not', async (t) => {
  const { db, call } = mk();
  const a = tmp(t);
  const b = path.join(a, 'b');
  fs.mkdirSync(b);
  settingSet(db, 'download_path', path.join(a, 'c'));
  addLocation(db, b);
  db.prepare("UPDATE games SET install_path = ? WHERE appid = '1001'").run(b);
  const j = await (await call('POST', '/api/game_delete.php', { appid: '1001' })).json();
  assert.equal(j.refused, true);
  assert.ok(fs.existsSync(b));
});

// ---- refresh -----------------------------------------------------------------------------

const manifestUrl = (id) => '/api.php?action=manifest&appid=' + id;

function library(t, { manifest, list = [{ appid: '1001', name: 'x' }], build = null, version = '1.0.0', running = false } = {}) {
  const root = tmp(t);
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'old.exe'), 'o');
  fs.writeFileSync(path.join(root, 'bin', 'new.exe'), 'n');
  const routes = {
    '/api.php?action=depot_list': { success: true, games: list },
    [manifestUrl('1001')]: { success: true, appid: '1001', ...manifest },
    '/api.php?action=depot_info&appid=1001': { depot: { description: 'fresh', images: { cover: '/c.png' } } },
  };
  const remote = fakeRemote({ routes, buffers: { 'http://srv.invalid:7070/c.png': Buffer.from('png') } });
  const env = mk({ services: { remote, ...(running ? { launcher: { isRunning: () => true } } : {}) } });
  const old = { appid: '1001', build, launch_commands: [{ primary: true, exe_name: 'old.exe' }], save_paths: [] };
  env.db.prepare("UPDATE games SET install_path = ?, exe_path = ?, build_id = ?, version = ?, manifest_json = ? WHERE appid = '1001'")
    .run(root, path.join(root, 'old.exe'), build, version, JSON.stringify(old));
  env.db.prepare("DELETE FROM games WHERE appid != '1001'").run();
  const game = () => env.db.prepare("SELECT * FROM games WHERE appid = '1001'").get();
  const refresh = async () => {
    const res = await env.call('POST', '/api/refresh_library.php', {});
    return { status: res.status, ...(await res.json()) };
  };
  return { ...env, root, remote, game, refresh };
}

const FRESH = {
  name: 'New Name', version: '1.0.0',
  launch_commands: [{ primary: true, exe_path: 'bin', exe_name: 'new.exe', command_line: '-fixed' }],
  save_paths: ['{install}\\saves'],
  file_overrides: [{ path: 'cfg/settings.ini', content: 'a=1' }],
};

test('refresh re-reads name, launch commands, save paths, art and settings files without downloading', async (t) => {
  const e = library(t, { manifest: FRESH });
  assert.deepEqual(await e.refresh(), { status: 200, success: true, refreshed: 1, missing: 0, failed: 0 });
  const g = e.game();
  assert.equal(g.name, 'New Name');
  assert.equal(g.exe_path, path.join(e.root, 'bin', 'new.exe'));
  assert.equal(g.description, 'fresh');
  assert.ok(g.cover_path.endsWith('cover.png'));
  const m = JSON.parse(g.manifest_json);
  assert.deepEqual([m.launch_commands, m.save_paths], [FRESH.launch_commands, FRESH.save_paths]);
  assert.equal(fs.readFileSync(path.join(e.root, 'cfg', 'settings.ini'), 'utf8'), 'a=1');
  assert.ok(!e.remote.calls.some((c) => /action=(download|chunk|filelist)/.test(c.path)));
});

test('refresh applies the settings while a newer build is still to be installed', async (t) => {
  const e = library(t, { manifest: { ...FRESH, version: '2.0', build: 'b2' }, build: 'b1' });
  await e.refresh();
  const g = e.game();
  const m = JSON.parse(g.manifest_json);
  assert.deepEqual([g.version, g.update_available, g.build_id, m.build], ['1.0.0', 1, 'b1', 'b1']);
  assert.deepEqual([m.launch_commands, m.file_overrides], [FRESH.launch_commands, FRESH.file_overrides]);
});

test('refresh keeps the launch commands of the installed build while the new ones name files it does not have', async (t) => {
  const moved = [{ primary: true, exe_path: 'v2', exe_name: 'game.exe' }];
  const e = library(t, { manifest: { ...FRESH, version: '2.0', build: 'b2', launch_commands: moved }, build: 'b1' });
  await e.refresh();
  const m = JSON.parse(e.game().manifest_json);
  assert.deepEqual([m.launch_commands[0].exe_name, m.file_overrides], ['old.exe', FRESH.file_overrides]);
  assert.equal(await exeMissing(e.db, '1001'), false);
  assert.equal(e.game().exe_path, path.join(e.root, 'old.exe'));
});

test('Delete and Uninstall drop the question about existing saves and note where the game was', async (t) => {
  for (const action of ['game_delete', 'game_uninstall']) {
    const { db, call } = mk();
    const root = path.join(tmp(t), 'G_1001');
    db.prepare("UPDATE games SET install_path = ?, manifest_json = ? WHERE appid = '1001'").run(root, JSON.stringify({ save_paths: ['{install}/saves'] }));
    settingSet(db, 'saves_ask_1001', '1');
    assert.equal((await call('POST', `/api/${action}.php`, { appid: '1001' })).status, 200);
    assert.deepEqual([settingGet(db, 'saves_ask_1001'), settingGet(db, 'install_root_1001'), settingGet(db, 'save_paths_1001')],
      ['', root, JSON.stringify(['{install}/saves'])], action);
  }
});

test('refresh adopts a new version label of the installed build, but not of an archive', async (t) => {
  const same = library(t, { manifest: { ...FRESH, version: '1.1', build: 'b1' }, build: 'b1' });
  await same.refresh();
  assert.deepEqual([same.game().version, same.game().update_available], ['1.1', 0]);
  const archive = library(t, { manifest: { ...FRESH, version: '1.1' } });
  await archive.refresh();
  assert.deepEqual([archive.game().version, archive.game().update_available], ['1.0.0', 1]);
});

test('refresh leaves a game the server no longer has, and says so when the server is unreachable', async (t) => {
  const gone = library(t, { manifest: FRESH, list: [] });
  const before = gone.game();
  assert.deepEqual(await gone.refresh(), { status: 200, success: true, refreshed: 0, missing: 1, failed: 0 });
  assert.deepEqual(gone.game(), before);

  const offline = library(t, { manifest: FRESH });
  offline.remote.get = async () => null;
  assert.deepEqual(await offline.refresh(), { status: 502, success: false, error: 'Cannot reach the server; nothing was refreshed' });
});

test('refresh keeps an installed game on a missing drive, and its cached art', async (t) => {
  const e = library(t, { manifest: FRESH });
  await e.refresh();
  const before = e.game();
  e.remote.getBuffer = async () => null; // what a 503 on the picture comes to
  assert.equal((await e.refresh()).refreshed, 1);
  assert.equal(e.game().cover_path, before.cover_path);
  assert.equal(fs.readFileSync(before.cover_path, 'utf8'), 'png');

  const get = e.remote.get;
  e.remote.get = async (p, o) => (p === '/api.php?action=depot_list' ? { success: true, games: [], unavailable: ['1001'] } : get(p, o));
  assert.deepEqual(await e.refresh(), { status: 200, success: true, refreshed: 0, missing: 0, failed: 0 });
  assert.deepEqual(e.game(), before);
  assert.equal(fs.readFileSync(before.cover_path, 'utf8'), 'png');
});

test('refresh does not write into the folder of a running game', async (t) => {
  const e = library(t, { manifest: FRESH, running: true });
  await e.refresh();
  assert.equal(e.game().name, 'New Name');
  assert.equal(fs.existsSync(path.join(e.root, 'cfg', 'settings.ini')), false);
});

// ---- APIs and pages ----------------------------------------------------------------------

const asset = (f) => fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', f), 'utf8');
const settle = () => new Promise((r) => setImmediate(r));
const plain = (v) => JSON.parse(JSON.stringify(v));

function element(extra = {}) {
  return {
    innerHTML: '', textContent: '', value: '', hidden: false, disabled: false, dataset: {}, style: {}, listeners: {},
    addEventListener(t, fn) { this.listeners[t] = fn; },
    querySelector: () => null,
    querySelectorAll: () => [],
    ...extra,
  };
}

test('the library Refresh button asks the server, says what happened and reloads the list', async () => {
  const toasts = [];
  const calls = [];
  let reloaded = 0;
  let answer = { success: true, refreshed: 2, missing: 1, failed: 0 };
  const button = element();
  const window = {
    fumeLibrary: { onChange() {}, reload: () => reloaded++ },
    fumeToast: (m, type) => toasts.push([m, type]),
  };
  vm.runInNewContext(asset('library.js'), {
    window,
    document: { getElementById: (id) => (id === 'btn-refresh-library' ? button : null) },
    localStorage: { getItem: () => null },
    fetch: async (url, init) => { calls.push([url, init.method]); return { json: async () => answer }; },
  });
  await button.listeners.click();
  assert.deepEqual(calls, [['/api/refresh_library.php', 'POST']]);
  assert.deepEqual(toasts, [['Refreshed 2 game(s), 1 no longer on the server', 'success']]);
  answer = { success: false, error: 'Cannot reach the server; nothing was refreshed' };
  await button.listeners.click();
  assert.deepEqual(toasts[1], [answer.error, 'error']);
  assert.equal(reloaded, 2);
});

const LOCATIONS = [
  { path: 'C:\\Games', default: true, free: 1000, need: 5000, ok: false },
  { path: 'D:\\<Games>', default: false, free: 9000, need: 5000, ok: true },
];

async function gamePage({ local = null, locations = LOCATIONS } = {}) {
  const byId = { 'game-page': element({ dataset: { appid: '1001' } }) };
  const posts = [];
  const window = {};
  vm.runInNewContext(asset('app.js'), { window, document: { readyState: 'loading', addEventListener() {} } });
  window.fumeBackdrop = () => {};
  window.fumeToast = () => {};
  vm.runInNewContext(asset('game.js'), {
    window,
    document: { getElementById: (id) => (byId[id] ??= element()) },
    fetch: async (url, init) => {
      if (init) posts.push([url, JSON.parse(init.body)]);
      return {
        json: async () => {
          if (url.startsWith('/api/games.php')) return { success: true, games: local ? [local] : [] };
          if (url.startsWith('/api/store_detail.php')) return { success: true, game: { name: 'Windward', file_size: 5 } };
          if (url.startsWith('/api/locations.php')) return { success: true, locations };
          if (url.startsWith('/api/download.php')) return { success: true };
          return { success: false };
        },
      };
    },
    setInterval() {},
    setTimeout() {},
  });
  await settle();
  return { byId, posts };
}

test('a download asks where to install: size and free space, no choice without room', async () => {
  const { byId, posts } = await gamePage();
  await byId['btn-download'].listeners.click();
  const body = byId['install-popup-body'].innerHTML;
  assert.equal(byId['install-popup'].style.display, 'flex');
  assert.ok(body.includes('D:\\&lt;Games&gt;') && body.includes('4.9 KB') && body.includes('8.8 KB'));
  assert.match(body, /value="0" disabled/);
  assert.match(body, /value="1" checked/);
  assert.deepEqual(posts, []);
  await byId['install-popup-go'].onclick();
  assert.deepEqual(plain(posts), [['/api/download.php', { appid: '1001', location: 'D:\\<Games>' }]]);

  const full = await gamePage({ locations: [LOCATIONS[0]] });
  await full.byId['btn-download'].listeners.click();
  assert.equal(full.byId['install-popup-go'].disabled, true);
});

const LOCAL = { appid: '1001', name: 'Windward', cover_url: '/c' };

test('the install dialog preselects the folder the game was in before, if there is room', async () => {
  const used = [
    { path: 'C:\\Games', default: true, free: 9000, need: 5000, ok: true },
    { path: 'D:\\Old', default: false, free: 9000, need: 5000, ok: true, previous: true },
  ];
  const page = await gamePage({ locations: used });
  await page.byId['btn-download'].listeners.click();
  assert.match(page.byId['install-popup-body'].innerHTML, /value="1" checked/);
  const full = await gamePage({ locations: [used[0], { ...used[1], ok: false }] });
  await full.byId['btn-download'].listeners.click();
  assert.match(full.byId['install-popup-body'].innerHTML, /value="0" checked/);
});

test('an update starts at once, in the folder the game is in', async () => {
  const { byId, posts } = await gamePage({ local: { ...LOCAL, update_available: 1 } });
  await byId['btn-update'].listeners.click();
  assert.deepEqual(plain(posts), [['/api/download.php', { appid: '1001' }]]);
});

test('Verify files: in the menu for a build, disabled with the reason for an archive, offered when the exe is missing', async () => {
  const build = await gamePage({ local: { ...LOCAL, from_build: true } });
  assert.doesNotMatch(build.byId['game-actions'].innerHTML, /disabled/);
  assert.ok(!build.byId['game-actions'].innerHTML.includes('btn-verify-missing'));
  await build.byId['btn-verify'].listeners.click();
  assert.deepEqual(plain(build.posts), [['/api/download.php', { appid: '1001', verify: true }]]);

  const archive = await gamePage({ local: { ...LOCAL, exe_missing: true } });
  assert.match(archive.byId['game-actions'].innerHTML, /id="btn-verify" disabled title="Installed from an archive/);
  assert.ok(!archive.byId['game-actions'].innerHTML.includes('btn-verify-missing'));

  const broken = await gamePage({ local: { ...LOCAL, from_build: true, exe_missing: true } });
  assert.ok(broken.byId['game-actions'].innerHTML.includes('id="btn-verify-missing"'));
});

test('the download, games and progress APIs carry the location, the build flag and the kind', async () => {
  const seen = [];
  const downloader = {
    enqueue: async (appid, options) => { seen.push(['enqueue', appid, options]); return { id: 1 }; },
    verify: async (appid) => { seen.push(['verify', appid]); return { id: 2 }; },
    installOptions: async () => ({ installed: null, locations: [] }),
  };
  const { db, call } = mk({ services: { downloader } });
  await call('POST', '/api/download.php', { appid: '1001', location: 'C:\\Games' });
  await call('POST', '/api/download.php', { appid: '1001' });
  await call('POST', '/api/download.php', { appid: '1001', verify: true });
  assert.deepEqual(seen, [['enqueue', '1001', { location: 'C:\\Games' }], ['enqueue', '1001', {}], ['verify', '1001']]);
  assert.deepEqual(await (await call('GET', '/api/locations.php?appid=1001')).json(), { success: true, installed: null, locations: [] });
  db.prepare("UPDATE games SET build_id = 'b' WHERE appid = '1001'").run();
  const one = async (id) => (await (await call('GET', '/api/games.php?appid=' + id)).json()).games[0].from_build;
  assert.deepEqual([await one('1001'), await one('1002')], [true, false]);
  db.prepare("INSERT INTO downloads (appid, game_name, status, kind, repaired) VALUES ('1001','Alpha','queued','verify',0)").run();
  const progress = await (await call('GET', '/api/download_progress.php')).json();
  assert.equal(progress.downloads.at(-1).kind, 'verify');
  db.prepare("UPDATE downloads SET status = 'complete', repaired = 3, finished_at = 1 WHERE kind = 'verify'").run();
  assert.ok((await (await call('GET', '/?page=downloads')).text()).includes('Verified: 3 file(s) repaired'));
});

test('the settings page lists the install folders and has no path field', async () => {
  const text = await (await mk().call('GET', '/?page=settings')).text();
  assert.ok(text.includes('id="install-locations"'));
  assert.ok(text.includes('id="btn-add-location"'));
  assert.ok(!text.includes('name="download_path"'));
});
