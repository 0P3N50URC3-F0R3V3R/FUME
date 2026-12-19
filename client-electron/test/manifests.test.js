'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-manifests-'));

const { openDb } = require('../core/db');
const { refreshManifests, createManifestBackfill } = require('../game/manifests');
const { waitFor } = require('./helpers/fake-server');
const { mk, fakeRemote } = require('./helpers/harness');

const M = (a) => '/api.php?action=manifest&appid=' + a;
const man = (appid, v, extra = {}) => ({ success: true, appid, version: v, launch_commands: [{ exe_name: 'a.exe', command_line: '-x', primary: true }], ...extra });

// A PHP-era (user_version 2) client db: a game row with no manifest column data.
function v2Db() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-v2-'));
  const file = path.join(dir, 'fume.db');
  const old = new Database(file);
  old.exec(`
    CREATE TABLE games (id INTEGER PRIMARY KEY AUTOINCREMENT, appid TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      install_path TEXT, exe_path TEXT, exe_args TEXT DEFAULT '', install_date INTEGER,
      playtime_minutes INTEGER DEFAULT 0, last_played INTEGER, version TEXT);
    INSERT INTO games (appid, name, install_path, exe_path, version) VALUES ('7', 'Legacy', 'C:\g', 'C:\g\first.exe', '1.0');
    INSERT INTO games (appid, name, install_path, exe_path, version) VALUES ('8', 'Legacy2', 'C:\h', 'C:\h\first.exe', NULL);
  `);
  old.pragma('user_version = 2');
  old.close();
  const db = openDb(file);
  return { db, cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

// fakeRemote plus the onOnline contract of net/remote.js.
function onlineRemote(routes) {
  const r = fakeRemote({ routes });
  const listeners = new Set();
  r.onOnline = (cb) => { listeners.add(cb); return () => listeners.delete(cb); };
  r.goOnline = () => { for (const cb of listeners) cb(); };
  r.routes = routes;
  return r;
}

test('backfill: a v2 row with no manifest is filled at startup and again after offline -> online', async () => {
  const { db, cleanup } = v2Db();
  const remote = onlineRemote({}); // offline: every get() -> null
  try {
    assert.equal(db.prepare("SELECT manifest_json m FROM games WHERE appid = '7'").get().m, null);
    const bf = createManifestBackfill({ db, remote });
    await bf.run();
    assert.equal(db.prepare("SELECT manifest_json m FROM games WHERE appid = '7'").get().m, null, 'still offline');
    assert.ok(remote.calls.some((c) => c.path === M('7')), 'startup pass attempted a fetch');

    remote.routes[M('7')] = man('7', '1.0');
    remote.routes[M('8')] = man('8', '3.0');
    remote.goOnline();
    assert.ok(await waitFor(() => db.prepare("SELECT manifest_json m FROM games WHERE appid = '7'").get().m !== null));
    assert.ok(await waitFor(() => db.prepare("SELECT manifest_json m FROM games WHERE appid = '8'").get().m !== null));
    assert.equal(JSON.parse(db.prepare("SELECT manifest_json m FROM games WHERE appid = '7'").get().m).launch_commands[0].command_line, '-x');
    assert.equal(db.prepare("SELECT update_available u FROM games WHERE appid = '7'").get().u, 0);

    // rows that already have a manifest are not re-fetched by the backfill
    const n = remote.calls.length;
    remote.goOnline();
    await bf.run();
    assert.equal(remote.calls.length, n);
    bf.stop();
  } finally {
    cleanup();
  }
});

test('backfill: downloads.manifest_json is the offline source; a live copy replaces it later', async () => {
  const { db, cleanup } = v2Db();
  db.prepare("INSERT INTO downloads (appid, game_name, status, manifest_json) VALUES ('7', 'Legacy', 'complete', ?)").run(JSON.stringify(man('7', '1.0', { src: 'downloads' })));
  const remote = onlineRemote({});
  try {
    const bf = createManifestBackfill({ db, remote });
    await bf.run();
    assert.equal(JSON.parse(db.prepare("SELECT manifest_json m FROM games WHERE appid = '7'").get().m).src, 'downloads');
    remote.routes[M('7')] = man('7', '1.0', { src: 'live' });
    remote.goOnline();
    assert.ok(await waitFor(() => JSON.parse(db.prepare("SELECT manifest_json m FROM games WHERE appid = '7'").get().m).src === 'live'));
    bf.stop();
  } finally {
    cleanup();
  }
});

test('a NULL/empty local version adopts the manifest version and is not flagged; a real difference is', async () => {
  const { db, cleanup } = v2Db();
  const remote = onlineRemote({ [M('7')]: man('7', '2.0'), [M('8')]: man('8', '3.0') });
  try {
    const flagged = await refreshManifests({ db, services: { remote } });
    assert.deepEqual(flagged, ['7']);
    const r = (a) => db.prepare('SELECT version v, update_available u FROM games WHERE appid = ?').get(a);
    assert.deepEqual(r('7'), { v: '1.0', u: 1 });
    assert.deepEqual(r('8'), { v: '3.0', u: 0 });
  } finally {
    cleanup();
  }
});

test('sync_games does not flag a game with no recorded version', async () => {
  const t = mk({ services: { remote: fakeRemote({ routes: { '/api.php?action=depot_list': { games: [] }, [M('1003')]: man('1003', '0.5') } }) } });
  t.db.prepare("UPDATE games SET version = NULL WHERE appid = '1003'").run();
  const body = await (await t.call('GET', '/api/sync_games.php')).json();
  assert.deepEqual(body.updates, []);
  assert.equal(t.db.prepare("SELECT version v FROM games WHERE appid = '1003'").get().v, '0.5');
});

test('backfill never throws and never blocks on a hung remote', async () => {
  const { db, cleanup } = v2Db();
  const remote = onlineRemote({});
  remote.get = () => new Promise(() => {});
  try {
    const bf = createManifestBackfill({ db, remote });
    bf.stop();
    assert.deepEqual(await bf.run(), []);
  } finally {
    cleanup();
  }
});

test('a re-install finishing while the manifest is being fetched is not reverted', async () => {
  const { db, cleanup } = v2Db();
  const remote = onlineRemote({});
  remote.get = async (p) => {
    if (p !== M('7')) return null;
    db.prepare("UPDATE games SET version = '2.0' WHERE appid = '7'").run();
    return man('7', '2.0');
  };
  try {
    assert.deepEqual(await refreshManifests({ db, services: { remote } }), []);
    assert.equal(db.prepare("SELECT version v FROM games WHERE appid = '7'").get().v, '2.0');
  } finally {
    cleanup();
  }
});

test('an online transition during an in-flight offline pass triggers one more pass', async () => {
  const { db, cleanup } = v2Db();
  const remote = onlineRemote({});
  let online = false;
  let release;
  const gate = new Promise((r) => { release = r; });
  remote.get = async (p) => {
    if (!online) {
      await gate;
      return null;
    }
    return man(p.slice(M('').length), '1.0');
  };
  try {
    const bf = createManifestBackfill({ db, remote });
    online = true;
    remote.goOnline();
    release();
    assert.ok(await waitFor(() => db.prepare('SELECT COUNT(*) c FROM games WHERE manifest_json IS NULL').get().c === 0));
    bf.stop();
  } finally {
    cleanup();
  }
});

test('a new build flags an update even with the same version; an archive install that merely gains a build is not flagged', async () => {
  const { db, cleanup } = v2Db();
  db.prepare("UPDATE games SET version = '1.0', build_id = ? WHERE appid = '7'").run('a'.repeat(64));
  db.prepare("UPDATE games SET version = '1.0' WHERE appid = '8'").run();
  const remote = onlineRemote({ [M('7')]: man('7', '1.0', { build: 'b'.repeat(64) }), [M('8')]: man('8', '1.0', { build: 'c'.repeat(64) }) });
  try {
    assert.deepEqual(await refreshManifests({ db, services: { remote } }), ['7']);
    remote.routes[M('7')] = man('7', '1.0', { build: 'a'.repeat(64) });
    assert.deepEqual(await refreshManifests({ db, services: { remote } }), []);
    remote.routes[M('8')] = man('8', '1.1', { build: 'c'.repeat(64) });
    assert.deepEqual(await refreshManifests({ db, services: { remote } }), ['8'], 'a raised version flags the archive install');
    assert.equal(db.prepare("SELECT update_available FROM games WHERE appid = '8'").get().update_available, 1);
  } finally {
    cleanup();
  }
});

test('a game installed while the depot had no version is flagged once a version is set', async () => {
  const { db, cleanup } = v2Db();
  db.prepare("UPDATE games SET version = '' WHERE appid = '7'").run();
  const remote = onlineRemote({ [M('7')]: man('7', '1.0') });
  const r = () => db.prepare("SELECT version v, update_available u FROM games WHERE appid = '7'").get();
  try {
    assert.deepEqual(await refreshManifests({ db, services: { remote } }), ['7']);
    assert.deepEqual(r(), { v: '', u: 1 });
    assert.deepEqual(await refreshManifests({ db, services: { remote } }), ['7'], 'the flag stays until the update');
  } finally {
    cleanup();
  }
});

test('a flagged build update keeps the manifest of the installed files', async () => {
  const { db, cleanup } = v2Db();
  const old = man('7', '1.0', { build: 'a'.repeat(64), src: 'installed' });
  db.prepare("UPDATE games SET version = '1.0', build_id = ?, manifest_json = ? WHERE appid = '7'").run(old.build, JSON.stringify(old));
  const remote = onlineRemote({ [M('7')]: man('7', '2.0', { build: 'b'.repeat(64), src: 'new' }) });
  try {
    assert.deepEqual(await refreshManifests({ db, services: { remote } }, { appid: '7' }), ['7']);
    assert.equal(JSON.parse(db.prepare("SELECT manifest_json m FROM games WHERE appid = '7'").get().m).src, 'installed');
  } finally {
    cleanup();
  }
});
