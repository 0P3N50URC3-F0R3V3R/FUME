'use strict';

// Trust-on-first-use pin of the server's server_id, bound to the URL it was learned from.
const { settingGet, settingSet } = require('./db');

const isServerId = (v) => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);

const pinnedId = (db, url) => (settingGet(db, 'server_id_url', '') === url ? settingGet(db, 'server_id', '') : '');

function pinServer(db, url, id) {
  settingSet(db, 'server_id', id);
  settingSet(db, 'server_id_url', url);
}

const clearPin = (db) => pinServer(db, '', '');

module.exports = { isServerId, pinnedId, pinServer, clearPin };
