'use strict';

const { settingGet } = require('../core/db');
const { createConsoleSession } = require('../core/consolesession');
const { version } = require('../package.json');

const NOT_AUTH = { status: 401, json: { success: false, error: 'Not authenticated' } };

function register(router) {
  async function call(path, body) {
    const init = body === undefined ? undefined
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    return (await router.dispatch(new Request('fume://app' + path, init))).json();
  }

  router.add(['GET', 'POST'], '/api/console.php', (ctx) => {
    if (!ctx.user) return NOT_AUTH;
    const session = ctx.services.console ??= createConsoleSession({
      call, version,
      user: () => settingGet(ctx.db, 'session_user_id', ''),
      server: () => settingGet(ctx.db, 'server_url', ''),
    });
    if (ctx.req.method === 'GET') return { json: { success: true, ...session.read(Number(ctx.query.since) || 0) } };
    if (ctx.body.action === 'clear') session.clear();
    else session.run(ctx.body.line ?? '');
    return { json: { success: true } };
  });
}

module.exports = { register };
