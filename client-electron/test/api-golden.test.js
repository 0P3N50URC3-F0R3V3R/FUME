'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-golden-'));

const { openDb, settingSet } = require('../core/db');
const { createApp } = require('../core/protocol');
const { seedDb } = require('./helpers/seed');

const GOLDEN_DIR = path.join(__dirname, 'golden');
// exe_missing depends on what is on this PC's disk (missing-exe.test.js); from_build is new (install-library.test.js).
const VOLATILE = new Set(['now', 'ts', 'timestamp', 'last_seen', 'exe_missing', 'from_build', 'favorite', 'category', 'overrides', 'globals', 'overrides_json']);
const OTHER_BATCH = new Set();

function strip(v) {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).filter(([k]) => !VOLATILE.has(k)).map(([k, x]) => [k, strip(x)]));
  }
  return v;
}

for (const file of fs.readdirSync(GOLDEN_DIR).filter((f) => f.endsWith('.json')).sort()) {
  const name = file.replace(/\.json$/, '');
  if (OTHER_BATCH.has(name)) continue;
  test(`golden: ${name}`, async () => {
    const fx = JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, file), 'utf8'));
    const db = openDb(':memory:');
    seedDb(db);
    if (!name.endsWith('_unauth')) settingSet(db, 'session_user_id', '1');
    const app = createApp({ db, services: {} });
    const url = new URL('fume://app' + fx.request.path);
    for (const [k, v] of Object.entries(fx.request.query)) url.searchParams.set(k, v);
    const res = await app.fetch(new Request(url, { method: fx.request.method }));
    assert.equal(res.status, fx.status);
    assert.deepEqual(strip(await res.json()), strip(fx.body));
  });
}
