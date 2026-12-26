'use strict';

const { phpString, phpTrim } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');
const { settingSet } = require('../core/db');
const { readOnly } = require('../core/readonly');

// Is the local username someone's account on a server this player has never signed in to?
async function nameCheck(ctx, account) {
  const { url, signedIn } = account.status();
  const name = String(ctx.user.username);
  if (!url || signedIn || readOnly(ctx.db) || account.isMine(name) || account.list().some((s) => s.url === url)) return { json: { success: true, taken: false } };
  return { json: { success: true, taken: await account.nameTaken(name, { cached: true }), url, name } };
}

async function serverAccount(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const account = ctx.services?.account;
  if (!account) return err(503, 'Server accounts are not available');
  const reply = (extra = {}) => ({ json: { success: true, ...account.status(), ...extra } });

  if (ctx.req.method === 'GET') {
    if (ctx.query?.check === 'name') return nameCheck(ctx, account);
    await account.refresh();
    return reply();
  }
  if (ctx.req.method !== 'POST') return err(405, 'Method not allowed');

  const action = phpString(ctx.body.action);
  if (action === 'logout') {
    await account.signOut();
    return reply();
  }
  if (action !== 'login' && action !== 'register') return err(400, 'Unknown action');
  const result = await account[action === 'login' ? 'signIn' : 'register'](phpTrim(phpString(ctx.body.username)), phpString(ctx.body.password), { remember: !!ctx.body.remember });
  if (!result.ok) return { json: { success: false, error: result.error } };
  if (!result.pending) {
    settingSet(ctx.db, 'read_only', '0');
    ctx.services.profile?.sync({ restore: true });
  }
  return reply(result.pending ? { pending: true } : {});
}

function serverSwitch(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const account = ctx.services?.account;
  if (!account) return err(503, 'Server accounts are not available');
  if (ctx.req.method === 'GET') return { json: { success: true, servers: account.list() } };
  if (ctx.req.method !== 'POST') return err(405, 'Method not allowed');
  if (!account.switchTo(phpString(ctx.body.url))) return err(400, 'Unknown server');
  return { json: { success: true } };
}

function register(router) {
  router.add('*', '/api/server_switch.php', serverSwitch);
  router.add('*', '/api/server_account.php', serverAccount);
}

module.exports = { register };
