'use strict';

// Keeps the active local user's profile on the server account: texts, emulator IDs, playtime and the avatar.
const fs = require('node:fs');
const path = require('node:path');
const { settingGet } = require('./db');
const { dataDir, safeFilename, displayName, phpString, logWarn } = require('./functions');

const MAX_AVATAR = 5 * 1024 * 1024;

const avatarFile = (username) => path.join(dataDir(), 'users', safeFilename(String(username)), 'avatar.png');

// What players see of this user, and what the profile page lists.
const playedGames = (db) => db.prepare(`SELECT appid, name, playtime_minutes AS minutes, COALESCE(last_played, 0) AS last FROM games
  WHERE playtime_minutes > 0 AND COALESCE(hidden, 0) = 0 ORDER BY playtime_minutes DESC, name LIMIT 500`).all();

function createProfileSync({ db, account }) {
  const activeUser = () => db.prepare('SELECT * FROM users WHERE id = ?').get(settingGet(db, 'session_user_id', ''));

  // A new PC or a fresh install gets back what the account already has.
  async function restore(user, adopt) {
    const r = await account.call('/api/profile');
    const profile = r?.data?.profile;
    if (!profile) return;
    const file = avatarFile(user.username);
    if (profile.avatar && !fs.existsSync(file)) {
      const res = await account.download(`/api/users/${Number(profile.id)}/avatar`);
      if (res?.ok) {
        const bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.length && bytes.length <= MAX_AVATAR) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, bytes);
          db.prepare('UPDATE users SET avatar_path = ? WHERE id = ?').run(file, user.id);
        }
      }
    }
    // A user made just now from the server account keeps being the same player.
    if (adopt) {
      const taken = (id) => db.prepare('SELECT 1 FROM users WHERE steam_id = ? AND id != ?').get(id, user.id);
      const set = (column, value) => value && db.prepare(`UPDATE users SET ${column} = ? WHERE id = ?`).run(phpString(value), user.id);
      set('persona_name', profile.persona);
      if (/^\d{17}$/.test(profile.steam_id) && !taken(profile.steam_id)) set('steam_id', profile.steam_id);
      set('emu_epic_id', profile.epic_id);
      set('emu_epic_uid', profile.epic_uid);
    }
    if (!user.custom_note && profile.bio) db.prepare('UPDATE users SET custom_note = ? WHERE id = ?').run(phpString(profile.bio), user.id);
  }

  // Never throws: the server may be away, or older than this client.
  async function sync({ restore: first = false, avatar = false, adopt = false } = {}) {
    try {
      if (!account.status().signedIn) return;
      let user = activeUser();
      if (!user) return;
      if (first) {
        await restore(user, adopt);
        user = activeUser();
      }
      const games = playedGames(db);
      await account.call('/api/profile', {
        method: 'PUT',
        json: {
          persona: displayName(user), bio: phpString(user.custom_note ?? ''), steam_id: phpString(user.steam_id ?? ''),
          epic_id: phpString(user.emu_epic_id ?? ''), epic_uid: phpString(user.emu_epic_uid ?? ''),
          games, total: games.reduce((n, g) => n + g.minutes, 0),
          hidden: db.prepare('SELECT appid FROM games WHERE hidden = 1').all().map((g) => g.appid),
        },
      });
      const file = avatarFile(user.username);
      if ((first || avatar) && fs.existsSync(file) && fs.statSync(file).size <= MAX_AVATAR) {
        await account.call('/api/profile/avatar', { method: 'PUT', body: fs.readFileSync(file), headers: { 'Content-Type': 'application/octet-stream' } });
      }
    } catch (e) {
      logWarn('profile sync: ' + e.message);
    }
  }

  return { sync };
}

module.exports = { createProfileSync, avatarFile, playedGames };
