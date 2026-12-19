'use strict';

// Returns active user's steam_id; used by Electron main to identify self for GBE.
function me(ctx) {
  const row = ctx.db.prepare('SELECT steam_id, username, persona_name FROM users WHERE is_active = 1 LIMIT 1').get();
  return { json: row || { steam_id: null, username: null, persona_name: null } };
}

function register(router) {
  router.add('*', '/api/me.php', me);
}

module.exports = { register, me };
