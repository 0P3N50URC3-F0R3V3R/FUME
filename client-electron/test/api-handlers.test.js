'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-handlers-'));
const DATA = process.env.FUME_DATA_DIR;

const { settingGet, settingSet } = require('../core/db');
const { mk } = require('./helpers/harness');

const tmpDir = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

// ---- app_setting / settings_save ------------------------------------------------

test('app_setting: no auth needed, NULL value reads as "" ', async () => {
  const { db, call } = mk({ session: false });
  db.prepare('INSERT INTO app_settings (key, value) VALUES (?, NULL)').run('nullkey');
  assert.deepEqual(await (await call('GET', '/api/app_setting.php?key=nullkey')).json(), { key: 'nullkey', value: '' });
  settingSet(db, 'theme', 'light');
  assert.deepEqual(await (await call('GET', '/api/app_setting.php?key=%20theme%20')).json(), { key: 'theme', value: 'light' });
});

test('settings_save: method, auth, empty and whitelist', async () => {
  let t = mk();
  let res = await t.call('GET', '/api/settings_save.php');
  assert.equal(res.status, 405);
  assert.deepEqual(await res.json(), { success: false, error: 'POST required' });

  t = mk({ session: false });
  res = await t.call('POST', '/api/settings_save.php', { theme: 'x' });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { success: false, error: 'Not authenticated' });

  t = mk();
  res = await t.call('POST', '/api/settings_save.php', {});
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { success: false, error: 'No settings provided' });

  res = await t.call('POST', '/api/settings_save.php', {
    theme: 'light', dev_mode: true, gbe_listen_port: 47999, language: null, evil_key: 'x', session_user_id: '99', max_simultaneous_dl: 3,
  });
  assert.deepEqual(await res.json(), { success: true });
  assert.equal(settingGet(t.db, 'theme', ''), 'light');
  assert.equal(settingGet(t.db, 'dev_mode', ''), '1');
  assert.equal(settingGet(t.db, 'gbe_listen_port', ''), '47999');
  assert.equal(settingGet(t.db, 'language', 'unset'), '');
  assert.equal(settingGet(t.db, 'max_simultaneous_dl', ''), '');
  assert.equal(settingGet(t.db, 'evil_key', 'absent'), 'absent');
  assert.equal(settingGet(t.db, 'session_user_id', ''), '1');
});

test('settings_save: accepts form-encoded bodies; download_path is not one of its keys', async () => {
  const { db, call } = mk();
  const res = await call('POST', '/api/settings_save.php', 'download_path=D%3A%5CGames&theme=light&language=german', { 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.deepEqual(await res.json(), { success: true });
  assert.equal(settingGet(db, 'download_path', ''), 'C:\\Games');
  assert.equal(settingGet(db, 'language', ''), 'german');
});

// ---- profile_update --------------------------------------------------------------

test('profile_update: field updates, validation, auth', async () => {
  let t = mk({ session: false });
  let res = await t.call('POST', '/api/profile_update.php', { persona_name: 'x' });
  assert.equal(res.status, 401);

  t = mk();
  res = await t.call('GET', '/api/profile_update.php');
  assert.equal(res.status, 405);

  res = await t.call('POST', '/api/profile_update.php', { password_hash: 'pwn', is_active: 0 });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { success: false, error: 'No fields to update' });

  res = await t.call('POST', '/api/profile_update.php', { persona_name: 'New Name', email: null, vpn_ips: 5, password_hash: 'pwn' });
  assert.deepEqual(await res.json(), { success: true });
  const u = t.db.prepare('SELECT * FROM users WHERE id = 1').get();
  assert.equal(u.persona_name, 'New Name');
  assert.equal(u.email, '');
  assert.equal(u.vpn_ips, '5');
  assert.equal(u.password_hash, 'x-not-a-real-hash');
});

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082',
  'hex'
);

