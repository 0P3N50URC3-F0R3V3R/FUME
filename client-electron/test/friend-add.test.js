'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mk } = require('./helpers/harness');

test('friend_add accepts 1-20 digits only, and the page checks before sending', async () => {
  const { db, call } = mk();
  for (const bad of ['abc', '12a', '1'.repeat(21), '-1', '1 2']) {
    const res = await call('POST', '/api/friend_add.php', { steam_id: bad, display_name: 'X' });
    assert.equal(res.status, 400, bad);
    assert.equal((await res.json()).error, 'Steam ID must be 1-20 digits');
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM friends WHERE display_name = 'X'").get().n, 0);
  assert.equal((await call('POST', '/api/friend_add.php', { steam_id: ' 76561197960265999 ', display_name: 'X' })).status, 200);
  assert.ok((await (await call('GET', '/?page=friends')).text()).includes("window.fumeToast('Steam ID must be 1-20 digits', 'error')"));
});

test('profile_update never writes steam_id', async () => {
  const { db, call } = mk();
  const before = db.prepare('SELECT steam_id s FROM users WHERE id = 1').get().s;
  await call('POST', '/api/profile_update.php', { steam_id: 'abc', persona_name: 'P' });
  assert.equal(db.prepare('SELECT steam_id s FROM users WHERE id = 1').get().s, before);
});
