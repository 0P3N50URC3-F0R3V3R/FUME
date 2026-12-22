'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const users = require('../api/users');

function handler() {
  const routes = {};
  users.register({ add: (_m, path, fn) => { routes[path] = fn; } });
  return routes['/api/users.php'];
}

const ask = async (query, status, data) => (await handler()({
  user: { id: 1 },
  query,
  services: { account: { status: () => ({ signedIn: true }), call: async () => ({ status, data }) } },
})).json;

test('a server without the player list is named as too old, not quoted', async () => {
  assert.deepEqual(await ask({}, 404, { success: false, error: 'Unknown action: users' }),
    { success: false, error: 'This server is too old for the player list. Update the server.' });
  assert.equal((await ask({ id: '9' }, 404, { success: false, error: 'No such user' })).error, 'No such user');
  assert.equal((await ask({}, 500, { success: false, error: 'boom' })).error, 'boom');
});
