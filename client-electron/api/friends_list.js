'use strict';

const { logError } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');

function friendsList(ctx) {
  if (!ctx.user) return NOT_AUTH();
  try {
    const friends = ctx.db.prepare('SELECT * FROM friends ORDER BY is_pinned DESC, display_name').all();
    const lan = ctx.db
      .prepare('SELECT steam_id, persona_name, status, current_appid, current_game, ip_address FROM lan_players WHERE last_seen >= ?')
      .all(Math.floor(Date.now() / 1000) - 30);
    const bySid = new Map(lan.map((l) => [String(l.steam_id), l]));
    for (const f of friends) {
      const l = bySid.get(String(f.steam_id));
      if (l) {
        f.online = true;
        f.status = l.status;
        f.current_appid = l.current_appid;
        f.current_game = l.current_game;
        f.ip_address = l.ip_address;
      } else {
        f.online = false;
        f.status = 'offline';
      }
    }
    return { json: { success: true, friends, lan } };
  } catch (e) {
    logError('api/friends_list: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/friends_list.php', friendsList);
}

module.exports = { register };
