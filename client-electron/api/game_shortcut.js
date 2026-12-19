'use strict';

const { logError, phpTrim, phpString } = require('../core/functions');
const { createShortcut } = require('../core/shortcut');
const { NOT_AUTH, err } = require('./_util');

function gameShortcut(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  const appid = phpTrim(phpString(ctx.body.appid));
  if (appid === '') return err(400, 'Missing appid');
  const desktop = ctx.services?.desktop;
  if (!desktop?.writeShortcut) return err(500, 'Shortcuts unavailable');
  try {
    const index = Number.isInteger(ctx.body.index) ? ctx.body.index : undefined;
    const r = createShortcut(ctx.db, appid, { index, writeShortcut: desktop.writeShortcut, desktopDir: desktop.desktopDir });
    if (r.error) return err(404, r.error);
    return { json: { success: true, ...r } };
  } catch (e) {
    logError('api/game_shortcut: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/game_shortcut.php', gameShortcut);
}

module.exports = { register };
