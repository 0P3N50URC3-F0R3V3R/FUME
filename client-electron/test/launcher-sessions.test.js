'use strict';

// Session accounting edge cases, session persistence/reconcile, pid-only (ShellExecute) targets and the
// manifest backfill's independence from launching. Fake spawn, fake clock, injected isAlive/findPids.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-sessions-log-'));

const { openDb, settingGet, settingSet } = require('../core/db');
const { createLauncher, LaunchError } = require('../game/launcher');
const { createManifestBackfill } = require('../game/manifests');
const { FIXTURE_GBE } = require('../scripts/lib/gbe-cases');
const { fakePush, waitFor } = require('./helpers/fake-server');
const { seedDb } = require('./helpers/seed');

const APPID = '2001';
const T0 = 1_700_000_000_000;

function world({ manifest = null, exeName = 'game.exe' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-sessions-'));
  const install = path.join(root, 'Game');
  fs.mkdirSync(install);
  fs.writeFileSync(path.join(install, 'game.exe'), 'x');
  fs.writeFileSync(path.join(install, exeName), 'x');
  const db = openDb(':memory:');
  seedDb(db);
  db.prepare(
    `INSERT INTO games (appid, name, install_path, exe_path, version, manifest_json, playtime_minutes)
     VALUES (?, 'Test Game', ?, ?, '1.0', ?, 10)`
  ).run(APPID, install, path.join(install, 'game.exe'), manifest ? JSON.stringify(manifest) : null);
  const beaconCalls = [];
  const push = fakePush();
  const spawned = [];
  const spawnFn = () => {
    const child = Object.assign(new EventEmitter(), { pid: 5000 + spawned.length, exitCode: null, unref() {} });
    spawned.push(child);
    setImmediate(() => child.emit('spawn'));
    return child;
  };
  let clock = T0;
  const opts = {
    db, push, beacon: { setRunningGame: (a, n) => beaconCalls.push([a, n]) }, spawnFn,
    dataDir: path.join(root, 'data'), gbeDir: FIXTURE_GBE, now: () => clock, pollMs: 15, findPids: async () => [], uptimeMs: () => 1e9,
  };
  const row = () => db.prepare('SELECT playtime_minutes p, last_played l FROM games WHERE appid = ?').get(APPID);
  return {
    install, db, push, beaconCalls, spawned, opts,
    tick: (ms) => { clock += ms; },
    minutes: () => row().p,
    lastPlayed: () => row().l,
    stored: () => JSON.parse(settingGet(db, 'running_sessions', '[]')),
    exited: () => push.events.filter((e) => e.type === 'game_exited'),
    cleanup: () => { try { db.close(); } catch {} fs.rmSync(root, { recursive: true, force: true }); },
  };
}

// ---- pid-only targets (ShellExecute) ---------------------------------------------------------------

const CMD_MANIFEST = { success: true, launch_commands: [{ exe_name: 'run.cmd', command_line: '-a "$(x)"', primary: true }] };

test('a .cmd target is launched via ShellExecute and tracked by pid; failure maps to 500', async () => {
  const w = world({ manifest: CMD_MANIFEST, exeName: 'run.cmd' });
  let up = true;
  try {
    const seen = [];
    const l = createLauncher({
      ...w.opts, isAlive: () => up,
      execFileFn: (f, a, o, cb) => { seen.push(o.env.FUME_ARGS); setImmediate(() => cb(null, '7777\r\n', '')); },
    });
    const r = await l.launch(APPID);
    assert.equal(r.pid, 7777);
    assert.deepEqual(l.running(), { appid: APPID, name: 'Test Game', pid: 7777 });
    assert.deepEqual([l.isRunning(APPID), l.isRunning('1001')], [true, false]);
    assert.deepEqual(seen, ['-a "$(x)"']);
    assert.equal(w.spawned.length, 0);
    w.tick(61_000);
    up = false;
    assert.ok(await waitFor(() => w.exited().length === 1));
    assert.equal(w.minutes(), 12);
    l.stop();

    const bad = createLauncher({ ...w.opts, execFileFn: (f, a, o, cb) => cb(new Error('canceled')) });
    await assert.rejects(bad.launch(APPID), (e) => e instanceof LaunchError && e.status === 500 && e.message === 'Failed to spawn process');
    assert.equal(bad.running(), null);
    bad.stop();
  } finally {
    w.cleanup();
  }
});

// ---- manifest backfill never delays a launch -------------------------------------------------------

test('launch does not wait for a hung manifest backfill', async () => {
  const w = world();
  let asked = 0;
  const backfill = createManifestBackfill({ db: w.db, remote: { get: () => { asked++; return new Promise(() => {}); } } });
  try {
    const l = createLauncher(w.opts);
    assert.equal((await l.launch(APPID)).name, 'Test Game');
    assert.ok(asked > 0, 'the refresh was in flight during the launch');
    l.stop();
  } finally {
    backfill.stop();
    w.cleanup();
  }
});

// ---- accounting ------------------------------------------------------------------------------------

test('relaunch while the exit hook is still running: the new session does not inherit the ended one', async () => {
  const w = world();
  const infos = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  try {
    const l = createLauncher({ ...w.opts, hooks: { onGameExit: async (a, info) => { infos.push(info); if (infos.length === 1) await gate; } } });
    await l.launch(APPID);
    w.tick(61_000);
    w.spawned[0].emit('exit', 0);
    assert.ok(await waitFor(() => infos.length === 1));
    assert.equal(w.minutes(), 12);
    assert.equal(l.running(), null, 'ended before the hook resolves');
    assert.deepEqual(w.stored(), []);

    w.tick(10_000);
    await l.launch(APPID);
    w.tick(30_000);
    w.spawned[1].emit('exit', 0);
    assert.ok(await waitFor(() => infos.length === 2));
    assert.equal(infos[1].minutes, 1);
    assert.equal(infos[1].startedAt, T0 + 71_000);
    assert.equal(w.minutes(), 13);
    release();
    assert.ok(await waitFor(() => w.exited().length === 2));
    assert.equal(w.minutes(), 13);
    l.stop();
  } finally {
    release();
    w.cleanup();
  }
});

test('stop({account:true}) writes elapsed minutes and last_played once, without hooks or pushes', async () => {
  const w = world();
  let hooked = 0;
  try {
    const l = createLauncher({ ...w.opts, hooks: { onGameExit: () => { hooked++; } } });
    await l.launch(APPID);
    w.tick(61_000);
    const pushes = w.push.events.length;
    const beacons = w.beaconCalls.length;
    l.stop({ account: true });
    assert.equal(w.minutes(), 12);
    assert.equal(w.lastPlayed(), Math.floor((T0 + 61_000) / 1000));
    assert.equal(hooked, 0);
    assert.equal(w.push.events.length, pushes);
    assert.equal(w.beaconCalls.length, beacons);
    assert.deepEqual(w.stored(), []);
    w.spawned[0].emit('exit', 0);
    l.stop({ account: true });
    createLauncher(w.opts).stop();
    assert.equal(w.minutes(), 12, 'nothing left to account');
  } finally {
    w.cleanup();
  }
});

test('plain stop() accounts nothing and keeps the persisted record for the next start', async () => {
  const w = world();
  try {
    const l = createLauncher(w.opts);
    await l.launch(APPID);
    w.tick(61_000);
    l.stop();
    assert.equal(w.minutes(), 10);
    assert.equal(w.stored().length, 1);
  } finally {
    w.cleanup();
  }
});

// ---- persistence and reconcile ---------------------------------------------------------------------

test('live sessions are persisted on launch, the heartbeat updates lastSeen, exit clears the record', async () => {
  const w = world();
  try {
    const l = createLauncher({ ...w.opts, heartbeatMs: 10 });
    const r = await l.launch(APPID);
    assert.deepEqual(w.stored(), [{ appid: APPID, pid: r.pid, startedAt: T0, lastSeen: T0 }]);
    w.tick(120_000);
    assert.ok(await waitFor(() => w.stored()[0].lastSeen === T0 + 120_000));
    assert.equal(w.stored()[0].startedAt, T0);
    w.spawned[0].emit('exit', 0);
    assert.ok(await waitFor(() => w.stored().length === 0));
    l.stop();
  } finally {
    w.cleanup();
  }
});

const persisted = (w) =>
  settingSet(w.db, 'running_sessions', JSON.stringify([{ appid: APPID, pid: 4242, startedAt: T0, lastSeen: T0 + 125_000 }]));

test('startup reconcile, dead pid: accounted up to the last heartbeat, once', () => {
  const w = world();
  try {
    persisted(w);
    w.tick(500_000);
    const asked = [];
    const l = createLauncher({ ...w.opts, isAlive: (p) => { asked.push(p); return false; } });
    assert.deepEqual(asked, [4242]);
    assert.equal(l.running(), null);
    assert.equal(w.minutes(), 13);
    assert.equal(w.lastPlayed(), Math.floor((T0 + 125_000) / 1000));
    assert.deepEqual(w.stored(), []);
    createLauncher(w.opts).stop();
    assert.equal(w.minutes(), 13);
    l.stop();
  } finally {
    w.cleanup();
  }
});

test('startup reconcile, live pid: adopted with its original start time and accounted when it ends', async () => {
  const w = world();
  let up = true;
  try {
    persisted(w);
    w.tick(130_000);
    const l = createLauncher({ ...w.opts, isAlive: () => up });
    assert.deepEqual(l.running(), { appid: APPID, name: 'Test Game', pid: 4242 });
    assert.deepEqual(w.stored(), [{ appid: APPID, pid: 4242, startedAt: T0, lastSeen: T0 + 130_000 }]);
    assert.deepEqual(w.beaconCalls, [[APPID, 'Test Game']]);
    assert.equal(w.minutes(), 10);
    w.tick(470_000);
    up = false;
    assert.ok(await waitFor(() => w.exited().length === 1));
    assert.equal(w.minutes(), 20);
    assert.equal(l.running(), null);
    assert.deepEqual(w.stored(), []);
    l.stop();
  } finally {
    w.cleanup();
  }
});

test('startup reconcile: an adopted wrapper that exits right away is followed through findPids', async () => {
  const w = world();
  const alive = new Set([4242, 8888]);
  try {
    persisted(w);
    w.tick(126_000);
    const scans = [];
    const l = createLauncher({ ...w.opts, isAlive: (p) => alive.has(p), findPids: async (d) => { scans.push(d); return [8888]; } });
    w.tick(1000);
    alive.delete(4242);
    assert.ok(await waitFor(() => scans.length === 1));
    assert.deepEqual(scans, [w.install]);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(w.exited().length, 0);
    alive.delete(8888);
    assert.ok(await waitFor(() => w.exited().length === 1));
    assert.equal(w.minutes(), 13);
    l.stop();
  } finally {
    w.cleanup();
  }
});

test('startup reconcile: a record from before this boot is not adopted even if the pid exists', () => {
  const w = world();
  try {
    persisted(w);
    w.tick(10_000_000);
    const l = createLauncher({ ...w.opts, isAlive: () => true, uptimeMs: () => 60_000 });
    assert.equal(l.running(), null);
    assert.equal(w.minutes(), 13);
    l.stop();
  } finally {
    w.cleanup();
  }
});

test('startup reconcile ignores garbage and records for uninstalled games', () => {
  const w = world();
  try {
    for (const raw of ['not json', '{"a":1}', '[null, 5, {"appid":"gone","pid":1,"startedAt":1}, {"appid":"2001","pid":1}]']) {
      settingSet(w.db, 'running_sessions', raw);
      const l = createLauncher({ ...w.opts, isAlive: () => false });
      assert.equal(l.running(), null);
      l.stop();
    }
    assert.equal(w.minutes(), 10);
  } finally {
    w.cleanup();
  }
});

test('a launcher chain is followed from process to process until the last one dies', async () => {
  const w = world();
  const alive = new Set([4242, 5555]);
  const answers = [[5555], [6666]];
  try {
    persisted(w);
    w.tick(126_000);
    const l = createLauncher({ ...w.opts, isAlive: (p) => alive.has(p), findPids: async () => answers.shift() ?? [] });
    alive.delete(4242);
    assert.ok(await waitFor(() => answers.length === 1));
    alive.add(6666);
    alive.delete(5555);
    assert.ok(await waitFor(() => answers.length === 0));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(w.exited().length, 0);
    alive.delete(6666);
    assert.ok(await waitFor(() => w.exited().length === 1));
    l.stop();
  } finally {
    w.cleanup();
  }
});
