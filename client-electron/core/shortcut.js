'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { phpString } = require('./functions');
const { resolveCommand } = require('../game/launcher');
const { safeFilename } = require('./functions');
const { interpreter } = require('./gbe_settings');

function manifestOf(game) {
  try {
    const m = JSON.parse(game.manifest_json || 'null');
    return m && typeof m === 'object' ? m : null;
  } catch {
    return null;
  }
}

// The commands a shortcut can start: each launch command of the manifest, else the stored exe.
function commandList(game) {
  const manifest = manifestOf(game);
  const cmds = manifest && Array.isArray(manifest.launch_commands) ? manifest.launch_commands.filter((c) => c && typeof c === 'object') : [];
  if (cmds.length === 0) return [{ index: -1, label: path.basename(phpString(game.exe_path)) || 'Play' }];
  return cmds.map((c, i) => ({ index: manifest.launch_commands.indexOf(c), label: phpString(c.label) || phpString(c.exe_name) || `Command ${i + 1}` }));
}

// Writes <desktop>\<name>.lnk straight to the game's exe, so FUME need not be running.
// index undefined: asks (returns `choose`) when there are several commands.
function createShortcut(db, appid, { index, writeShortcut, desktopDir }) {
  const game = db.prepare('SELECT * FROM games WHERE appid = ?').get(appid);
  if (!game || !phpString(game.install_path)) return { error: 'Game not installed' };
  const list = commandList(game);
  if (index === undefined && list.length > 1) return { choose: list };
  const idx = index === undefined ? -1 : index;
  const { exe, args } = resolveCommand(game, manifestOf(game), idx, '', '');
  if (!exe || !fs.statSync(exe, { throwIfNoEntry: false })?.isFile()) return { error: 'Game executable not found' };
  const label = list.length > 1 ? list.find((c) => c.index === idx)?.label : '';
  const name = safeFilename(label ? `${game.name} - ${label}` : game.name) || 'Game';
  const file = path.join(desktopDir(), name + '.lnk');
  const run = interpreter(exe, args) || { file: exe, args };
  if (!writeShortcut(file, { target: run.file, cwd: path.dirname(exe), args: run.args, description: game.name, icon: run.file, iconIndex: 0 })) return { error: 'Could not write the shortcut' };
  return { path: file };
}

module.exports = { createShortcut, commandList };
