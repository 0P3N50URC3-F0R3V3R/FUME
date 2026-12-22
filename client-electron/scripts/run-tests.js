'use strict';

// better-sqlite3 is built for Electron's ABI, so tests run under Electron-as-node.
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.join(__dirname, '..');
const electron = require('electron');
const fs = require('node:fs');

function findTests(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return findTests(p);
    return e.name.endsWith('.test.js') ? [path.relative(root, p)] : [];
  });
}

const files = process.argv.length > 2 ? process.argv.slice(2) : findTests(path.join(root, 'test'));
const args = ['--test', ...files];
// Tests must never write into the real data/ (log lines included).
const dataDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fume-test-data-'));
const r = spawnSync(electron, args, {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TZ: 'UTC', FUME_DATA_DIR: dataDir, FUME_ANY_APPID: '1', FUME_UPDATE_API: 'http://updates.invalid' },
});
fs.rmSync(dataDir, { recursive: true, force: true });
process.exit(r.status === null ? 1 : r.status);
