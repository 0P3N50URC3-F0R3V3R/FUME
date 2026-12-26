'use strict';

const { phpTrim, phpString, phpInt, phpEmpty, isObject } = require('../core/functions');
const { NOT_AUTH, err, remoteGet, serverUrl } = require('./_util');
const { launchOptions } = require('../game/launcher');
const { settingGet } = require('../core/db');
const { SETTINGS, DEFAULTS, invalidOverride, gameOverrides } = require('../core/gameoverrides');
const { playerNames } = require('../game/identity');

// The launcher works from the cached manifest, so its commands are offered first (also works offline).
function commandsFor(db, appid, serverSettings) {
  try {
    const m = JSON.parse(db.prepare('SELECT manifest_json FROM games WHERE appid = ?').get(appid).manifest_json);
    if (Array.isArray(m.launch_commands) && m.launch_commands.length) return m.launch_commands;
  } catch {}
  return serverSettings?.launch_commands;
}

async function gameSettings(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const appid = phpTrim(ctx.query.appid ?? '');
  if (appid === '') return err(400, 'Missing appid');

  if (ctx.req.method === 'GET') {
    const row = ctx.db.prepare('SELECT * FROM game_gbe_settings WHERE appid = ?').get(appid);

    let serverSettings = null;
    if (serverUrl(ctx) !== '') {
      const decoded = await remoteGet(ctx, '/api.php?action=depot_settings&appid=' + encodeURIComponent(appid), 3);
      if (isObject(decoded) && !phpEmpty(decoded.success)) serverSettings = decoded;
    }
    const options = launchOptions(commandsFor(ctx.db, appid, serverSettings));
    // What each field shows while it follows Settings or the profile.
    const names = playerNames(ctx.user);
    const globals = {
      ...Object.fromEntries(Object.keys(SETTINGS).map((k) => [k, settingGet(ctx.db, k, DEFAULTS[k] ?? '0')])),
      gbe_name: names.gbe, epic_name: names.epic,
      ...Object.fromEntries(['steam_id', 'emu_epic_id', 'emu_epic_uid', 'vpn_ips'].map((k) => [k, phpString(ctx.user[k] ?? '')])),
    };
    return { json: { success: true, local: row || null, server: serverSettings, overrides: gameOverrides(ctx.db, appid), globals, ...(options.length ? { launch_options: options } : {}) } };
  }

  if (ctx.req.method === 'POST') {
    const input = ctx.body;
    const launchPreset = phpTrim(phpString(input.launch_preset));
    const extraArgs = phpTrim(phpString(input.extra_args));
    let dlcEnabled = input.dlc_enabled ?? [];
    if (dlcEnabled === null || typeof dlcEnabled !== 'object') dlcEnabled = [];
    const gbeListen = phpInt(input.gbe_listen_port);
    const gbeOffline = phpEmpty(input.gbe_offline) ? 0 : 1;
    const disOverlay = input.disable_overlay !== undefined && input.disable_overlay !== null ? phpInt(input.disable_overlay) : -1;

    // A save that does not name them keeps what is there.
    let overrides = null;
    if (input.overrides !== undefined) {
      if (!isObject(input.overrides)) return err(400, 'Bad overrides');
      const bad = invalidOverride(input.overrides);
      if (bad) return err(400, 'Not a valid value for ' + bad);
      overrides = JSON.stringify(input.overrides);
    }

    ctx.db
      .prepare(
        `INSERT INTO game_gbe_settings (appid, launch_preset, extra_args, dlc_enabled_json, gbe_listen_port, gbe_offline, disable_overlay, updated_at, overrides_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(appid) DO UPDATE SET
             launch_preset    = excluded.launch_preset,
             extra_args       = excluded.extra_args,
             dlc_enabled_json = excluded.dlc_enabled_json,
             gbe_listen_port  = excluded.gbe_listen_port,
             gbe_offline      = excluded.gbe_offline,
             disable_overlay  = excluded.disable_overlay,
             updated_at       = excluded.updated_at,
             overrides_json   = COALESCE(excluded.overrides_json, game_gbe_settings.overrides_json)`
      )
      .run(appid, launchPreset, extraArgs, JSON.stringify(dlcEnabled), gbeListen, gbeOffline, disOverlay, Math.floor(Date.now() / 1000), overrides);
    return { json: { success: true } };
  }

  return err(405, 'Method not allowed');
}

function register(router) {
  router.add('*', '/api/game_settings.php', gameSettings);
}

module.exports = { register };
