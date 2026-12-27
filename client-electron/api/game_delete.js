'use strict';

const fs = require('node:fs');
const { listLocations } = require('../core/locations');
const { logWarn, logError, phpTrim, phpString } = require('../core/functions');
const { isProtectedDeleteTarget } = require('../core/pathguard');
const { removeTreeAsync } = require('../core/saferemove');
const deleting = require('../core/deleting');
const { forgetInstall } = require('../game/saves');
const { NOT_AUTH, err } = require('./_util');

const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

async function gameDelete(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  const appid = phpTrim(phpString(ctx.body.appid));
  if (appid === '') return err(400, 'Missing appid');

  if (deleting.has(appid)) return err(409, 'The game is being uninstalled');
  deleting.add(appid);
  try {
    if (ctx.services?.launcher?.isRunning(appid)) return err(409, 'Close the game first');
    await ctx.services?.downloader?.cancelApp(appid);
    const row = ctx.db.prepare('SELECT install_path FROM games WHERE appid = ?').get(appid);
    const installPath = row ? phpTrim(row.install_path ?? '') : '';

    let deleted = false;
    let refused = false;
    if (installPath !== '' && isDir(installPath)) {
      if (isProtectedDeleteTarget(installPath, listLocations(ctx.db))) {
        refused = true;
        logWarn(`game_delete: refusing to delete protected path ${installPath}`);
      } else {
        try {
          await removeTreeAsync(installPath);
        } catch {}
        deleted = !isDir(installPath);
        if (!deleted) {
          logWarn(`game_delete: could not fully remove ${installPath}`);
          return err(500, 'Some files could not be deleted. Close anything using them and retry.');
        }
      }
    }

    ctx.db.transaction(() => {
      forgetInstall(ctx.db, appid);
      ctx.db.prepare("UPDATE games SET install_path = '', incomplete = 0, update_available = 0 WHERE appid = ?").run(appid);
    })();

    return { json: { success: true, files_deleted: deleted, path: installPath, ...(refused ? { refused: true } : {}) } };
  } catch (e) {
    logError('api/game_delete: ' + e.message);
    return err(500, e.message);
  } finally {
    deleting.delete(appid);
  }
}

function register(router) {
  router.add('*', '/api/game_delete.php', gameDelete);
}

module.exports = { register };
