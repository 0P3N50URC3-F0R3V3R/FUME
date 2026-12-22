'use strict';

const { NOT_AUTH, err } = require('./_util');

const needs = (ctx, method) => {
  if (method && ctx.req.method !== method) return err(405, `${method} required`);
  if (!ctx.user) return NOT_AUTH();
  if (!ctx.services?.update) return err(503, 'Updates are not available');
  return null;
};

const updateStatus = (ctx) => needs(ctx) || { json: { success: true, ...ctx.services.update.status() } };

async function updateCheck(ctx) {
  const refused = needs(ctx, 'POST');
  if (refused) return refused;
  await ctx.services.update.check();
  return { json: { success: true, ...ctx.services.update.status() } };
}

// Answers at once; the progress arrives as `update` push events.
function updateInstall(ctx) {
  const refused = needs(ctx, 'POST');
  if (refused) return refused;
  try {
    ctx.services.update.install().catch(() => {});
  } catch (e) {
    return err(400, e.message);
  }
  return { json: { success: true } };
}

function register(router) {
  router.add('*', '/api/update_status.php', updateStatus);
  router.add('*', '/api/update_check.php', updateCheck);
  router.add('*', '/api/update_install.php', updateInstall);
}

module.exports = { register };
