'use strict';

// An install, update or verify never overwrites a save that exists.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-si-data-'));

const { openDb, settingSet, settingGet } = require('../core/db');
const { createRemote } = require('../net/remote');
const { createDownloader } = require('../game/downloader');
const { listBackups, backupSaves, restoreSaves, forgetInstall } = require('../game/saves');
const { applyManifest } = require('../game/manifests');
const { refreshLibrary } = require('../game/refresh');
const { addLocation } = require('../core/locations');
const archive = require('../game/archive');
const { removeTree } = require('../core/saferemove');
const { startDlServer } = require('./helpers/dl-server');
const { fakePush } = require('./helpers/fake-server');

const TOOLS = path.join(__dirname, '..', 'tools');
const SEVEN = path.join(TOOLS, '7za.exe');
const RAR = path.join(TOOLS, 'Rar.exe');
const UNRAR = path.join(TOOLS, 'UnRAR.exe');

class StubWs {
  on() {}
  terminate() {}
}

const SHIPPED = {
  'a.exe': 'new exe',
  'saves/slot.sav': 'shipped slot',
  'saves/ü [1].sav': 'shipped other',
  'saves/extra.sav': 'shipped extra',
  'slot.sav': 'not in a save folder',
};

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const read = (file) => fs.readFileSync(file, 'utf8');

function pack(kind) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-si-arc-'));
  const src = path.join(dir, 'src');
  for (const [rel, content] of Object.entries(SHIPPED)) write(path.join(src, rel), content);
  const file = path.join(dir, 'game.' + kind);
  if (kind === 'rar') execFileSync(RAR, ['a', '-r', '-idq', file, '.'], { cwd: src, stdio: 'ignore' });
  else execFileSync(SEVEN, ['a', `-t${kind}`, file, '.'], { cwd: src, stdio: 'ignore' });
  const buf = fs.readFileSync(file);
  removeTree(dir);
  return buf;
}

