'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { displayName, phpTrim, phpString, isObject } = require('../core/functions');
const { mergeIni, writeContained, resolveContained } = require('./overrides');

const HEX32 = /^[0-9a-fA-F]{32}$/;
const STEAM_ID = /^[1-9]\d{0,19}$/;
const NEMIR_JSON = 'nepice_settings/NemirtingasEpicEmu.json';

const newId = () => crypto.randomBytes(16).toString('hex');
const isId = (v) => typeof v === 'string' && HEX32.test(v);
const oneLine = (v) => v.replace(/[\r\n]+/g, ' ');

function playerNames(user) {
  const own = (v) => phpTrim(phpString(v ?? ''));
  return { gbe: own(user.gbe_name) || displayName(user), epic: own(user.epic_name) || displayName(user) };
}

// The player's own IDs from the profile win over the per-game pair.
function ownIds(user, pair) {
  return { epic_id: isId(user.emu_epic_id) ? user.emu_epic_id : pair.epic_id, epic_product_id: isId(user.emu_epic_uid) ? user.emu_epic_uid : pair.epic_product_id };
}

const identityRow = (db, appid) => db.prepare('SELECT epic_id, epic_product_id FROM game_identity WHERE appid = ?').get(appid);

function storeIdentity(db, appid, pair) {
  db.prepare(
    `INSERT INTO game_identity (appid, epic_id, epic_product_id) VALUES (?, ?, ?)
     ON CONFLICT(appid) DO UPDATE SET epic_id = excluded.epic_id, epic_product_id = excluded.epic_product_id`
  ).run(appid, pair.epic_id, pair.epic_product_id);
  return { epic_id: pair.epic_id, epic_product_id: pair.epic_product_id };
}

function readNemir(file) {
  const text = fs.readFileSync(file, 'utf8');
  const bom = text.startsWith('﻿') ? '﻿' : '';
  return { text, bom, doc: JSON.parse(text.slice(bom.length)) };
}

function nemirUser(file) {
  try {
    const { doc } = readNemir(file);
    const user = isObject(doc) && isObject(doc.EOSEmu) ? doc.EOSEmu.User : null;
    return isObject(user) ? user : {};
  } catch {
    return {};
  }
}

function ensureGameIdentity(db, appid, { adoptFrom = null } = {}) {
  const row = identityRow(db, appid);
  if (row) return row;
  const user = adoptFrom ? nemirUser(adoptFrom) : {};
  const pick = (v) => (isId(v) ? v : newId());
  db.prepare('INSERT OR IGNORE INTO game_identity (appid, epic_id, epic_product_id) VALUES (?, ?, ?)').run(appid, pick(user.EpicId), pick(user.ProductUserId));
  return identityRow(db, appid);
}

const resetGameIdentity = (db, appid) => storeIdentity(db, appid, { epic_id: newId(), epic_product_id: newId() });

function setGameIdentity(db, appid, pair) {
  if (!isObject(pair) || !isId(pair.epic_id) || !isId(pair.epic_product_id)) return false;
  storeIdentity(db, appid, pair);
  return true;
}

function applyGbeIdentity(targetDir, { name, steamId, legacy = false }) {
  const accountName = oneLine(phpString(name));
  const id = phpString(steamId);
  const validId = STEAM_ID.test(id);
  const iniRel = 'steam_settings/configs.user.ini';
  const { target: ini } = resolveContained(targetDir, iniRel);
  let base = '';
  try {
    base = fs.readFileSync(ini, 'latin1');
  } catch {}
  const wanted = `[user::general]\naccount_name=${accountName}\n` + (validId ? `account_steamid=${id}\n` : '');
  writeContained(targetDir, iniRel, Buffer.from(mergeIni(base, Buffer.from(wanted, 'utf8').toString('latin1')), 'latin1'));
  writeContained(targetDir, 'steam_settings/account_name.txt', Buffer.from(accountName, 'utf8'));
  if (validId) writeContained(targetDir, 'steam_settings/user_steam_id.txt', Buffer.from(id));
  if (!legacy) return;
  writeContained(targetDir, 'steam_settings/force_account_name.txt', Buffer.from(accountName, 'utf8'));
  if (validId) writeContained(targetDir, 'steam_settings/force_steamid.txt', Buffer.from(id));
  const { stat } = resolveContained(targetDir, 'steam_settings/settings');
  if (!stat || !stat.isDirectory()) return;
  writeContained(targetDir, 'steam_settings/settings/account_name.txt', Buffer.from(accountName, 'utf8'));
  if (validId) writeContained(targetDir, 'steam_settings/settings/user_steam_id.txt', Buffer.from(id));
}

function nemirFile(installRoot, rel) {
  if (typeof rel !== 'string') return null;
  const dir = rel.replace(/^[\\/]+|[\\/]+$/g, '');
  if (dir === '') return null;
  try {
    const { target, stat } = resolveContained(installRoot, dir === '.' ? NEMIR_JSON : `${dir}/${NEMIR_JSON}`);
    return stat && stat.isFile() ? target : null;
  } catch {
    return null;
  }
}

function applyNemirIdentity(file, { userName, epicId, productId }) {
  let nemir;
  try {
    nemir = readNemir(file);
  } catch {
    return false;
  }
  const { text, bom, doc } = nemir;
  if (!isObject(doc)) return false;
  if (doc.EOSEmu === undefined) doc.EOSEmu = {};
  if (!isObject(doc.EOSEmu)) return false;
  if (doc.EOSEmu.User === undefined) doc.EOSEmu.User = {};
  const user = doc.EOSEmu.User;
  if (!isObject(user)) return false;
  Object.assign(user, { UserName: userName, EpicId: epicId, ProductUserId: productId });
  const indent = (/\n([ \t]+)"/.exec(text) || [null, '  '])[1];
  let out = JSON.stringify(doc, null, indent) + (/\n$/.test(text) ? '\n' : '');
  if (text.includes('\r\n')) out = out.replace(/\n/g, '\r\n');
  writeContained(path.dirname(file), path.basename(file), Buffer.from(bom + out, 'utf8'));
  return true;
}

module.exports = {
  playerNames, ownIds, ensureGameIdentity, resetGameIdentity, setGameIdentity, applyGbeIdentity, nemirFile, applyNemirIdentity,
};
