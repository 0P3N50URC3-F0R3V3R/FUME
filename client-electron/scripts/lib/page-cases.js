'use strict';

// Cases for test/pages-parity.test.js; test/golden/pages holds what the retired PHP UI rendered for them.
// [name, query string, page slug, customized?]. The customized cases run after customize(db)
// has been applied, so non-default settings / escaping / avatar branches are covered too.
const path = require('node:path');

const CASES = [
  ['game_noappid', 'page=game', 'game'],
  ['profile', 'page=profile', 'profile'],
  ['settings', 'page=settings', 'settings'],
  ['logs', 'page=logs', 'logs'],
  ['console', 'page=console', 'console'],
  ['chat', 'page=chat', 'chat'],
  ['friends', 'page=friends', 'friends'],
  ['downloads', 'page=downloads', 'downloads'],
  ['community', 'page=community', 'community'],
  ['settings_popup', 'page=settings&popup=1', 'settings'],
  ['profile_custom', 'page=profile', 'profile', true],
  ['settings_custom', 'page=settings', 'settings', true],
];

const AVATAR_FILE = path.join(__dirname, '..', '..', 'package.json');

// Non-default values with HTML-special characters, a second persona, a real avatar file.
function customize(db) {
  const set = db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const settings = {
    server_url: 'http://srv.invalid:7070/"x"&<y>',
    language: 'german',
    dev_mode: '1',
    download_path: 'D:\Games & "Stuff"',
    max_simultaneous_dl: '4',
    beacon_port: '47999',
    gbe_offline: '1',
    gbe_enable_account_avatar: '0',
    gbe_overlay_hotkey: "F1'<",
    close_behavior: 'exit',
    fume_overlay_hotkey: '',
  };
  for (const [k, v] of Object.entries(settings)) set.run(k, v);
  db.prepare(
    `UPDATE users SET persona_name = ?, custom_note = ?, profile_background = 'space', status = 'busy',
       vpn_ips = ?, avatar_path = ?, email = ? WHERE id = 1`
  ).run('Per<son>a "Q" & \'R\'', 'note <b>bold</b>\n& "quotes"', '10.0.0.1\n10.0.0.2', AVATAR_FILE, 'a"b@example.invalid');
  db.prepare(
    `INSERT INTO users (id, username, password_hash, steam_id, persona_name, status, email, vpn_ips, is_active)
     VALUES (2, 'second<user>', 'x', '76561197960265799', 'Second & Co', 'online', '', '', 0)`
  ).run();
}

module.exports = { CASES, customize };
