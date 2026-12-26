'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { invalidOverride, gameOverrides } = require('../core/gameoverrides');
const { mk } = require('./helpers/harness');

const URL_ = '/api/game_settings.php?appid=1001';

test('overrides are saved, returned with the global values, and kept by a save that names none', async () => {
  const { db, call } = mk();
  assert.equal((await (await call('POST', URL_, { overrides: { gbe_offline: '1', gbe_name: 'G' } })).json()).success, true);
  await call('POST', URL_, { extra_args: '-x' });
  const got = await (await call('GET', URL_)).json();
  assert.deepEqual(got.overrides, { gbe_offline: '1', gbe_name: 'G' });
  assert.equal(got.globals.gbe_listen_port, '47584');
  await call('POST', URL_, { overrides: {} });
  assert.deepEqual(gameOverrides(db, '1001'), {});
});

test('old per-game port, offline and overlay rows count as overrides', async () => {
  const { db, call } = mk();
  await call('POST', URL_, { gbe_listen_port: 5000, gbe_offline: 1, disable_overlay: 0 });
  assert.deepEqual(gameOverrides(db, '1001'), { gbe_listen_port: '5000', gbe_offline: '1', gbe_disable_overlay: '1' });
  await call('POST', URL_, { disable_overlay: 1 });
  assert.deepEqual(gameOverrides(db, '1001'), { gbe_disable_overlay: '0' });
});

test('a bad override is refused and nothing is saved', async () => {
  const { db, call } = mk();
  db.prepare('DELETE FROM game_gbe_settings').run();
  for (const bad of [{ gbe_offline: 'yes' }, { gbe_listen_port: '80' }, { steam_id: '1' }, { emu_epic_id: 'zz' }, { gbe_name: 'a\nb' }, { server_url: 'x' }, { language: '../x' }]) {
    const res = await call('POST', URL_, { overrides: bad });
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(gameOverrides(db, '1001'), {});
  assert.equal(invalidOverride({ gbe_overlay_hook_delay: '1', vpn_ips: '10.0.0.1\n10.0.0.2', steam_id: '76561198000000001' }), null);
});
