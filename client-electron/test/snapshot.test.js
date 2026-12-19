'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSnapshot } = require('../core/snapshot');
const bcrypt = require('../core/bcrypt');

test('snapshot: remote_url, store, news, status in WS-connect order and shape', () => {
  const store = [{ appid: '1' }];
  const news = [{ id: 2 }];
  const snap = buildSnapshot({ remoteUrl: 'http://h:7070', storeCache: store, newsCache: news, lastOnline: true });
  assert.deepEqual(snap, [
    { type: 'remote_url', data: 'http://h:7070' },
    { type: 'store', data: store },
    { type: 'news', data: news },
    { type: 'status', data: { online: true } },
  ]);
  assert.deepEqual(buildSnapshot({ remoteUrl: '', storeCache: [], newsCache: [], lastOnline: undefined })[3], { type: 'status', data: { online: false } });
});

test('bcrypt.verify rejects excessive cost immediately', () => {
  const t = Date.now();
  assert.equal(bcrypt.verify('x', '$2y$31$' + 'a'.repeat(22) + 'b'.repeat(31)), false);
  assert.equal(bcrypt.verify('x', '$2y$17$' + 'a'.repeat(22) + 'b'.repeat(31)), false);
  assert.ok(Date.now() - t < 500);
});
