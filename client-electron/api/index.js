'use strict';

const handlers = [
  'app_setting', 'settings_save', 'me', 'profile_update', 'games', 'installed_games', 'game_settings', 'game_identity', 'game_folder',
  'game_hide', 'game_meta', 'game_shortcut', 'game_delete', 'game_uninstall', 'game_add', 'logs_tail', 'server_status', 'sync_games',
  'store_list', 'store_detail', 'server_news', 'cache_metadata',
  'notif_count', 'notif_stream', 'notif_recent', 'chat_unread', 'launch', 'download', 'download_control', 'downloads_clear', 'download_progress', 'friends_list', 'friend_add',
  'friend_remove', 'players', 'chat_send', 'chat_delete', 'chat_attachment', 'chat_stream', 'gbe_event', 'exit',
  'discover', 'netdiag', 'saves', 'server_identity', 'server_account', 'admin', 'locations', 'refresh_library', 'update', 'users',
  'console', 'tray_seen', 'notif_clear',
];

function registerAll(router) {
  for (const name of handlers) require(`./${name}`).register(router);
}

module.exports = { registerAll };
