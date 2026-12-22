'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { dataDir, logInfo, logWarn, logError, safeFilename, phpString, isObject, SCREENSHOTS } = require('../core/functions');
const { remoteGet, serverUrl } = require('../api/_util');

const TYPES = ['cover', 'icon', 'background', 'logo', 'banner', 'depth', ...SCREENSHOTS];
const nn = (v, d) => (v === undefined || v === null ? d : v);

// remote.getBuffer(absoluteUrl, {timeout_ms}) -> Promise<Buffer|null> is part of the remote contract.
// If it is missing or returns null the image counts as failed and the game is not marked cached.
async function fetchImage(ctx, url) {
  const remote = ctx.services && ctx.services.remote;
  if (!remote || typeof remote.getBuffer !== 'function') return null;
  try {
    const buf = await remote.getBuffer(url, { timeout_ms: 10000 });
    return buf && buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

// A picture replaced under another extension would otherwise stay and be served instead.
function dropImages(dir, type, keep = '') {
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(type + '.') && name !== keep) fs.rmSync(path.join(dir, name), { force: true });
  }
}

function imageExt(imageUrl) {
  let p = '';
  try {
    p = new URL(imageUrl).pathname;
  } catch {
    p = imageUrl;
  }
  const ext = path.posix.extname(p).slice(1).toLowerCase();
  return safeFilename(ext) || 'jpg';
}

// Per-game core of the cache_metadata handler (also run after a download). ctx needs {db, services}.
// Returns {cached: true when metadata and every image were stored, errors: string[]}.
async function cacheGame(ctx, appid) {
  const db = ctx.db;
  const base = serverUrl(ctx);
  const errors = [];
  try {
    const body = await remoteGet(ctx, '/api.php?action=depot_info&appid=' + encodeURIComponent(appid), 8);
    if (body === null) {
      errors.push(`${appid}: depot_info HTTP 0`);
      return { cached: false, errors };
    }
    const depot = isObject(body) || Array.isArray(body) ? nn(isObject(body) ? body.depot : undefined, body) : null;
    if (!depot || (Array.isArray(depot) && depot.length === 0) || (isObject(depot) && Object.keys(depot).length === 0)) {
      errors.push(`${appid}: bad depot_info`);
      return { cached: false, errors };
    }

    let settings = {};
    const sb = await remoteGet(ctx, '/api.php?action=depot_settings&appid=' + encodeURIComponent(appid), 5);
    if (isObject(sb) && sb.success) settings = sb;

    const imgDir = path.join(dataDir(), 'games', safeFilename(appid), 'images');
    fs.mkdirSync(imgDir, { recursive: true });

    const images = isObject(depot.images) ? depot.images : {};
    const paths = {};
    const failed = [];
    for (const type of TYPES) {
      let imageUrl = nn(images[type], nn(images[type + '_url'], null));
      if (!imageUrl) {
        // Screenshots can be removed on the server; a server that lists no images at all says nothing about them.
        if (SCREENSHOTS.includes(type) && isObject(depot.images)) dropImages(imgDir, type);
        continue;
      }
      imageUrl = String(imageUrl);
      if (imageUrl.startsWith('/')) imageUrl = base + imageUrl;
      const buf = await fetchImage(ctx, imageUrl);
      if (buf) {
        const localFile = path.join(imgDir, `${type}.${imageExt(imageUrl)}`);
        fs.writeFileSync(localFile, buf);
        dropImages(imgDir, type, path.basename(localFile));
        paths[type] = localFile;
      } else {
        failed.push(type);
      }
    }

    const gbeRelPath = phpString(nn(settings.gbe_settings_path, ''));
    const year = depot.release_year;
    db.prepare(
      `UPDATE games SET
             cover_path       = COALESCE(@cp, cover_path),
             background_path  = COALESCE(@bp, background_path),
             icon_path        = COALESCE(@ip, icon_path),
             logo_path        = COALESCE(@lp, logo_path),
             banner_path      = COALESCE(@banp, banner_path),
             description      = @desc,
             genre            = @genre,
             dev              = @dev,
             release_year     = @year,
             kind             = @kind,
             gbe_settings_path= CASE WHEN @gbe != '' THEN @gbe ELSE gbe_settings_path END,
             metadata_cached  = CASE WHEN @ok = 1 THEN 1 ELSE metadata_cached END
         WHERE appid = @a`
    ).run({
      cp: paths.cover ?? null,
      bp: paths.background ?? null,
      ip: paths.icon ?? null,
      lp: paths.logo ?? null,
      banp: paths.banner ?? null,
      desc: phpString(nn(depot.description, '')),
      genre: phpString(nn(depot.genre, '')),
      dev: phpString(nn(depot.dev, '')),
      year: typeof year === 'number' || typeof year === 'string' ? year : null,
      kind: depot.kind === 'tool' ? 'tool' : 'game',
      gbe: gbeRelPath,
      ok: failed.length === 0 ? 1 : 0,
      a: appid,
    });

    logInfo(`[cache_metadata] cached ${appid} cover=${paths.cover ? 'yes' : 'no'}`);
    if (failed.length === 0) return { cached: true, errors };
    errors.push(`${appid}: image download failed: ${failed.join(',')}`);
    logWarn(`[cache_metadata] ${appid}: image download failed: ${failed.join(',')}`);
    return { cached: false, errors };
  } catch (e) {
    errors.push(`${appid}: ${e.message}`);
    logError(`[cache_metadata] ${appid}: ${e.message}`);
    return { cached: false, errors };
  }
}

module.exports = { cacheGame };
