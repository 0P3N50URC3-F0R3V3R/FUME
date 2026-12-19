'use strict';

// PHP restricted this to 127.0.0.1; fume:// is only reachable from inside the app.
function installedGames(ctx) {
  const rows = ctx.db
    .prepare("SELECT appid, name, exe_path, install_path FROM games WHERE exe_path IS NOT NULL AND exe_path != '' AND COALESCE(install_path, '') != '' AND hidden = 0")
    .all();
  return { json: { games: rows } };
}

function register(router) {
  router.add('*', '/api/installed_games.php', installedGames);
}

module.exports = { register };
