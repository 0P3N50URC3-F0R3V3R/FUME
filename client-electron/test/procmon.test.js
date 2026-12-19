'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-procmon-'));

const { openDb, settingGet } = require('../core/db');
const { watchSession, cimFindPids } = require('../game/procmon');
const { seedDb } = require('./helpers/seed');
const { fakePush } = require('./helpers/fake-server');

function env({ hooks } = {}) {
  const db = openDb(':memory:');
  seedDb(db);
  const calls = [];
  const beacon = { setRunningGame: (a, n) => calls.push(['beacon', a, n]) };
  const push = fakePush();
  let t = 1_700_000_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const child = Object.assign(new EventEmitter(), { pid: 4001, exitCode: null });
  const base = { pid: 4001, child, appid: '1001', name: 'Alpha Arena', installPath: 'C:\\FakeGames\\AlphaArena', db, beacon, push, now: clock.now, hooks, pollMs: 5, findPids: async () => [] };
  const game = () => db.prepare("SELECT playtime_minutes p, last_played l FROM games WHERE appid='1001'").get();
  return { db, calls, push, clock, child, base, game };
}
const types = (push) => push.events.map((e) => e.type);

test('start announces the game: beacon, running_game push, my_game setting', () => {
  const e = env();
  watchSession(e.base);
  assert.deepEqual(e.calls, [['beacon', '1001', 'Alpha Arena']]);
  assert.deepEqual(e.push.events.find((x) => x.type === 'running_game').data, { appid: '1001', name: 'Alpha Arena' });
  assert.equal(settingGet(e.db, 'current_game_appid', ''), '1001');
  assert.equal(settingGet(e.db, 'current_game_name', ''), 'Alpha Arena');
});

test('exit after 61 s adds ceil minutes, sets last_played, clears running state, runs the hook, then game_exited', async () => {
  const hookCalls = [];
  const e = env({ hooks: { onGameExit: async (appid, info) => { hookCalls.push([appid, info, types(e.push).slice()]); } } });
  const before = e.game().p;
  const w = watchSession(e.base);
  e.clock.advance(61_000);
  e.child.emit('exit', 0, null);
  const r = await w.done;
  assert.equal(r.minutes, 2);
  assert.equal(e.game().p, before + 2);
  assert.equal(e.game().l, Math.floor((1_700_000_000_000 + 61_000) / 1000));
  assert.deepEqual(e.calls, [['beacon', '1001', 'Alpha Arena'], ['beacon', 0, '']]);
  assert.deepEqual(e.push.events.map((x) => [x.type, x.data]).filter(([t]) => t !== 'notification'), [
    ['running_game', { appid: '1001', name: 'Alpha Arena' }],
    ['running_game', null],
    ['game_exited', { appid: '1001', minutes: 2 }],
  ]);
  assert.equal(settingGet(e.db, 'current_game_appid', ''), '0');
  assert.equal(hookCalls.length, 1);
  assert.equal(hookCalls[0][0], '1001');
  assert.deepEqual(hookCalls[0][1], { startedAt: 1_700_000_000_000, endedAt: 1_700_000_061_000, minutes: 2 });
  assert.ok(!hookCalls[0][2].includes('game_exited'), 'hook runs before game_exited');
});

test('a very short session still counts one minute; exit is only accounted once', async () => {
  const e = env();
  const before = e.game().p;
  const w = watchSession(e.base);
  e.clock.advance(3500); // not "quick": > 3 s
  e.child.emit('exit');
  e.child.emit('exit');
  const r = await w.done;
  assert.equal(r.minutes, 1);
  assert.equal(e.game().p, before + 1);
  assert.equal(e.push.events.filter((x) => x.type === 'game_exited').length, 1);
});

test('a hook that throws does not stop game_exited', async () => {
  const e = env({ hooks: { onGameExit: () => { throw new Error('boom'); } } });
  const w = watchSession(e.base);
  e.clock.advance(5000);
  e.child.emit('exit');
  await w.done;
  assert.deepEqual(e.push.events.find((x) => x.type === 'game_exited').data, { appid: '1001', minutes: 1 });
});

