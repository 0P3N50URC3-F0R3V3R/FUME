'use strict';

const { logError, phpTrim, phpString, phpEmpty } = require('../core/functions');
const { settingSet } = require('../core/db');
const deleting = require('../core/deleting');
const { NOT_AUTH, err } = require('./_util');

async function download(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  const appid = phpTrim(phpString(ctx.body.appid));
  if (appid === '') return err(400, 'Missing appid');
  const downloader = ctx.services && ctx.services.downloader;
  if (!downloader) return err(500, 'Downloader unavailable');
  if (ctx.services.launcher?.isRunning(appid)) return err(423, 'Close the game first');
  if (deleting.has(appid)) return err(409, 'The game is being uninstalled');
  const location = phpString(ctx.body.location);
  try {
    if (!phpEmpty(ctx.body.shortcut)) settingSet(ctx.db, 'shortcut_' + appid, '1');
    const { id } = phpEmpty(ctx.body.verify)
      ? await downloader.enqueue(appid, location === '' ? {} : { location })
      : await downloader.verify(appid);
    return { json: { success: true, download_id: id } };
  } catch (e) {
    if (e && e.status) return err(e.status, e.message);
    logError('api/download: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/download.php', download);
}

module.exports = { register };
