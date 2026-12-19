'use strict';

const fs = require('node:fs');
const path = require('node:path');

const APP_DIR = path.join(__dirname, '..');

// The packaged build is portable: its data lives beside FUME.exe, not inside resources/app.
function resolveDataDir({ env, packaged, execPath, appDir }) {
  if (env.FUME_DATA_DIR) return env.FUME_DATA_DIR;
  return path.join(packaged ? path.dirname(execPath) : appDir, 'data');
}

// Under ELECTRON_RUN_AS_NODE (tests) require('electron') is not the Electron API and has no app.
function isPackaged() {
  if (!process.versions.electron) return false;
  return !!require('electron').app?.isPackaged;
}

function dataDir() {
  return resolveDataDir({ env: process.env, packaged: isPackaged(), execPath: process.execPath, appDir: APP_DIR });
}

// Keeps Electron's own files (cache, cookies, single-instance lock) in the data folder instead of %APPDATA%.
// Must run before app 'ready' and before requestSingleInstanceLock().
function makePortable(app, dir) {
  if (!app.isPackaged) return;
  const userData = path.resolve(dir, 'electron');
  fs.mkdirSync(userData, { recursive: true });
  app.setPath('userData', userData);
}

module.exports = { resolveDataDir, dataDir, makePortable };
