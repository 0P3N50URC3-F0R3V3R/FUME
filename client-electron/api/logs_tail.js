'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { dataDir, phpInt } = require('../core/functions');
const { NOT_AUTH } = require('./_util');

function logsTail(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const logPath = path.join(dataDir(), 'fume.log');

  if (Object.hasOwn(ctx.query, 'clear')) {
    try {
      fs.writeFileSync(logPath, '');
    } catch {}
    return { json: { success: true, lines: [] } };
  }

  const n = Math.max(50, Math.min(2000, phpInt(ctx.query.lines ?? 200)));
  let content;
  try {
    content = fs.readFileSync(logPath, 'utf8');
  } catch {
    return { json: { success: true, lines: [] } };
  }
  const lines = content.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l)).filter((l) => l !== '');
  return { json: { success: true, lines: lines.slice(-n), total: lines.length } };
}

function register(router) {
  router.add('*', '/api/logs_tail.php', logsTail);
}

module.exports = { register };
