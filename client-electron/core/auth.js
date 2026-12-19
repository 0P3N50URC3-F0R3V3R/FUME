'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { settingGet, settingSet } = require('./db');
const bcrypt = require('./bcrypt');
const { dataDir, logInfo, logWarn, safeFilename } = require('./functions');

const SESSION_KEY = 'session_user_id';

function generateSteamId() {
  // Steam64 IDs start at 76561197960265728. Add a random 32-bit value.
  return String(76561197960265728n + BigInt(crypto.randomInt(1, 2 ** 32)));
}

const phpTrim = (s) => s.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, '');

function register(db, { username = '', password = '', email = null } = {}) {
  username = phpTrim(String(username));
  password = String(password);
  if (username === '' || Buffer.byteLength(username) < 3) {
    return { ok: false, error: 'Username must be at least 3 characters.' };
  }
  if (Buffer.byteLength(password) < 4) {
    return { ok: false, error: 'Password must be at least 4 characters.' };
  }
  if (db.prepare('SELECT id FROM users WHERE username = ? LIMIT 1').get(username)) {
    return { ok: false, error: 'Username already exists.' };
  }
  const steamId = generateSteamId();
  const hash = bcrypt.hash(password);
  try {
    fs.mkdirSync(path.join(dataDir(), 'users', safeFilename(username)), { recursive: true });
  } catch {}
  const info = db
    .prepare(
      `INSERT INTO users (username, password_hash, steam_id, persona_name, status, email, vpn_ips)
       VALUES (?, ?, ?, ?, 'online', ?, '')`
    )
    .run(username, hash, steamId, username, email);
  logInfo(`Registered user: ${username} (steam_id=${steamId})`);
  return { ok: true, user_id: Number(info.lastInsertRowid) };
}

function login(db, username, password) {
  const user = db.prepare('SELECT * FROM users WHERE username = ? LIMIT 1').get(String(username));
  if (!user || !bcrypt.verify(String(password), user.password_hash)) {
    logWarn(`Failed login attempt for: ${username}`);
    return false;
  }
  db.transaction(() => {
    db.exec('UPDATE users SET is_active = 0');
    db.prepare('UPDATE users SET is_active = 1 WHERE id = ?').run(user.id);
    settingSet(db, SESSION_KEY, user.id);
  })();
  logInfo(`Login: ${username}`);
  return true;
}

function logout(db) {
  db.exec('UPDATE users SET is_active = 0');
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(SESSION_KEY);
}

function currentUser(db) {
  const id = parseInt(settingGet(db, SESSION_KEY, ''), 10);
  if (!id) return undefined;
  return db.prepare('SELECT * FROM users WHERE id = ? LIMIT 1').get(id);
}

function anyUserExists(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0;
}

module.exports = { register, login, logout, currentUser, anyUserExists, generateSteamId };
