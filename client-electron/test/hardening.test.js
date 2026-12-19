'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-hard-'));

const { CSP } = require('../core/protocol');
const { openDb, settingGet, settingSet } = require('../core/db');
const { createRemote } = require('../net/remote');
const { isServerUrl } = require('../core/serverurl');
const { mk, fakeRemote } = require('./helpers/harness');

const directive = (name) => CSP.split(';').map((d) => d.trim()).find((d) => d.startsWith(name + ' '));

test('CSP: object-src, base-uri, frame-ancestors, https/wss connect', () => {
  assert.equal(directive('object-src'), "object-src 'none'");
  assert.equal(directive('base-uri'), "base-uri 'self'");
  assert.equal(directive('frame-ancestors'), "frame-ancestors 'none'");
  for (const s of ["'self'", 'http:', 'https:', 'ws:', 'wss:']) assert.ok(directive('connect-src').split(' ').includes(s), s);
});

test('assets are served with nosniff (hits and misses)', async () => {
  const { call } = mk();
  for (const p of ['/assets/js/app.js', '/assets/nope.js', '/data_proxy.php?type=cover&appid=1']) {
    assert.equal((await call('GET', p)).headers.get('x-content-type-options'), 'nosniff', p);
  }
});

test('isServerUrl: empty or http(s) only', () => {
  for (const ok of ['', '  ', 'http://a', 'https://a:1/', 'HTTP://A', ' http://a ']) assert.equal(isServerUrl(ok), true, ok);
  for (const bad of ['a:7070', 'ftp://a', 'file:///c:/', 'javascript:alert(1)', 'http:/a', '//a', 'ws://a']) assert.equal(isServerUrl(bad), false, bad);
});

test('remote.setUrl ignores a non-http URL; a stored one counts as offline', () => {
  const db = openDb(':memory:');
  settingSet(db, 'server_url', 'file:///c:/windows');
  let touched = 0;
  const remote = createRemote({ db, fetchImpl: async () => { touched++; throw new Error('x'); }, WebSocketImpl: class { constructor() { touched++; } on() {} terminate() {} } });
  try {
    assert.equal(remote.url(), '');
    assert.equal(remote.setUrl('ftp://x'), false);
    assert.equal(remote.url(), '');
    assert.equal(touched, 0);
    remote.setUrl('http://127.0.0.1:1/');
    assert.equal(remote.url(), 'http://127.0.0.1:1');
    assert.equal(remote.setUrl('nonsense'), false);
    assert.equal(remote.url(), 'http://127.0.0.1:1');
  } finally {
    remote.stop();
  }
});

test('settings_save rejects a non-http server_url and saves nothing', async () => {
  const set = [];
  const remote = { ...fakeRemote(), setUrl: (u) => set.push(u) };
  const { db, call } = mk({ services: { remote } });
  const res = await call('POST', '/api/settings_save.php', { theme: 'zzz', server_url: 'ftp://x' });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { success: false, error: 'Server URL must start with http:// or https://' });
  assert.notEqual(settingGet(db, 'theme'), 'zzz');
  assert.equal(settingGet(db, 'server_url'), '');
  assert.deepEqual(set, []);
  for (const u of ['', 'https://ok:1']) {
    assert.equal((await call('POST', '/api/settings_save.php', { server_url: u })).status, 200);
  }
  assert.deepEqual(set, ['', 'https://ok:1']);
});
