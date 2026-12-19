'use strict';

const { settingGet } = require('../core/db');
const { phpTrim } = require('../core/functions');

// No auth required: only reads non-sensitive app settings, local only.
function appSetting(ctx) {
  const key = phpTrim(ctx.query.key ?? '');
  if (key === '') return { json: { value: null } };
  return { json: { key, value: settingGet(ctx.db, key, null) } };
}

function register(router) {
  router.add('*', '/api/app_setting.php', appSetting);
}

module.exports = { register };
