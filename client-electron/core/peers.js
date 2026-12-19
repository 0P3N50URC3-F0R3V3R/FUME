'use strict';

// Everything a LAN peer sends is unauthenticated: shape, size and rate limits for it.
const { logWarn } = require('./functions');

const MAX_MESSAGE = 2000;
const MAX_NAME = 64;
const MAX_GAME_NAME = 128;
const MOVE_GUARD_S = 30;

const isSteamId = (v) => typeof v === 'string' && /^\d{1,20}$/.test(v);
// A person's SteamID64. A running game also announces game server ids of its own.
const isPlayerId = (v) => isSteamId(v) && BigInt(v) >> 32n === 0x01100001n;

// Cut by code points, so a surrogate pair is never split.
const clip = (s, max) => (s.length <= max ? s : [...s.slice(0, max * 2)].slice(0, max).join(''));

// Token buckets, one per source IP and one over everything; allow(ip) spends a token from each.
function createLimiter({ perIp = { burst: 20, perSec: 2 }, global = { burst: 60, perSec: 10 }, maxSources = 1024, now = Date.now } = {}) {
  const sources = new Map();
  const total = { tokens: global.burst, at: now() };
  const refill = (b, rule, t) => {
    b.tokens = Math.min(rule.burst, b.tokens + (Math.max(0, t - b.at) / 1000) * rule.perSec);
    b.at = t;
  };
  return {
    allow(ip) {
      const t = now();
      let b = sources.get(ip);
      if (!b) {
        // Spoofed sources must not grow the map without limit; the global bucket still holds.
        if (sources.size >= maxSources) sources.clear();
        b = { tokens: perIp.burst, at: t };
        sources.set(ip, b);
      }
      refill(b, perIp, t);
      refill(total, global, t);
      if (b.tokens < 1 || total.tokens < 1) return false;
      b.tokens--;
      total.tokens--;
      return true;
    },
  };
}

const warned = new Map();

// True when this sighting would move a friend who was just seen elsewhere. It is then ignored as a whole
// (last_seen included), so DMs stay on the old address and a real move is accepted once that goes quiet.
function isHijack(db, steamId, ip, nowS) {
  const row = db
    .prepare('SELECT l.ip_address AS ip, l.last_seen AS seen FROM lan_players l JOIN friends f ON f.steam_id = l.steam_id WHERE l.steam_id = ?')
    .get(steamId);
  if (!row || !row.ip || row.ip === ip || Math.abs(nowS - row.seen) >= MOVE_GUARD_S) return false;
  const key = `${steamId} ${ip}`;
  if (!(nowS - warned.get(key) < MOVE_GUARD_S)) {
    if (warned.size >= 256) warned.clear();
    warned.set(key, nowS);
    logWarn(`friend ${steamId} also announced from ${ip}; keeping ${row.ip}`);
  }
  return true;
}

module.exports = { MAX_MESSAGE, MAX_NAME, MAX_GAME_NAME, isSteamId, isPlayerId, clip, createLimiter, isHijack };
