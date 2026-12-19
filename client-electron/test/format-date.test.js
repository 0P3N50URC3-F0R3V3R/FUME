'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const FUNCTIONS = path.join(__dirname, '..', 'core', 'functions.js');
const EPOCH = 1699999000; // 2023-11-14 21:56:40 UTC

function run(tz) {
  const code = `const {formatDate}=require(${JSON.stringify(FUNCTIONS)});console.log(formatDate(${EPOCH},true)+'|'+formatDate(${EPOCH}))`;
  const r = spawnSync(process.execPath, ['-e', code], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TZ: tz },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test('formatDate follows the process timezone', () => {
  assert.equal(run('UTC'), '2023-11-14 21:56|2023-11-14');
  assert.equal(run('Asia/Tokyo'), '2023-11-15 06:56|2023-11-15');
  assert.equal(run('America/Los_Angeles'), '2023-11-14 13:56|2023-11-14');
});
