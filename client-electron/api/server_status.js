'use strict';

const { NOT_AUTH, remoteGet } = require('./_util');

async function serverStatus(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const t0 = Date.now();
  const info = await remoteGet(ctx, '/api.php?action=ping', 3);
  const latency = Date.now() - t0;
  if (info !== null) {
    const v = info && typeof info === 'object' ? info.version : undefined;
    return { json: { success: true, online: true, version: v === undefined || v === null ? 'unknown' : String(v), latency_ms: latency } };
  }
  return { json: { success: true, online: false, error: 'Server unreachable', latency_ms: latency } };
}

function register(router) {
  router.add('*', '/api/server_status.php', serverStatus);
}

module.exports = { register };
