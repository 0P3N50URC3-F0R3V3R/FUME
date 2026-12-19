'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { dataDir, phpInt, phpString } = require('../core/functions');
const { canonical, isSameOrInside } = require('../core/pathguard');

function chatAttachment(ctx) {
  if (!ctx.user) return { status: 401 };
  const id = phpInt(ctx.query.id ?? 0);
  if (id <= 0) return { status: 400 };

  const row = ctx.db
    .prepare('SELECT attachment_path, attachment_type, attachment_name FROM chat_messages WHERE id = ?')
    .get(id);
  const attachPath = row ? phpString(row.attachment_path) : '';
  if (!row || attachPath === '') return { status: 404 };

  if (attachPath.startsWith('http://') || attachPath.startsWith('https://')) {
    return { status: 302, headers: { Location: attachPath } };
  }

  // Legacy local file. PHP served any path stored in the DB; now it must live under the data dir.
  let data;
  try {
    if (!fs.statSync(attachPath).isFile()) return { status: 404 };
    if (!isSameOrInside(canonical(attachPath), canonical(dataDir()))) return { status: 404 };
    data = fs.readFileSync(attachPath);
  } catch {
    return { status: 404 };
  }
  const mime = phpString(row.attachment_type) || 'application/octet-stream';
  const name = phpString(row.attachment_name) || path.basename(attachPath);
  return {
    body: data,
    headers: {
      'Content-Type': mime,
      'Content-Disposition': `inline; filename="${name.replace(/"/g, '')}"`,
      'Content-Length': String(data.length),
      'Cache-Control': 'private, max-age=86400',
    },
  };
}

function register(router) {
  router.add('*', '/api/chat_attachment.php', chatAttachment);
}

module.exports = { register };
