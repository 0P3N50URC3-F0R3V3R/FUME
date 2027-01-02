'use strict';

const { logError, formatMinutes, phpUrlencode, phpTrim, phpInt, SCREENSHOTS } = require('../core/functions');
const { unavailableSet } = require('../core/unavailable');
const { gameImage } = require('../core/dataroute');
const { NOT_AUTH, err } = require('./_util');
const { exeMissing } = require('../game/launcher');

async function games(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const showHidden = ctx.query.show_hidden === '1';
  const filterAppid = phpTrim(ctx.query.appid ?? '');

  try {
    let sql = `SELECT id, appid, name, install_path, exe_path, cover_path, background_path,
                      icon_path, logo_path, banner_path, playtime_minutes, last_played, hidden,
                      version, description, genre, dev, release_year, metadata_cached, update_available, incomplete, build_id, favorite, category, kind
               FROM games`;
    const where = [];
    const params = [];
    if (!showHidden && filterAppid === '') where.push('hidden = 0');
    if (filterAppid !== '') {
      where.push('appid = ?');
      params.push(filterAppid);
    }
    if (where.length) sql += ' WHERE ' + where.join(' AND ');
    sql += ' ORDER BY last_played DESC NULLS LAST, name COLLATE NOCASE';
    let rows = ctx.db.prepare(sql).all(...params);
    if (filterAppid === '') {
      const off = unavailableSet(ctx.db);
      rows = rows.filter((g) => g.install_path || !off.has(g.appid));
    }
    const missing = await Promise.all(rows.map((g) => exeMissing(ctx.db, g.appid)));
    for (const [i, g] of rows.entries()) {
      g.exe_missing = missing[i];
      g.from_build = !!g.build_id;
      // A game is the usual thing: only a tool says what it is.
      if (g.kind !== 'tool') delete g.kind;
      delete g.build_id;
      const appid = phpUrlencode(g.appid);
      g.playtime_formatted = formatMinutes(phpInt(g.playtime_minutes));
      g.cover_url = '/data_proxy.php?type=cover&appid=' + appid;
      g.icon_url = '/data_proxy.php?type=icon&appid=' + appid;
      g.background_url = '/data_proxy.php?type=background&appid=' + appid;
      g.logo_url = '/data_proxy.php?type=logo&appid=' + appid;
      g.banner_url = '/data_proxy.php?type=banner&appid=' + appid;
      if (gameImage(g.appid, 'depth')) g.depth_url = '/data_proxy.php?type=depth&appid=' + appid;
      if (filterAppid === '') continue;
      const shots = SCREENSHOTS.filter((type) => gameImage(g.appid, type));
      if (shots.length) g.screenshots = shots.map((type) => `/data_proxy.php?type=${type}&appid=${appid}`);
    }
    return { json: { success: true, games: rows } };
  } catch (e) {
    logError('api/games: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/games.php', games);
}

module.exports = { register };
