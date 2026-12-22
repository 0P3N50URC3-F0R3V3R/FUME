'use strict';

const { logError, isObject } = require('../core/functions');
const { NOT_AUTH, err, remoteGet } = require('./_util');
const { refreshManifests } = require('../game/manifests');

async function syncGames(ctx) {
  if (!ctx.user) return NOT_AUTH();
  try {
    if (ctx.query.appid) return { json: { success: true, updates: await refreshManifests(ctx, { appid: ctx.query.appid }) } };
    const body = await remoteGet(ctx, '/api.php?action=depot_list', 10);
    if (body === null) return err(502, 'Server unreachable (0)');
    if (!isObject(body) && !Array.isArray(body)) return err(502, 'Bad server response');
    const remote = (isObject(body) ? body.games : undefined) ?? body;
    const entries = Array.isArray(remote) ? remote : isObject(remote) ? Object.values(remote) : [];

    const installed = ctx.db.prepare('SELECT appid FROM games').all().map((r) => String(r.appid));
    const have = new Set(installed);

    // A server from before tools says nothing about the kind: what is known stays.
    const setKind = ctx.db.prepare('UPDATE games SET kind = ? WHERE appid = ?');
    const newAvailable = [];
    for (const g of entries) {
      const appid = isObject(g) && g.appid !== null && g.appid !== undefined ? String(g.appid) : '';
      if (appid === '') continue;
      if (!have.has(appid)) newAvailable.push(g);
      else if (g.kind === 'tool' || g.kind === 'game') setKind.run(g.kind, appid);
    }
    const updates = await refreshManifests(ctx);
    return {
      json: {
        success: true,
        new_available: newAvailable,
        installed: installed.map((a) => ({ appid: a })),
        total_remote: entries.length,
        updates,
      },
    };
  } catch (e) {
    logError('api/sync_games: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/sync_games.php', syncGames);
}

module.exports = { register };
