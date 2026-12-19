'use strict';

const { logError } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');

function downloadsClear(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  try {
    const downloader = ctx.services && ctx.services.downloader;
    if (downloader?.clearHistory) downloader.clearHistory();
    else ctx.db.prepare("DELETE FROM downloads WHERE status IN ('complete','error','canceled')").run();
    return { json: { success: true } };
  } catch (e) {
    logError('api/downloads_clear: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/downloads_clear.php', downloadsClear);
}

module.exports = { register };
