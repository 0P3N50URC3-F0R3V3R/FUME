'use strict';

// The library's Refresh: takes over what the server says now about the installed games (name, version, launch
// commands, save paths, saved settings files, art) without downloading game files.

const fs = require('node:fs');
const path = require('node:path');
const { logWarn, phpString, phpEmpty, isObject, validDepots } = require('../core/functions');
const { remoteGet } = require('../api/_util');
const { applyManifest } = require('./manifests');
const { cacheGame } = require('./metadata');
const { adoptOldIds, applySavedFiles, refreshExe } = require('./downloader');

// Describe how the game is run rather than which files it has, so they apply before a new build is installed.
const SETTINGS = ['launch_commands', 'save_paths', 'file_overrides', 'gbe_settings_path', 'gbe_listen_port', 'gbe_offline', 'nemir_settings_path'];
const PENDING = "('queued','downloading','verifying','extracting','paused')";

// Whether every launch command names a file the installed game has.
function runnable(root, commands) {
  return Array.isArray(commands) && commands.every((c) => {
    try {
      return fs.statSync(path.join(root, phpString(c?.exe_path), phpString(c?.exe_name))).isFile();
    } catch {
      return false;
    }
  });
}

function storeManifest(db, appid, fresh) {
  applyManifest(db, appid, fresh);
  const row = db.prepare('SELECT build_id, manifest_json, update_available, install_path FROM games WHERE appid = ?').get(appid);
  let cached = JSON.parse(row.manifest_json);
  if (row.build_id && fresh.build === row.build_id) {
    // The same files under a new label: nothing to update.
    if (fresh.version !== undefined && fresh.version !== null) db.prepare('UPDATE games SET version = ?, update_available = 0 WHERE appid = ?').run(phpString(fresh.version), appid);
    cached = fresh;
  } else if (row.update_available) {
    // Launch commands of the new build may name files only that build has.
    const apply = SETTINGS.filter((k) => fresh[k] !== undefined && (k !== 'launch_commands' || runnable(phpString(row.install_path ?? ''), fresh[k])));
    cached = { ...cached, ...Object.fromEntries(apply.map((k) => [k, fresh[k]])) };
  }
  const name = phpString(fresh.name);
  db.prepare("UPDATE games SET manifest_json = ?, name = CASE WHEN ? != '' THEN ? ELSE name END WHERE appid = ?")
    .run(JSON.stringify(cached), name, name, appid);
  return cached;
}

async function refreshGame(ctx, appid) {
  const { db } = ctx;
  const fresh = await remoteGet(ctx, '/api.php?action=manifest&appid=' + encodeURIComponent(appid), 8);
  if (!isObject(fresh) || phpEmpty(fresh.success) || fresh.appid !== appid) return false;
  const manifest = storeManifest(db, appid, fresh);
  const root = phpString(db.prepare('SELECT install_path FROM games WHERE appid = ?').get(appid).install_path ?? '');
  // A running game holds its files; the next launch writes the saved ones anyway.
  if (path.isAbsolute(root) && fs.existsSync(root) && !ctx.services.launcher?.isRunning(appid)) {
    adoptOldIds(db, appid, manifest);
    applySavedFiles(db, appid, root, manifest, `refresh ${appid}:`);
    refreshExe(db, appid, root, manifest);
  }
  await cacheGame(ctx, appid);
  return true;
}

// -> null when the server cannot be reached, else {refreshed, missing, failed}. A game the server no longer has is
// left as it is, and so is one on a missing drive, which is not counted; one with a download pending is left to that download.
async function refreshLibrary(ctx) {
  const body = await remoteGet(ctx, '/api.php?action=depot_list', 10);
  if (!isObject(body) || !Array.isArray(body.games)) return null;
  const served = new Set(validDepots(body.games).map((g) => String(g.appid)));
  const unavailable = new Set(Array.isArray(body.unavailable) ? body.unavailable.map(String) : []);
  const pending = ctx.db.prepare(`SELECT 1 FROM downloads WHERE appid = ? AND status IN ${PENDING}`);
  const result = { refreshed: 0, missing: 0, failed: 0 };
  for (const { appid } of ctx.db.prepare('SELECT appid FROM games ORDER BY id').all()) {
    const id = String(appid);
    if (unavailable.has(id)) continue;
    else if (!served.has(id)) result.missing++;
    else if (pending.get(id)) continue;
    else {
      try {
        if (await refreshGame(ctx, id)) result.refreshed++;
        else result.failed++;
      } catch (e) {
        logWarn(`refresh ${id}: ${e.message}`);
        result.failed++;
      }
    }
  }
  return result;
}

module.exports = { refreshLibrary };
