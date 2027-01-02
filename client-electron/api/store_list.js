'use strict';

const { settingGet, settingSet } = require('../core/db');
const { refusalMessage, phpInt, isObject, validDepots } = require('../core/functions');
const { rememberUnavailable, unavailableSet } = require('../core/unavailable');
const { NOT_AUTH, remoteGet, serverUrl } = require('./_util');

function decodeCache(db, data) {
  try {
    const off = unavailableSet(db);
    return validDepots(JSON.parse(data)).filter((g) => !off.has(g.appid));
  } catch {
    return [];
  }
}

async function storeList(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const db = ctx.db;
  try {
    const installed = new Set(
      db
        .prepare("SELECT appid FROM games WHERE exe_path IS NOT NULL AND exe_path != '' AND COALESCE(install_path, '') != '' AND hidden = 0")
        .all()
        .map((r) => String(r.appid))
    );
    const mark = (games) => {
      for (const g of games) {
        if (isObject(g)) g.installed = installed.has(g.appid === null || g.appid === undefined ? '' : String(g.appid));
      }
      return games;
    };

    // The cache only counts for the server it came from, however the URL was changed since.
    const cachedFor = (u) => (u !== '' && settingGet(db, 'store_cache_url', '') === u ? settingGet(db, 'store_cache_data', '') : '');
    const url = serverUrl(ctx);
    const cacheTs = phpInt(settingGet(db, 'store_cache_ts', '0'));
    const cacheData = cachedFor(url);
    const cacheAge = Math.floor(Date.now() / 1000) - cacheTs;

    if (cacheData !== '' && cacheAge < 60) {
      return { json: { success: true, online: true, games: mark(decodeCache(db, cacheData)) } };
    }

    const body = await remoteGet(ctx, '/api.php?action=depot_list', 3);
    if (body === null) {
      const stale = cachedFor(serverUrl(ctx));
      if (stale !== '') {
        return { json: { success: true, online: false, stale: true, games: mark(decodeCache(db, stale)) } };
      }
      const res = await ctx.services?.remote?.request?.('/api.php?action=depot_list');
      return { json: { success: false, online: false, error: (res && (await refusalMessage(res))) || 'Server unreachable' } };
    }
    if (!isObject(body) && !Array.isArray(body)) {
      return { json: { success: false, online: false, error: 'Bad response' } };
    }

    const games = mark(validDepots(isObject(body) ? body.games : undefined));

    rememberUnavailable(db, isObject(body) ? body.unavailable : undefined);
    settingSet(db, 'store_cache_url', url);
    settingSet(db, 'store_cache_data', JSON.stringify(games));
    settingSet(db, 'store_cache_ts', String(Math.floor(Date.now() / 1000)));
    return { json: { success: true, online: true, games } };
  } catch (e) {
    return { json: { success: false, online: false, error: e.message } };
  }
}

function register(router) {
  router.add('*', '/api/store_list.php', storeList);
}

module.exports = { register };
