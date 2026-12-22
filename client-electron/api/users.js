'use strict';

const { phpString, phpTrim } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');

const signedIn = (ctx) => {
  if (!ctx.user) return NOT_AUTH();
  if (!ctx.services?.account?.status().signedIn) return { json: { success: false, error: 'Sign in to your server account to see the players' } };
  return null;
};

const idOf = (ctx) => phpString(ctx.query.id ?? '').replace(/\D/g, '');

async function users(ctx) {
  const refused = signedIn(ctx);
  if (refused) return refused;
  const id = idOf(ctx);
  const r = await ctx.services.account.call(id ? `/api/users/${id}` : `/api/users?q=${encodeURIComponent(phpTrim(phpString(ctx.query.q ?? '')))}`);
  if (!r) return { json: { success: false, error: 'Server is not reachable' } };
  // Only the list itself: a 404 for one player is the server saying it does not know them.
  if (!id && r.status === 404) return { json: { success: false, error: 'This server is too old for the player list. Update the server.' } };
  if (!r.data.success) return { json: { success: false, error: phpString(r.data.error) || `Server error ${r.status}` } };
  return { json: r.data };
}

async function userAvatar(ctx) {
  const refused = signedIn(ctx);
  if (refused) return refused;
  const res = await ctx.services.account.download(`/api/users/${idOf(ctx) || 0}/avatar`);
  if (!res?.ok) return err(404, 'No avatar');
  const type = res.headers.get('content-type') || '';
  return {
    body: Buffer.from(await res.arrayBuffer()),
    headers: { 'Content-Type': /^image\/(png|jpeg|gif|webp)$/.test(type) ? type : 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' },
  };
}

function register(router) {
  router.add('*', '/api/users.php', users);
  router.add('*', '/api/user_avatar.php', userAvatar);
}

module.exports = { register };
