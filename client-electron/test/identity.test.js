'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-gameid-log-'));

const { openDb } = require('../core/db');
const {
  playerNames, ensureGameIdentity, resetGameIdentity, setGameIdentity, applyGbeIdentity, nemirFile, applyNemirIdentity,
} = require('../game/identity');
const { removeTree } = require('../core/saferemove');
const { mk } = require('./helpers/harness');

const HEX = /^[0-9a-f]{32}$/;
const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const NEMIR = path.join('nepice_settings', 'NemirtingasEpicEmu.json');

function sandbox(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-gameid-'));
  t.after(() => removeTree(base));
  const root = path.join(base, 'game');
  fs.mkdirSync(root);
  return { base, root };
}

function put(root, rel, data) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  return p;
}

const nemirJson = (user, extra = {}) => JSON.stringify({ EOSEmu: { User: user, Language: 'en' }, ...extra }, null, 2);

test('player names fall back to the display name', () => {
  assert.deepEqual(playerNames({ username: 'u', persona_name: 'P', gbe_name: 'G', epic_name: 'E' }), { gbe: 'G', epic: 'E' });
  assert.deepEqual(playerNames({ username: 'u', persona_name: ' ', gbe_name: '', epic_name: null }), { gbe: 'u', epic: 'u' });
});

test('two installs get different ids; a row is never regenerated; reset changes both', () => {
  const db = openDb(':memory:');
  const one = ensureGameIdentity(db, '1');
  const two = ensureGameIdentity(db, '2');
  for (const id of [one.epic_id, one.epic_product_id, two.epic_id, two.epic_product_id]) assert.match(id, HEX);
  assert.notEqual(one.epic_id, one.epic_product_id);
  assert.notEqual(one.epic_id, two.epic_id);
  assert.deepEqual(ensureGameIdentity(db, '1'), one);
  const reset = resetGameIdentity(db, '1');
  assert.notEqual(reset.epic_id, one.epic_id);
  assert.notEqual(reset.epic_product_id, one.epic_product_id);
  assert.deepEqual(ensureGameIdentity(db, '1'), reset);
  assert.equal(setGameIdentity(db, '1', { epic_id: A, epic_product_id: B }), true);
  assert.deepEqual(ensureGameIdentity(db, '1'), { epic_id: A, epic_product_id: B });
  for (const bad of [{ epic_id: 'x', epic_product_id: B }, { epic_id: A, epic_product_id: B + '0' }, { epic_id: A }, null]) {
    assert.equal(setGameIdentity(db, '1', bad), false);
  }
  assert.deepEqual(ensureGameIdentity(db, '1'), { epic_id: A, epic_product_id: B });
  db.close();
});

test('ids are adopted from an existing file, junk is not', (t) => {
  const { root } = sandbox(t);
  const db = openDb(':memory:');
  const good = put(root, 'a.json', '\uFEFF' + nemirJson({ EpicId: A, ProductUserId: B.toUpperCase() }));
  assert.deepEqual(ensureGameIdentity(db, '1', { adoptFrom: good }), { epic_id: A, epic_product_id: B.toUpperCase() });
  const half = put(root, 'b.json', nemirJson({ EpicId: A, ProductUserId: 'zz' }));
  const ids = ensureGameIdentity(db, '2', { adoptFrom: half });
  assert.equal(ids.epic_id, A);
  assert.match(ids.epic_product_id, HEX);
  for (const [appid, file] of [['3', put(root, 'c.json', '{oops')], ['4', path.join(root, 'missing.json')], ['5', put(root, 'd.json', nemirJson({ EpicId: '' }))]]) {
    const got = ensureGameIdentity(db, appid, { adoptFrom: file });
    assert.match(got.epic_id, HEX, appid);
    assert.notEqual(got.epic_id, A);
  }
  const other = put(root, 'e.json', nemirJson({ EpicId: B, ProductUserId: B }));
  assert.deepEqual(ensureGameIdentity(db, '1', { adoptFrom: other }), { epic_id: A, epic_product_id: B.toUpperCase() }, 'existing row wins');
  db.close();
});

