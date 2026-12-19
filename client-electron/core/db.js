'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { DDL, COLUMN_MIGRATIONS, MIGRATIONS, DEFAULT_SETTINGS } = require('./schema');

// VACUUM INTO reads through SQLite, so rows still in the WAL are part of the copy.
const vacuumInto = (db, dest) => db.prepare('VACUUM INTO ?').run(dest);

// Copies an existing database to <file>.bak-v<version>[.n] without ever replacing an earlier backup.
function backupBeforeMigration(db, filePath, version, backupTo = vacuumInto) {
  const base = `${filePath}.bak-v${version}`;
  let dest = base;
  for (let n = 1; fs.existsSync(dest); n++) dest = `${base}.${n}`;
  try {
    backupTo(db, dest);
  } catch (e) {
    fs.rmSync(dest, { force: true });
    throw new Error(`Could not create the database backup ${dest}: ${e.message}. The database was not migrated.`);
  }
  return dest;
}

function openDb(filePath, { backupTo } = {}) {
  const isNew = filePath === ':memory:' || !fs.existsSync(filePath);
  if (filePath !== ':memory:') fs.mkdirSync(path.dirname(filePath), { recursive: true });

  const db = new Database(filePath);
  db.pragma('busy_timeout = 5000');
  const version = db.pragma('user_version', { simple: true });
  // Must stay ahead of every statement that writes (journal mode, DDL, column and versioned migrations).
  if (!isNew && version < MIGRATIONS.length) {
    try {
      backupBeforeMigration(db, filePath, version, backupTo);
    } catch (e) {
      db.close();
      throw e;
    }
  }
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(DDL);

  for (const [table, cols] of Object.entries(COLUMN_MIGRATIONS)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [col, def] of Object.entries(cols)) {
      if (!have.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    }
  }

  for (let v = version; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      MIGRATIONS[v](db);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }

  if (isNew) {
    const ins = db.prepare('INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)');
    db.transaction(() => {
      for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, v);
    })();
  }
  return db;
}

function settingGet(db, key, def) {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ? LIMIT 1').get(key);
  return row === undefined ? def : row.value === null ? '' : String(row.value);
}

function settingSet(db, key, value) {
  db.prepare(
    'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

function activeUser(db) {
  return db.prepare('SELECT * FROM users WHERE is_active = 1 LIMIT 1').get();
}

module.exports = { openDb, settingGet, settingSet, activeUser };