test('profile_update: avatar upload writes data/users/<name>/avatar.png and serves via data route', async () => {
  const t = mk();
  const fd = new FormData();
  fd.append('avatar', new Blob([PNG], { type: 'image/png' }), 'me.png');
  let res = await t.call('POST', '/api/profile_update.php', fd);
  assert.deepEqual(await res.json(), { success: true, avatar: '/data_proxy.php?type=avatar&u=testuser' });
  const dst = path.join(DATA, 'users', 'testuser', 'avatar.png');
  assert.deepEqual(fs.readFileSync(dst), PNG);
  assert.equal(t.db.prepare('SELECT avatar_path FROM users WHERE id = 1').get().avatar_path, dst);
  res = await t.call('GET', '/data_proxy.php?type=avatar&u=testuser');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);

  const bad = new FormData();
  bad.append('avatar', new Blob([Buffer.from('this is definitely not an image')]), 'x.png');
  res = await t.call('POST', '/api/profile_update.php', bad);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { success: false, error: 'Invalid image file' });
});

test('profile_update: multipart text fields work without a file', async () => {
  const t = mk();
  const fd = new FormData();
  fd.append('persona_name', 'FormName');
  const res = await t.call('POST', '/api/profile_update.php', fd);
  assert.deepEqual(await res.json(), { success: true });
  assert.equal(t.db.prepare('SELECT persona_name FROM users WHERE id = 1').get().persona_name, 'FormName');
});

// ---- me --------------------------------------------------------------------------

test('me: nulls when no active user', async () => {
  const { call } = mk({ seed: false, session: false });
  assert.deepEqual(await (await call('GET', '/api/me.php')).json(), { steam_id: null, username: null, persona_name: null });
});

// ---- games / installed_games ------------------------------------------------------

test('games: ordering (last_played desc, NULLs last) and hidden filter', async () => {
  const { call } = mk();
  const names = async (q) => (await (await call('GET', '/api/games.php' + q)).json()).games.map((g) => g.name);
  assert.deepEqual(await names(''), ['Alpha Arena', 'beta Racing']);
  assert.deepEqual(await names('?show_hidden=1'), ['Alpha Arena', 'beta Racing', 'Gamma Hidden']);
  assert.deepEqual(await names('?show_hidden=0'), ['Alpha Arena', 'beta Racing']);
});

test('games: appid is url-encoded like urlencode()', async () => {
  const { db, call } = mk();
  db.prepare("INSERT INTO games (appid, name) VALUES ('a b&c', 'Odd')").run();
  const g = (await (await call('GET', '/api/games.php?appid=' + encodeURIComponent('a b&c'))).json()).games[0];
  assert.equal(g.cover_url, '/data_proxy.php?type=cover&appid=a+b%26c');
  assert.equal(g.playtime_formatted, '0m');
});

test('installed_games: excludes hidden and games without exe', async () => {
  const { db, call } = mk({ session: false });
  db.prepare("INSERT INTO games (appid, name, exe_path, hidden) VALUES ('7', 'NoHide', '', 0)").run();
  const body = await (await call('GET', '/api/installed_games.php')).json();
  assert.deepEqual(body.games.map((g) => g.appid), ['1001', '1002']);
});

// ---- game_settings ----------------------------------------------------------------

test('game_settings POST: upsert, coercions, auth, appid, method', async () => {
  let t = mk({ session: false });
  assert.equal((await t.call('POST', '/api/game_settings.php?appid=1', {})).status, 401);

  t = mk();
  assert.equal((await t.call('POST', '/api/game_settings.php', {})).status, 400);
  let res = await t.call('DELETE', '/api/game_settings.php?appid=1001');
  assert.equal(res.status, 405);
  assert.deepEqual(await res.json(), { success: false, error: 'Method not allowed' });

  res = await t.call('POST', '/api/game_settings.php?appid=1001', {
    launch_preset: '  p ', extra_args: ' -x ', dlc_enabled: { 7: true }, gbe_listen_port: '47600abc', gbe_offline: 'yes', disable_overlay: 1,
  });
  assert.deepEqual(await res.json(), { success: true });
  let row = t.db.prepare("SELECT * FROM game_gbe_settings WHERE appid = '1001'").get();
  assert.equal(row.launch_preset, 'p');
  assert.equal(row.extra_args, '-x');
  assert.deepEqual(JSON.parse(row.dlc_enabled_json), { 7: true });
  assert.equal(row.gbe_listen_port, 47600);
  assert.equal(row.gbe_offline, 1);
  assert.equal(row.disable_overlay, 1);
  assert.ok(row.updated_at > 1700000000);

  await t.call('POST', '/api/game_settings.php?appid=2222', { dlc_enabled: 'nope', gbe_offline: '0' });
  row = t.db.prepare("SELECT * FROM game_gbe_settings WHERE appid = '2222'").get();
  assert.equal(row.dlc_enabled_json, '[]');
  assert.equal(row.gbe_offline, 0);
  assert.equal(row.disable_overlay, -1);
  assert.equal(row.gbe_listen_port, 0);
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM game_gbe_settings').get().n, 2);
});

