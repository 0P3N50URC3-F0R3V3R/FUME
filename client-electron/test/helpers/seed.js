'use strict';

// Deterministic synthetic data (no personal data). Used both to build the
// DB that the old PHP build serves for golden capture and to build the DB
// the Node handlers run against, so both see identical rows.

const BASE = 1700000000;
// lan_players older than 30s are filtered by the handlers; a far-future
// last_seen keeps them "online" regardless of when the fixtures are replayed.
const LAN_LAST_SEEN = 4102444800;

const SELF_STEAM_ID = '76561197960265729';
const FRIEND_STEAM_ID = '76561197960265730';
const OTHER_STEAM_ID = '76561197960265731';

function seedDb(db) {
  db.transaction(() => {
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('server_url', '')").run();

    db.prepare(
      `INSERT INTO users (id, username, password_hash, steam_id, persona_name, status, email, vpn_ips, is_active)
       VALUES (1, 'testuser', 'x-not-a-real-hash', ?, 'Test Persona', 'online', 'test@example.invalid', '', 1)`
    ).run(SELF_STEAM_ID);

    const game = db.prepare(
      `INSERT INTO games (id, appid, name, install_path, exe_path, exe_args, install_date, playtime_minutes,
                          last_played, cover_path, background_path, icon_path, hidden, version, server_appid,
                          description, genre, dev, release_year, metadata_cached)
       VALUES (@id, @appid, @name, @install_path, @exe_path, '', @install_date, @playtime_minutes,
               @last_played, NULL, NULL, NULL, @hidden, @version, @appid,
               @description, @genre, @dev, @release_year, @metadata_cached)`
    );
    game.run({
      id: 1, appid: '1001', name: 'Alpha Arena', install_path: 'C:\\FakeGames\\AlphaArena',
      exe_path: 'C:\\FakeGames\\AlphaArena\\alpha.exe', install_date: BASE - 86400, playtime_minutes: 125,
      last_played: BASE - 3600, hidden: 0, version: '1.0.0', description: 'Synthetic arena shooter',
      genre: 'Action', dev: 'Test Studio', release_year: 2020, metadata_cached: 1,
    });
    game.run({
      id: 2, appid: '1002', name: 'beta Racing', install_path: 'C:\\FakeGames\\BetaRacing',
      exe_path: 'C:\\FakeGames\\BetaRacing\\beta.exe', install_date: BASE - 172800, playtime_minutes: 59,
      last_played: BASE - 7200, hidden: 0, version: '2.1', description: '',
      genre: 'Racing', dev: 'Test Studio', release_year: 2018, metadata_cached: 0,
    });
    game.run({
      id: 3, appid: '1003', name: 'Gamma Hidden', install_path: null, exe_path: null,
      install_date: BASE - 259200, playtime_minutes: 0, last_played: null, hidden: 1, version: '0.1',
      description: '', genre: '', dev: '', release_year: null, metadata_cached: 0,
    });

    db.prepare(
      `INSERT INTO friends (id, steam_id, display_name, avatar_path, is_pinned, added_date)
       VALUES (1, ?, 'Friendly Tester', NULL, 1, ?)`
    ).run(FRIEND_STEAM_ID, BASE - 1000);

    const lan = db.prepare(
      `INSERT INTO lan_players (steam_id, username, persona_name, status, current_appid, current_game, ip_address, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    lan.run(FRIEND_STEAM_ID, 'friend1', 'Friendly Tester', 'in-game', '1001', 'Alpha Arena', '10.0.0.2', LAN_LAST_SEEN);
    lan.run(OTHER_STEAM_ID, 'stranger', 'Zed Stranger', 'online', null, null, '10.0.0.3', LAN_LAST_SEEN);

    const chat = db.prepare(
      `INSERT INTO chat_messages (id, from_steam_id, from_name, to_steam_id, message, timestamp, is_read, is_outgoing)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    chat.run(1, FRIEND_STEAM_ID, 'Friendly Tester', SELF_STEAM_ID, 'hello there', BASE + 10, 0, 0);
    chat.run(2, SELF_STEAM_ID, 'Test Persona', FRIEND_STEAM_ID, 'hi back', BASE + 20, 1, 1);

    const notif = db.prepare('INSERT INTO notifications (id, type, data_json, timestamp, is_read) VALUES (?, ?, ?, ?, ?)');
    notif.run(1, 'chat', JSON.stringify({ from: 'Friendly Tester', message: 'hello there' }), BASE + 10, 0);
    notif.run(2, 'invite', JSON.stringify({ from: 'Friendly Tester', appid: '1001' }), BASE + 30, 1);

    const dl = db.prepare(
      `INSERT INTO downloads (id, appid, game_name, total_bytes, downloaded_bytes, status, started_at, finished_at, error_msg, rar_temp_path)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
    );
    dl.run(1, '2001', 'Delta Download', 1000000, 250000, 'downloading', BASE, null, null);
    dl.run(2, '2002', 'Epsilon Failed', 500000, 0, 'error', BASE, null, 'synthetic failure');

    db.prepare(
      `INSERT INTO game_gbe_settings (appid, launch_preset, extra_args, dlc_enabled_json, gbe_listen_port, gbe_offline, disable_overlay, updated_at)
       VALUES ('1001', 'default', '-windowed', '{"5001":true}', 47584, 0, -1, ?)`
    ).run(BASE);
  })();
}

module.exports = { seedDb, SELF_STEAM_ID, FRIEND_STEAM_ID, OTHER_STEAM_ID, BASE, LAN_LAST_SEEN };
