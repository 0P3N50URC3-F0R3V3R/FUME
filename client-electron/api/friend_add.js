'use strict';

const { logInfo, logError, phpTrim, phpString } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');
const { isSteamId } = require('../core/peers');

function friendAdd(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  const sid = phpTrim(phpString(ctx.body.steam_id));
  const name = phpTrim(phpString(ctx.body.display_name));
  if (sid === '' || name === '') return err(400, 'steam_id and display_name required');
  if (!isSteamId(sid)) return err(400, 'Steam ID must be 1-20 digits');
  try {
    ctx.db
      .prepare(
        `INSERT INTO friends (steam_id, display_name, added_date, is_pinned)
         VALUES (?, ?, ?, 0)
         ON CONFLICT(steam_id) DO UPDATE SET display_name = excluded.display_name`
      )
      .run(sid, name, Math.floor(Date.now() / 1000));
    logInfo(`Friend added: ${name} (${sid})`);
    return { json: { success: true } };
  } catch (e) {
    logError('api/friend_add: ' + e.message);
    return err(500, e.message);
  }
}

function friendPin(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  ctx.db.prepare('UPDATE friends SET is_pinned = ? WHERE steam_id = ?').run(Number(ctx.body.pinned) === 1 ? 1 : 0, phpString(ctx.body.steam_id));
  return { json: { success: true } };
}

function register(router) {
  router.add('*', '/api/friend_pin.php', friendPin);
  router.add('*', '/api/friend_add.php', friendAdd);
}

module.exports = { register };
