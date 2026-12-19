'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { openDb, settingGet, settingSet, activeUser } = require('../core/db');
const { TABLES, COLUMN_MIGRATIONS } = require('../core/schema');
const { seedDb } = require('./helpers/seed');

const realDb = path.join(__dirname, '..', 'data', 'fume.db');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fume-db-'));
}

function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
}

test('fresh db: tables, user_version, pragmas, defaults', () => {
  const dir = tmpDir();
  const db = openDb(path.join(dir, 'fume.db'));
  try {
    const names = tableNames(db);
    for (const t of TABLES) assert.ok(names.includes(t), `missing table ${t}`);
    assert.equal(db.pragma('user_version', { simple: true }), 4);
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    assert.equal(db.pragma('busy_timeout', { simple: true }), 5000);
    assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
    assert.equal(settingGet(db, 'server_url'), '');
    assert.equal(settingGet(db, 'theme'), 'dark');
    assert.equal(settingGet(db, 'gbe_overlay_hotkey'), 'SHIFT+TAB');
    assert.equal(settingGet(db, 'missing', 'dflt'), 'dflt');
    assert.equal(settingGet(db, 'missing'), undefined);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('defaults are seeded only for a new file', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'fume.db');
  let db = openDb(file);
  db.prepare('DELETE FROM app_settings WHERE key = ?').run('theme');
  db.close();
  db = openDb(file);
  try {
    assert.equal(settingGet(db, 'theme'), undefined);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settingSet upserts; activeUser returns the active row', () => {
  const db = openDb(':memory:');
  try {
    settingSet(db, 'server_url', 'http://a');
    settingSet(db, 'server_url', 'http://b');
    assert.equal(settingGet(db, 'server_url'), 'http://b');
    assert.equal(activeUser(db), undefined);
    seedDb(db);
    assert.equal(activeUser(db).username, 'testuser');
  } finally {
    db.close();
  }
});

test('old PHP-era db gets additive column migrations in place', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'old.db');
  const old = new Database(file);
  old.exec(`
    CREATE TABLE games (id INTEGER PRIMARY KEY AUTOINCREMENT, appid TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      install_path TEXT, exe_path TEXT, exe_args TEXT DEFAULT '', install_date INTEGER,
      playtime_minutes INTEGER DEFAULT 0, last_played INTEGER, cover_path TEXT, background_path TEXT,
      icon_path TEXT, hidden INTEGER DEFAULT 0, version TEXT);
    CREATE TABLE chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, from_steam_id TEXT, from_name TEXT,
      to_steam_id TEXT, message TEXT, timestamp INTEGER, is_read INTEGER DEFAULT 0, is_outgoing INTEGER DEFAULT 0);
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO games (appid, name) VALUES ('7', 'Legacy');
    INSERT INTO app_settings VALUES ('server_url', 'http://keep.me:1');
  `);
  old.close();
  const db = openDb(file);
  try {
    for (const [table, cols] of Object.entries(COLUMN_MIGRATIONS)) {
      const have = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      for (const c of Object.keys(cols)) assert.ok(have.includes(c), `${table}.${c}`);
    }
    assert.equal(db.prepare('SELECT name FROM games WHERE appid = ?').get('7').name, 'Legacy');
    assert.equal(settingGet(db, 'server_url'), 'http://keep.me:1');
    assert.equal(settingGet(db, 'theme'), undefined);
    assert.equal(db.pragma('user_version', { simple: true }), 4);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('copy of real data/fume.db opens and migrates', { skip: !fs.existsSync(realDb) && 'data/fume.db absent' }, () => {
  const dir = tmpDir();
  const file = path.join(dir, 'fume.db');
  fs.copyFileSync(realDb, file);
  const before = new Database(file, { readonly: true });
  const gamesBefore = before.prepare('SELECT appid, name FROM games ORDER BY id').all();
  const urlBefore = before.prepare("SELECT value FROM app_settings WHERE key = 'server_url'").get();
  before.close();

  const db = openDb(file);
  try {
    const names = tableNames(db);
    for (const t of TABLES) assert.ok(names.includes(t), `missing table ${t}`);
    assert.ok(db.pragma('user_version', { simple: true }) >= 1);
    const gamesAfter = db.prepare('SELECT appid, name FROM games ORDER BY id').all();
    assert.deepEqual(gamesAfter, gamesBefore);
    assert.equal(settingGet(db, 'server_url'), urlBefore ? String(urlBefore.value) : undefined);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seedDb yields the synthetic rows', () => {
  const db = openDb(':memory:');
  try {
    seedDb(db);
    const count = (t) => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
    assert.equal(count('users'), 1);
    assert.equal(count('games'), 3);
    assert.equal(count('friends'), 1);
    assert.equal(count('chat_messages'), 2);
    assert.equal(count('notifications'), 2);
    assert.equal(count('downloads'), 2);
    assert.equal(count('lan_players'), 2);
    assert.equal(settingGet(db, 'server_url'), '');
  } finally {
    db.close();
  }
});

test('legacy downloads table gains manifest_json; rows kept; user_version 4', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'fume.db');
  const old = new Database(file);
  old.exec(`
    CREATE TABLE downloads (id INTEGER PRIMARY KEY AUTOINCREMENT, appid TEXT NOT NULL, game_name TEXT,
      total_bytes INTEGER DEFAULT 0, downloaded_bytes INTEGER DEFAULT 0, status TEXT DEFAULT 'queued',
      started_at INTEGER, finished_at INTEGER, error_msg TEXT, rar_temp_path TEXT);
    INSERT INTO downloads (appid, game_name, status) VALUES ('9', 'Old', 'complete');
  `);
  old.pragma('user_version = 1');
  old.close();
  const db = openDb(file);
  try {
    assert.ok(db.prepare('PRAGMA table_info(downloads)').all().some((c) => c.name === 'manifest_json'));
    const r = db.prepare('SELECT * FROM downloads').get();
    assert.equal(r.game_name, 'Old');
    assert.equal(r.manifest_json, null);
    assert.equal(db.pragma('user_version', { simple: true }), 4);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('user_version 2 db gains games.manifest_json / update_available; rows kept; user_version 4', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'fume.db');
  const old = new Database(file);
  old.exec(`
    CREATE TABLE games (id INTEGER PRIMARY KEY AUTOINCREMENT, appid TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      install_path TEXT, exe_path TEXT, exe_args TEXT DEFAULT '', install_date INTEGER,
      playtime_minutes INTEGER DEFAULT 0, last_played INTEGER, version TEXT);
    INSERT INTO games (appid, name, version) VALUES ('5', 'Two', '1.0');
  `);
  old.pragma('user_version = 2');
  old.close();
  const db = openDb(file);
  try {
    const cols = db.prepare('PRAGMA table_info(games)').all();
    assert.ok(cols.some((c) => c.name === 'manifest_json'));
    assert.ok(cols.some((c) => c.name === 'update_available'));
    const r = db.prepare('SELECT * FROM games').get();
    assert.equal(r.name, 'Two');
    assert.equal(r.manifest_json, null);
    assert.equal(r.update_available, 0);
    assert.equal(db.pragma('user_version', { simple: true }), 4);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- pre-migration backup -------------------------------------------------------------------------

const PHP_ERA = `
  CREATE TABLE games (id INTEGER PRIMARY KEY AUTOINCREMENT, appid TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    install_path TEXT, exe_path TEXT, exe_args TEXT DEFAULT '', install_date INTEGER,
    playtime_minutes INTEGER DEFAULT 0, last_played INTEGER, version TEXT);
  CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
  INSERT INTO games (appid, name) VALUES ('7', 'Legacy');
`;

function phpEraDb(dir) {
  const file = path.join(dir, 'fume.db');
  const old = new Database(file);
  old.pragma('journal_mode = WAL');
  old.exec(PHP_ERA);
  return { file, old };
}

const backups = (dir) => fs.readdirSync(dir).filter((f) => f.includes('.bak')).sort();
const rows = (file) => {
  const db = new Database(file);
  try {
    return {
      version: db.pragma('user_version', { simple: true }),
      cols: db.prepare('PRAGMA table_info(games)').all().map((c) => c.name),
      tables: tableNames(db).sort(),
      names: db.prepare('SELECT name FROM games ORDER BY id').all().map((r) => r.name),
    };
  } finally {
    db.close();
  }
};

test('backup: an old db is copied (WAL content included) before any migration touches it', () => {
  const dir = tmpDir();
  const { file, old } = phpEraDb(dir);
  // second connection keeps the rows in the WAL while openDb runs
  old.pragma('wal_autocheckpoint = 0');
  old.exec("INSERT INTO games (appid, name) VALUES ('8', 'OnlyInWal')");
  const db = openDb(file);
  db.close();
  old.close();
  try {
    assert.deepEqual(backups(dir), ['fume.db.bak-v0']);
    const bak = rows(path.join(dir, 'fume.db.bak-v0'));
    assert.equal(bak.version, 0);
    assert.deepEqual(bak.names, ['Legacy', 'OnlyInWal']);
    assert.deepEqual(bak.tables.filter((t) => !t.startsWith('sqlite_')), ['app_settings', 'games']);
    assert.ok(!bak.cols.includes('manifest_json'));
    assert.equal(rows(file).version, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backup: none for a new db or an up-to-date one', () => {
  const dir = tmpDir();
  try {
    openDb(path.join(dir, 'fume.db')).close();
    openDb(path.join(dir, 'fume.db')).close();
    assert.deepEqual(backups(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backup: an existing backup is never overwritten', () => {
  const dir = tmpDir();
  const { file, old } = phpEraDb(dir);
  old.close();
  fs.writeFileSync(path.join(dir, 'fume.db.bak-v0'), 'precious');
  try {
    openDb(file).close();
    assert.equal(fs.readFileSync(path.join(dir, 'fume.db.bak-v0'), 'utf8'), 'precious');
    assert.deepEqual(backups(dir), ['fume.db.bak-v0', 'fume.db.bak-v0.1']);
    assert.deepEqual(rows(path.join(dir, 'fume.db.bak-v0.1')).names, ['Legacy']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backup: failure aborts before anything is migrated', () => {
  const dir = tmpDir();
  const { file, old } = phpEraDb(dir);
  old.close();
  const before = rows(file);
  try {
    assert.throws(() => openDb(file, { backupTo: () => { throw new Error('disk full'); } }), /backup.*disk full.*not.*migrated/is);
    assert.deepEqual(rows(file), before);
    assert.deepEqual(backups(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backup: a partial backup file is removed when the copy fails', () => {
  const dir = tmpDir();
  const { file, old } = phpEraDb(dir);
  old.close();
  try {
    assert.throws(() => openDb(file, { backupTo: (_db, dest) => { fs.writeFileSync(dest, 'half'); throw new Error('boom'); } }), /boom/);
    assert.deepEqual(backups(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
