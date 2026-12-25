'use strict';

const { settingGet, settingSet } = require('../core/db');
const { clearPin } = require('../core/serveridentity');
const { logInfo, logError, phpString, phpEmpty } = require('../core/functions');
const { isServerUrl, tidyUrl } = require('../core/serverurl');
const { NOT_AUTH, err } = require('./_util');
const { MODES } = require('../core/updater');
const { START_PAGES } = require('../core/startpage');

const ALLOWED = [
  'server_url', 'language', 'theme', 'save_sync', 'cover_3d', 'notif_sound',
  'beacon_port', 'beacon_interval', 'dev_mode', 'bm_banner', 'auto_resume', 'keepalive', 'ui_language',
  'gbe_disable_overlay', 'gbe_show_console',
  'gbe_listen_port', 'gbe_offline', 'gbe_disable_networking',
  'gbe_disable_lobby_creation', 'gbe_disable_lan_only',
  'gbe_enable_account_avatar', 'gbe_new_app_ticket', 'gbe_gc_token',
  'gbe_record_playtime', 'gbe_enable_voice_chat',
  'gbe_overlay_hotkey', 'gbe_overlay_hook_delay', 'fume_overlay_hotkey', 'close_behavior', 'game_start_action', 'remember_window', 'auto_sync',
  'gbe_overlay_achievement_notif', 'gbe_overlay_friend_notif', 'full_motion', 'log_max_files', 'update_mode', 'update_prerelease', 'start_page',
];
const ALLOWED_SET = new Set(ALLOWED);

function settingsSave(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  if (phpEmpty(ctx.body) || Object.keys(ctx.body).length === 0) return err(400, 'No settings provided');
  const input = phpString(ctx.body.server_url).includes('\\') ? { ...ctx.body, server_url: tidyUrl(phpString(ctx.body.server_url)) } : ctx.body;

  if (Object.hasOwn(input, 'server_url') && !isServerUrl(phpString(input.server_url))) {
    return err(400, 'Server URL must start with http:// or https://');
  }
  if (Object.hasOwn(input, 'log_max_files') && !/^([1-9]\d?|100)$/.test(phpString(input.log_max_files))) return err(400, 'Log files to keep must be 1 to 100');
  if (Object.hasOwn(input, 'start_page') && !START_PAGES.some(([slug]) => slug === phpString(input.start_page))) return err(400, 'Unknown start page');
  if (Object.hasOwn(input, 'update_mode') && !MODES.includes(phpString(input.update_mode))) return err(400, 'Updates must be ' + MODES.join(', '));
  if (Object.hasOwn(input, 'update_prerelease') && !['0', '1'].includes(phpString(input.update_prerelease))) return err(400, 'Pre-releases must be 0 or 1');

  try {
    ctx.db.transaction(() => {
      const bare = (u) => u.trim().replace(/\/+$/, '');
      // A different URL is the user's choice of another server: its identity is learned anew.
      if (Object.hasOwn(input, 'server_url') && bare(phpString(input.server_url)) !== bare(settingGet(ctx.db, 'server_url', ''))) clearPin(ctx.db);
      for (const [k, v] of Object.entries(input)) {
        if (!ALLOWED_SET.has(k)) continue;
        settingSet(ctx.db, k, phpString(v));
      }
    })();
    const remote = ctx.services && ctx.services.remote;
    if (Object.hasOwn(input, 'server_url') && remote && typeof remote.setUrl === 'function') {
      try {
        remote.setUrl(phpString(input.server_url));
      } catch {}
    }
    // Applied here too: a popup window has no renderer link that would send these to main.
    const desktop = ctx.services && ctx.services.desktop;
    if (desktop && Object.hasOwn(input, 'fume_overlay_hotkey')) {
      desktop.hotkey.register(phpString(input.fume_overlay_hotkey).trim());
    }
    if (desktop && Object.hasOwn(input, 'close_behavior')) desktop.closing.set(phpString(input.close_behavior));
    logInfo('Settings saved: ' + Object.keys(input).filter((k) => ALLOWED_SET.has(k)).join(','));
    return { json: { success: true } };
  } catch (e) {
    logError('api/settings_save: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/settings_save.php', settingsSave);
}

module.exports = { register, ALLOWED };
