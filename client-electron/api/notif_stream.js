'use strict';

// Still the PHP behaviour: despite its name this was a drain-and-mark-read poll endpoint, not a
// real stream. Live delivery now happens via push 'notification' (see core/gbe_events.js);
// notifications.js drains this once on load for anything stored while no window was open.
function notifStream(ctx) {
  if (!ctx.user) return { status: 401 };
  const rows = ctx.db
    .prepare('SELECT id, type, data_json, timestamp FROM notifications WHERE is_read = 0 ORDER BY id ASC LIMIT 50')
    .all();
  if (rows.length > 0) {
    const marks = rows.map(() => '?').join(',');
    ctx.db.prepare(`UPDATE notifications SET is_read = 1 WHERE id IN (${marks})`).run(...rows.map((r) => r.id));
    ctx.services.unread?.refresh();
  }
  const items = rows.map((r) => {
    let data = null;
    try {
      data = JSON.parse(r.data_json ?? '');
    } catch {}
    return { id: r.id, type: r.type, data, timestamp: r.timestamp ?? 0 };
  });
  return { json: { notifications: items } };
}

function register(router) {
  router.add('*', '/api/notif_stream.php', notifStream);
}

module.exports = { register };
