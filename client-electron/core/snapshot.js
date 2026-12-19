'use strict';

// Server state every freshly loaded page needs.
function buildSnapshot({ remoteUrl, storeCache, newsCache, lastOnline }) {
  return [
    { type: 'remote_url', data: remoteUrl },
    { type: 'store', data: storeCache },
    { type: 'news', data: newsCache },
    { type: 'status', data: { online: !!lastOnline } },
  ];
}

// Every navigation is a full page load, so the current server state is replayed to it.
function replaySnapshot(wc, remote, launcher) {
  const snap = remote.snapshot();
  for (const m of buildSnapshot(snap)) wc.send('fume:push', m);
  const mismatch = remote.identity?.();
  if (mismatch) wc.send('fume:push', { type: 'server_identity', data: { mismatch: true, ...mismatch } });
  const game = launcher?.running();
  if (game) wc.send('fume:push', { type: 'running_game', data: { appid: game.appid, name: game.name } });
  if (remote.url()) {
    if (snap.storeCache.length === 0) remote.refreshStore({ force: true });
    if (snap.newsCache.length === 0) remote.refreshNews({ force: true });
  }
}

module.exports = { buildSnapshot, replaySnapshot };
