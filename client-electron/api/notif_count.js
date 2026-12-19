'use strict';

// Loopback-only in PHP (REMOTE_ADDR check); the in-process fume:// protocol has no remote peers.
function notifCount(ctx) {
  const n = ctx.db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE is_read = 0').get().n;
  return { json: { unread: n } };
}

function register(router) {
  router.add('*', '/api/notif_count.php', notifCount);
}

module.exports = { register };