test('nemir patch keeps other keys and BOM; invalid json untouched', (t) => {
  const { root } = sandbox(t);
  const ids = { userName: 'Neo', epicId: A, productId: B };
  const file = put(root, NEMIR, '\uFEFF' + nemirJson({ UserName: 'Old', EpicId: '', Avatar: 'x' }, { Other: [1, 2] }).replace(/\n/g, '\r\n'));
  assert.equal(applyNemirIdentity(file, ids), true);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.startsWith('\uFEFF'));
  assert.match(text, /\r\n/);
  assert.deepEqual(JSON.parse(text.slice(1)), { EOSEmu: { User: { UserName: 'Neo', EpicId: A, Avatar: 'x', ProductUserId: B }, Language: 'en' }, Other: [1, 2] });

  const bare = put(root, 'bare.json', '{}');
  assert.equal(applyNemirIdentity(bare, ids), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(bare, 'utf8')), { EOSEmu: { User: { UserName: 'Neo', EpicId: A, ProductUserId: B } } });

  for (const junk of ['{oops', '[]', '{"EOSEmu": 3}', '{"EOSEmu": {"User": "x"}}']) {
    const p = put(root, 'junk.json', junk);
    assert.equal(applyNemirIdentity(p, ids), false, junk);
    assert.equal(fs.readFileSync(p, 'utf8'), junk);
  }
});

test('nemir file: contained, existing, archive root as "."', (t) => {
  const { base, root } = sandbox(t);
  assert.equal(nemirFile(root, 'bin'), null);
  const inBin = put(root, path.join('bin', 'x64', NEMIR), '{}');
  assert.equal(nemirFile(root, 'bin\\x64'), inBin);
  assert.equal(nemirFile(root, 'bin/x64/'), inBin);
  assert.equal(nemirFile(root, '.'), null);
  const top = put(root, NEMIR, '{}');
  assert.equal(nemirFile(root, '.'), top);
  put(base, path.join('outside', NEMIR), '{}');
  for (const rel of ['', '..\\outside', '../outside', 'C:\\x', null, undefined]) assert.equal(nemirFile(root, rel), null, String(rel));
  assert.equal(nemirFile('', '.'), null);
  fs.mkdirSync(path.join(root, 'dir', NEMIR), { recursive: true });
  assert.equal(nemirFile(root, 'dir'), null, 'a folder is not the file');
});

test('nemir file through a link is refused', (t) => {
  const { base, root } = sandbox(t);
  put(base, path.join('outside', NEMIR), '{}');
  try {
    fs.symlinkSync(path.join(base, 'outside'), path.join(root, 'linked'), 'junction');
  } catch {
    return t.skip('no junctions here');
  }
  assert.equal(nemirFile(root, 'linked'), null);
});

test('gbe identity: name and steam id over the existing ini; bad steam id leaves the id entries', (t) => {
  const { root } = sandbox(t);
  const ini = put(root, 'steam_settings/configs.user.ini', '[user::general]\r\naccount_name=Admin\r\nlanguage=french\r\n');
  applyGbeIdentity(root, { name: 'N\u00e9o\r\nx', steamId: '76561197960265729' });
  assert.equal(fs.readFileSync(ini, 'utf8'), '[user::general]\r\naccount_name=N\u00e9o x\r\nlanguage=french\r\naccount_steamid=76561197960265729\r\n');
  assert.equal(fs.readFileSync(path.join(root, 'steam_settings', 'account_name.txt'), 'utf8'), 'N\u00e9o x');
  assert.equal(fs.readFileSync(path.join(root, 'steam_settings', 'user_steam_id.txt'), 'utf8'), '76561197960265729');

  applyGbeIdentity(root, { name: 'Trin', steamId: 'junk' });
  assert.match(fs.readFileSync(ini, 'utf8'), /account_name=Trin\r\n[\s\S]*account_steamid=76561197960265729/);
  assert.equal(fs.readFileSync(path.join(root, 'steam_settings', 'user_steam_id.txt'), 'utf8'), '76561197960265729');

  const fresh = path.join(root, 'fresh');
  fs.mkdirSync(fresh);
  applyGbeIdentity(fresh, { name: 'A', steamId: '42' });
  assert.equal(fs.readFileSync(path.join(fresh, 'steam_settings', 'configs.user.ini'), 'utf8'), '[user::general]\naccount_name=A\naccount_steamid=42\n');
});

