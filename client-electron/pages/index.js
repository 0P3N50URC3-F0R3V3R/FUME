'use strict';

// Page slug -> renderer. Each renderer is (ctx) => ({ status?, body }) producing the inner
// body markup that core/routes.js wraps in the layout.
module.exports = {
  library: require('./library').render,
  game: require('./game').render,
  store: require('./store').render,
  profile: (ctx) => require('./settings_page').render(ctx, 'profile'),
  settings: require('./settings_page').render,
  logs: require('./logs').render,
  console: require('./console').render,
  downloads: require('./downloads').render,
  friends: require('./friends').render,
  chat: require('./chat').render,
  community: require('./community').render,
  notifications: require('./notifications').render,
  admin: require('./admin').render,
  player: require('./player').render,
  players: require('./players').render,
};
