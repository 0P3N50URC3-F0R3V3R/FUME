'use strict';

const { gbeEvent } = require('../core/gbe_events');

// Loopback-only in PHP; net code now calls gbeEvent() directly, this route is kept for parity.
function gbeEventRoute(ctx) {
  if (ctx.req.method !== 'POST') return { status: 405 };
  return { json: gbeEvent(ctx.db, ctx.body, { push: ctx.services && ctx.services.push }) };
}

function register(router) {
  router.add('*', '/api/gbe_event.php', gbeEventRoute);
}

module.exports = { register };
