'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { adminScript } = require('./helpers/admin-dom');

const XSS = '"\'><img src=x onerror=PWN()>';
const base = { depots: { depots: [] }, news: { news: [] }, users: { users: [] } };

test('Server updates card: version, mode and result are text, the mode is read-only', async () => {
  const p = adminScript({ ...base, update: { current: XSS, mode: XSS, prerelease: true, checkedAt: 1, available: { version: XSS, prerelease: true }, installable: null } });
  await p.open('overview');
  const text = p.shown();
  assert.ok(text.includes('Server updates'));
  assert.ok(text.includes(XSS));
  assert.ok(text.includes('Update available: ' + XSS + ' (pre-release)'));
  assert.ok(text.includes('FUME_UPDATE_MODE'));
  assert.equal(p.find((n) => n.tag === 'select' && n.name === 'update_mode').length, 0);
  assert.equal(p.buttons('Install and restart').length, 1);
});

test('Server updates card: an old server without the endpoint says so and offers no install', async () => {
  const p = adminScript({ ...base });
  await p.open('overview');
  assert.ok(p.shown().includes('Server updates'));
  assert.equal(p.buttons('Install and restart').length, 0);
});

test('Server updates card: nothing to install, errors and an uninstallable server', async () => {
  let p = adminScript({ ...base, update: { current: '0.9.0', mode: 'ask', checkedAt: 1, available: null } });
  await p.open('overview');
  assert.ok(p.shown().includes('The server is up to date.'));
  assert.equal(p.buttons('Install and restart')[0], undefined);
  p = adminScript({ ...base, update: { current: '0.9.0', mode: 'ask', checkedAt: 1, error: 'rate limited, try later' } });
  await p.open('overview');
  assert.ok(p.shown().includes('Update check failed: rate limited, try later'));
  p = adminScript({ ...base, update: { current: '0.9.0', mode: 'off', checkedAt: 1, available: { version: '0.9.1' }, installable: 'Updates install only into the packaged FUME folder, not into a development checkout' } });
  await p.open('overview');
  assert.ok(p.shown().includes('development checkout'));
  assert.equal(p.buttons('Install and restart').length, 0);
});

test('Server updates card: Check now and Install call the admin endpoints, then wait for the new version', async () => {
  const p = adminScript({ ...base, update: { current: '0.9.0', mode: 'auto', checkedAt: 1, available: { version: '0.9.1' }, installable: null }, 'POST update/check': { current: '0.9.0', mode: 'auto', checkedAt: 2, available: null } });
  await p.open('overview');
  await p.buttons('Check now')[0].onclick();
  await p.settle();
  assert.ok(p.shown().includes('The server is up to date.'));
  assert.deepEqual(p.changes().map((c) => c.slice(0, 2)), [['POST', 'update/check']]);
});

test('Server updates card: install starts the update and follows it until the version changes', async () => {
  let reads = 0;
  const responses = { ...base, 'POST update/install': {} };
  Object.defineProperty(responses, 'update', {
    get: () => (++reads < 3
      ? { current: '0.9.0', mode: 'auto', checkedAt: 1, available: { version: '0.9.1' }, installable: null, install: reads === 2 ? { state: 'downloading', pct: 50 } : null }
      : { current: '0.9.1', mode: 'auto', checkedAt: null, available: null }),
  });
  const p = adminScript(responses);
  await p.open('overview');
  await p.buttons('Install and restart')[0].onclick();
  assert.deepEqual(p.changes().map((c) => c.slice(0, 2)), [['POST', 'update/install']]);
  assert.deepEqual(p.toasts, ['Server updated']);
  assert.ok(p.shown().includes('0.9.1'));
});
