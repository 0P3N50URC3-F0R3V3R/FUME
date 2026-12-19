'use strict';

const { logError, phpTrim, phpString } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');

function friendRemove(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  const sid = phpTrim(phpString(ctx.body.steam_id));
  if (sid === '') return err(400, 'Missing steam_id');
  try {
    const r = ctx.db.prepare('DELETE FROM friends WHERE steam_id = ?').run(sid);
    return { json: { success: true, removed: r.changes } };
  } catch (e) {
    logError('api/friend_remove: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/friend_remove.php', friendRemove);
}

module.exports = { register };
