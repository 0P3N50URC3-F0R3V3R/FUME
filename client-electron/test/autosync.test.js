'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAutoSync } = require('../core/autosync');

function fakeRemote(online) {
  const cbs = new Set();
  return { snapshot: () => ({ lastOnline: online }), onOnline: (cb) => { cbs.add(cb); return () => cbs.delete(cb); }, fire: () => cbs.forEach((cb) => cb()) };
}
const tick = () => new Promise((r) => setImmediate(r));

test('syncs at once when already online, and only once', async () => {
  const calls = [];
  const remote = fakeRemote(true);
  createAutoSync({ remote, enabled: () => true, call: async (p) => { calls.push(p); return { ok: true }; } });
  await tick();
  remote.fire();
  await tick();
  assert.deepEqual(calls, ['/api/sync_games.php', '/api/cache_metadata.php']);
});

test('waits for the server to come online', async () => {
  const calls = [];
  const remote = fakeRemote(false);
  createAutoSync({ remote, enabled: () => true, call: async (p) => { calls.push(p); return { ok: true }; } });
  await tick();
  assert.equal(calls.length, 0);
  remote.fire();
  await tick();
  assert.equal(calls.length, 2);
});

test('does nothing when disabled', async () => {
  const calls = [];
  const remote = fakeRemote(true);
  createAutoSync({ remote, enabled: () => false, call: async (p) => { calls.push(p); return { ok: true }; } });
  remote.fire();
  await tick();
  assert.equal(calls.length, 0);
});

test('a failed sync is retried on the next online transition', async () => {
  let ok = false;
  const calls = [];
  const remote = fakeRemote(true);
  createAutoSync({ remote, enabled: () => true, call: async (p) => { calls.push(p); return { ok }; } });
  await tick();
  ok = true;
  remote.fire();
  await tick();
  assert.deepEqual(calls, ['/api/sync_games.php', '/api/sync_games.php', '/api/cache_metadata.php']);
});
