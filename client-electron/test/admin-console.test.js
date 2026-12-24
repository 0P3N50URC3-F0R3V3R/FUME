'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mk } = require('./helpers/harness');

function setup(reply) {
  const calls = [];
  const account = {
    status: () => ({ signedIn: true }),
    call: async (path, options) => { calls.push({ path, ...options }); return reply; },
  };
  const { call } = mk({ services: { account } });
  const send = async () => (await call('POST', '/api/admin.php', { method: 'POST', path: 'console', body: { line: 'users' } })).json();
  return { calls, send };
}

test('admin relay: console passes through, with time for a slow command', async () => {
  const { calls, send } = setup({ status: 200, data: { success: true, output: 'alice' } });
  assert.deepEqual(await send(), { success: true, output: 'alice' });
  assert.equal(calls[0].path, '/admin/api/console');
  assert.deepEqual(calls[0].json, { line: 'users' });
  assert.equal(calls[0].timeout, 10 * 60_000);
});

test('admin relay: a server without the console endpoint is named as too old', async () => {
  const { send } = setup({ status: 404, data: null });
  assert.deepEqual(await send(), { success: false, error: 'This server is too old for remote commands' });
});