test('stop() cancels without accounting', async () => {
  let hooked = 0;
  const e = env({ hooks: { onGameExit: () => { hooked++; } } });
  const before = e.game().p;
  const w = watchSession(e.base);
  w.stop();
  e.clock.advance(120_000);
  e.child.emit('exit');
  await w.done;
  assert.equal(e.game().p, before);
  assert.equal(hooked, 0);
  assert.equal(e.push.events.some((x) => x.type === 'game_exited'), false);
});

test('quick exit with no sibling process ends the session right away', async () => {
  const found = [];
  const e = env();
  const w = watchSession({ ...e.base, findPids: async (p) => { found.push(p); return [4001]; } });
  e.clock.advance(500);
  e.child.emit('exit');
  const r = await w.done;
  assert.deepEqual(found, ['C:\\FakeGames\\AlphaArena']);
  assert.equal(r.minutes, 1);
});

test('quick exit follows a wrapper-started process until every followed pid is gone', async () => {
  const alive = new Set([7001, 7002]);
  const e = env();
  const w = watchSession({ ...e.base, findPids: async () => [7001, 7002, 4001], isAlive: (p) => alive.has(p) });
  e.clock.advance(400);
  e.child.emit('exit');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(e.push.events.some((x) => x.type === 'game_exited'), false, 'still running');
  alive.delete(7001);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(e.push.events.some((x) => x.type === 'game_exited'), false, 'one pid left');
  e.clock.advance(100_000);
  alive.delete(7002);
  const r = await w.done;
  assert.equal(r.minutes, 2);
});

test('exit after the 3 s window never scans for siblings', async () => {
  let scans = 0;
  const e = env();
  const w = watchSession({ ...e.base, findPids: async () => { scans++; return [9]; } });
  e.clock.advance(3000);
  e.child.emit('exit');
  await w.done;
  assert.equal(scans, 0);
});

test('a failing sibling scan ends the session', async () => {
  const e = env();
  const w = watchSession({ ...e.base, findPids: async () => { throw new Error('powershell missing'); } });
  e.clock.advance(100);
  e.child.emit('exit');
  assert.equal((await w.done).minutes, 1);
});

test('without a child object the pid is polled', async () => {
  const e = env();
  let up = true;
  const w = watchSession({ ...e.base, child: null, isAlive: () => up, findPids: async () => [] });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(e.push.events.some((x) => x.type === 'game_exited'), false);
  e.clock.advance(61_000);
  up = false;
  assert.equal((await w.done).minutes, 2);
});

test('a child that already exited when attached is handled', async () => {
  const e = env();
  e.child.exitCode = 0;
  e.clock.advance(0);
  const w = watchSession({ ...e.base, findPids: async () => [] });
  assert.equal((await w.done).minutes, 1);
});

test('startedAt override keeps accounting from the original launch (relaunch)', async () => {
  const e = env();
  const w = watchSession({ ...e.base, startedAt: 1_700_000_000_000 - 130_000 });
  e.child.emit('exit');
  assert.equal((await w.done).minutes, 3);
});

test('cimFindPids: passes the path via the environment, never in the script; parses pids', async () => {
  const seen = [];
  const execFileFn = (file, args, opts, cb) => {
    seen.push({ file, args, opts });
    cb(null, '123\r\n456\r\n\r\nnot-a-pid\r\n123\r\n', '');
  };
  const evil = "C:\\Games\\O'Brien $(calc)\\";
  const pids = await cimFindPids(evil, { execFileFn });
  assert.deepEqual(pids, [123, 456]);
  assert.equal(seen[0].file, 'powershell');
  assert.deepEqual(seen[0].args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.ok(!seen[0].args.join(' ').includes('calc'));
  assert.equal(seen[0].opts.env.FUME_INSTALL_PATH, evil);
  assert.equal(seen[0].opts.windowsHide, true);
  assert.match(seen[0].args[3], /Win32_Process/);
  assert.match(seen[0].args[3], /OrdinalIgnoreCase/);

  const ep = [];
  await cimFindPids('C:\\Games\\Foo', { execFileFn: (f, a, o, cb) => { ep.push(o.env.FUME_INSTALL_PATH); cb(null, '', ''); } });
  assert.deepEqual(ep, ['C:\\Games\\Foo\\'], 'trailing separator so Foo does not match Foobar');

  assert.deepEqual(await cimFindPids('C:\\x', { execFileFn: (f, a, o, cb) => cb(new Error('nope')) }), []);
});
