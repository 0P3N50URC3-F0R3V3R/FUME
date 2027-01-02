'use strict';

function addColumn(db, table, column, ddl) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

const migrations = [
    db => {
        addColumn(db, 'depots', 'sha256', 'TEXT');
        addColumn(db, 'depots', 'install_steps_json', "TEXT DEFAULT '[]'");
        addColumn(db, 'depots', 'save_paths_json', "TEXT DEFAULT '[]'");
    },
    db => {
        addColumn(db, 'users', 'role', "TEXT DEFAULT 'user'");
        addColumn(db, 'users', 'status', "TEXT DEFAULT 'active'");
    },
    // Only a brand-new server lets its first account claim admin. On an upgrade that would hand the server
    // to whichever player gets there first, so its operator names the admin from the console.
    (db, { fresh }) => {
        db.exec('CREATE TABLE IF NOT EXISTS server_meta (key TEXT PRIMARY KEY, value TEXT)');
        if (!fresh) db.exec("INSERT OR IGNORE INTO server_meta (key, value) VALUES ('console_admin', '1')");
    },
    db => {
        db.exec(`CREATE TABLE IF NOT EXISTS depot_files (
            appid TEXT NOT NULL, path TEXT NOT NULL COLLATE NOCASE, content TEXT NOT NULL, PRIMARY KEY(appid, path))`);
        addColumn(db, 'depots', 'nemir_settings_path', "TEXT DEFAULT ''");
    },
    db => {
        addColumn(db, 'depots', 'build_id', 'TEXT');
        addColumn(db, 'depots', 'install_size', 'INTEGER DEFAULT 0');
    },
    // Tools (dedicated servers, modding tools) are listed apart from games.
    db => addColumn(db, 'depots', 'kind', "TEXT DEFAULT 'game'"),
    // Depot folders on other drives; a NULL location_id is the main folder.
    db => {
        db.exec('CREATE TABLE IF NOT EXISTS depot_locations (id TEXT PRIMARY KEY, path TEXT NOT NULL)');
        addColumn(db, 'depots', 'location_id', 'TEXT');
    },
];

function runMigrations(db, { fresh = false } = {}) {
    let v = db.pragma('user_version', { simple: true });
    while (v < migrations.length) {
        db.transaction(() => {
            migrations[v](db, { fresh });
            db.pragma(`user_version = ${v + 1}`);
        })();
        v++;
    }
}

module.exports = { migrations, runMigrations };
