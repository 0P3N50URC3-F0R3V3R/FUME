'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('original-fs');
const os = require('node:os');
const path = require('node:path');

const { listFolder } = require('../game/chunks');
const { scanFolder } = require('../game/scan');
const { compile } = require('../game/ignorerules');
const { createSourceHandlers, ORIGIN } = require('../core/ipc');

function game(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-ignore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const rel of ['game.exe', 'config.dll', 'bin/config.dll', 'saves/slot1', 'logs/a.log', 'mods/my_mod.exe', 'app.asar']) {
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), 'x');
  }
  return root;
}

const RULES = ['saves/', '*.log', '/config.dll', 'mods/my_*'];

test('ignored files and folders are not listed; an emptied folder stays', async (t) => {
  const r = await listFolder(game(t), { ignore: compile(RULES) });
  assert.deepEqual(r.files.map((f) => f.path), ['app.asar', 'bin/config.dll', 'game.exe']);
  assert.deepEqual(r.dirs, ['logs', 'mods']);
  assert.equal(r.ignored, 4);
});

test('an ignored link or bad entry does not fail the folder', async (t) => {
  const root = game(t);
  fs.symlinkSync(path.join(root, 'bin'), path.join(root, 'linked'), 'junction');
  await assert.rejects(listFolder(root), /folder contains a link: linked/);
  await listFolder(root, { ignore: compile(['linked/']) });
});

test('the scan does not see ignored programs', async (t) => {
  const scan = await scanFolder({ folder: game(t), ignore: compile(RULES) });
  assert.deepEqual(scan.exes.map((e) => e.path), ['game.exe']);
});

test('a picked folder is listed one level at a time, and nothing outside it', async (t) => {
  const root = game(t);
  const h = createSourceHandlers({ services: {}, db: null, showFolderDialog: async () => ({ canceled: false, filePaths: [root] }) });
  const { token } = await h.pickFolder(ORIGIN);
  const top = await h.listFolder({ token, dir: '' }, ORIGIN);
  assert.deepEqual(top.entries.map((e) => [e.name, e.dir]), [['bin', true], ['logs', true], ['mods', true], ['saves', true], ['app.asar', false], ['config.dll', false], ['game.exe', false]]);
  assert.deepEqual((await h.listFolder({ token, dir: 'saves' }, ORIGIN)).entries, [{ name: 'slot1', dir: false }]);
  for (const bad of [{ token, dir: '..' }, { token, dir: 'C:/' }, { token: 'nope', dir: '' }])
    assert.equal((await h.listFolder(bad, ORIGIN)).ok, false, JSON.stringify(bad));
  assert.equal((await h.listFolder({ token }, 'https://evil/')).ok, false);
});
