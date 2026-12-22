'use strict';

const { settingGet } = require('./db');

// Read-only mode: a local profile that only downloads. No server account, no friends or chat; LAN presence stays for LAN play.
const readOnly = (db) => settingGet(db, 'read_only', '0') === '1';

const SOCIAL_PAGES = new Set(['friends', 'chat', 'community', 'players', 'player']);

const SOCIAL_APIS = new Set(['friends_list', 'friend_add', 'friend_remove', 'players', 'chat_send', 'chat_delete',
  'chat_attachment', 'chat_stream', 'chat_unread', 'gbe_event', 'users'].map((name) => `/api/${name}.php`));

module.exports = { readOnly, SOCIAL_PAGES, SOCIAL_APIS };
