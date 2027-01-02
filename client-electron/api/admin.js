'use strict';

const path = require('node:path');
const { phpString, logWarn, SCREENSHOTS, VIDEOS } = require('../core/functions');
const { settingGet, settingSet } = require('../core/db');
const artwork = require('../core/artwork');
const { NOT_AUTH, err } = require('./_util');

const METHODS = ['GET', 'POST', 'PUT', 'DELETE'];
const ADMIN_PATH = /^(depots|news|users|settings|update|messages|attachments|broadcast|console|uploadrules|storage)(\/[A-Za-z0-9_-]+){0,2}$/;
const REMOVE_IMAGE = /^depots\/[A-Za-z0-9_-]+\/images\/[a-z0-9]+$/;
const IMAGE_TYPES = ['icon', 'cover', 'background', 'logo', 'banner', 'depth', ...SCREENSHOTS];
const MAX_IMAGE = 20 * 1024 * 1024;
const MAX_VIDEO = 500 * 1024 * 1024;

// The page never holds the server token: it asks here, and the server decides what the account may do.
function guard(ctx) {
  if (!ctx.user) return NOT_AUTH();
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  if (!ctx.services?.account?.status().signedIn) return err(401, 'Sign in to the server first');
  return null;
}

const relay = (r) => (r ? { status: r.status, json: r.data } : err(502, 'Server is not reachable'));

async function admin(ctx) {
  const refused = guard(ctx);
  if (refused) return refused;
  const method = phpString(ctx.body.method);
  const target = phpString(ctx.body.path);
  const known = ADMIN_PATH.test(target) || (method === 'DELETE' && REMOVE_IMAGE.test(target));
  if (!METHODS.includes(method) || !known) return err(400, 'Unknown admin request');
  const json = method === 'GET' || ctx.body.body === undefined ? undefined : ctx.body.body;
  // An import checks every chunk of every copied game before it answers. Adding a depot location imports too.
  const slow = target === 'depots/import' || target === 'console' || (target === 'storage' && method === 'POST');
  const timeout = slow ? 10 * 60_000 : undefined;
  const r = await ctx.services.account.call('/admin/api/' + target, { method, json, timeout });
  if (target === 'console' && r?.status === 404) return err(404, 'This server is too old for remote commands');
  return relay(r);
}

async function adminImage(ctx) {
  const refused = guard(ctx);
  if (refused) return refused;
  const appid = phpString(ctx.body.appid);
  const type = phpString(ctx.body.type);
  const file = ctx.files.image;
  const video = VIDEOS.includes(type);
  if (!/^[A-Za-z0-9_-]+$/.test(appid) || !(video || IMAGE_TYPES.includes(type)) || !file) return err(400, 'Unknown admin request');
  if (file.size > (video ? MAX_VIDEO : MAX_IMAGE)) return err(400, video ? 'Video too large (max 500 MB)' : 'Image too large (max 20 MB)');
  return sendImage(ctx, appid, type, new Blob([await file.arrayBuffer()], { type: file.type }), path.basename(String(file.name)));
}

async function sendImage(ctx, appid, type, blob, name) {
  const form = new FormData();
  form.append('image', blob, name);
  const timeout = VIDEOS.includes(type) ? 10 * 60_000 : 60_000;
  return relay(await ctx.services.account.call(`/admin/api/depots/${appid}/images/${type}`, { method: 'POST', body: form, timeout }));
}

// The bytes behind a "Save to disk": a file on the server, or an online picture not stored yet.
async function adminDownload(ctx) {
  if (!ctx.user) return NOT_AUTH();
  if (!ctx.services?.account?.status().signedIn) return err(401, 'Sign in to the server first');
  const url = phpString(ctx.query.url ?? '');
  if (url) {
    try {
      const file = await artwork.download(url, ctx.services.artworkFetch ?? fetch);
      return { body: Buffer.from(file.bytes), headers: { 'Content-Type': file.type } };
    } catch (e) {
      return err(502, e.message);
    }
  }
  const appid = phpString(ctx.query.appid ?? '');
  const type = phpString(ctx.query.type ?? '');
  if (!/^[A-Za-z0-9_-]+$/.test(appid) || !(VIDEOS.includes(type) || IMAGE_TYPES.includes(type))) return err(400, 'Unknown admin request');
  const r = await ctx.services.account.download(`/admin/api/depots/${appid}/images/${type}`);
  if (!r) return err(502, 'Server is not reachable');
  if (!r.ok) return err(r.status, 'No such file');
  return { body: Buffer.from(await r.arrayBuffer()), headers: { 'Content-Type': 'application/octet-stream' } };
}

