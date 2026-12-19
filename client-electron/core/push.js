'use strict';

// Main -> renderer event bus. Replaces the SSE/poll endpoints and the old WebSocket broadcast:
// every live window receives ('fume:push', {type, data}); preload exposes it as window.fume.on(type, cb).
// getWindows() returns webContents-like objects ({ send(channel, payload), isDestroyed() }).
function createPush({ getWindows }) {
  function emit(type, data) {
    let wins;
    try {
      wins = getWindows() || [];
    } catch {
      return;
    }
    for (const w of wins) {
      try {
        if (w.isDestroyed()) continue;
        w.send('fume:push', { type, data });
      } catch {}
    }
  }
  return { emit };
}

// Null-safe emit through a push service (or nothing): handlers pass ctx.services.push.
function emitPush(push, type, data) {
  if (!push || typeof push.emit !== 'function') return;
  try {
    push.emit(type, data);
  } catch {}
}

module.exports = { createPush, emitPush };
