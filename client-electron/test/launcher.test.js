'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-launcher-log-'));

const { openDb, settingSet } = require('../core/db');
const { createLauncher, LaunchError } = require('../game/launcher');
const { FIXTURE_GBE } = require('../scripts/lib/gbe-cases');
const { fakePush, waitFor } = require('./helpers/fake-server');
const { mk } = require('./helpers/harness');
const { seedDb } = require('./helpers/seed');

const APPID = '2001';
const MANIFEST = {
  success: true,
  version: '1.0',
  launch_commands: [
    { name: 'Safe mode', exe_path: '', exe_name: 'safe.exe', command_line: '-safe', primary: false },
    { name: 'Play', exe_path: '\\bin/', exe_name: 'main.exe', command_line: ' -fast ', primary: true },
  ],
};

// A temp world: install dir with two exes, a db with one installed game, fake gbe/ data dirs.
function world({ manifest = MANIFEST, row = {}, extraArgs = null, settings = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-launch-'));
  const install = path.join(root, 'inst', 'Game');
  fs.mkdirSync(path.join(install, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(install, 'safe.exe'), 'x');
  fs.writeFileSync(path.join(install, 'bin', 'main.exe'), 'x');
  fs.writeFileSync(path.join(root, 'inst', 'evil.exe'), 'x');
  const db = openDb(':memory:');
  seedDb(db);
  for (const [k, v] of Object.entries(settings)) db.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').run(k, v);
  db.prepare(
    `INSERT INTO games (appid, name, install_path, exe_path, exe_args, version, manifest_json, playtime_minutes)
     VALUES (?, 'Test Game', ?, ?, '-stored', '1.0', ?, 10)`
  ).run(APPID, install, path.join(install, 'safe.exe'), manifest ? JSON.stringify(manifest) : null);
  if (Object.keys(row).length) {
    for (const [k, v] of Object.entries(row)) db.prepare(`UPDATE games SET ${k} = ? WHERE appid = ?`).run(v, APPID);
  }
  if (extraArgs !== null) {
    db.prepare("INSERT INTO game_gbe_settings (appid, extra_args, updated_at) VALUES (?, ?, 1)").run(APPID, extraArgs);
  }
  const dataDir = path.join(root, 'data');
  const calls = [];
  const beacon = { setRunningGame: (a, n) => calls.push([a, n]) };
  const push = fakePush();
  // Records the spawn and returns an inert child that "starts" on the next tick.
  const fakeSpawn = (exe, args, opts) => {
    const child = Object.assign(new EventEmitter(), { pid: 5000 + calls.length, exitCode: null, unref() {} });
    fakeSpawn.calls.push({ exe, args, opts, child });
    setImmediate(() => child.emit('spawn'));
    return child;
  };
  fakeSpawn.calls = [];
  let clock = 1_700_000_000_000;
  // findPids is always stubbed: the real CIM scan takes seconds under load and would race the stand-ins.
  const opts = { db, push, beacon, spawnFn: fakeSpawn, dataDir, gbeDir: FIXTURE_GBE, now: () => clock, pollMs: 20, findPids: async () => [] };
  const cleanup = () => { try { db.close(); } catch {} fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); };
  return { root, install, db, dataDir, calls, beacon, push, fakeSpawn, opts, cleanup, tick: (ms) => { clock += ms; } };
}

const refused = (msg, status = 404) => (e) => e instanceof LaunchError && e.status === status && e.message === msg;

test('primary command is the default; command_line is trimmed; slashes in exe_path are trimmed', async () => {
  const w = world();
  try {
    const l = createLauncher(w.opts);
    const r = await l.launch(APPID);
    const s = w.fakeSpawn.calls[0];
    assert.equal(s.exe, w.install + '\\bin\\main.exe');
    assert.deepEqual(s.args, ['-fast']);
    assert.equal(s.opts.cwd, w.install + '\\bin');
    assert.equal(s.opts.detached, true);
    assert.equal(s.opts.stdio, 'ignore');
    assert.equal(s.opts.windowsHide, false);
    assert.deepEqual({ primary: r.primary, name: r.name, pid: r.pid }, { primary: true, name: 'Test Game', pid: s.child.pid });
    l.stop();
  } finally {
    w.cleanup();
  }
});

test('command_index picks a command and sets primary from it; out of range falls back to the default', async () => {
  const w = world();
  try {
    const l = createLauncher(w.opts);
    let r = await l.launch(APPID, { commandIndex: 0 });
    assert.equal(r.primary, false);
    assert.equal(w.fakeSpawn.calls[0].exe, w.install + '\\safe.exe');
    assert.deepEqual(w.fakeSpawn.calls[0].args, ['-safe']);
    r = await l.launch(APPID, { commandIndex: 9 });
    assert.equal(r.primary, true);
    assert.equal(w.fakeSpawn.calls[1].exe, w.install + '\\bin\\main.exe');
    r = await l.launch(APPID, { commandIndex: -1 });
    assert.equal(r.primary, true);
    l.stop();
  } finally {
    w.cleanup();
  }
});

test('no primary command: the first one; per-game extra_args appended', async () => {
  const m = { success: true, launch_commands: [{ exe_name: 'safe.exe', command_line: '-a' }, { exe_path: 'bin', exe_name: 'main.exe', primary: true }] };
  const w = world({ manifest: { ...m, launch_commands: [m.launch_commands[0]] }, extraArgs: ' -windowed -novid ' });
  try {
    const l = createLauncher(w.opts);
    const r = await l.launch(APPID);
    assert.equal(r.primary, false);
    assert.deepEqual(w.fakeSpawn.calls[0].args, ['-a', '-windowed', '-novid']);
    l.stop();
  } finally {
    w.cleanup();
  }
});

test('variables in command_line and extra_args are replaced per player; quotes in values are dropped', async () => {
  const m = { success: true, launch_commands: [{ exe_name: 'safe.exe', command_line: '-user={PlayerSteamID} -x={Nope}', primary: true }] };
  const w = world({ manifest: m, extraArgs: '-id {PlayerSteamID}' });
  try {
    const l = createLauncher(w.opts);
    await l.launch(APPID);
    const args = w.fakeSpawn.calls[0].args;
    assert.equal(args.length, 4);
    assert.match(args[0], /^-user=\d+$/);
    assert.equal(args[1], '-x={Nope}');
    assert.equal(args[3], args[0].slice(6));
    l.stop();
  } finally {
    w.cleanup();
  }
});

test('without a cached manifest (or without commands) games.exe_path / exe_args are used and primary is true', async () => {
  for (const manifest of [null, { success: true, launch_commands: [] }]) {
    const w = world({ manifest, extraArgs: '-extra' });
    try {
      const l = createLauncher(w.opts);
      const r = await l.launch(APPID);
      assert.equal(r.primary, true);
      assert.equal(w.fakeSpawn.calls[0].exe, w.install + '\\safe.exe');
      assert.deepEqual(w.fakeSpawn.calls[0].args, ['-stored', '-extra']);
      l.stop();
    } finally {
      w.cleanup();
    }
  }
});

test('containment: executables outside install_path are refused (404 Game executable not found), nothing spawned', async () => {
  const hostile = [
    { exe_path: '..', exe_name: 'evil.exe' },
    { exe_path: '', exe_name: '..\\evil.exe' },
    { exe_path: 'bin\\..\\..', exe_name: 'evil.exe' },
    { exe_path: '', exe_name: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe') },
    { exe_path: process.env.SystemRoot || 'C:\\Windows', exe_name: 'notepad.exe' },
  ];
  for (const cmd of hostile) {
    const w = world({ manifest: { success: true, launch_commands: [{ ...cmd, primary: true }] } });
    try {
      const l = createLauncher(w.opts);
      await assert.rejects(l.launch(APPID), refused('Game executable not found'), JSON.stringify(cmd));
      assert.equal(w.fakeSpawn.calls.length, 0);
      assert.equal(fs.existsSync(path.join(w.dataDir, 'games')), false, 'no gbe files written');
    } finally {
      w.cleanup();
    }
  }
  const w = world({ manifest: null, row: { exe_path: path.join('..', 'evil.exe') } });
  try {
    const fixed = path.join(w.root, 'inst', 'evil.exe');
    w.db.prepare('UPDATE games SET exe_path = ? WHERE appid = ?').run(fixed, APPID);
    await assert.rejects(createLauncher(w.opts).launch(APPID), refused('Game executable not found'));
  } finally {
    w.cleanup();
  }
});

test('missing exe, missing install dir, unknown game, no user', async () => {
  let w = world({ manifest: { success: true, launch_commands: [{ exe_name: 'ghost.exe', primary: true }] } });
  try {
    await assert.rejects(createLauncher(w.opts).launch(APPID), refused('Game executable not found'));
    await assert.rejects(createLauncher(w.opts).launch('nope'), refused('Game not installed'));
    w.db.prepare('UPDATE users SET is_active = 0').run();
    await assert.rejects(createLauncher(w.opts).launch(APPID), (e) => e instanceof LaunchError && e.status === 401);
  } finally {
    w.cleanup();
  }
  w = world();
  try {
    fs.rmSync(w.install, { recursive: true, force: true });
    await assert.rejects(createLauncher(w.opts).launch(APPID), refused('Game executable not found'));
    w.db.prepare('UPDATE games SET install_path = NULL WHERE appid = ?').run(APPID);
    await assert.rejects(createLauncher(w.opts).launch(APPID), refused('Game executable not found'));
  } finally {
    w.cleanup();
  }
});

test('launch never touches the network and needs no remote service', async () => {
  const w = world();
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('network used'); };
  try {
    const l = createLauncher(w.opts);
    assert.equal((await l.launch(APPID)).name, 'Test Game');
    l.stop();
  } finally {
    globalThis.fetch = realFetch;
    w.cleanup();
  }
});

test('launch writes GBE settings (data dir + next to the exe), records the notification and last_played', async () => {
  const w = world({ settings: { gbe_show_console: '1' } });
  try {
    const l = createLauncher(w.opts);
    await l.launch(APPID);
    assert.equal(fs.readFileSync(path.join(w.dataDir, 'games', APPID, 'steam_settings', 'steam_appid.txt'), 'utf8'), APPID);
    const dir = path.join(w.install, 'bin', 'steam_settings');
    assert.equal(fs.readFileSync(path.join(dir, 'steam_appid.txt'), 'utf8'), APPID);
    assert.match(fs.readFileSync(path.join(dir, 'configs.main.ini'), 'utf8'), /show_console=1/);
    assert.ok(fs.existsSync(path.join(w.install, 'bin', 'steam_api64.dll')));
    const g = w.db.prepare('SELECT last_played, playtime_minutes FROM games WHERE appid = ?').get(APPID);
    assert.equal(g.last_played, 1_700_000_000);
    assert.equal(g.playtime_minutes, 10, 'no +1 at launch any more');
    const n = w.db.prepare("SELECT * FROM notifications WHERE type = 'game_launched'").get();
    assert.deepEqual(JSON.parse(n.data_json), { name: 'Test Game' });
    assert.equal(n.timestamp, 1_700_000_000);
    assert.equal(w.push.events.find((e) => e.type === 'notification').data.type, 'game_launched');
    l.stop();
  } finally {
    w.cleanup();
  }
});

test('gbe_settings_path from the cached manifest is mirrored into games and honoured', async () => {
  const w = world({ manifest: { ...MANIFEST, gbe_settings_path: 'bin' } });
  try {
    const l = createLauncher(w.opts);
    await l.launch(APPID, { commandIndex: 0 }); // exe in the install root, settings go to bin/
    assert.equal(w.db.prepare('SELECT gbe_settings_path g FROM games WHERE appid = ?').get(APPID).g, 'bin');
    assert.ok(fs.existsSync(path.join(w.install, 'bin', 'steam_settings', 'steam_appid.txt')));
    l.stop();
  } finally {
    w.cleanup();
  }
});

const HEX = /^[0-9a-f]{32}$/;
const ADMIN_ID = 'a'.repeat(32);
const nemirJson = (user) => JSON.stringify({ EOSEmu: { User: user, Language: 'en' } });

test('launch: identity beats saved edits', async () => {
  const manifest = {
    ...MANIFEST,
    nemir_settings_path: 'bin',
    file_overrides: [
      { path: 'bin/steam_settings/configs.user.ini', content: '[user::general]\naccount_name=Admin\naccount_steamid=1\nlanguage=french\n' },
      { path: 'bin\\nepice_settings\\NemirtingasEpicEmu.json', content: nemirJson({ UserName: 'Admin', EpicId: ADMIN_ID, ProductUserId: ADMIN_ID }) },
    ],
  };
  const w = world({ manifest });
  try {
    w.db.prepare("UPDATE users SET gbe_name = 'Neo', epic_name = 'Trin' WHERE id = 1").run();
    const steamId = w.db.prepare('SELECT steam_id FROM users WHERE id = 1').get().steam_id;
    const l = createLauncher(w.opts);
    await l.launch(APPID);
    assert.equal(w.fakeSpawn.calls.length, 1);
    const dir = path.join(w.install, 'bin', 'steam_settings');
    const ini = fs.readFileSync(path.join(dir, 'configs.user.ini'), 'utf8');
    assert.match(ini, /^account_name=Neo$/m);
    assert.match(ini, new RegExp(`^account_steamid=${steamId}$`, 'm'));
    assert.match(ini, /^language=french$/m);
    assert.doesNotMatch(ini, /Admin|account_steamid=1$/m);
    assert.equal(fs.readFileSync(path.join(dir, 'account_name.txt'), 'utf8'), 'Neo');
    assert.equal(fs.readFileSync(path.join(dir, 'user_steam_id.txt'), 'utf8'), steamId);
    const ids = w.db.prepare('SELECT epic_id, epic_product_id FROM game_identity WHERE appid = ?').get(APPID);
    assert.match(ids.epic_id, HEX);
    assert.notEqual(ids.epic_id, ADMIN_ID, "the admin's saved IDs are not adopted");
    const json = JSON.parse(fs.readFileSync(path.join(w.install, 'bin', 'nepice_settings', 'NemirtingasEpicEmu.json'), 'utf8'));
    assert.deepEqual(json, { EOSEmu: { User: { UserName: 'Trin', EpicId: ids.epic_id, ProductUserId: ids.epic_product_id }, Language: 'en' } });
    l.stop();
  } finally {
    w.cleanup();
  }
});

test("launch: a player's on-disk Epic IDs are kept over the admin's saved JSON", async () => {
  const C = 'c'.repeat(32);
  const D = 'd'.repeat(32);
  const rel = 'bin/nepice_settings/NemirtingasEpicEmu.json';
  const manifest = {
    ...MANIFEST,
    nemir_settings_path: 'bin',
    file_overrides: [{ path: rel, content: nemirJson({ UserName: 'Admin', EpicId: ADMIN_ID, ProductUserId: ADMIN_ID }) }],
  };
  const w = world({ manifest });
  try {
    const file = path.join(w.install, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, nemirJson({ UserName: 'Old', EpicId: C, ProductUserId: D }));
    assert.equal(w.db.prepare('SELECT 1 FROM game_identity WHERE appid = ?').get(APPID), undefined);
    const l = createLauncher(w.opts);
    await l.launch(APPID);
    assert.deepEqual(w.db.prepare('SELECT epic_id, epic_product_id FROM game_identity WHERE appid = ?').get(APPID), { epic_id: C, epic_product_id: D });
    const user = JSON.parse(fs.readFileSync(file, 'utf8')).EOSEmu.User;
    assert.deepEqual([user.EpicId, user.ProductUserId], [C, D]);
    l.stop();
  } finally {
    w.cleanup();
  }
});

test('launch: saved ini key beats player GBE setting; unreadable nemir json still launches', async () => {
  const manifest = {
    ...MANIFEST,
    nemir_settings_path: '.',
    file_overrides: [
      { path: 'bin/steam_settings/configs.main.ini', content: '[main::connectivity]\nlisten_port=1234\n' },
      { path: '../escape.ini', content: 'x=1' },
    ],
  };
  const w = world({ manifest, settings: { gbe_listen_port: '40000', gbe_show_console: '1' } });
  try {
    const junk = path.join(w.install, 'nepice_settings', 'NemirtingasEpicEmu.json');
    fs.mkdirSync(path.dirname(junk), { recursive: true });
    fs.writeFileSync(junk, '{oops');
    const l = createLauncher(w.opts);
    const r = await l.launch(APPID);
    assert.equal(r.name, 'Test Game');
    const main = fs.readFileSync(path.join(w.install, 'bin', 'steam_settings', 'configs.main.ini'), 'utf8');
    assert.match(main, /^listen_port=1234$/m);
    assert.doesNotMatch(main, /listen_port=40000/);
    assert.match(main, /^show_console=1$/m);
    assert.match(main, /^offline=0$/m);
    assert.equal(fs.readFileSync(junk, 'utf8'), '{oops');
    assert.equal(fs.existsSync(path.join(w.root, 'inst', 'escape.ini')), false);
    l.stop();
  } finally {
    w.cleanup();
  }
});

test('spawn failure -> 500 Failed to spawn process; no session, no notification', async () => {
  const w = world();
  try {
    const l = createLauncher({
      ...w.opts,
      spawnFn: () => { const c = new EventEmitter(); setImmediate(() => c.emit('error', new Error('EACCES'))); return c; },
    });
    await assert.rejects(l.launch(APPID), refused('Failed to spawn process', 500));
    assert.equal(l.running(), null);
    assert.equal(w.db.prepare("SELECT COUNT(*) c FROM notifications WHERE type = 'game_launched'").get().c, 0);
    assert.deepEqual(w.calls, []);
    const l2 = createLauncher({ ...w.opts, spawnFn: () => { throw new Error('boom'); } });
    await assert.rejects(l2.launch(APPID), refused('Failed to spawn process', 500));
  } finally {
    w.cleanup();
  }
});

// ---- real processes: Electron-as-node stand-ins ----------------------------------------------------

function standIn(ms, spawned) {
  return (exe, args, opts) => {
    const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`], {
      ...opts,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    if (spawned) spawned.push(child);
    return child;
  };
}

test('stand-in game: playtime +1 after exit, beacon/running_game/game_exited, hook once', async () => {
  const w = world();
  const hooks = [];
  try {
    const l = createLauncher({ ...w.opts, now: Date.now, spawnFn: standIn(1500), hooks: { onGameExit: (a, i) => hooks.push([a, i]) } });
    const before = Date.now();
    const r = await l.launch(APPID);
    assert.ok(r.pid > 0);
    assert.deepEqual(l.running(), { appid: APPID, name: 'Test Game', pid: r.pid });
    assert.deepEqual(w.calls, [[APPID, 'Test Game']]);
    assert.deepEqual(w.push.events.find((e) => e.type === 'running_game').data, { appid: APPID, name: 'Test Game' });
    assert.ok(await waitFor(() => w.push.events.some((e) => e.type === 'game_exited'), 15000));
    assert.ok(Date.now() - before >= 1400);
    const g = w.db.prepare('SELECT playtime_minutes p, last_played l FROM games WHERE appid = ?').get(APPID);
    assert.equal(g.p, 11);
    assert.ok(g.l >= Math.floor(before / 1000));
    assert.deepEqual(w.calls, [[APPID, 'Test Game'], [0, '']]);
    assert.deepEqual(w.push.events.filter((e) => e.type === 'running_game').map((e) => e.data), [{ appid: APPID, name: 'Test Game' }, null]);
    assert.deepEqual(w.push.events.find((e) => e.type === 'game_exited').data, { appid: APPID, minutes: 1 });
    assert.equal(hooks.length, 1);
    assert.equal(hooks[0][0], APPID);
    assert.equal(hooks[0][1].minutes, 1);
    assert.equal(l.running(), null);
  } finally {
    w.cleanup();
  }
});

test('wrapper stub exits at 0.5 s: the session follows the process it started until that one dies', async () => {
  const w = world();
  const spawned = [];
  let second;
  try {
    const l = createLauncher({
      ...w.opts,
      now: Date.now,
      spawnFn: standIn(500, spawned),
      findPids: async (installPath) => {
        assert.equal(installPath, w.install);
        if (second) return [];
        second = standIn(2000, spawned)('x', [], { stdio: 'ignore' });
        await new Promise((r) => second.once('spawn', r));
        return [second.pid];
      },
    });
    const t0 = Date.now();
    await l.launch(APPID);
    assert.ok(await waitFor(() => w.push.events.some((e) => e.type === 'game_exited'), 15000));
    const took = Date.now() - t0;
    assert.ok(took >= 2300, `session must outlive the stub, took ${took} ms`);
    assert.equal(w.db.prepare('SELECT playtime_minutes p FROM games WHERE appid = ?').get(APPID).p, 11);
    assert.equal(w.push.events.filter((e) => e.type === 'game_exited').length, 1);
  } finally {
    for (const c of spawned) try { c.kill(); } catch {}
    w.cleanup();
  }
});

test('double launch of one appid: one tracked session, accounted once, until the second process ends', async () => {
  const w = world();
  const hooks = [];
  const spawned = [];
  let n = 0;
  try {
    const l = createLauncher({
      ...w.opts,
      now: Date.now,
      spawnFn: (...a) => standIn(n++ === 0 ? 2500 : 8000, spawned)(...a),
      hooks: { onGameExit: (a, i) => hooks.push(i) },
    });
    const t0 = Date.now();
    const first = await l.launch(APPID);
    const second = await l.launch(APPID);
    assert.notEqual(first.pid, second.pid);
    assert.equal(l.running().pid, second.pid);
    await new Promise((r) => setTimeout(r, 1200)); // first process is gone, second still runs
    assert.equal(w.push.events.some((e) => e.type === 'game_exited'), false);
    assert.equal(l.running().pid, second.pid);
    assert.ok(await waitFor(() => w.push.events.some((e) => e.type === 'game_exited'), 15000));
    assert.ok(Date.now() - t0 >= 4900);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(w.push.events.filter((e) => e.type === 'game_exited').length, 1);
    assert.equal(hooks.length, 1);
    assert.equal(w.db.prepare('SELECT playtime_minutes p FROM games WHERE appid = ?').get(APPID).p, 11);
    assert.deepEqual(w.calls.at(-1), [0, '']);
  } finally {
    for (const c of spawned) try { c.kill(); } catch {}
    w.cleanup();
  }
});

test('stop() abandons sessions without accounting', async () => {
  const w = world();
  const spawned = [];
  try {
    const l = createLauncher({ ...w.opts, now: Date.now, spawnFn: standIn(6000, spawned) });
    await l.launch(APPID);
    l.stop();
    assert.equal(l.running(), null);
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(w.push.events.some((e) => e.type === 'game_exited'), false);
    assert.equal(w.db.prepare('SELECT playtime_minutes p FROM games WHERE appid = ?').get(APPID).p, 10);
  } finally {
    for (const c of spawned) try { c.kill(); } catch {}
    w.cleanup();
  }
});

test('two different games: ending one re-announces the other', async () => {
  const w = world();
  w.db.prepare("INSERT INTO games (appid, name, install_path, exe_path) VALUES ('2002', 'Other', ?, ?)").run(w.install, path.join(w.install, 'safe.exe'));
  const spawned = [];
  let n = 0;
  try {
    const l = createLauncher({ ...w.opts, now: Date.now, spawnFn: (...a) => standIn(n++ === 0 ? 300 : 5000, spawned)(...a) });
    await l.launch('2002');
    await l.launch(APPID);
    assert.ok(await waitFor(() => w.push.events.some((e) => e.type === 'game_exited' && e.data.appid === '2002'), 15000));
    assert.deepEqual(w.calls.at(-1), [APPID, 'Test Game']);
    assert.deepEqual(l.running().appid, APPID);
  } finally {
    for (const c of spawned) try { c.kill(); } catch {}
    w.cleanup();
  }
});

// ---- api/launch.php ------------------------------------------------------------------------------

test('api/launch: POST only, auth, appid, error mapping, success shape', async () => {
  const calls = [];
  const launcher = {
    launch: async (appid, o) => {
      calls.push([appid, o]);
      if (appid === 'gone') throw new LaunchError(404, 'Game not installed');
      if (appid === 'noexe') throw new LaunchError(404, 'Game executable not found');
      if (appid === 'spawn') throw new LaunchError(500, 'Failed to spawn process');
      if (appid === 'weird') throw new Error('disk on fire');
      return { pid: 1, primary: appid === 'p', name: 'Some Game' };
    },
  };
  let t = mk({ services: { launcher } });
  let res = await t.call('GET', '/api/launch.php');
  assert.equal(res.status, 405);
  assert.deepEqual(await res.json(), { success: false, error: 'POST required' });

  t = mk({ session: false, services: { launcher } });
  res = await t.call('POST', '/api/launch.php', { appid: '1' });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { success: false, error: 'Not authenticated' });
  res = await t.call('GET', '/api/launch.php');
  assert.equal(res.status, 405, '405 is checked before auth, as in PHP');

  t = mk({ services: { launcher } });
  for (const body of [{}, { appid: '   ' }, { appid: null }]) {
    res = await t.call('POST', '/api/launch.php', body);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { success: false, error: 'Missing appid' });
  }
  assert.equal(calls.length, 0);

  for (const [appid, status, error] of [
    ['gone', 404, 'Game not installed'], ['noexe', 404, 'Game executable not found'],
    ['spawn', 500, 'Failed to spawn process'], ['weird', 500, 'disk on fire'],
  ]) {
    res = await t.call('POST', '/api/launch.php', { appid });
    assert.equal(res.status, status, appid);
    assert.deepEqual(await res.json(), { success: false, error }, appid);
  }

  res = await t.call('POST', '/api/launch.php', { appid: ' p ', command_index: '1' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { success: true, primary: true, message: 'Launching Some Game' });
  assert.deepEqual(calls.at(-1), ['p', { commandIndex: 1, user: calls.at(-1)[1].user }]);
  assert.equal(calls.at(-1)[1].user.username, 'testuser');
  res = await t.call('POST', '/api/launch.php', { appid: 'q' });
  assert.deepEqual(await res.json(), { success: true, primary: false, message: 'Launching Some Game' });
  assert.equal(calls.at(-1)[1].commandIndex, -1);

  t = mk({ services: {} });
  res = await t.call('POST', '/api/launch.php', { appid: '1001' });
  assert.equal(res.status, 500);
});

test('api/launch end to end with the real launcher and a stub spawn', async () => {
  const w = world();
  try {
    const l = createLauncher(w.opts);
    const { call } = mk({ services: { launcher: l } });
    // the harness db is separate; run the same flow against w.db through an app on it
    const { createApp } = require('../core/protocol');
    const app = createApp({ db: w.db, services: { launcher: l } });
    const res = await app.fetch(new Request('fume://app/api/launch.php', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appid: APPID }),
    }));
    assert.equal(res.status, 401, 'seedDb users are not session-bound until session_user_id is set');
    require('../core/db').settingSet(w.db, 'session_user_id', '1');
    const ok = await app.fetch(new Request('fume://app/api/launch.php', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appid: APPID }),
    }));
    assert.deepEqual(await ok.json(), { success: true, primary: true, message: 'Launching Test Game' });
    assert.equal(w.fakeSpawn.calls.length, 1);
    l.stop();
    assert.ok(call);
  } finally {
    w.cleanup();
  }
});

test('launch: a Nemir folder that leads to no file is logged, an empty one is not', async () => {
  const log = () => fs.readFileSync(path.join(process.env.FUME_DATA_DIR, 'fume.log'), 'utf8');
  for (const [rel, warned] of [['', false], ['bin/epic ', true], ['nowhere', true]]) {
    const w = world({ manifest: { ...MANIFEST, nemir_settings_path: rel } });
    try {
      const before = log().length;
      const l = createLauncher(w.opts);
      await l.launch(APPID);
      assert.equal(/Epic identity not applied/.test(log().slice(before)), warned, JSON.stringify(rel));
      l.stop();
    } finally {
      w.cleanup();
    }
  }
});

test('a game whose update is unfinished cannot be launched', async () => {
  const w = world({ row: { incomplete: 1 } });
  try {
    await assert.rejects(createLauncher(w.opts).launch(APPID), refused('This game is still updating', 409));
    assert.equal(w.fakeSpawn.calls.length, 0);
  } finally {
    w.cleanup();
  }
});

const setOverrides = (db, o) => db.prepare('INSERT INTO game_gbe_settings (appid, overrides_json) VALUES (?, ?) ON CONFLICT(appid) DO UPDATE SET overrides_json = excluded.overrides_json').run(APPID, JSON.stringify(o));
const written = (w, name) => fs.readFileSync(path.join(w.dataDir, 'games', APPID, 'steam_settings', name), 'utf8');

test('per-game overrides beat the global settings and the profile', async () => {
  const w = world();
  try {
    setOverrides(w.db, {
      gbe_name: 'PerGame', steam_id: '76561198000000001', language: 'german', gbe_offline: '1',
      gbe_record_playtime: '0', gbe_listen_port: '50000', vpn_ips: '10.9.9.9',
    });
    const l = createLauncher(w.opts);
    await l.launch(APPID);
    assert.match(written(w, 'configs.user.ini'), /account_name=PerGame\naccount_steamid=76561198000000001\nlanguage=german\n/);
    const main = written(w, 'configs.main.ini');
    for (const line of ['offline=1', 'record_playtime=0', 'listen_port=50000']) assert.ok(main.includes('\n' + line + '\n'), line);
    assert.ok(written(w, 'custom_broadcasts.txt').includes('10.9.9.9'));
    l.stop();
  } finally {
    w.cleanup();
  }
});

test('an override can switch off what is on globally', async () => {
  const w = world();
  try {
    settingSet(w.db, 'gbe_offline', '1');
    w.db.prepare('INSERT INTO game_gbe_settings (appid, gbe_offline) VALUES (?, 1) ON CONFLICT(appid) DO UPDATE SET gbe_offline = 1').run(APPID);
    setOverrides(w.db, { gbe_offline: '0' });
    const l = createLauncher(w.opts);
    await l.launch(APPID);
    assert.ok(written(w, 'configs.main.ini').includes('\noffline=0\n'));
    l.stop();
  } finally {
    w.cleanup();
  }
});

test('a per-game override beats the admin\'s saved ini; a global setting does not', async () => {
  const file_overrides = [{ path: 'bin/steam_settings/configs.main.ini', content: '[main::connectivity]\nlisten_port=1234\noffline=1\n' }];
  const w = world({ manifest: { ...MANIFEST, file_overrides }, settings: { gbe_listen_port: '40000' } });
  try {
    setOverrides(w.db, { gbe_offline: '0' });
    const l = createLauncher(w.opts);
    await l.launch(APPID);
    const main = fs.readFileSync(path.join(w.install, 'bin', 'steam_settings', 'configs.main.ini'), 'utf8');
    assert.match(main, /^offline=0\r?$/m);
    assert.match(main, /^listen_port=1234\r?$/m);
    l.stop();
  } finally {
    w.cleanup();
  }
});
