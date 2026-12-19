'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { placeholderValues, expandPlaceholders, ubiId } = require('../core/placeholders');
const { applyOverrides } = require('../game/overrides');

const vars = placeholderValues({ names: { gbe: 'Pit' }, steamId: '76561198000000001', epic: { epic_id: 'e'.repeat(32), epic_product_id: 'p'.repeat(32) } });

test('names are replaced, unknown ones stay', () => {
  assert.equal(expandPlaceholders('n={PlayerName} s={PlayerSteamID} x={Other}', vars), 'n=Pit s=76561198000000001 x={Other}');
  assert.equal(expandPlaceholders('{EpicUID}/{EpicPID}', vars), 'e'.repeat(32) + '/' + 'p'.repeat(32));
});

test('the Ubisoft id is a stable GUID per player', () => {
  assert.match(ubiId('1'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(ubiId('1'), ubiId('1'));
  assert.notEqual(ubiId('1'), ubiId('2'));
});

test('a saved file gets the values, also over a read-only file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-ph-'));
  const file = path.join(root, 'game.ini');
  fs.writeFileSync(file, 'old');
  fs.chmodSync(file, 0o444);
  const r = applyOverrides(root, [{ path: 'game.ini', content: 'Name={PlayerName}\nUbi={UBIID}\n' }], { vars });
  assert.deepEqual(r.skipped, []);
  assert.equal(fs.readFileSync(file, 'utf8'), `Name=Pit\nUbi=${vars.UBIID}\n`);
  fs.chmodSync(file, 0o666);
  fs.rmSync(root, { recursive: true, force: true });
});
