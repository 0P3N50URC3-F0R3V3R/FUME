'use strict';

const { listLocations, defaultLocation, removeLocation, setDefaultLocation } = require('../core/locations');
const { logError, phpTrim, phpString } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');

const ACTIONS = { remove: removeLocation, default: setDefaultLocation };

// GET: the install folders; with ?appid= also what installing that game takes in each.
// POST: removes one or makes it the default. Adding is the main process's folder dialog (core/ipc.js).
async function locations(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const downloader = ctx.services && ctx.services.downloader;
  try {
    if (ctx.req.method === 'POST') {
      const action = phpString(ctx.body.action);
      if (!Object.hasOwn(ACTIONS, action)) return err(400, 'Bad action');
      ACTIONS[action](ctx.db, phpString(ctx.body.path));
      return { json: { success: true } };
    }
    const appid = phpTrim(ctx.query.appid ?? '');
    if (appid !== '') {
      if (!downloader) return err(500, 'Downloader unavailable');
      return { json: { success: true, ...(await downloader.installOptions(appid)) } };
    }
    const main = defaultLocation(ctx.db);
    const list = downloader?.locations ? await downloader.locations() : listLocations(ctx.db).map((p) => ({ path: p, default: p === main, free: null }));
    return { json: { success: true, locations: list } };
  } catch (e) {
    if (e.status) return err(e.status, e.message);
    logError('api/locations: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/locations.php', locations);
}

module.exports = { register };