// ---- game_hide / uninstall / delete ----------------------------------------------

test('game_hide: toggles by appid; validation', async () => {
  const { db, call } = mk();
  assert.equal((await call('GET', '/api/game_hide.php')).status, 405);
  let res = await call('POST', '/api/game_hide.php', { hidden: 1 });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { success: false, error: 'Missing appid' });
  res = await call('POST', '/api/game_hide.php', { appid: '1001', hidden: '1' });
  assert.deepEqual(await res.json(), { success: true });
  assert.equal(db.prepare("SELECT hidden FROM games WHERE appid='1001'").get().hidden, 1);
  await call('POST', '/api/game_hide.php', { appid: '1003' });
  assert.equal(db.prepare("SELECT hidden FROM games WHERE appid='1003'").get().hidden, 0);
  assert.equal(db.prepare("SELECT hidden FROM games WHERE appid='1002'").get().hidden, 0);
  const t2 = mk({ session: false });
  assert.equal((await t2.call('POST', '/api/game_hide.php', { appid: '1001' })).status, 401);
});

test('game_uninstall: removes rows only, never touches disk', async () => {
  const dir = tmpDir('fume-un-');
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'x');
  const { db, call } = mk();
  db.prepare("UPDATE games SET install_path = ? WHERE appid = '1001'").run(dir);
  assert.equal((await call('GET', '/api/game_uninstall.php')).status, 405);
  assert.equal((await call('POST', '/api/game_uninstall.php', {})).status, 400);
  const res = await call('POST', '/api/game_uninstall.php', { appid: '1001' });
  assert.deepEqual(await res.json(), { success: true });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM games WHERE appid='1001'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM game_gbe_settings WHERE appid='1001'").get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM games').get().n, 2);
  assert.ok(fs.existsSync(path.join(dir, 'keep.txt')));
});

test('game_delete: removes install dir recursively plus rows', async () => {
  const root = tmpDir('fume-del-');
  const install = path.join(root, 'Games', 'Alpha');
  fs.mkdirSync(path.join(install, 'sub', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(install, 'a.exe'), 'x');
  fs.writeFileSync(path.join(install, 'sub', 'deep', 'b.dat'), 'y');
  const sibling = path.join(root, 'Games', 'Other');
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, 'safe.txt'), 'z');

  const { db, call } = mk();
  settingSet(db, 'download_path', path.join(root, 'Games'));
  db.prepare("UPDATE games SET install_path = ? WHERE appid = '1001'").run(install + '  ');
  const res = await call('POST', '/api/game_delete.php', { appid: '1001' });
  assert.deepEqual(await res.json(), { success: true, files_deleted: true, path: install });
  assert.equal(fs.existsSync(install), false);
  assert.ok(fs.existsSync(path.join(sibling, 'safe.txt')));
  assert.equal(db.prepare("SELECT install_path FROM games WHERE appid='1001'").get().install_path, '');
});

