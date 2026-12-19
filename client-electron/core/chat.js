'use strict';

const fs = require('node:fs');
const { dataDir, phpString } = require('./functions');
const { canonical, isSameOrInside } = require('./pathguard');
const { emitPush } = require('./push');
const { currentUser } = require('./auth');

const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

// Legacy local attachments are only removed when they live under the data directory.
function removeContained(p) {
  if (!isFile(p)) return;
  if (!isSameOrInside(canonical(p), canonical(dataDir()))) return;
  try {
    fs.unlinkSync(p);
  } catch {}
}

// Single implementation shared by /api/chat_delete.php and the remote `chat_delete` push.
function deleteChatMessage(db, id, { push } = {}) {
  const r = db.prepare('SELECT attachment_path FROM chat_messages WHERE id = ?').get(id);
  if (r && phpString(r.attachment_path) !== '') removeContained(r.attachment_path);
  db.prepare('DELETE FROM chat_messages WHERE id = ?').run(id);
  emitPush(push, 'chat_delete', { id });
}

// Admin delete pushed by the server. `id` is a row id in the sender's database: on any other client the
// same id belongs to an unrelated message, so only the sender's own outgoing row may go.
function deleteOwnChatMessage(db, id, fromSteamId, opts) {
  const user = currentUser(db);
  if (!user || !fromSteamId || fromSteamId !== phpString(user.steam_id)) return;
  const own = db.prepare('SELECT 1 FROM chat_messages WHERE id = ? AND is_outgoing = 1 AND from_steam_id = ?').get(id, fromSteamId);
  if (own) deleteChatMessage(db, id, opts);
}

module.exports = { deleteChatMessage, deleteOwnChatMessage, removeContained };
