'use strict';

const { logError, phpTrim, phpString, phpInt } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');

function gameMeta(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  const appid = phpTrim(phpString(ctx.body.appid));
  if (appid === '') return err(400, 'Missing appid');
  try {
    if (Object.hasOwn(ctx.body, 'favorite')) {
      ctx.db.prepare('UPDATE games SET favorite = ? WHERE appid = ?').run(phpInt(ctx.body.favorite) ? 1 : 0, appid);
    }
    if (Object.hasOwn(ctx.body, 'category')) {
      ctx.db.prepare('UPDATE games SET category = ? WHERE appid = ?').run(phpTrim(phpString(ctx.body.category)).slice(0, 40), appid);
    }
    return { json: { success: true } };
  } catch (e) {
    logError('api/game_meta: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/game_meta.php', gameMeta);
}

module.exports = { register };
