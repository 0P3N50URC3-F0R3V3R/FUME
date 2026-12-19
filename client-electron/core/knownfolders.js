'use strict';

// The Windows folders the %DOCUMENTS% and %SAVEDGAMES% save tokens stand for. Either may be redirected.

const path = require('node:path');
const { execFileSync } = require('node:child_process');

const KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders';
// Electron has no name for Saved Games.
const SAVED_GAMES = '{4C5C32FF-BB9D-43B0-B5B4-2D72E54EAAA4}';

// reg.exe writes in the console's code page: switched to UTF-8 so that accented folder names survive.
const queryRegistry = (name) => execFileSync('cmd.exe', ['/d', '/s', '/c', `"chcp 65001>nul & reg query "${KEY}" /v ${name}"`],
  { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });

function savedGamesFolder({ env = process.env, query = queryRegistry } = {}) {
  try {
    const m = /REG_(?:EXPAND_)?SZ[ \t]+(.+?)[ \t]*\r?$/m.exec(query(SAVED_GAMES));
    const dir = m && m[1].replace(/%([^%]+)%/g, (all, name) => env[name] ?? all);
    if (dir && path.isAbsolute(dir) && !/[%�]/.test(dir)) return dir;
  } catch {}
  return path.join(env.USERPROFILE ?? '', 'Saved Games');
}

function knownFolders(app, options) {
  let documents;
  try {
    documents = app.getPath('documents');
  } catch {}
  return { documents, savedGames: savedGamesFolder(options) };
}

module.exports = { knownFolders, savedGamesFolder };
