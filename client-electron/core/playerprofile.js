'use strict';

const { phpString, phpInt, isObject } = require('./functions');
const { MAX_GAME_NAME, clip } = require('./peers');

// Small enough to ride on a presence datagram.
const MAX_BIO = 2000;
const MAX_GAMES = 5;

const count = (v) => Math.max(0, phpInt(v));

// What other players see of a local user.
function ownProfile(db, user) {
  const games = db
    .prepare(`SELECT name, playtime_minutes AS minutes FROM games WHERE playtime_minutes > 0 AND COALESCE(hidden, 0) = 0
      ORDER BY last_played DESC LIMIT ${MAX_GAMES}`)
    .all();
  const total = db.prepare('SELECT COALESCE(SUM(playtime_minutes), 0) AS n FROM games WHERE COALESCE(hidden, 0) = 0').get().n;
  return cleanProfile({ bio: user.custom_note, games, total });
}

// A peer's profile is untrusted: only the known fields, clipped.
function cleanProfile(p) {
  if (!isObject(p)) return null;
  return {
    bio: clip(phpString(p.bio ?? ''), MAX_BIO),
    games: (Array.isArray(p.games) ? p.games : []).slice(0, MAX_GAMES).filter(isObject)
      .map((g) => ({ name: clip(phpString(g.name ?? ''), MAX_GAME_NAME), minutes: count(g.minutes) })),
    total: count(p.total),
  };
}

// Kept after the player goes offline, so a friend's profile can still be opened.
function saveProfile(db, sid, name, profile, now) {
  const clean = cleanProfile(profile);
  if (!clean) return;
  db.prepare(`INSERT INTO player_profiles (steam_id, name, profile, seen) VALUES (?, ?, ?, ?)
    ON CONFLICT(steam_id) DO UPDATE SET name = excluded.name, profile = excluded.profile, seen = excluded.seen`)
    .run(sid, name, JSON.stringify(clean), now);
}

function loadProfile(db, sid) {
  const row = db.prepare('SELECT * FROM player_profiles WHERE steam_id = ?').get(sid);
  if (!row) return null;
  try {
    return { name: row.name, seen: row.seen, ...cleanProfile(JSON.parse(row.profile)) };
  } catch {
    return null;
  }
}

module.exports = { ownProfile, cleanProfile, saveProfile, loadProfile, MAX_BIO };