test('game_identity api: auth, reset, rejects non-hex', async (t) => {
  const { root } = sandbox(t);
  const { db, call } = mk();
  const URL = '/api/game_identity.php';
  put(root, NEMIR, nemirJson({ EpicId: A, ProductUserId: B }));
  db.prepare("UPDATE games SET install_path = ?, manifest_json = ? WHERE appid = '1001'").run(root, JSON.stringify({ nemir_settings_path: '.' }));

  const get = async (appid) => (await call('GET', `${URL}?appid=${appid}`)).json();
  assert.deepEqual(await get('1001'), { success: true, nemir: true, epic_id: A, epic_product_id: B });
  const plain = await get('1002');
  assert.equal(plain.success, true);
  assert.equal(plain.nemir, false);
  assert.equal((await call('GET', URL)).status, 400);

  const reset = await (await call('POST', URL, { appid: '1001', action: 'reset' })).json();
  assert.equal(reset.success, true);
  assert.match(reset.epic_id, HEX);
  assert.notEqual(reset.epic_id, A);
  assert.deepEqual(await get('1001'), { success: true, nemir: true, epic_id: reset.epic_id, epic_product_id: reset.epic_product_id });

  const bad = await call('POST', URL, { appid: '1001', epic_id: 'g'.repeat(32), epic_product_id: B });
  assert.equal(bad.status, 400);
  assert.equal((await get('1001')).epic_id, reset.epic_id);
  const ok = await (await call('POST', URL, { appid: '1001', epic_id: B, epic_product_id: A })).json();
  assert.deepEqual(ok, { success: true, epic_id: B, epic_product_id: A });

  assert.equal((await call('POST', '/api/game_uninstall.php', { appid: '1001' })).status, 200);
  assert.deepEqual(db.prepare("SELECT epic_id, epic_product_id FROM game_identity WHERE appid = '1001'").get(), { epic_id: B, epic_product_id: A });

  const anon = mk({ session: false });
  assert.equal((await anon.call('GET', `${URL}?appid=1001`)).status, 401);
  assert.equal((await anon.call('POST', URL, { appid: '1001', action: 'reset' })).status, 401);
});

test('the Properties dialog offers the Epic IDs only for Nemir games and confirms changes', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'gamelist.js'), 'utf8');
  assert.ok(src.includes('Epic emulator IDs'));
  assert.ok(src.includes('/api/game_identity.php'));
  assert.ok(src.includes("confirm('New Epic IDs: saves tied to the old IDs may not be picked up. Continue?')"));
});

test('applyGbeIdentity writes the txt files the old Goldberg reads', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-legacy-id-'));
  fs.mkdirSync(path.join(root, 'steam_settings', 'settings'), { recursive: true });
  applyGbeIdentity(root, { name: 'Ann', steamId: '76561199000000001', legacy: true });
  const read = (f) => fs.readFileSync(path.join(root, 'steam_settings', f), 'utf8');
  assert.equal(read('force_account_name.txt'), 'Ann');
  assert.equal(read('force_steamid.txt'), '76561199000000001');
  assert.equal(read('settings/account_name.txt'), 'Ann');
  assert.equal(read('settings/user_steam_id.txt'), '76561199000000001');
});