// The SteamGridDB key stays here: the page only learns whether one is set.
async function adminArtwork(ctx) {
  const refused = guard(ctx);
  if (refused) return refused;
  const action = phpString(ctx.body.action);
  const key = settingGet(ctx.db, 'sgdb_key', '');
  const fetchFn = ctx.services.artworkFetch ?? fetch;
  const id = (v) => (Number.isInteger(v) && v > 0 ? v : null);
  try {
    if (action === 'status') return { json: { success: true, hasKey: key !== '' } };
    if (action === 'key') {
      const next = phpString(ctx.body.key).trim();
      if (!/^[A-Za-z0-9]{0,64}$/.test(next)) return err(400, 'That does not look like an API key');
      settingSet(ctx.db, 'sgdb_key', next);
      return { json: { success: true, hasKey: next !== '' } };
    }
    if (action === 'search') {
      const matches = await artwork.search({ appid: phpString(ctx.body.appid), name: phpString(ctx.body.name).slice(0, 120), key }, fetchFn);
      return { json: { success: true, matches } };
    }
    if (action === 'images') {
      return { json: { success: true, images: await artwork.images({ steam: id(ctx.body.steam), sgdb: id(ctx.body.sgdb), key }, fetchFn) } };
    }
    if (action === 'details') {
      const details = id(ctx.body.steam) && await artwork.details(ctx.body.steam, fetchFn);
      return details ? { json: { success: true, details } } : err(502, 'Steam has no details for this game');
    }
    if (action === 'trailer') {
      const appid = phpString(ctx.body.appid);
      const url = phpString(ctx.body.url);
      const slot = phpString(ctx.body.slot) || 'trailer';
      if (!/^[A-Za-z0-9_-]+$/.test(appid) || !VIDEOS.includes(slot) || !artwork.allowed(url)) return err(400, 'Unknown admin request');
      // The server downloads it: minutes on a slow line.
      return relay(await ctx.services.account.call(`/admin/api/depots/${appid}/trailer`, { method: 'POST', json: { url, slot }, timeout: 11 * 60_000 }));
    }
    if (action === 'use') {
      const appid = phpString(ctx.body.appid);
      const type = phpString(ctx.body.type);
      if (!/^[A-Za-z0-9_-]+$/.test(appid) || !IMAGE_TYPES.includes(type)) return err(400, 'Unknown admin request');
      const file = await artwork.download(phpString(ctx.body.url), fetchFn);
      return sendImage(ctx, appid, type, new Blob([file.bytes], { type: file.type }), `${type}.${file.ext}`);
    }
  } catch (e) {
    logWarn('api/admin_artwork: ' + e.message);
    return err(502, e.message);
  }
  return err(400, 'Unknown admin request');
}

function uploadState(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const uploader = ctx.services?.uploader;
  if (ctx.req.method === 'POST') {
    if (ctx.body.clear) {
      // A job done and removed within a second would otherwise never be announced.
      ctx.services?.trayTick?.();
      uploader?.clearDone(ctx.body.clear === 'published');
    } else uploader?.cancel(phpString(ctx.body.appid));
  }
  const who = ctx.services?.account?.status();
  const admin = who?.signedIn && who.role === 'admin';
  return { json: { success: true, uploads: admin ? uploader?.list() ?? [] : [] } };
}

function register(router) {
  router.add('*', '/api/admin.php', admin);
  router.add('*', '/api/admin_image.php', adminImage);
  router.add('*', '/api/admin_artwork.php', adminArtwork);
  router.add('*', '/api/admin_upload.php', uploadState);
  router.add('GET', '/api/admin_download.php', adminDownload);
}

module.exports = { register };
