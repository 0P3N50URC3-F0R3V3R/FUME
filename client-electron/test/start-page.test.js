'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mk } = require('./helpers/harness');
const { settingSet } = require('../core/db');
const bcrypt = require('../core/bcrypt');

const save = async (call, start_page) => (await call('POST', '/api/settings_save.php', { start_page })).json();

test('the client opens on the library until another start page is chosen', async () => {
  const { call } = mk();
  assert.equal((await call('GET', '/')).status, 200);
  assert.match(await (await call('GET', '/?page=settings')).text(), /<select name="start_page"[\s\S]*?value="library"\s+selected/);

  assert.equal((await save(call, 'store')).success, true);
  const start = await call('GET', '/');
  assert.equal(start.status, 302);
  assert.match(start.headers.get('Location'), /\?page=store$/);
  assert.match(await (await call('GET', '/?page=settings')).text(), /value="store"\s+selected/);
  assert.equal((await call('GET', '/?page=library')).status, 200);
});

test('only the offered pages can be the start page', async () => {
  const { call } = mk();
  for (const bad of ['logout', 'login', 'settings', 'nope']) assert.equal((await save(call, bad)).success, false, bad);
  assert.equal((await call('GET', '/')).status, 200);
});

test('signing in goes to the start page', async () => {
  const { db, call } = mk({ session: false });
  db.prepare('UPDATE users SET password_hash = ?').run(bcrypt.hash('test1234'));
  settingSet(db, 'start_page', 'community');
  const form = new URLSearchParams({ username: 'testuser', password: 'test1234' }).toString();
  const r = await call('POST', '/?page=login', form, { 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.match(r.headers.get('Location'), /\?page=community$/);
});
