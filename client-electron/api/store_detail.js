'use strict';

const { phpTrim, phpInt, formatBytes, isObject, phpEmpty, SCREENSHOTS, VIDEOS } = require('../core/functions');
const { NOT_AUTH, err, remoteGet, serverUrl } = require('./_util');

const nn = (v, d) => (v === undefined || v === null ? d : v);

async function storeDetail(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const appid = phpTrim(ctx.query.appid ?? '');
  if (appid === '') return err(400, 'Missing appid');

  const base = serverUrl(ctx);
  let game = null;
  const body = await remoteGet(ctx, '/api.php?action=depot_info&appid=' + encodeURIComponent(appid), 3);
  if (isObject(body) && !phpEmpty(body.success)) {
    const d = isObject(body.depot) ? body.depot : {};
    const imgs = isObject(d.images) ? d.images : {};

    const imgUrls = {};
    for (const type of ['icon', 'cover', 'background', 'logo', 'banner', 'depth', ...VIDEOS, ...SCREENSHOTS]) {
      const fn = nn(imgs[type], null);
      if (fn !== null) imgUrls[type + '_url'] = base + fn;
    }

    let settings = {};
    const sb = await remoteGet(ctx, '/api.php?action=depot_settings&appid=' + encodeURIComponent(appid), 3);
    if (isObject(sb) && !phpEmpty(sb.success)) settings = sb;

    const fileSize = phpInt(nn(d.file_size, 0));
    game = {
      appid: nn(d.appid, appid),
      name: nn(d.name, ''),
      version: nn(d.version, ''),
      description: nn(d.description, ''),
      file_size: fileSize,
      size_formatted: formatBytes(fileSize),
      rar_filename: nn(d.rar_filename, ''),
      dev: nn(d.dev, ''),
      genre: nn(d.genre, ''),
      release_year: nn(d.release_year, null),
      multiplayer: nn(settings.multiplayer, false),
      multiplayer_type: nn(settings.multiplayer_type, ''),
      creators: nn(settings.creators, ''),
      collection: nn(settings.collection, ''),
      engine: nn(settings.engine, ''),
      launch_commands: nn(settings.launch_commands, []),
      gbe_settings_path: nn(settings.gbe_settings_path, ''),
      ...imgUrls,
    };
  }
  return { json: { success: true, game } };
}

function register(router) {
  router.add('*', '/api/store_detail.php', storeDetail);
}

module.exports = { register };
