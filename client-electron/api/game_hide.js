'use strict';

const { logError, phpTrim, phpString, phpInt } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');

function gameHide(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  const appid = phpTrim(phpString(ctx.body.appid));
  const hidden = phpInt(ctx.body.hidden);
  if (appid === '') return err(400, 'Missing appid');
  try {
    ctx.db.prepare('UPDATE games SET hidden = ? WHERE appid = ?').run(hidden ? 1 : 0, appid);
    return { json: { success: true } };
  } catch (e) {
    logError('api/game_hide: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/game_hide.php', gameHide);
}

module.exports = { register };
