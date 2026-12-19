'use strict';

const { phpTrim } = require('../core/functions');
const { NOT_AUTH } = require('./_util');
const { cacheGame } = require('../game/metadata');

async function cacheMetadata(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const db = ctx.db;
  const filterAppid = phpTrim(ctx.query.appid ?? '');

  const games = filterAppid !== ''
    ? db.prepare('SELECT * FROM games WHERE appid = ?').all(filterAppid)
    : db.prepare('SELECT * FROM games WHERE metadata_cached = 0 OR metadata_cached IS NULL').all();

  let cached = 0;
  const errors = [];

  for (const game of games) {
    const r = await cacheGame(ctx, String(game.appid));
    if (r.cached) cached++;
    errors.push(...r.errors);
  }

  return { json: { success: true, cached, errors, total: games.length } };
}

function register(router) {
  router.add('*', '/api/cache_metadata.php', cacheMetadata);
}

module.exports = { register };
