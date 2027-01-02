'use strict';

const { err } = require('./_util');

// The Downloads page and the Uploads tab say they are being looked at, which clears the tray's failure mark.
function traySeen(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  const what = ctx.body.what;
  if (what !== 'downloads' && what !== 'uploads') return { json: { success: false } };
  ctx.services.trayStatus?.seen(what);
  return { json: { success: true } };
}

function register(router) {
  router.add('*', '/api/tray_seen.php', traySeen);
}

module.exports = { register };
