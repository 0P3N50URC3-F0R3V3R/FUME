'use strict';

// SmartSteamEmu: the loader reads SmartSteamEmu.ini beside it. FUME only sets who the player is.
const fs = require('original-fs');
const path = require('node:path');
const { mergeIni } = require('./overrides');

const INI = 'SmartSteamEmu.ini';
const MAX_DEPTH = 2;

// The ini that belongs to a loader, within two folders of the install.
function findSseIni(installRoot) {
  const walk = (dir, depth) => {
    let names;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    const hit = names.find((e) => e.isFile() && e.name.toLowerCase() === INI.toLowerCase());
    if (hit && names.some((e) => e.isFile() && /^smartsteamloader.*\.exe$/i.test(e.name))) return path.join(dir, hit.name);
    if (depth >= MAX_DEPTH) return null;
    for (const e of names) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const found = walk(path.join(dir, e.name), depth + 1);
      if (found) return found;
    }
    return null;
  };
  return walk(installRoot, 0);
}

const oneLine = (s) => String(s).replace(/[\r\n]+/g, ' ').trim();

// AppId only replaces an empty or 0 one: the admin's own choice stays.
function applySseIdentity(file, { name, steamId, appid }) {
  const raw = fs.readFileSync(file, 'latin1');
  const current = /^\s*AppId\s*=\s*(\S*)/im.exec(raw)?.[1] ?? '';
  const id = /(\d+)$/.exec(String(appid))?.[1];
  const lines = ['[SmartSteamEmu]', `PersonaName=${oneLine(name)}`];
  if (/^[1-9]\d{0,19}$/.test(steamId)) lines.push('SteamIdGeneration=Manual', `ManualSteamId=${steamId}`);
  if ((current === '' || current === '0') && id) lines.push(`AppId=${id}`);
  const out = mergeIni(raw, lines.join('\r\n') + '\r\n');
  if (out === raw) return false;
  const mode = fs.statSync(file).mode;
  if (!(mode & 0o200)) fs.chmodSync(file, mode | 0o200);
  fs.writeFileSync(file, out, 'latin1');
  if (!(mode & 0o200)) fs.chmodSync(file, mode);
  return true;
}

module.exports = { findSseIni, applySseIdentity };
