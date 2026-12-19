'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveDataDir, makePortable } = require('../core/paths');

const APP = 'C:\\src\\client-electron';
const EXE = 'D:\\My Games (LAN)\\FUME\\FUME.exe';

test('development: data/ inside the app folder', () => {
  assert.equal(resolveDataDir({ env: {}, packaged: false, execPath: EXE, appDir: APP }), path.join(APP, 'data'));
});

test('packaged: data/ beside FUME.exe', () => {
  assert.equal(
    resolveDataDir({ env: {}, packaged: true, execPath: EXE, appDir: 'D:\\My Games (LAN)\\FUME\\resources\\app' }),
    'D:\\My Games (LAN)\\FUME\\data'
  );
});

test('FUME_DATA_DIR overrides both layouts; an empty value does not', () => {
  for (const packaged of [true, false]) {
    assert.equal(resolveDataDir({ env: { FUME_DATA_DIR: 'E:\\x' }, packaged, execPath: EXE, appDir: APP }), 'E:\\x');
  }
  assert.equal(resolveDataDir({ env: { FUME_DATA_DIR: '' }, packaged: false, execPath: EXE, appDir: APP }), path.join(APP, 'data'));
});

function fakeApp(isPackaged) {
  const set = [];
  return { isPackaged, set, setPath: (name, value) => set.push([name, value]) };
}

test('makePortable: packaged moves userData to data/electron and creates it', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fume-paths-')), 'data');
  const app = fakeApp(true);
  makePortable(app, dir);
  assert.deepEqual(app.set, [['userData', path.join(dir, 'electron')]]);
  assert.ok(fs.statSync(path.join(dir, 'electron')).isDirectory());
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

test('makePortable: a relative data dir is made absolute for setPath', () => {
  const cwd = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-paths-'));
  process.chdir(tmp);
  try {
    const app = fakeApp(true);
    makePortable(app, 'rel');
    assert.ok(path.isAbsolute(app.set[0][1]));
  } finally {
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('makePortable: development leaves Electron paths alone', () => {
  const app = fakeApp(false);
  makePortable(app, path.join(os.tmpdir(), 'fume-paths-never'));
  assert.deepEqual(app.set, []);
  assert.ok(!fs.existsSync(path.join(os.tmpdir(), 'fume-paths-never')));
});
