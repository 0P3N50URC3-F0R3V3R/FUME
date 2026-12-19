'use strict';

const { logError } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');
const { refreshLibrary } = require('../game/refresh');

async function refresh(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  try {
    const result = await refreshLibrary(ctx);
    if (!result) return err(502, 'Cannot reach the server; nothing was refreshed');
    return { json: { success: true, ...result } };
  } catch (e) {
    logError('api/refresh_library: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/refresh_library.php', refresh);
}

module.exports = { register };
