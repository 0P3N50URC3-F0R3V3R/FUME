'use strict';

const { logError, phpTrim, phpString } = require('../core/functions');
const { forgetInstall } = require('../game/saves');
const { NOT_AUTH, err } = require('./_util');

async function gameUninstall(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  const appid = phpTrim(phpString(ctx.body.appid));
  if (appid === '') return err(400, 'Missing appid');
  try {
    await ctx.services?.downloader?.cancelApp(appid);
    ctx.db.transaction(() => {
      forgetInstall(ctx.db, appid);
      ctx.db.prepare('DELETE FROM games WHERE appid = ?').run(appid);
      ctx.db.prepare('DELETE FROM game_gbe_settings WHERE appid = ?').run(appid);
    })();
    return { json: { success: true } };
  } catch (e) {
    logError('api/game_uninstall: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/game_uninstall.php', gameUninstall);
}

module.exports = { register };
