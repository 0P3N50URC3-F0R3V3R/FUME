'use strict';

const { settingGet, settingSet } = require('../core/db');
const { logError, phpTrim, phpString } = require('../core/functions');
const { savePathWarnings, backupSaves, listBackups, restoreSaves, busyReason, askKey, BACKUP_NAME } = require('../game/saves');
const { NOT_AUTH, err } = require('./_util');

const ACTIONS = ['list', 'backup', 'restore', 'keep', 'upload', 'server_restore', 'server'];
// These write save files, or read them while they may be half written.
const NEEDS_IDLE = ['restore', 'upload', 'server_restore'];

async function saves(ctx) {
  const method = ctx.req.method;
  if (method !== 'GET' && method !== 'POST') return err(405, 'Method not allowed');
  if (!ctx.user) return NOT_AUTH();
  const input = method === 'GET' ? ctx.query : ctx.body;
  const appid = phpTrim(phpString(input.appid));
  if (appid === '') return err(400, 'Missing appid');
  // A GET never changes anything: whatever else it names, it lists.
  const action = method === 'POST' ? phpString(input.action) : input.action === 'server' ? 'server' : 'list';
  if (!ACTIONS.includes(action)) return err(400, 'Bad action');
  const name = phpString(input.name);
  if (action === 'restore' && !BACKUP_NAME.test(name)) return err(400, 'Bad backup name');
  const which = phpString(input.which) || 'current';
  if (action === 'server_restore' && !['current', 'previous'].includes(which)) return err(400, 'Bad save');
  if (!ctx.db.prepare('SELECT 1 FROM games WHERE appid = ?').get(appid)) return err(404, 'Game not installed');

  const { launcher, saves: options = {} } = ctx.services || {};
  const { sync } = options;
  const reply = (extra) => ({ json: { success: true, ...extra } });
  try {
    if (action === 'list') {
      const ask = settingGet(ctx.db, askKey(appid), '');
      const asking = ask && { ask: true, ...(BACKUP_NAME.test(ask) && { offer: ask }) };
      return reply({ backups: listBackups(appid, options), warnings: savePathWarnings(ctx.db, appid, options), ...asking });
    }
    if (action === 'backup') return reply({ file: await backupSaves(ctx.db, appid, options) });
    if (action === 'keep') {
      settingSet(ctx.db, askKey(appid), '');
      return reply();
    }
    if (NEEDS_IDLE.includes(action)) {
      const busy = busyReason(ctx.db, appid, launcher);
      if (busy) return err(409, busy);
    }
    if (action === 'restore') return reply(await restoreSaves(ctx.db, appid, name, options));
    if (!sync) return err(503, 'Server saves are not available');
    if (action === 'server') return reply(await sync.status(appid));
    if (action === 'upload') return reply({ sent: await sync.uploadNow(appid) });
    return reply(await sync.restore(appid, which));
  } catch (e) {
    if (e.status) return err(e.status, e.message);
    logError('api/saves: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/saves.php', saves);
}

module.exports = { register };
