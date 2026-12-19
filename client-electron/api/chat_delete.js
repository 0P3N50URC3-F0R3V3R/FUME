'use strict';

const { phpInt } = require('../core/functions');
const { deleteChatMessage, removeContained } = require('../core/chat');

// Loopback-only in PHP; in-process now. The id comes from the query string.
function chatDelete(ctx) {
  const id = phpInt(ctx.query.id ?? 0);
  if (id <= 0) return { json: { ok: false } };

  deleteChatMessage(ctx.db, id, { push: ctx.services && ctx.services.push });
  return { json: { ok: true } };
}

function register(router) {
  router.add('*', '/api/chat_delete.php', chatDelete);
}

module.exports = { register, removeContained };
