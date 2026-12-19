'use strict';

const { logError, phpTrim, phpString, isObject } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');
const { ensureGameIdentity, resetGameIdentity, setGameIdentity, nemirFile } = require('../game/identity');

function installedNemir(db, appid) {
  const game = db.prepare('SELECT install_path, manifest_json FROM games WHERE appid = ?').get(appid);
  if (!game) return null;
  let manifest = null;
  try {
    manifest = JSON.parse(game.manifest_json);
  } catch {}
  return isObject(manifest) ? nemirFile(phpString(game.install_path ?? ''), manifest.nemir_settings_path) : null;
}

function gameIdentity(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const db = ctx.db;
  try {
    if (ctx.req.method === 'GET') {
      const appid = phpTrim(phpString(ctx.query.appid ?? ''));
      if (appid === '') return err(400, 'Missing appid');
      const file = installedNemir(db, appid);
      const ids = file
        ? ensureGameIdentity(db, appid, { adoptFrom: file })
        : db.prepare('SELECT epic_id, epic_product_id FROM game_identity WHERE appid = ?').get(appid) || { epic_id: '', epic_product_id: '' };
      return { json: { success: true, nemir: !!file, epic_id: ids.epic_id, epic_product_id: ids.epic_product_id } };
    }
    if (ctx.req.method === 'POST') {
      const input = ctx.body;
      const appid = phpTrim(phpString(input.appid));
      if (appid === '') return err(400, 'Missing appid');
      if (input.action === 'reset') return { json: { success: true, ...resetGameIdentity(db, appid) } };
      const pair = { epic_id: phpTrim(phpString(input.epic_id)), epic_product_id: phpTrim(phpString(input.epic_product_id)) };
      if (!setGameIdentity(db, appid, pair)) return err(400, 'Epic IDs must be 32 hexadecimal characters');
      return { json: { success: true, ...pair } };
    }
  } catch (e) {
    logError('api/game_identity: ' + e.message);
    return err(500, e.message);
  }
  return err(405, 'Method not allowed');
}

function register(router) {
  router.add('*', '/api/game_identity.php', gameIdentity);
}

module.exports = { register };
