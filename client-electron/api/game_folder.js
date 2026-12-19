'use strict';

const fs = require('node:fs');
const { logError, phpTrim, phpString } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');

async function gameFolder(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  const appid = phpTrim(phpString(ctx.body.appid));
  const game = ctx.db.prepare('SELECT install_path FROM games WHERE appid = ?').get(appid);
  if (!game) return err(404, 'Game not installed');
  const dir = phpString(game.install_path ?? '');
  // openPath runs whatever file it is given, so only a folder gets through.
  if (dir === '' || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return err(404, 'Game folder not found');
  try {
    const failed = await ctx.services.desktop.openFolder(dir);
    if (failed) throw new Error(failed);
    return { json: { success: true } };
  } catch (e) {
    logError('api/game_folder: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/game_folder.php', gameFolder);
}

module.exports = { register };
