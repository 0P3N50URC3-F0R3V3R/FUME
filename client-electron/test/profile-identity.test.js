'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-identity-log-'));

const { openDb, activeUser } = require('../core/db');
const { writeGbeSettings } = require('../core/gbe_settings');
const { CASES, APPID, buildCase, seedCase } = require('../scripts/lib/gbe-cases');
const { mk } = require('./helpers/harness');

const URL = '/api/profile_update.php';
const me = (db) => db.prepare('SELECT * FROM users WHERE id=1').get();
const other = (db, steamId) =>
  db.prepare("INSERT INTO users (id, username, password_hash, steam_id) VALUES (2, 'two', 'x', ?)").run(steamId);

test('steam id and emulator names are saved', async () => {
  const { db, call } = mk();
  const res = await call('POST', URL, { steam_id: '76561198000000001', gbe_name: ' Neo\r\n', epic_name: 'Trin' });
  assert.deepEqual(await res.json(), { success: true });
  const u = me(db);
  assert.deepEqual([u.steam_id, u.gbe_name, u.epic_name], ['76561198000000001', 'Neo', 'Trin']);
});

test('emulator names lose line breaks, are capped at 64 characters and can be cleared', async () => {
  const { db, call } = mk();
  await call('POST', URL, { gbe_name: 'a\r\nb' + 'x'.repeat(80), epic_name: ' c\nd ' });
  assert.equal(me(db).gbe_name, 'ab' + 'x'.repeat(62));
  assert.equal(me(db).epic_name, 'cd');
  await call('POST', URL, { gbe_name: '', epic_name: '  ' });
  assert.deepEqual([me(db).gbe_name, me(db).epic_name], ['', '']);
});

test('steam id range limits are inclusive', async () => {
  const { db, call } = mk();
  for (const id of ['76561202255233023', '76561197960265729']) {
    assert.equal((await call('POST', URL, { steam_id: id })).status, 200);
    assert.equal(me(db).steam_id, id);
  }
});

test('bad or taken steam id is refused and nothing changes', async () => {
  const { db, call } = mk();
  other(db, '76561198000000002');
  const before = me(db);
  const bad = ['123', '', '76561197960265728', '76561202255233024', '7656119800000000x', '076561198000000001'];
  for (const steam_id of bad) {
    const res = await call('POST', URL, { steam_id, gbe_name: 'Neo', persona_name: 'Changed' });
    assert.equal(res.status, 400, steam_id);
    assert.deepEqual(await res.json(), { success: false, error: 'Steam ID must be a 17-digit SteamID64' });
  }
  const res = await call('POST', URL, { steam_id: '76561198000000002', gbe_name: 'Neo' });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { success: false, error: 'Steam ID already used' });
  assert.deepEqual(me(db), before);
});

test('an unchanged legacy steam id is accepted as is', async () => {
  const { db, call } = mk();
  db.prepare("UPDATE users SET steam_id = '42' WHERE id = 1").run();
  assert.equal((await call('POST', URL, { steam_id: '42', gbe_name: 'Neo' })).status, 200);
  assert.deepEqual([me(db).steam_id, me(db).gbe_name], ['42', 'Neo']);
  db.prepare('UPDATE users SET steam_id = NULL WHERE id = 1').run();
  assert.equal((await call('POST', URL, { steam_id: '' })).status, 200);
  assert.equal(me(db).steam_id, null);
});

test('game_identity stores one row per appid', () => {
  const db = openDb(':memory:');
  try {
    db.prepare("INSERT INTO game_identity (appid, epic_id, epic_product_id) VALUES ('7', 'e', 'p')").run();
    assert.throws(() => db.prepare("INSERT INTO game_identity (appid) VALUES ('7')").run(), /UNIQUE/);
  } finally {
    db.close();
  }
});

test('writeGbeSettings prefers gbe_name', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-identity-'));
  const c = CASES[0];
  const p = buildCase(root, c);
  const db = openDb(':memory:');
  seedCase(db, c, p);
  const game = { ...db.prepare('SELECT * FROM games WHERE appid = ?').get(APPID), exe_path: p.exePath };
  const run = (gbe_name) => {
    const user = { ...activeUser(db), persona_name: 'Persona', gbe_name };
    const base = writeGbeSettings({ game, user, vpnIps: '', opts: {}, db, dataDir: p.dataDir, gbeDir: p.gbeDir });
    return ['configs.user.ini', 'account_name.txt'].map((f) => fs.readFileSync(path.join(base, f), 'utf8'));
  };
  try {
    let [ini, name] = run('Neo');
    assert.match(ini, /^account_name=Neo$/m);
    assert.equal(name, 'Neo');
    [ini, name] = run('');
    assert.match(ini, /^account_name=Persona$/m);
    assert.equal(name, 'Persona');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('profile page: emulator identity section', async () => {
  const { db, call } = mk();
  db.prepare("UPDATE users SET gbe_name = 'N\"eo', epic_name = '' WHERE id = 1").run();
  const page = await (await call('GET', '/?page=profile')).text();
  assert.ok(page.includes('Emulator identity'));
  assert.match(page, /<input[^>]*name="steam_id"[^>]*id="steam-id-field"/);
  assert.doesNotMatch(page, /<input[^>]*name="steam_id"[^>]*readonly/);
  const persona = me(db).persona_name;
  assert.ok(page.includes(`name="gbe_name" class="fume-input" maxlength="64" value="N&quot;eo" placeholder="${persona}"`));
  assert.ok(page.includes(`name="epic_name" class="fume-input" maxlength="64" value="" placeholder="${persona}"`));
});

async function submitProfile(steamId, answer) {
  const page = await (await mk().call('GET', '/?page=profile')).text();
  const code = [...page.matchAll(/<script nonce="[^"]*">([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes('randomize-id'));
  const els = new Map();
  const get = (id) => {
    if (!els.has(id)) {
      const el = { value: '', defaultValue: '', listeners: {}, addEventListener: (t, fn) => { el.listeners[t] = fn; } };
      els.set(id, el);
    }
    return els.get(id);
  };
  const field = get('steam-id-field');
  field.defaultValue = '76561197960265729';
  field.value = steamId;
  const asked = [];
  const sent = [];
  vm.runInNewContext(code, {
    document: { getElementById: get },
    window: { fumeToast() {} },
    confirm: (m) => { asked.push(m); return answer; },
    fetch: async (url) => { sent.push(url); return { json: async () => ({ success: false }) }; },
    FormData: class { entries() { return [['steam_id', field.value]]; } },
  });
  await get('profile-form').listeners.submit({ preventDefault() {}, target: {} });
  return { asked, sent, field, get };
}

test('profile page: a changed Steam ID is confirmed before saving', async () => {
  let r = await submitProfile('76561197960265729', false);
  assert.deepEqual([r.asked.length, r.sent.length], [0, 1]);
  r = await submitProfile('76561198000000001', false);
  assert.deepEqual([r.asked, r.sent.length], [['Changing the Steam ID: saves tied to the old ID may not be picked up. Continue?'], 0]);
  r = await submitProfile('76561198000000001', true);
  assert.deepEqual([r.asked.length, r.sent.length], [1, 1]);
});

test('profile page: Randomize yields an id the server accepts', async () => {
  const { field, get } = await submitProfile('76561197960265729', true);
  const { db, call } = mk();
  for (let i = 0; i < 20; i++) {
    get('randomize-id').listeners.click();
    assert.equal((await call('POST', URL, { steam_id: field.value })).status, 200, field.value);
    assert.equal(me(db).steam_id, field.value);
  }
});
