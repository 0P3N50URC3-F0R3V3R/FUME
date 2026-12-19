'use strict';

// games.manifest_json cache maintenance. refreshManifests() is the worker behind api/sync_games.js (all
// games) and the background backfill (rows that have no cached manifest yet, e.g. games installed by the
// PHP build). Launching never waits on any of this.

const { logWarn, isObject, phpEmpty, phpString } = require('../core/functions');
const { remoteGet } = require('../api/_util');
const { rememberSavePaths } = require('./saves');

const MANIFEST_CONCURRENCY = 4;
const MANIFEST_TIMEOUT_S = 5;

const parse = (json) => {
  try {
    const m = JSON.parse(json);
    return isObject(m) ? m : null;
  } catch {
    return null;
  }
};

// Stores `m` for the game and decides update_available. A game with no recorded version (NULL) adopts the
// manifest's version as its baseline instead of being flagged; '' means it was installed while the depot had none.
// A game installed from an archive has no build to compare. Returns true when flagged.
function applyManifest(db, appid, m) {
  // Re-read: the game may have been re-installed or removed while the manifest was being fetched.
  const row = db.prepare('SELECT version, build_id FROM games WHERE appid = ?').get(appid);
  if (!row || m.appid !== appid) return false;
  const mv = m.version !== undefined && m.version !== null ? phpString(m.version) : null;
  const local = phpString(row.version ?? '');
  const adopt = row.version === null && mv !== null && mv !== '';
  const newBuild = !!row.build_id && typeof m.build === 'string' && m.build !== row.build_id;
  const differs = (!adopt && mv !== null && mv !== local) || newBuild;
  // Until the new files are installed, the cached manifest is the one that describes what is on disk.
  const keep = differs && typeof m.build === 'string' && m.build !== row.build_id;
  const json = JSON.stringify(m);
  rememberSavePaths(db, appid);
  db.prepare('UPDATE games SET manifest_json = CASE WHEN ? THEN COALESCE(manifest_json, ?) ELSE ? END, update_available = ? WHERE appid = ?')
    .run(keep ? 1 : 0, json, json, differs ? 1 : 0, appid);
  if (adopt) db.prepare('UPDATE games SET version = ? WHERE appid = ?').run(mv, appid);
  return differs;
}

// ctx: { db, services: { remote? } }. -> appids flagged update_available (in games order).
// appid: only that game.
// onlyMissing: only rows without a cached manifest, plus appids in `retry` (cached from downloads.manifest_json
// while offline, still awaiting a live copy). `track` receives {copied:Set, live:Set} for the caller's bookkeeping.
async function refreshManifests(ctx, { appid: only = null, onlyMissing = false, retry = null, track = null } = {}) {
  const db = ctx.db;
  const all = db.prepare('SELECT appid, manifest_json FROM games ORDER BY id').all();
  const wanted = only === null ? all : all.filter((g) => String(g.appid) === only);
  const rows = onlyMissing ? wanted.filter((g) => g.manifest_json === null || (retry && retry.has(String(g.appid)))) : wanted;
  const flagged = new Set();

  if (onlyMissing) {
    const fromDl = db.prepare('SELECT manifest_json FROM downloads WHERE appid = ? AND manifest_json IS NOT NULL ORDER BY id DESC LIMIT 1');
    for (const g of rows) {
      const d = fromDl.get(String(g.appid));
      const m = d && parse(d.manifest_json);
      if (g.manifest_json === null && m && !phpEmpty(m.success) && m.appid === String(g.appid)) {
        if (applyManifest(db, String(g.appid), m)) flagged.add(String(g.appid));
        if (track) track.copied.add(String(g.appid));
      }
    }
  }

  let next = 0;
  async function worker() {
    while (next < rows.length) {
      const g = rows[next++];
      const appid = String(g.appid);
      const m = await remoteGet(ctx, '/api.php?action=manifest&appid=' + encodeURIComponent(appid), MANIFEST_TIMEOUT_S);
      if (!isObject(m) || phpEmpty(m.success) || m.appid !== appid) continue;
      if (applyManifest(db, appid, m)) flagged.add(appid);
      else flagged.delete(appid);
      if (track) track.live.add(appid);
    }
  }
  await Promise.all(Array.from({ length: Math.min(MANIFEST_CONCURRENCY, rows.length) }, worker));
  return rows.map((g) => String(g.appid)).filter((a) => flagged.has(a));
}

// Background backfill: runs once now and again on every offline -> online transition of the remote.
// Never throws; overlapping runs are coalesced.
function createManifestBackfill({ db, remote }) {
  let inflight = null;
  let again = false;
  let stopped = false;
  const retry = new Set();
  function run() {
    if (stopped) return Promise.resolve([]);
    if (inflight) {
      again = true; // e.g. the remote just came online while an offline pass is still draining
      return inflight;
    }
    inflight = (async () => {
      const track = { copied: new Set(), live: new Set() };
      const r = await refreshManifests({ db, services: { remote } }, { onlyMissing: true, retry, track });
      for (const a of track.copied) retry.add(a);
      for (const a of track.live) retry.delete(a);
      return r;
    })()
      .catch((e) => {
        logWarn('manifest backfill failed: ' + e.message);
        return [];
      })
      .finally(() => {
        inflight = null;
        if (again) {
          again = false;
          run();
        }
      });
    return inflight;
  }
  const off = remote && typeof remote.onOnline === 'function' ? remote.onOnline(() => { run(); }) : null;
  run();
  return {
    run,
    stop() {
      stopped = true;
      if (off) off();
    },
  };
}

module.exports = { refreshManifests, createManifestBackfill, applyManifest };
