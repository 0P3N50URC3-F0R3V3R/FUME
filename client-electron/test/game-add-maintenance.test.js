'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mk, fakeRemote } = require('./helpers/harness');

test('add to library names the maintenance instead of a missing game', async () => {
  const remote = fakeRemote();
  remote.request = async () => new Response(JSON.stringify({ success: false, maintenance: true, error: 'Back at 8' }), { status: 503 });
  const { call } = mk({ services: { remote } });
  const r = await call('POST', '/api/game_add.php', { appid: '70' });
  assert.equal(r.status, 503);
  assert.deepEqual(await r.json(), { success: false, error: 'Back at 8' });
});

test('add to library asks for a sign-in instead of naming a missing game', async () => {
  const remote = fakeRemote();
  remote.request = async () => new Response(JSON.stringify({ success: false, error: 'Sign in required' }), { status: 401 });
  const { call } = mk({ services: { remote } });
  const r = await call('POST', '/api/game_add.php', { appid: '70' });
  assert.equal(r.status, 401);
  assert.deepEqual(await r.json(), { success: false, error: 'Sign in required' });
});

test('the store asks for a sign-in instead of naming an unreachable server', async () => {
  const remote = fakeRemote();
  remote.request = async () => new Response(JSON.stringify({ success: false, error: 'Sign in required' }), { status: 401 });
  const { call } = mk({ services: { remote } });
  const r = await (await call('GET', '/api/store_list.php')).json();
  assert.deepEqual(r, { success: false, online: false, error: 'Sign in required' });
});
