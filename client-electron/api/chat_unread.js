'use strict';

const { emitPush } = require('../core/push');
const { NOT_AUTH, err } = require('./_util');

// Which conversation a received message belongs to: '' is the LAN broadcast.
const CONVERSATION = "CASE WHEN to_steam_id IN ('', 'gbe_broadcast') THEN '' ELSE from_steam_id END";
const UNREAD = 'is_read = 0 AND is_outgoing = 0';

// GET: how many received chat messages are unread, also per conversation. POST: they were seen —
// all of them, or with ?with= only that conversation's.
function chatUnread(ctx) {
  if (!ctx.user) return NOT_AUTH();
  if (ctx.req.method === 'POST') {
    const one = ctx.query.with;
    const r = one === undefined
      ? ctx.db.prepare(`UPDATE chat_messages SET is_read = 1 WHERE ${UNREAD}`).run()
      : ctx.db.prepare(`UPDATE chat_messages SET is_read = 1 WHERE ${UNREAD} AND ${CONVERSATION} = ?`).run(one);
    if (r.changes) emitPush(ctx.services && ctx.services.push, 'chat_read', {});
  } else if (ctx.req.method !== 'GET') return err(405, 'Method not allowed');
  const rows = ctx.db.prepare(`SELECT ${CONVERSATION} AS sid, COUNT(*) AS n FROM chat_messages WHERE ${UNREAD} GROUP BY sid`).all();
  return { json: { success: true, unread: rows.reduce((sum, x) => sum + x.n, 0), by: Object.fromEntries(rows.map((x) => [x.sid, x.n])) } };
}

function register(router) {
  router.add('*', '/api/chat_unread.php', chatUnread);
}

module.exports = { register };
