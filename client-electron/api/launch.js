'use strict';

const { logError, phpTrim, phpString, phpInt } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');
const { LaunchError } = require('../game/launcher');

async function launch(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  const appid = phpTrim(phpString(ctx.body.appid));
  if (appid === '') return err(400, 'Missing appid');
  const commandIndex = ctx.body.command_index !== undefined && ctx.body.command_index !== null ? phpInt(ctx.body.command_index) : -1;

  const launcher = ctx.services && ctx.services.launcher;
  if (!launcher) return err(500, 'Launcher unavailable');
  try {
    const r = await launcher.launch(appid, { commandIndex, user: ctx.user });
    ctx.services.app?.gameStarted?.();
    return { json: { success: true, primary: r.primary, message: 'Launching ' + r.name } };
  } catch (e) {
    if (e instanceof LaunchError) return err(e.status, e.message);
    logError('api/launch: ' + e.message);
    return err(500, e.message);
  }
}

function running(ctx) {
  if (!ctx.user) return NOT_AUTH();
  return { json: { running: !!ctx.services?.launcher?.isRunning(phpString(ctx.query.appid)) } };
}

async function stop(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.user) return NOT_AUTH();
  const stopped = !!(await ctx.services?.launcher?.kill(phpTrim(phpString(ctx.body.appid))));
  return { json: { success: stopped, error: stopped ? undefined : 'The game is not running' } };
}

function register(router) {
  router.add('*', '/api/launch.php', launch);
  router.add('*', '/api/game_running.php', running);
  router.add('*', '/api/game_stop.php', stop);
}

module.exports = { register };
