'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('original-fs');
const os = require('node:os');
const path = require('node:path');
const { sourceProblem, fileProblem, fetchRules } = require('../game/uploadrules');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-rules-'));
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
const dir = (...parts) => {
  const p = path.join(ROOT, ...parts);
  fs.mkdirSync(p, { recursive: true });
  return p;
};
const none = { folders: [], only: [], files: [] };

test('a drive root and the Windows folder are refused with an empty list', () => {
  const drive = process.env.SystemDrive + '\\';
  for (const p of [drive, process.env.SystemRoot, path.join(process.env.SystemRoot, 'System32')]) assert.match(sourceProblem(p, none), /cannot be uploaded/, p);
});

test('a blocked folder covers what is inside; a folder-only rule does not', () => {
  const inside = dir('private', 'deep');
  const game = dir('programs', 'Game');
  const rules = { folders: [path.join(ROOT, 'private')], only: [path.join(ROOT, 'programs')], files: [] };
  assert.match(sourceProblem(inside, rules), /cannot be uploaded/);
  assert.match(sourceProblem(path.join(ROOT, 'PRIVATE'), rules), /cannot be uploaded/);
  assert.match(sourceProblem(path.join(ROOT, 'programs'), rules), /cannot be uploaded/);
  assert.equal(sourceProblem(game, rules), null);
});

test('rules take %variables% and any drive; an unknown variable blocks nothing', () => {
  process.env.FUME_RULE_TEST = ROOT;
  const p = dir('var', 'x');
  assert.match(sourceProblem(p, { ...none, folders: ['%fume_rule_test%\\var'] }), /cannot be uploaded/);
  assert.match(sourceProblem(p, { ...none, folders: ['?:' + path.join(ROOT, 'var').slice(2)] }), /cannot be uploaded/);
  assert.equal(sourceProblem(p, { ...none, folders: ['%NO_SUCH_VARIABLE%'] }), null);
});

test('a blacklisted file name is found anywhere in the list', () => {
  const rules = { ...none, files: ['pagefile.sys', '*.ke?'] };
  assert.equal(fileProblem([{ path: 'a/game.exe' }], rules), null);
  assert.match(fileProblem([{ path: 'a/PageFile.sys' }], rules), /a\/PageFile\.sys/);
  assert.match(fileProblem([{ path: 'b/my.key' }], rules), /b\/my\.key/);
  assert.equal(fileProblem([{ path: 'keys/readme' }], rules), null);
});

test('rules come from the server; only an old server leaves the list empty', async () => {
  const account = (reply) => ({ call: async () => reply });
  assert.deepEqual(await fetchRules(account({ status: 200, data: { success: true, folders: ['a'], only: ['b'], files: ['c'] } })), { folders: ['a'], only: ['b'], files: ['c'] });
  assert.deepEqual(await fetchRules(account({ status: 404, data: null })), none);
  for (const reply of [null, { status: 500, data: null }]) await assert.rejects(fetchRules(account(reply)), /upload rules/);
});