async function mkEnv(t, depot, { extractFn, installStepsFn, isRunning } = {}) {
  const srv = await startDlServer({ g1: depot });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-si-'));
  const home = path.join(root, 'home');
  const env = { USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local') };
  const folders = { documents: path.join(root, 'Docs'), savedGames: path.join(root, 'SG') };
  fs.mkdirSync(env.APPDATA, { recursive: true });
  fs.mkdirSync(env.LOCALAPPDATA, { recursive: true });
  const db = openDb(':memory:');
  const dlRoot = path.join(root, 'games');
  settingSet(db, 'server_url', srv.url);
  settingSet(db, 'download_path', dlRoot);
  const push = fakePush();
  const remote = createRemote({ db, push, WebSocketImpl: StubWs, intervals: { reconnect: 3.6e6, handshake: 500, store: 3.6e6, news: 3.6e6 } });
  const dataDir = path.join(root, 'data');
  const tmpDir = path.join(root, 'tmp');
  const options = {
    db, remote, push, tmpDir, dataDir, unrarPath: UNRAR, saves: { env, folders }, sleep: async () => {},
    statfs: async () => ({ bavail: 1e12, bsize: 1 }), installStepsFn: installStepsFn || (async () => {}), isRunning,
  };
  if (extractFn) options.extractFn = extractFn;
  const made = [];
  const make = (extra) => {
    const d = createDownloader({ ...options, ...extra });
    made.push(d);
    return d;
  };
  const dl = make();
  t.after(async () => {
    await Promise.all(made.map((d) => d.stop()));
    remote.stop();
    await srv.close();
    removeTree(root);
  });
  const install = path.join(dlRoot, 'G_g1');
  const run = async (d = dl) => {
    const { id } = await d.enqueue('g1');
    await d.onIdle();
    return db.prepare('SELECT * FROM downloads WHERE id = ?').get(id);
  };
  return { db, dl, make, run, install, env, folders, dataDir, tmpDir, srv, remote };
}

const depotOf = (kind, manifest) => ({ name: 'G', file: pack(kind), manifest: { save_paths: ['{install}/saves'], ...manifest } });

function seedSaves(e) {
  write(path.join(e.install, 'saves', 'Slot.sav'), 'my slot');
  write(path.join(e.install, 'saves', 'ü [1].sav'), 'my other');
}

function assertKept(e) {
  assert.equal(read(path.join(e.install, 'saves', 'slot.sav')), 'my slot');
  assert.equal(read(path.join(e.install, 'saves', 'ü [1].sav')), 'my other');
  assert.equal(read(path.join(e.install, 'saves', 'extra.sav')), 'shipped extra');
  assert.equal(read(path.join(e.install, 'a.exe')), 'new exe');
  assert.equal(read(path.join(e.install, 'slot.sav')), 'not in a save folder');
}

for (const kind of ['zip', '7z', 'rar']) {
  test(`${kind}: installing over existing saves keeps them and asks the player`, async (t) => {
    const e = await mkEnv(t, depotOf(kind));
    seedSaves(e);
    const row = await e.run();
    assert.equal(row.status, 'complete', row.error_msg);
    assertKept(e);
    assert.equal(settingGet(e.db, 'saves_ask_g1', ''), '1');
    assert.ok(e.db.prepare("SELECT 1 FROM notifications WHERE type = 'saves_found'").get());
    assert.equal(listBackups('g1', { dataDir: e.dataDir }).length, 1, 'a backup was made before extracting');
  });
}

test('a game added to the library before is asked about its saves like any new install', async (t) => {
  const e = await mkEnv(t, depotOf('zip'));
  e.db.prepare("INSERT INTO games (appid, name, install_path, exe_path, server_appid) VALUES ('g1', 'G', '', '', 'g1')").run();
  seedSaves(e);
  const row = await e.run();
  assert.equal(row.status, 'complete', row.error_msg);
  assertKept(e);
  assert.equal(settingGet(e.db, 'saves_ask_g1', ''), '1');
  assert.ok(e.db.prepare("SELECT 1 FROM notifications WHERE type = 'saves_found'").get());
});

test('the question offers the newest backup that differs from the saves that were kept', async (t) => {
  const e = await mkEnv(t, depotOf('zip'));
  const options = { dataDir: e.dataDir, env: e.env, folders: e.folders };
  e.db.prepare("INSERT INTO games (appid, name, install_path, manifest_json) VALUES ('g1', 'G', ?, ?)")
    .run(e.install, JSON.stringify({ save_paths: ['{install}/saves'] }));
  write(path.join(e.install, 'saves', 'slot.sav'), 'older progress');
  const older = await backupSaves(e.db, 'g1', { ...options, now: () => new Date(2026, 0, 1).getTime() });
  e.db.prepare('DELETE FROM games').run();
  seedSaves(e);
  assert.equal((await e.run()).status, 'complete');
  assert.equal(settingGet(e.db, 'saves_ask_g1', ''), older);
  assertKept(e);
  await restoreSaves(e.db, 'g1', older, options);
  assert.equal(read(path.join(e.install, 'saves', 'slot.sav')), 'older progress');
  assert.equal(listBackups('g1', options).filter((b) => b.name.endsWith('-prerestore.zip')).length, 1);
  assert.equal(settingGet(e.db, 'saves_ask_g1', ''), '');
});

test('an archive update keeps the saves and does not ask', async (t) => {
  const e = await mkEnv(t, depotOf('zip'));
  assert.equal((await e.run()).status, 'complete');
  assert.equal(settingGet(e.db, 'saves_ask_g1', ''), '');
  write(path.join(e.install, 'saves', 'slot.sav'), 'progress');
  write(path.join(e.install, 'a.exe'), 'old exe');
  const row = await e.run();
  assert.equal(row.status, 'complete', row.error_msg);
  assert.equal(read(path.join(e.install, 'saves', 'slot.sav')), 'progress');
  assert.equal(read(path.join(e.install, 'a.exe')), 'new exe');
  assert.equal(settingGet(e.db, 'saves_ask_g1', ''), '');
});

test('install steps and saved settings files do not overwrite existing saves, wherever they are', async (t) => {
  let e;
  e = await mkEnv(t, depotOf('zip', {
    save_paths: ['{install}/saves', '%DOCUMENTS%/Studio'],
    file_overrides: [{ path: 'saves/slot.ini', content: 'admin' }, { path: 'saves/new.ini', content: 'admin' }],
  }), {
    installStepsFn: async () => {
      write(path.join(e.folders.documents, 'Studio', 'p.sav'), 'overwritten by a setup');
      fs.rmSync(path.join(e.install, 'saves', 'slot.sav'));
    },
  });
  seedSaves(e);
  write(path.join(e.install, 'saves', 'slot.ini'), 'player');
  write(path.join(e.folders.documents, 'Studio', 'p.sav'), 'player documents');
  const row = await e.run();
  assert.equal(row.status, 'complete', row.error_msg);
  assert.equal(read(path.join(e.folders.documents, 'Studio', 'p.sav')), 'player documents');
  assert.equal(read(path.join(e.install, 'saves', 'slot.sav')), 'my slot');
  assert.equal(read(path.join(e.install, 'saves', 'slot.ini')), 'player');
  assert.equal(read(path.join(e.install, 'saves', 'new.ini')), 'admin');
});

test('a failing install step still leaves the saves as they were', async (t) => {
  let e;
  e = await mkEnv(t, depotOf('zip'), {
    installStepsFn: async () => {
      write(path.join(e.install, 'saves', 'slot.sav'), 'broken');
      throw new Error('setup failed');
    },
  });
  seedSaves(e);
  assert.equal((await e.run()).status, 'error');
  assert.equal(read(path.join(e.install, 'saves', 'slot.sav')), 'my slot');
});

test('a half-written file of a failed extraction is not taken for a save by the retry', async (t) => {
  let fail = true;
  let e;
  e = await mkEnv(t, depotOf('zip'), {
    extractFn: async (unrar, file, dest, onPct, opts) => {
      if (!fail) return archive.extract(UNRAR, file, dest, onPct, opts);
      write(path.join(dest, 'saves', 'extra.sav'), 'ship');
      throw new Error('disk full');
    },
  });
  seedSaves(e);
  assert.equal((await e.run()).status, 'error');
  fail = false;
  write(path.join(e.install, 'saves', 'added-since.sav'), 'mine too');
  const row = await e.run();
  assert.equal(row.status, 'complete', row.error_msg);
  assertKept(e);
  assert.equal(read(path.join(e.install, 'saves', 'added-since.sav')), 'mine too');
});

test('an install cut off between settings files and the end is repaired at the next start', async (t) => {
  const e = await mkEnv(t, depotOf('zip'));
  const save = path.join(e.install, 'saves', 'slot.sav');
  const held = path.join(e.dataDir, 'saves', 'g1', 'held');
  write(path.join(held, '0'), 'my slot');
  write(path.join(held, 'index.json'), JSON.stringify({ installPath: e.install, savePaths: ['{install}/saves'], files: [save] }));
  write(save, 'what a setup left behind');
  await e.dl.resumePending();
  assert.equal(read(save), 'my slot');
  assert.equal(fs.existsSync(held), false);
  assert.equal(listBackups('g1', { dataDir: e.dataDir }).length, 1, 'what was replaced is backed up');
});

test('a running game is not installed over', async (t) => {
  const e = await mkEnv(t, depotOf('zip'), { isRunning: () => true });
  seedSaves(e);
  const row = await e.run();
  assert.equal(row.status, 'error');
  assert.match(row.error_msg, /Close the game/);
  assert.equal(read(path.join(e.install, 'saves', 'slot.sav')), 'my slot');
});

test('build: saved settings files and install steps do not overwrite existing saves', async (t) => {
  let e;
  e = await mkEnv(t, {
    name: 'G', tree: SHIPPED,
    manifest: { save_paths: ['{install}/saves'], file_overrides: [{ path: 'saves/slot.ini', content: 'admin' }] },
  }, { installStepsFn: async () => write(path.join(e.install, 'saves', 'Slot.sav'), 'setup') });
  seedSaves(e);
  write(path.join(e.install, 'saves', 'slot.ini'), 'player');
  const row = await e.run();
  assert.equal(row.status, 'complete', row.error_msg);
  assert.equal(read(path.join(e.install, 'saves', 'slot.sav')), 'my slot');
  assert.equal(read(path.join(e.install, 'saves', 'slot.ini')), 'player');
  assert.equal(settingGet(e.db, 'saves_ask_g1', ''), '1');
});

// ---- save paths the admin has since dropped ---------------------------------------------------------

const MOVED = ['%APPDATA%/Game'];
const opts = (e) => ({ dataDir: e.dataDir, env: e.env, folders: e.folders });
const save = (e) => path.join(e.install, 'saves', 'slot.sav');

// The server drops the old save path and has a newer version.
async function movePaths(e, change = {}) {
  const d = e.srv.depots.g1;
  d.version = '2.0';
  d.manifest = { ...d.manifest, save_paths: MOVED };
  if (change.tree) {
    d.tree = change.tree;
    await e.srv.publish('g1');
  }
}

async function installedWithProgress(t, depot) {
  const e = await mkEnv(t, depot);
  const row = await e.run();
  assert.equal(row.status, 'complete', row.error_msg);
  write(save(e), 'progress');
  return e;
}

// The update keeps the save, and the backup it made can be restored although the path is no longer listed.
async function updateKeepsSave(e) {
  const row = await e.run();
  assert.equal(row.status, 'complete', row.error_msg);
  assert.equal(read(save(e)), 'progress');
  const [backup] = listBackups('g1', opts(e));
  assert.ok(backup, 'the old save path was backed up');
  write(save(e), 'lost');
  await restoreSaves(e.db, 'g1', backup.name, opts(e));
  assert.equal(read(save(e)), 'progress');
}

const syncManifest = async (e) => {
  const fresh = await (await fetch(e.srv.url + '/api.php?action=manifest&appid=g1')).json();
  applyManifest(e.db, 'g1', fresh);
  assert.deepEqual(JSON.parse(e.db.prepare('SELECT manifest_json FROM games').get().manifest_json).save_paths, MOVED);
};

test('archive: a background sync that drops a save path does not expose the saves to the update', async (t) => {
  const e = await installedWithProgress(t, depotOf('zip'));
  await movePaths(e);
  await syncManifest(e);
  await updateKeepsSave(e);
});

test('build: Refresh with an update pending does not expose the saves at a dropped path', async (t) => {
  const e = await installedWithProgress(t, { name: 'G', tree: SHIPPED, manifest: { save_paths: ['{install}/saves'] } });
  await movePaths(e, { tree: { ...SHIPPED, 'saves/slot.sav': 'changed by the new build' } });
  await refreshLibrary({ db: e.db, services: { remote: e.remote } });
  assert.deepEqual(JSON.parse(e.db.prepare('SELECT manifest_json FROM games').get().manifest_json).save_paths, MOVED);
  await updateKeepsSave(e);
});

// An install made before save paths were recorded, whose cached manifest the server has already replaced.
function legacy(e) {
  e.db.prepare("DELETE FROM app_settings WHERE key = 'save_paths_g1'").run();
  e.db.prepare('UPDATE games SET manifest_json = ?').run(JSON.stringify({ appid: 'g1', save_paths: MOVED }));
}

test('older install: the download history still names the save path', async (t) => {
  const e = await installedWithProgress(t, depotOf('zip'));
  legacy(e);
  await movePaths(e);
  await updateKeepsSave(e);
});

test('older install: Clear history does not forget the save path', async (t) => {
  const e = await installedWithProgress(t, depotOf('zip'));
  legacy(e);
  e.dl.clearHistory();
  await movePaths(e);
  await updateKeepsSave(e);
});

test('older install without history: a backup on disk names the save path', async (t) => {
  const e = await installedWithProgress(t, depotOf('zip'));
  await backupSaves(e.db, 'g1', { ...opts(e), now: () => new Date(2026, 0, 1).getTime() });
  legacy(e);
  e.db.prepare('DELETE FROM downloads').run();
  await movePaths(e);
  await updateKeepsSave(e);
});

test('a reinstall after Uninstall still protects a dropped save path', async (t) => {
  const e = await installedWithProgress(t, depotOf('zip'));
  forgetInstall(e.db, 'g1');
  e.db.prepare('DELETE FROM games').run();
  e.db.prepare('DELETE FROM downloads').run();
  await movePaths(e);
  assert.equal((await e.run()).status, 'complete');
  assert.equal(read(save(e)), 'progress');
});

// ---- cancel during extraction -----------------------------------------------------------------------

async function cancelledInstall(t) {
  let cut = true;
  let writing;
  const started = new Promise((r) => { writing = r; });
  const e = await mkEnv(t, depotOf('zip'), {
    extractFn: async (unrar, file, dest, onPct, o) => {
      if (!cut) return archive.extract(UNRAR, file, dest, onPct, o);
      cut = false;
      write(path.join(dest, 'saves', 'extra.sav'), 'ship');
      writing();
      await new Promise((r) => o.signal.addEventListener('abort', r, { once: true }));
      throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    },
  });
  const { id } = await e.dl.enqueue('g1');
  await started;
  e.dl.cancel(id);
  await e.dl.onIdle();
  return e;
}

test('a file half-written when the install was cancelled is not a save', async (t) => {
  const e = await cancelledInstall(t);
  assert.equal((await e.run()).status, 'complete');
  assert.equal(read(path.join(e.install, 'saves', 'extra.sav')), 'shipped extra');
  assert.equal(settingGet(e.db, 'saves_ask_g1', ''), '');
});

test('what the player puts there after cancelling is a save', async (t) => {
  const e = await cancelledInstall(t);
  write(path.join(e.install, 'saves', 'extra.sav'), 'copied in by the player');
  assert.equal((await e.run()).status, 'complete');
  assert.equal(read(path.join(e.install, 'saves', 'extra.sav')), 'copied in by the player');
});

// ---- archive names 7za mangles in a list file -------------------------------------------------------

for (const kind of ['zip', '7z']) {
  test(`${kind}: a name starting with a space at the archive root is excluded`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-si-sp-'));
    t.after(() => removeTree(dir));
    const src = path.join(dir, 'src');
    const names = [' lead.sav', ' dir/in.sav', 'slot.sav', 'sub/slot.sav', 'sub/ lead.sav'];
    for (const n of names) write(path.join(src, n), 'shipped');
    const file = path.join(dir, 'a.' + kind);
    execFileSync(SEVEN, ['a', `-t${kind}`, file, '.'], { cwd: src, stdio: 'ignore' });
    for (const exclude of [[' lead.sav', ' dir/in.sav', 'slot.sav'], [' lead.sav']]) {
      const out = path.join(dir, 'out' + exclude.length);
      for (const n of names) write(path.join(out, n), 'mine');
      await archive.extract(UNRAR, file, out, null, { exclude });
      assert.deepEqual(names.map((n) => read(path.join(out, n))), names.map((n) => (exclude.includes(n) ? 'mine' : 'shipped')));
    }
  });
}

