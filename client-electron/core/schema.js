'use strict';

const DDL = `
CREATE TABLE IF NOT EXISTS app_settings (
    key   TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE IF NOT EXISTS users (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    username           TEXT NOT NULL,
    password_hash      TEXT NOT NULL,
    steam_id           TEXT UNIQUE,
    persona_name       TEXT,
    status             TEXT DEFAULT 'online',
    avatar_path        TEXT,
    email              TEXT,
    custom_note        TEXT,
    profile_background TEXT,
    vpn_ips            TEXT DEFAULT '',
    is_active          INTEGER DEFAULT 0,
    gbe_name           TEXT DEFAULT '',
    epic_name          TEXT DEFAULT '',
    emu_epic_id        TEXT DEFAULT '',
    emu_epic_uid       TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS games (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    appid            TEXT NOT NULL UNIQUE,
    name             TEXT NOT NULL,
    install_path     TEXT,
    exe_path         TEXT,
    exe_args         TEXT DEFAULT '',
    install_date     INTEGER,
    playtime_minutes INTEGER DEFAULT 0,
    last_played      INTEGER,
    cover_path       TEXT,
    background_path  TEXT,
    icon_path        TEXT,
    hidden           INTEGER DEFAULT 0,
    version          TEXT,
    server_appid     TEXT
);

CREATE TABLE IF NOT EXISTS friends (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    steam_id     TEXT NOT NULL UNIQUE,
    display_name TEXT,
    avatar_path  TEXT,
    is_pinned    INTEGER DEFAULT 0,
    added_date   INTEGER
);

CREATE TABLE IF NOT EXISTS lan_players (
    steam_id      TEXT PRIMARY KEY,
    username      TEXT,
    persona_name  TEXT,
    status        TEXT,
    current_appid TEXT,
    current_game  TEXT,
    ip_address    TEXT,
    last_seen     INTEGER
);

CREATE TABLE IF NOT EXISTS player_profiles (
    steam_id  TEXT PRIMARY KEY,
    name      TEXT,
    profile   TEXT,
    seen      INTEGER
);

CREATE TABLE IF NOT EXISTS chat_messages (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    from_steam_id  TEXT,
    from_name      TEXT,
    to_steam_id    TEXT,
    message        TEXT,
    timestamp      INTEGER,
    is_read        INTEGER DEFAULT 0,
    is_outgoing    INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS notifications (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    type      TEXT,
    data_json TEXT,
    timestamp INTEGER,
    is_read   INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS downloads (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    appid             TEXT NOT NULL,
    game_name         TEXT,
    total_bytes       INTEGER DEFAULT 0,
    downloaded_bytes  INTEGER DEFAULT 0,
    status            TEXT DEFAULT 'queued',
    started_at        INTEGER,
    finished_at       INTEGER,
    error_msg         TEXT,
    rar_temp_path     TEXT
);

CREATE TABLE IF NOT EXISTS game_gbe_settings (
    appid              TEXT PRIMARY KEY,
    launch_preset      TEXT DEFAULT '',
    extra_args         TEXT DEFAULT '',
    dlc_enabled_json   TEXT DEFAULT '{}',
    gbe_listen_port    INTEGER DEFAULT 0,
    gbe_offline        INTEGER DEFAULT 0,
    disable_overlay    INTEGER DEFAULT -1,
    updated_at         INTEGER
);

CREATE TABLE IF NOT EXISTS game_identity (
    appid           TEXT PRIMARY KEY,
    epic_id         TEXT,
    epic_product_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_chat_ts ON chat_messages (timestamp);
CREATE INDEX IF NOT EXISTS idx_chat_from_ts ON chat_messages (from_steam_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_notif_ts ON notifications (timestamp);
CREATE INDEX IF NOT EXISTS idx_lan_seen ON lan_players (last_seen);
`;

const TABLES = [
  'app_settings', 'users', 'games', 'friends', 'lan_players',
  'chat_messages', 'notifications', 'downloads', 'game_gbe_settings',
  'game_identity',
];

// ALTER TABLE ... ADD COLUMN when missing; runs on every open (mirrors db.php).
const COLUMN_MIGRATIONS = {
  game_gbe_settings: {
    overrides_json: "TEXT DEFAULT ''",
  },
  users: {
    gbe_name: "TEXT DEFAULT ''",
    epic_name: "TEXT DEFAULT ''",
    emu_epic_id: "TEXT DEFAULT ''",
    emu_epic_uid: "TEXT DEFAULT ''",
  },
  games: {
    server_appid: 'TEXT',
    gbe_settings_path: "TEXT DEFAULT ''",
    description: "TEXT DEFAULT ''",
    genre: "TEXT DEFAULT ''",
    dev: "TEXT DEFAULT ''",
    release_year: 'INTEGER',
    logo_path: 'TEXT',
    banner_path: 'TEXT',
    metadata_cached: 'INTEGER DEFAULT 0',
    manifest_json: 'TEXT',
    update_available: 'INTEGER DEFAULT 0',
    build_id: 'TEXT',
    incomplete: 'INTEGER DEFAULT 0',
    favorite: 'INTEGER DEFAULT 0',
    category: "TEXT DEFAULT ''",
    kind: "TEXT DEFAULT 'game'",
  },
  downloads: {
    manifest_json: 'TEXT',
    kind: 'TEXT',
    install_root: 'TEXT',
    repaired: 'INTEGER DEFAULT 0',
  },
  chat_messages: {
    attachment_path: 'TEXT',
    attachment_type: 'TEXT',
    attachment_name: 'TEXT',
  },
};

// Versioned migrations; index i brings user_version i -> i+1. #1 is a marker:
// every column of the PHP-era schema is covered by COLUMN_MIGRATIONS.
const MIGRATIONS = [
  () => {},
  // #2 is a marker too: downloads.manifest_json is added by COLUMN_MIGRATIONS (Task 9).
  () => {},
  // #3 is a marker too: games.manifest_json / games.update_available come from COLUMN_MIGRATIONS (Task 10).
  () => {},
  // #4 is a marker too: users.gbe_name / users.epic_name come from COLUMN_MIGRATIONS.
  () => {},
];

const DEFAULT_SETTINGS = {
  server_url: '',
  theme: 'dark',
  language: 'english',
  download_path: 'C:\\Games',
  beacon_port: '47585',
  beacon_interval: '3',
  gbe_disable_overlay: '0',
  gbe_show_console: '0',
  gbe_enable_account_avatar: '1',
  gbe_enable_voice_chat: '0',
  gbe_record_playtime: '1',
  gbe_new_app_ticket: '1',
  gbe_gc_token: '1',
  gbe_offline: '0',
  gbe_disable_networking: '0',
  gbe_disable_lobby_creation: '0',
  gbe_disable_lan_only: '0',
  gbe_listen_port: '47584',
  gbe_overlay_hook_delay: '3',
  gbe_overlay_achievement_notif: '1',
  gbe_overlay_friend_notif: '1',
  gbe_overlay_hotkey: 'SHIFT+TAB',
  dev_mode: '1',
  fume_overlay_hotkey: 'F9',
  close_behavior: 'tray',
  remember_window: '1',
  auto_sync: '1',
};

module.exports = { DDL, TABLES, COLUMN_MIGRATIONS, MIGRATIONS, DEFAULT_SETTINGS };
