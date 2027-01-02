'use strict';

const { settingSet } = require('../core/db');
const { NOT_AUTH, err } = require('./_util');

// The bell's "Clear all". The rows stay: the updater looks for its old ones so as not to announce a version again.
function notifClear(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  const { last } = ctx.db.prepare('SELECT COALESCE(MAX(id), 0) AS last FROM notifications').get();
  settingSet(ctx.db, 'notif_cleared_id', String(last));
  ctx.db.prepare('UPDATE notifications SET is_read = 1 WHERE is_read = 0').run();
  return { json: { success: true } };
}

function register(router) {
  router.add('*', '/api/notif_clear.php', notifClear);
}

module.exports = { register };