test('game_delete: missing dir / unknown appid still succeed; validation', async () => {
  const { db, call } = mk();
  assert.equal((await call('GET', '/api/game_delete.php')).status, 405);
  assert.equal((await call('POST', '/api/game_delete.php', {})).status, 400);
  // seeded install paths do not exist on disk
  let res = await call('POST', '/api/game_delete.php', { appid: '1002' });
  assert.deepEqual(await res.json(), { success: true, files_deleted: false, path: 'C:\\FakeGames\\BetaRacing' });
  assert.equal(db.prepare("SELECT install_path FROM games WHERE appid='1002'").get().install_path, '');
  res = await call('POST', '/api/game_delete.php', { appid: 'nope' });
  assert.deepEqual(await res.json(), { success: true, files_deleted: false, path: '' });
  const t2 = mk({ session: false });
  assert.equal((await t2.call('POST', '/api/game_delete.php', { appid: '1001' })).status, 401);
});

test('game_delete guard: refuses download_path; DB rows still removed', async () => {
  const root = tmpDir('fume-guard-');
  const dl = path.join(root, 'Games');
  fs.mkdirSync(dl);
  fs.writeFileSync(path.join(dl, 'precious.txt'), 'x');
  const { db, call } = mk();
  settingSet(db, 'download_path', dl);
  db.prepare("UPDATE games SET install_path = ? WHERE appid = '1001'").run(dl);
  const res = await call('POST', '/api/game_delete.php', { appid: '1001' });
  assert.deepEqual(await res.json(), { success: true, files_deleted: false, path: dl, refused: true });
  assert.ok(fs.existsSync(path.join(dl, 'precious.txt')));
  assert.equal(db.prepare("SELECT install_path FROM games WHERE appid='1001'").get().install_path, '');
});

// ---- logs_tail --------------------------------------------------------------------

