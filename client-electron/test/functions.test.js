'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-fn-'));

const f = require('../core/functions');
const { openDb, settingGet, settingSet } = require('../core/db');
const { createRouter } = require('../core/router');

const BASE = 'fume://app';

test('jsonInput: JSON object, urlencoded, multipart text fields, junk', async () => {
  const mkreq = (body, ct) => new Request(BASE + '/x', { method: 'POST', body, headers: ct ? { 'content-type': ct } : {} });
  assert.deepEqual(await f.jsonInput(mkreq('{"a":1,"b":[2]}', 'application/json')), { a: 1, b: [2] });
  assert.deepEqual(await f.jsonInput(mkreq('[1,2]', 'application/json')), {});
  assert.deepEqual(await f.jsonInput(mkreq('a=1&b=x%20y', 'application/x-www-form-urlencoded')), { a: '1', b: 'x y' });
  assert.deepEqual(await f.jsonInput(mkreq('', 'application/json')), {});
  assert.deepEqual(await f.jsonInput(mkreq('not json', 'text/plain')), {});
  const fd = new FormData();
  fd.append('persona_name', 'Zed');
  fd.append('avatar', new Blob([Buffer.from('xx')]), 'a.png');
  assert.deepEqual(await f.jsonInput(new Request(BASE + '/x', { method: 'POST', body: fd })), { persona_name: 'Zed' });
  const parsed = await f.parseBody(new Request(BASE + '/x', { method: 'POST', body: fd }));
  assert.equal(parsed.files.avatar.name, 'a.png');
});

test('router exposes multipart fields as ctx.body and files as ctx.files', async () => {
  const r = createRouter({ db: null });
  r.add('POST', '/up', (ctx) => ({ json: { body: ctx.body, file: ctx.files.f && ctx.files.f.size } }));
  const fd = new FormData();
  fd.append('k', 'v');
  fd.append('f', new Blob([Buffer.from('abc')]), 'f.bin');
  const res = await r.dispatch(new Request(BASE + '/up', { method: 'POST', body: fd }));
  assert.deepEqual(await res.json(), { body: { k: 'v' }, file: 3 });
});

test('php cast helpers', () => {
  assert.equal(f.phpString(null), '');
  assert.equal(f.phpString(true), '1');
  assert.equal(f.phpString(false), '');
  assert.equal(f.phpString(1.5), '1.5');
  assert.equal(f.phpInt('abc'), 0);
  assert.equal(f.phpInt('12abc'), 12);
  assert.equal(f.phpInt(' 7'), 7);
  assert.equal(f.phpInt('1e3'), 1000);
  assert.equal(f.phpInt(null), 0);
  assert.equal(f.phpEmpty('0'), true);
  assert.equal(f.phpEmpty([]), true);
  assert.equal(f.phpEmpty('a'), false);
  assert.equal(f.phpUrlencode('a b&c/~'), 'a+b%26c%2F%7E');
  assert.equal(f.formatBytes(0), '0 B');
  assert.equal(f.formatBytes(1536), '1.5 KB');
  assert.equal(f.formatBytes(1073741824), '1 GB');
  assert.equal(f.formatMinutes(59), '59m');
  assert.equal(f.formatMinutes(125), '2h 5m');
});

test('settingGet: SQL NULL reads as "" like PHP (string)null, missing -> default', () => {
  const db = openDb(':memory:');
  db.prepare('INSERT INTO app_settings (key, value) VALUES (?, NULL)').run('nullkey');
  assert.equal(settingGet(db, 'nullkey', 'dflt'), '');
  assert.equal(settingGet(db, 'absent', 'dflt'), 'dflt');
  assert.equal(settingGet(db, 'absent', null), null);
  settingSet(db, 'k', 5);
  assert.equal(settingGet(db, 'k', ''), '5');
});