// ---- verify while the game runs ---------------------------------------------------------------------

async function verifiable(t) {
  const state = { running: false };
  const e = await mkEnv(t, {
    name: 'G', tree: SHIPPED,
    manifest: { save_paths: ['{install}/saves'], file_overrides: [{ path: 'cfg.ini', content: 'admin' }] },
  }, { isRunning: () => state.running });
  assert.equal((await e.run()).status, 'complete');
  write(path.join(e.install, 'cfg.ini'), 'in use');
  const verify = async () => {
    const { id } = await e.dl.verify('g1');
    await e.dl.onIdle();
    return e.db.prepare('SELECT * FROM downloads WHERE id = ?').get(id);
  };
  const incomplete = () => e.db.prepare('SELECT incomplete FROM games').get().incomplete;
  return { ...e, state, verify, incomplete };
}

test('verify does not repair a game that was started meanwhile', async (t) => {
  const e = await verifiable(t);
  write(path.join(e.install, 'a.exe'), 'damaged');
  e.state.running = true;
  const row = await e.verify();
  assert.match(row.error_msg ?? '', /Close the game/);
  assert.equal(read(path.join(e.install, 'a.exe')), 'damaged');
  assert.equal(read(path.join(e.install, 'cfg.ini')), 'in use');
});

test('verify with nothing to repair leaves a running game alone, and still writes the settings of an idle one', async (t) => {
  const e = await verifiable(t);
  e.state.running = true;
  assert.equal((await e.verify()).status, 'complete');
  assert.equal(read(path.join(e.install, 'cfg.ini')), 'in use');
  e.state.running = false;
  assert.equal((await e.verify()).status, 'complete');
  assert.equal(read(path.join(e.install, 'cfg.ini')), 'admin');
  assert.equal(e.incomplete(), 0);
});

