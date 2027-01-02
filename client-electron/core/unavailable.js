'use strict';

const { settingGet, settingSet } = require('./db');

// The games on a missing drive of the server, as its last reply named them. An old server names none.
function rememberUnavailable(db, list) {
  settingSet(db, 'unavailable_appids', JSON.stringify(Array.isArray(list) ? list.map(String) : []));
}

const unavailableSet = (db) => new Set(JSON.parse(settingGet(db, 'unavailable_appids', '[]')));

module.exports = { rememberUnavailable, unavailableSet };
