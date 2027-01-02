'use strict';

const { settingGet } = require('../core/db');
const { NOT_AUTH } = require('./_util');

// The bell's list: the last 20, newest first. Unlike notif_stream it marks nothing read.
function notifRecent(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const rows = ctx.db.prepare('SELECT id, type, data_json, timestamp FROM notifications WHERE id > ? ORDER BY id DESC LIMIT 20')
    .all(Number(settingGet(ctx.db, 'notif_cleared_id', '0')));
  const notifications = rows.map((r) => {
    let data = null;
    try {
      data = JSON.parse(r.data_json ?? '');
    } catch {}
    return { id: r.id, type: r.type, data, timestamp: r.timestamp ?? 0 };
  });
  return { json: { success: true, notifications } };
}

function register(router) {
  router.add('GET', '/api/notif_recent.php', notifRecent);
}

module.exports = { register };