// ---- stale question, previous folder ----------------------------------------------------------------

test('a new install that finds no saves drops an old question about them', async (t) => {
  const e = await mkEnv(t, depotOf('zip'));
  settingSet(e.db, 'saves_ask_g1', '1');
  assert.equal((await e.run()).status, 'complete');
  assert.equal(settingGet(e.db, 'saves_ask_g1', ''), '');
});

async function installedElsewhere(t, depot) {
  const e = await mkEnv(t, depot);
  const other = path.join(path.dirname(path.dirname(e.install)), 'other');
  addLocation(e.db, other);
  const to = async (location) => {
    const { id } = await e.dl.enqueue('g1', { location });
    await e.dl.onIdle();
    return e.db.prepare('SELECT * FROM downloads WHERE id = ?').get(id);
  };
  assert.equal((await to(other)).status, 'complete');
  const uninstall = () => {
    forgetInstall(e.db, 'g1');
    e.db.prepare('DELETE FROM games').run();
  };
  const previous = async () => (await e.dl.installOptions('g1')).locations.filter((l) => l.previous).map((l) => l.path);
  return { ...e, other, to, uninstall, previous };
}

test('the folder a game was installed in before is marked, from what is known about it', async (t) => {
  const e = await installedElsewhere(t, depotOf('zip'));
  e.uninstall();
  e.db.prepare('DELETE FROM downloads').run();
  assert.deepEqual(await e.previous(), [e.other]);

  const old = await installedElsewhere(t, depotOf('zip'));
  old.db.prepare('DELETE FROM games').run();
  assert.deepEqual(await old.previous(), [old.other], 'from the download history');
  old.dl.clearHistory();
  assert.deepEqual(await old.previous(), [old.other], 'after clearing it');

  const build = await installedElsewhere(t, { name: 'G', tree: SHIPPED, manifest: {} });
  build.db.prepare('DELETE FROM games').run();
  build.db.prepare('DELETE FROM downloads').run();
  assert.deepEqual(await build.previous(), [build.other], 'from the record of a build');
});

test('a reinstall into the previous location reuses the folder although the game was renamed', async (t) => {
  const e = await installedElsewhere(t, depotOf('zip'));
  const folder = path.join(e.other, 'G_g1');
  write(path.join(folder, 'saves', 'slot.sav'), 'progress');
  e.uninstall();
  e.srv.depots.g1.name = 'Renamed';
  const row = await e.to(e.other);
  assert.equal(row.status, 'complete', row.error_msg);
  assert.equal(row.install_root, folder);
  assert.equal(read(path.join(folder, 'saves', 'slot.sav')), 'progress');
});
