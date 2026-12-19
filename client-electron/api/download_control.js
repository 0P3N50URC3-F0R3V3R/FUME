'use strict';

const { logError, phpInt, phpString } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');

const ACTIONS = new Set(['pause', 'resume', 'cancel', 'retry']);

function downloadControl(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  const action = phpString(ctx.body.action);
  if (!ACTIONS.has(action)) return err(400, 'Bad action');
  const id = phpInt(ctx.body.id);
  if (!ctx.db.prepare('SELECT 1 FROM downloads WHERE id = ?').get(id)) return err(404, 'Download not found');
  const downloader = ctx.services && ctx.services.downloader;
  if (!downloader) return err(500, 'Downloader unavailable');
  try {
    if (!downloader[action](id)) return err(409, `This download cannot be ${{ pause: 'paused', resume: 'resumed', cancel: 'canceled', retry: 'retried' }[action]} now`);
    return { json: { success: true } };
  } catch (e) {
    if (e.status) return err(e.status, e.message);
    logError('api/download_control: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/download_control.php', downloadControl);
}

module.exports = { register };
