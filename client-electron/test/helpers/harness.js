'use strict';

const { openDb, settingSet } = require('../../core/db');
const { createApp } = require('../../core/protocol');
const { seedDb } = require('./seed');

function mk({ seed = true, session = true, services = {} } = {}) {
  const db = openDb(':memory:');
  if (seed) seedDb(db);
  if (session) settingSet(db, 'session_user_id', '1');
  const app = createApp({ db, services });
  const call = (method, p, body, headers) => {
    const init = { method };
    if (body !== undefined) {
      if (typeof body === 'string' || body instanceof FormData) init.body = body;
      else {
        init.body = JSON.stringify(body);
        init.headers = { 'Content-Type': 'application/json' };
      }
    }
    if (headers) init.headers = { ...(init.headers || {}), ...headers };
    return app.fetch(new Request('fume://app' + p, init));
  };
  return { db, app, call };
}

// remote double: routes maps path -> json (or function(path) -> json); anything else -> null.
function fakeRemote({ url = 'http://srv.invalid:7070', routes = {}, buffers = {} } = {}) {
  const calls = [];
  return {
    calls,
    url: () => url,
    online: () => true,
    async get(p, opts) {
      calls.push({ path: p, timeout: opts && opts.timeout });
      const r = routes[p];
      return typeof r === 'function' ? r(p) : r === undefined ? null : r;
    },
    async getBuffer(u) {
      return buffers[u] ?? null;
    },
  };
}

module.exports = { mk, fakeRemote };
