'use strict';

const { logError } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');

function players(ctx) {
  if (!ctx.user) return NOT_AUTH();
  try {
    const now = Math.floor(Date.now() / 1000);
    const rows = ctx.db
      .prepare(
        `SELECT steam_id, username, persona_name, status, current_appid, current_game, ip_address, last_seen
         FROM lan_players
         WHERE last_seen >= ?
         ORDER BY persona_name COLLATE NOCASE`
      )
      .all(now - 30);
    return { json: { success: true, players: rows, now } };
  } catch (e) {
    logError('api/players: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/players.php', players);
}

module.exports = { register };