test('logs_tail: auth, missing file, tail clamp, clear', async () => {
  const logPath = path.join(DATA, 'fume.log');
  const t2 = mk({ session: false });
  assert.equal((await t2.call('GET', '/api/logs_tail.php')).status, 401);

  const { call } = mk();
  fs.rmSync(logPath, { force: true });
  assert.deepEqual(await (await call('GET', '/api/logs_tail.php')).json(), { success: true, lines: [] });

  fs.writeFileSync(logPath, Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\r\n') + '\r\n\r\n');
  let body = await (await call('GET', '/api/logs_tail.php')).json();
  assert.equal(body.total, 300);
  assert.equal(body.lines.length, 200);
  assert.equal(body.lines[0], 'line 100');
  assert.equal(body.lines.at(-1), 'line 299');
  body = await (await call('GET', '/api/logs_tail.php?lines=1')).json();
  assert.equal(body.lines.length, 50);
  body = await (await call('GET', '/api/logs_tail.php?lines=999999')).json();
  assert.equal(body.lines.length, 300);

  assert.deepEqual(await (await call('GET', '/api/logs_tail.php?clear=1')).json(), { success: true, lines: [] });
  assert.equal(fs.readFileSync(logPath, 'utf8'), '');
  body = await (await call('GET', '/api/logs_tail.php')).json();
  assert.deepEqual(body, { success: true, lines: [], total: 0 });
});

test('game_folder: opens the install folder of an installed game and nothing else', async () => {
  const opened = [];
  const db = require('../core/db').openDb(':memory:');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-folder-'));
  db.prepare("INSERT INTO games (appid, name, install_path) VALUES ('1', 'A', ?)").run(dir);
  db.prepare("INSERT INTO games (appid, name, install_path) VALUES ('2', 'B', ?)").run(__filename);
  const ctx = (appid) => ({ req: { method: 'POST' }, user: {}, db, body: { appid }, services: { desktop: { openFolder: async (d) => { opened.push(d); return ''; } } } });
  let handler;
  require('../api/game_folder').register({ add: (_m, _p, h) => { handler = h; } });
  assert.deepEqual((await handler(ctx('1'))).json, { success: true });
  assert.equal((await handler(ctx('2'))).status, 404);
  assert.equal((await handler(ctx('3'))).status, 404);
  assert.deepEqual(opened, [dir]);
});

test('game_delete refuses a running game; delete and uninstall cancel its download first', async () => {
  const cancelled = [];
  let running = true;
  const t = mk({ services: { launcher: { isRunning: () => running }, downloader: { cancelApp: async (a) => cancelled.push(a) } } });
  assert.equal((await t.call('POST', '/api/game_delete.php', { appid: '1001' })).status, 409);
  assert.ok(t.db.prepare("SELECT 1 FROM games WHERE appid = '1001'").get());
  running = false;
  assert.equal((await t.call('POST', '/api/game_delete.php', { appid: '1001' })).status, 200);
  assert.equal((await t.call('POST', '/api/game_uninstall.php', { appid: '1002' })).status, 200);
  assert.deepEqual(cancelled, ['1001', '1002']);
});

test('download refuses to update a running game', async () => {
  const t = mk({ services: { downloader: { enqueue: async () => ({ id: 1 }) }, launcher: { isRunning: () => true } } });
  assert.equal((await t.call('POST', '/api/download.php', { appid: '1001' })).status, 423);
});

test('game_delete runs beside the app: the loop stays free, the game is locked, junctions are not followed', async () => {
  const { removeTreeAsync } = require('../core/saferemove');
  const deleting = require('../core/deleting');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-rm-'));
  const outside = path.join(root, 'outside');
  const game = path.join(root, 'game');
  fs.mkdirSync(path.join(game, 'sub', 'deep'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep'), 'x');
  fs.symlinkSync(outside, path.join(game, 'sub', 'link'), 'junction');
  for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(game, 'sub', `f${i}`), 'x');
  fs.writeFileSync(path.join(game, 'sub', 'deep', 'ro'), 'x');
  fs.chmodSync(path.join(game, 'sub', 'deep', 'ro'), 0o444);
  let turned = false;
  setImmediate(() => { turned = true; });
  await removeTreeAsync(game);
  assert.equal(turned, true);
  assert.equal(fs.existsSync(game), false);
  assert.equal(fs.readFileSync(path.join(outside, 'keep'), 'utf8'), 'x');
  await removeTreeAsync(game);
  fs.rmSync(root, { recursive: true, force: true });

  const t = mk({ services: { launcher: { isRunning: () => false }, downloader: { cancelApp: async () => {} } } });
  deleting.add('1001');
  try {
    assert.equal((await t.call('POST', '/api/game_delete.php', { appid: '1001' })).status, 409);
    assert.equal((await t.call('POST', '/api/download.php', { appid: '1001' })).status, 409);
  } finally {
    deleting.delete('1001');
  }
  assert.equal((await t.call('POST', '/api/game_delete.php', { appid: '1001' })).status, 200);
  assert.equal(deleting.size, 0);
});

test('tray_seen: tells the tray which page was looked at', async () => {
  const seen = [];
  const { call } = mk({ services: { trayStatus: { seen: (what) => seen.push(what) } } });
  assert.equal((await (await call('POST', '/api/tray_seen.php', { what: 'downloads' })).json()).success, true);
  assert.equal((await (await call('POST', '/api/tray_seen.php', { what: 'window' })).json()).success, false);
  assert.deepEqual(seen, ['downloads']);
});

test('notif_clear: hides what is listed, marks it read and keeps the rows', async () => {
  const { db, call } = mk();
  db.exec('DELETE FROM notifications');
  const add = () => db.prepare("INSERT INTO notifications (type, data_json, timestamp, is_read) VALUES ('update_available', '{}', 1, 0)").run();
  const listed = async () => (await (await call('GET', '/api/notif_recent.php')).json()).notifications.length;
  add();
  add();
  await call('GET', '/api/notif_clear.php');
  assert.equal(await listed(), 2);
  assert.equal((await (await call('POST', '/api/notif_clear.php')).json()).success, true);
  assert.equal(await listed(), 0);
  assert.equal((await (await call('GET', '/api/notif_count.php')).json()).unread, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM notifications').get().n, 2);
  add();
  assert.equal(await listed(), 1);
  assert.equal((await mk({ session: false }).call('POST', '/api/notif_clear.php')).status, 401);
});

test('admin_upload: the tray looks at the jobs before finished ones are cleared', async () => {
  const order = [];
  const uploader = { clearDone: () => order.push('clear'), list: () => [] };
  const { call } = mk({ services: { uploader, trayTick: () => order.push('tick') } });
  await call('POST', '/api/admin_upload.php', { clear: 'published' });
  assert.deepEqual(order, ['tick', 'clear']);
});
