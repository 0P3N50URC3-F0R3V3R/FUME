'use strict';

const { logError, phpTrim, phpString, phpEmpty, isObject, isAppId, refusalMessage } = require('../core/functions');
const { cacheGame } = require('../game/metadata');
const { NOT_AUTH, err, remoteGet } = require('./_util');

// The Black Market's "Add to library": an entry from the server's manifest, nothing downloaded or installed.
async function gameAdd(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  const appid = phpTrim(phpString(ctx.body.appid));
  if (appid === '') return err(400, 'Missing appid');
  if (!isAppId(appid)) return err(400, 'Invalid appid');
  try {
    if (ctx.db.prepare('SELECT 1 FROM games WHERE appid = ?').get(appid)) return { json: { success: true, added: false } };
    const m = await remoteGet(ctx, '/api.php?action=manifest&appid=' + encodeURIComponent(appid), 8);
    if (m === null) {
      const res = await ctx.services?.remote?.request?.('/api.php?action=manifest&appid=' + encodeURIComponent(appid));
      const paused = res ? await refusalMessage(res) : '';
      return paused ? err(res.status, paused) : err(502, 'Game not found, or the server cannot be reached');
    }
    if (!isObject(m) || phpEmpty(m.success) || m.appid !== appid) return err(404, 'Game not found on the server');
    const added = ctx.db.prepare(
      `INSERT INTO games (appid, name, install_path, exe_path, server_appid, version, manifest_json, update_available, incomplete)
       VALUES (@a, @n, '', '', @a, @v, @m, 0, 0) ON CONFLICT(appid) DO NOTHING`
    ).run({ a: appid, n: phpString(m.name) || 'App ' + appid, v: m.version === undefined ? null : phpString(m.version), m: JSON.stringify(m) }).changes === 1;
    if (!added) return { json: { success: true, added: false } };
    const { cached } = await cacheGame(ctx, appid);
    return { json: { success: true, added: true, cached } };
  } catch (e) {
    logError('api/game_add: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/game_add.php', gameAdd);
}

module.exports = { register };
