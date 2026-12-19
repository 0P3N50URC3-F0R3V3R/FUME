'use strict';

const { phpString } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');

function serverIdentity(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const remote = ctx.services && ctx.services.remote;
  if (ctx.req.method === 'GET') {
    const m = remote?.identity?.() ?? null;
    return { json: { success: true, mismatch: m } };
  }
  if (ctx.req.method !== 'POST') return err(405, 'Method not allowed');
  if (ctx.body.action !== 'trust') return err(400, 'Unknown action');
  if (!remote?.trustIdentity?.(phpString(ctx.body.seen))) return err(409, 'The server identity is not the one shown. Reload the page.');
  return { json: { success: true } };
}

function register(router) {
  router.add('*', '/api/server_identity.php', serverIdentity);
}

module.exports = { register };
