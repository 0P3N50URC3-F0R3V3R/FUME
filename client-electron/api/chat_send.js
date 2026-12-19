'use strict';

const { settingGet } = require('../core/db');
const { logError, phpTrim, phpString, phpInt, displayName } = require('../core/functions');
const { emitPush } = require('../core/push');
const { NOT_AUTH, err, serverUrl } = require('./_util');

const MAX_ATTACHMENT = 50 * 1024 * 1024;
const BROADCAST = '255.255.255.255';
const CHAT_COLUMNS =
  'id, from_steam_id, from_name, to_steam_id, message, timestamp, is_outgoing, attachment_type, attachment_name';

const baseName = (s) => String(s).split(/[\\/]/).pop();

// With open LAN chat the token stays home: it would only be one more chance to sniff it off the LAN.
async function chatAuth(ctx) {
  const needed = await ctx.services?.remote?.chatNeedsSignIn?.();
  return needed ? ctx.services.account?.authHeaders() : undefined;
}

// remote.upload / remote.postJson rejecting or being absent both count as "failed" (null).
async function viaRemote(ctx, method, ...args) {
  const remote = ctx.services && ctx.services.remote;
  if (!remote || typeof remote[method] !== 'function') return null;
  try {
    const r = await remote[method](...args);
    return r === undefined ? null : r;
  } catch {
    return null;
  }
}

async function chatSend(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  const user = ctx.user;
  if (!user) return NOT_AUTH();

  let msg = phpTrim(phpString(ctx.body.message));
  const toSid = phpTrim(phpString(ctx.body.to_steam_id));
  const steamId = phpString(user.steam_id);
  const fromName = displayName(user);

  let attachPath = null;
  let attachType = null;
  let attachName = null;

  const isMultipart = (ctx.req.headers.get('content-type') || '').startsWith('multipart/form-data');
  const file = isMultipart ? ctx.files.attachment : null;
  if (file && typeof file.arrayBuffer === 'function') {
    if (file.size > MAX_ATTACHMENT) return err(400, 'File too large (max 50 MB)');
    const origName = baseName(file.name);
    const mime = file.type || 'application/octet-stream';
    const data = Buffer.from(await file.arrayBuffer());
    const rd = await viaRemote(
      ctx,
      'upload',
      '/api/attachment',
      { fields: { uploader: steamId }, file: { name: origName, type: mime, data } },
      { timeout: 30000, headers: await chatAuth(ctx) }
    );
    if (!rd || !rd.success) {
      logError('chat_send: server upload failed: ' + (rd && rd.error ? rd.error : 'unknown'));
      return err(500, 'Attachment upload to server failed');
    }
    attachPath = serverUrl(ctx) + phpString(rd.url);
    attachType = mime;
    attachName = origName;
    if (msg === '') msg = origName;
  }

  if (msg === '' && attachPath === null) return err(400, 'Empty message');

  try {
    const now = Math.floor(Date.now() / 1000);
    const msgId = Number(
      ctx.db
        .prepare(
          `INSERT INTO chat_messages
              (from_steam_id, from_name, to_steam_id, message, timestamp, is_read, is_outgoing, attachment_path, attachment_type, attachment_name)
           VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?)`
        )
        .run(steamId, fromName, toSid, msg, now, attachPath, attachType, attachName).lastInsertRowid
    );

    // Text goes out over UDP to LAN peers (attachments are never sent to peers).
    const beacon = ctx.services && ctx.services.beacon;
    if (attachPath === null && beacon && typeof beacon.sendChat === 'function') {
      const targets = [];
      if (toSid !== '') {
        const r = ctx.db.prepare('SELECT ip_address FROM lan_players WHERE steam_id = ? LIMIT 1').get(toSid);
        const ip = r ? phpString(r.ip_address) : '';
        targets.push(ip !== '' ? ip : BROADCAST);
      } else {
        targets.push(BROADCAST);
      }
      for (const ip of phpString(user.vpn_ips).split(/[\s,;]+/)) if (ip.trim() !== '') targets.push(ip.trim());
      try {
        beacon.sendChat({
          port: phpInt(settingGet(ctx.db, 'beacon_port', '47585')),
          targets,
          payload: { type: 'fume_chat', from_steam_id: steamId, from_name: fromName, to_steam_id: toSid, message: msg, ts: now },
        });
      } catch {}
    }

    // Mirror to the server for admin management; failure is non-fatal.
    await viaRemote(
      ctx,
      'postJson',
      '/api/chat_message',
      {
        client_id: msgId,
        from_steam_id: steamId,
        from_name: fromName,
        to_steam_id: toSid,
        message: msg,
        attachment_url: attachPath ?? '',
        attachment_name: attachName ?? '',
      },
      { timeout: 3000, headers: await chatAuth(ctx) }
    );

    emitPush(ctx.services && ctx.services.push, 'chat', ctx.db.prepare(`SELECT ${CHAT_COLUMNS} FROM chat_messages WHERE id = ?`).get(msgId));
    return { json: { success: true, id: msgId, timestamp: now, from_name: fromName } };
  } catch (e) {
    logError('api/chat_send: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/chat_send.php', chatSend);
}

module.exports = { register };
