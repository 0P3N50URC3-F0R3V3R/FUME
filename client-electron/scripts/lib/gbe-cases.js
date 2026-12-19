'use strict';

// For test/gbe-settings.test.js (test/golden/gbe holds the output of the retired PHP write_gbe_settings):
// synthetic case definitions, a synthetic game/gbe/data tree builder, a seeder for
// the client db and a tree snapshotter. Everything here is synthetic; nothing reads real data.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const FIXTURE_GBE = path.join(__dirname, '..', '..', 'test', 'fixtures', 'gbe');
const APPID = '4242';
const SELF_STEAM_ID = '76561197960265729';
const FRESH = 4102444800; // lan_players.last_seen far in the future: always "seen within 300 s"
const STALE = 1;
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64'
);

const MACHINE = { x64: 0x8664, x86: 0x014c, arm: 0x01c0 };

// Minimal PE image: 'MZ', e_lfanew at 0x3C -> 'PE\0\0' + machine word.
function fakePe(arch) {
  if (arch === 'junk') return Buffer.from('this is not a portable executable');
  const b = Buffer.alloc(0x100);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(0x80, 0x3c);
  b.write('PE\0\0', 0x80, 'latin1');
  b.writeUInt16LE(MACHINE[arch], 0x84);
  return b;
}

const DEFAULT_LAYOUT = {
  arch: 'x64', exeDir: '', gbeSettingsPath: '', binExes: null, existingDll: null, existingOriginal: false, noExe: false,
};

// Ascending steam_ids track ascending ips so DISTINCT's row order cannot differ between sqlite builds.
const lan = (...rows) =>
  rows.map(([ip, seen = 'fresh'], i) => ({ steam_id: `7656119796026${String(6000 + i)}`, ip, last_seen: seen === 'fresh' ? FRESH : STALE }));

const C = (name, c = {}) => ({ name, settings: {}, perGame: null, user: {}, vpn: '', lan: [], layout: {}, avatar: 'none', opts: {}, volatile: [], ...c });

const FLIPPED = {
  gbe_disable_overlay: '1', gbe_enable_account_avatar: '0', gbe_enable_voice_chat: '1', gbe_record_playtime: '0',
  gbe_new_app_ticket: '0', gbe_gc_token: '0', gbe_offline: '1', gbe_disable_networking: '1',
  gbe_disable_lobby_creation: '1', gbe_disable_lan_only: '1', gbe_overlay_hook_delay: '7',
  gbe_overlay_achievement_notif: '0', gbe_overlay_friend_notif: '0', language: 'hungarian',
};

const CASES = [
  C('default'),
  C('arch_x86', { layout: { arch: 'x86' } }),
  C('arch_unknown_junk', { layout: { arch: 'junk' } }),
  C('arch_unknown_machine', { layout: { arch: 'arm' } }),
  C('exe_in_subdir', { layout: { exeDir: 'Binaries/Win64' } }),
  C('no_exe', { layout: { noExe: true } }),
  C('gbe_path_bin_first_exe_x86', { layout: { arch: 'x64', gbeSettingsPath: '/bin/', binExes: { 'b.exe': 'x64', 'a.exe': 'x86' } } }),
  C('gbe_path_bin_x64', { layout: { arch: 'x86', gbeSettingsPath: 'bin', binExes: { 'only.exe': 'x64' } } }),
  C('gbe_path_missing_dir', { layout: { gbeSettingsPath: 'does/not/exist' } }),
  C('existing_dll_backup', { layout: { existingDll: 'steam_api64.dll' } }),
  C('existing_dll_and_original_kept', { layout: { existingDll: 'steam_api64.dll', existingOriginal: true } }),
  C('existing_dll_x86', { layout: { arch: 'x86', existingDll: 'steam_api.dll' } }),
  C('overlay_pergame_disable_0', { perGame: { disable_overlay: 0 } }),
  C('overlay_pergame_enable_1_beats_global', { settings: { gbe_disable_overlay: '1' }, perGame: { disable_overlay: 1 } }),
  C('overlay_pergame_use_global_minus1', { settings: { gbe_disable_overlay: '1' }, perGame: { disable_overlay: -1 } }),
  C('overlay_global_disabled', { settings: { gbe_disable_overlay: '1' } }),
  C('port_pergame', { perGame: { gbe_listen_port: 50000 } }),
  C('port_pergame_zero_uses_global', { settings: { gbe_listen_port: '48000' }, perGame: { gbe_listen_port: 0 } }),
  C('port_global_zero_falls_back', { settings: { gbe_listen_port: '0' } }),
  C('port_global_junk', { settings: { gbe_listen_port: 'abc' } }),
  C('pergame_offline_extra_args_dlc', {
    perGame: { gbe_offline: 1, extra_args: '-windowed -novid', launch_preset: 'lan', dlc_enabled_json: '{"5001":true,"5002":false}' },
  }),
  C('globals_flipped_show_console', { settings: FLIPPED, opts: { show_console: true } }),
  C('hook_delay_zero_falls_back', { settings: { gbe_overlay_hook_delay: '0' } }),
  C('hook_delay_negative_clamped', { settings: { gbe_overlay_hook_delay: '-5' } }),
  C('language_null', { settings: { language: null } }),
  C('vpn_and_lan_dedupe', {
    vpn: '10.0.0.5, 10.0.0.6;10.0.0.5\n192.168.1.9\t',
    lan: lan(['10.0.0.6'], ['172.16.0.3'], ['172.16.0.9', 'stale'], ['']),
  }),
  C('lan_only', { lan: lan(['172.16.0.3'], ['172.16.0.4']) }),
  C('avatar_setting_disabled', { settings: { gbe_enable_account_avatar: '0' } }),
  C('avatar_user_not_an_image', { avatar: 'text' }),
  C('avatar_user_png_converted', {
    avatar: 'png',
    volatile: [`data/games/${APPID}/steam_settings/account_avatar.jpg`, 'game/steam_settings/account_avatar.jpg'],
  }),
  C('avatar_path_missing_file', { avatar: 'missing' }),
  C('user_fallback_username_steamid0', { user: { persona_name: '', steam_id: null, username: 'plainuser' } }),
  C('persona_unicode', { user: { persona_name: 'Ünï Pérsöna 日本' } }),
  C('steam_interfaces_from_manifest', { opts: { manifest: { steam_interfaces: 'SteamClient020\nSteamUser023\n' } } }),
  C('manifest_without_interfaces', { opts: { manifest: { steam_interfaces: '' } } }),
];

