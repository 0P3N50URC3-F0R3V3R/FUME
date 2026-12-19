'use strict';

const { phpInt, phpTrim, phpString } = require('../core/functions');

// Despite the name this was a plain JSON poll in PHP (since/with filters), not an event stream.
// Kept as-is for history loading; live messages arrive as push 'chat' rows of the same shape.
function chatStream(ctx) {
  if (!ctx.user) return { status: 401 };
  const since = phpInt(ctx.query.since ?? Math.floor(Date.now() / 1000) - 3600);
  const withSid = phpTrim(phpString(ctx.query.with ?? ''));

  let sql =
    `SELECT id, from_steam_id, from_name, to_steam_id, message, timestamp, is_outgoing,
            attachment_type, attachment_name
     FROM chat_messages WHERE timestamp > ?`;
  const params = [since];
  if (withSid !== '') {
    sql += ' AND (from_steam_id = ? OR to_steam_id = ?)';
    params.push(withSid, withSid);
  } else {
    sql += " AND (to_steam_id = '' OR to_steam_id = 'gbe_broadcast')";
  }
  // The newest 100, oldest first.
  sql += ' ORDER BY timestamp DESC, id DESC LIMIT 100';

  const rows = ctx.db.prepare(sql).all(...params).reverse();
  const newSince = rows.length ? rows[rows.length - 1].timestamp : since;
  return { json: { messages: rows, since: newSince } };
}

function register(router) {
  router.add('*', '/api/chat_stream.php', chatStream);
}

module.exports = { register };
