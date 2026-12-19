'use strict';

// The folders games are installed into. download_path stays the default one; install_locations holds them all.
// Only the main process adds one (a native dialog): a page can only name a folder that is already listed.

const { settingGet, settingSet } = require('./db');
const { isSystemPath, canonical } = require('./pathguard');

const trimmed = (p) => String(p).replace(/[\\/]+$/, '');
const defaultLocation = (db) => trimmed(settingGet(db, 'download_path', 'C:\\Games'));
const refuse = (status, message) => Object.assign(new Error(message), { status });

function listLocations(db) {
  let stored;
  try {
    stored = JSON.parse(settingGet(db, 'install_locations', '[]'));
  } catch {}
  const list = (Array.isArray(stored) ? stored : []).filter((p) => typeof p === 'string' && p !== '');
  const main = defaultLocation(db);
  if (main !== '' && !list.includes(main)) list.unshift(main);
  return list;
}

const save = (db, list) => settingSet(db, 'install_locations', JSON.stringify(list));

function addLocation(db, dir) {
  if (isSystemPath(dir)) throw refuse(400, 'This folder cannot be used for games: ' + dir);
  const added = trimmed(dir);
  const list = listLocations(db);
  const known = list.find((p) => canonical(p).toLowerCase() === canonical(added).toLowerCase());
  if (known) return known;
  save(db, [...list, added]);
  return added;
}

function known(db, dir) {
  const list = listLocations(db);
  if (!list.includes(dir)) throw refuse(400, 'Unknown install location');
  return list;
}

// Only forgets the folder: its files and the games installed there stay as they are.
function removeLocation(db, dir) {
  const list = known(db, dir);
  if (dir === defaultLocation(db)) throw refuse(409, 'Make another folder the default first');
  save(db, list.filter((p) => p !== dir));
}

function setDefaultLocation(db, dir) {
  save(db, known(db, dir));
  settingSet(db, 'download_path', dir);
}

module.exports = { listLocations, defaultLocation, addLocation, removeLocation, setDefaultLocation };