// Builds root/{data,gbe,game,files} for one case and returns the paths the seeder/PHP runner need.
function buildCase(root, c) {
  const layout = { ...DEFAULT_LAYOUT, ...c.layout };
  const dataDir = path.join(root, 'data');
  const gbeDir = path.join(root, 'gbe');
  const gameRoot = path.join(root, 'game');
  const filesDir = path.join(root, 'files');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(filesDir, { recursive: true });
  fs.cpSync(FIXTURE_GBE, gbeDir, { recursive: true });

  const exeDir = path.join(gameRoot, layout.exeDir);
  fs.mkdirSync(exeDir, { recursive: true });
  let exePath = '';
  if (!layout.noExe) {
    exePath = path.join(exeDir, 'game.exe');
    fs.writeFileSync(exePath, fakePe(layout.arch));
  }
  if (layout.binExes) {
    const bin = path.join(gameRoot, layout.gbeSettingsPath.replace(/^[\\/]+|[\\/]+$/g, ''));
    fs.mkdirSync(bin, { recursive: true });
    for (const [name, arch] of Object.entries(layout.binExes)) fs.writeFileSync(path.join(bin, name), fakePe(arch));
  }
  if (layout.existingDll) {
    fs.writeFileSync(path.join(exeDir, layout.existingDll), 'ORIGINAL-GAME-DLL');
    if (layout.existingOriginal) fs.writeFileSync(path.join(exeDir, layout.existingDll + '.original'), 'EARLIER-BACKUP');
  }

  let avatarPath = null;
  if (c.avatar === 'text') fs.writeFileSync((avatarPath = path.join(filesDir, 'avatar.png')), 'definitely not an image');
  else if (c.avatar === 'png') fs.writeFileSync((avatarPath = path.join(filesDir, 'avatar.png')), TINY_PNG);
  else if (c.avatar === 'missing') avatarPath = path.join(filesDir, 'nope.png');

  return { dataDir, gbeDir, gameRoot, exePath, avatarPath };
}

// Seeds a db (PHP-created or openDb()) with this case's user, game, settings, per-game row and lan players.
function seedCase(db, c, p) {
  const u = { username: 'caseuser', steam_id: SELF_STEAM_ID, persona_name: 'Case Persona', ...c.user };
  db.prepare(
    `INSERT INTO users (id, username, password_hash, steam_id, persona_name, status, avatar_path, vpn_ips, is_active)
     VALUES (1, ?, 'x-not-a-real-hash', ?, ?, 'online', ?, ?, 1)`
  ).run(u.username, u.steam_id, u.persona_name, p.avatarPath, c.vpn);
  db.prepare(
    `INSERT INTO games (appid, name, install_path, exe_path, gbe_settings_path)
     VALUES (?, 'Case Game', ?, ?, ?)`
  ).run(APPID, p.gameRoot, p.exePath, { ...DEFAULT_LAYOUT, ...c.layout }.gbeSettingsPath);
  const set = db.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(c.settings)) set.run(k, v);
  if (c.perGame) {
    const pg = { launch_preset: '', extra_args: '', dlc_enabled_json: '{}', gbe_listen_port: 0, gbe_offline: 0, disable_overlay: -1, ...c.perGame };
    db.prepare(
      `INSERT INTO game_gbe_settings (appid, launch_preset, extra_args, dlc_enabled_json, gbe_listen_port, gbe_offline, disable_overlay, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1700000000)`
    ).run(APPID, pg.launch_preset, pg.extra_args, pg.dlc_enabled_json, pg.gbe_listen_port, pg.gbe_offline, pg.disable_overlay);
  }
  const ins = db.prepare(
    "INSERT INTO lan_players (steam_id, username, persona_name, status, ip_address, last_seen) VALUES (?, 'p', 'p', 'online', ?, ?)"
  );
  for (const l of c.lan) ins.run(l.steam_id, l.ip, l.last_seen);
}

const BINARY_EXT = new Set(['.dll', '.exe', '.jpg', '.png', '.ttf', '.wav']);

// {"prefix/relative/path": "text" | {size, sha256}} for every file under dir.
function snapshotTree(dir, prefix, out = {}) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    const key = `${prefix}/${e.name}`;
    if (e.isDirectory()) snapshotTree(p, key, out);
    else {
      const buf = fs.readFileSync(p);
      out[key] = BINARY_EXT.has(path.extname(e.name).toLowerCase())
        ? { size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') }
        : buf.toString('utf8');
    }
  }
  return out;
}

function snapshotCase(p) {
  const out = {};
  snapshotTree(path.join(p.dataDir, 'games'), 'data/games', out);
  snapshotTree(p.gameRoot, 'game', out);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

module.exports = { CASES, APPID, buildCase, seedCase, snapshotCase, FIXTURE_GBE };
