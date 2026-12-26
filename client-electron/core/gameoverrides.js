'use strict';

// What one game sets differently from Settings. A key that is absent follows the global setting or the profile.
const { isObject, phpInt, phpEmpty } = require('./functions');

const flag = (v) => v === '0' || v === '1';
const range = (min, max) => (v) => /^\d+$/.test(v) && Number(v) >= min && Number(v) <= max;
const name = (v) => v.length <= 64 && !/[\x00-\x1f]/.test(v);
const epicId = (v) => /^[0-9a-f]{32}$/i.test(v);

const SETTINGS = {
  language: (v) => /^[a-z]{1,20}$/.test(v),
  gbe_listen_port: range(1024, 65535),
  gbe_overlay_hook_delay: range(1, 30),
  ...Object.fromEntries([
    'gbe_offline', 'gbe_disable_networking', 'gbe_disable_lobby_creation', 'gbe_disable_lan_only',
    'gbe_enable_account_avatar', 'gbe_new_app_ticket', 'gbe_gc_token', 'gbe_record_playtime', 'gbe_enable_voice_chat',
    'gbe_disable_overlay', 'gbe_overlay_achievement_notif', 'gbe_overlay_friend_notif', 'gbe_show_console',
  ].map((key) => [key, flag])),
};
// What a setting that was never stored means (writeGbeSettings); the other flags are off.
const DEFAULTS = {
  language: 'english', gbe_listen_port: '47584', gbe_overlay_hook_delay: '3',
  gbe_enable_account_avatar: '1', gbe_new_app_ticket: '1', gbe_gc_token: '1', gbe_record_playtime: '1',
  gbe_overlay_achievement_notif: '1', gbe_overlay_friend_notif: '1',
};
// Fields of the player's profile.
const PERSONA = {
  gbe_name: name,
  steam_id: (v) => /^\d{17}$/.test(v),
  epic_name: name,
  emu_epic_id: epicId,
  emu_epic_uid: epicId,
  vpn_ips: (v) => v.length <= 2000,
};
const FIELDS = { ...SETTINGS, ...PERSONA };

// The first key that cannot be saved, or null.
function invalidOverride(overrides) {
  const bad = Object.entries(overrides).find(([k, v]) => !Object.hasOwn(FIELDS, k) || typeof v !== 'string' || !FIELDS[k](v));
  return bad ? bad[0] : null;
}

// Rows saved before overrides_json carry three settings in columns of their own.
function gameOverrides(db, appid) {
  const row = db.prepare('SELECT * FROM game_gbe_settings WHERE appid = ?').get(appid);
  if (!row) return {};
  const out = {};
  if (phpInt(row.gbe_listen_port) > 0) out.gbe_listen_port = String(phpInt(row.gbe_listen_port));
  if (!phpEmpty(row.gbe_offline)) out.gbe_offline = '1';
  const overlay = row.disable_overlay === null ? -1 : phpInt(row.disable_overlay);
  if (overlay !== -1) out.gbe_disable_overlay = overlay === 0 ? '1' : '0';
  let saved = null;
  try {
    saved = JSON.parse(row.overrides_json);
  } catch {}
  if (isObject(saved)) for (const [k, v] of Object.entries(saved)) if (Object.hasOwn(FIELDS, k) && typeof v === 'string' && FIELDS[k](v)) out[k] = v;
  return out;
}

// Every id this player may be heard under: a game with its own Steam ID is still the player.
function overrideSteamIds(db) {
  const ids = new Set();
  for (const row of db.prepare("SELECT overrides_json FROM game_gbe_settings WHERE overrides_json LIKE '%steam_id%'").all()) {
    try {
      const id = JSON.parse(row.overrides_json).steam_id;
      if (PERSONA.steam_id(id)) ids.add(id);
    } catch {}
  }
  return ids;
}

// Settings an admin's saved file may also name; what the player set for this game wins over it.
const INI_KEYS = {
  gbe_enable_account_avatar: ['main', 'general', 'enable_account_avatar'],
  gbe_new_app_ticket: ['main', 'general', 'new_app_ticket'],
  gbe_gc_token: ['main', 'general', 'gc_token'],
  gbe_enable_voice_chat: ['main', 'general', 'enable_voice_chat'],
  gbe_show_console: ['main', 'general', 'show_console'],
  gbe_listen_port: ['main', 'connectivity', 'listen_port'],
  gbe_disable_lan_only: ['main', 'connectivity', 'disable_lan_only'],
  gbe_offline: ['main', 'connectivity', 'offline'],
  gbe_disable_networking: ['main', 'connectivity', 'disable_networking'],
  gbe_disable_lobby_creation: ['main', 'connectivity', 'disable_lobby_creation'],
  gbe_record_playtime: ['main', 'stats', 'record_playtime'],
  gbe_disable_overlay: ['overlay', 'general', 'enable_experimental_overlay', true],
  gbe_overlay_hook_delay: ['overlay', 'general', 'hook_delay_sec'],
  gbe_overlay_achievement_notif: ['overlay', 'general', 'disable_achievement_notification', true],
  gbe_overlay_friend_notif: ['overlay', 'general', 'disable_friend_notification', true],
  language: ['user', 'general', 'language'],
};

// -> [[file name, ini text holding only the overridden keys]]
function overrideInis(overrides) {
  const files = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(INI_KEYS, key)) continue;
    const [file, section, ini, inverted] = INI_KEYS[key];
    const text = `[${file}::${section}]\n${ini}=${inverted ? (value === '1' ? '0' : '1') : value}\n`;
    files.set(file, (files.get(file) ?? '') + text);
  }
  return [...files].map(([file, text]) => [`configs.${file}.ini`, text]);
}

// The user as this game sees them.
function withPersona(user, overrides) {
  return { ...user, ...Object.fromEntries(Object.entries(overrides).filter(([k]) => Object.hasOwn(PERSONA, k))) };
}

module.exports = { SETTINGS, DEFAULTS, PERSONA, invalidOverride, gameOverrides, overrideSteamIds, overrideInis, withPersona };
