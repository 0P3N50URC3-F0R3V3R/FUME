'use strict';

const dgram = require('node:dgram');
const path = require('node:path');
const { logWarn, logInfo, logDebug } = require('../core/functions');
const { gbeEvent } = require('../core/gbe_events');
const { emitPush } = require('../core/push');
const { MAX_MESSAGE, MAX_NAME, isSteamId, isPlayerId, clip, createLimiter } = require('../core/peers');
const { readOnly } = require('../core/readonly');
const { overrideSteamIds } = require('../core/gameoverrides');

const net = require('node:net');
const GBE_PORT = 47584;
const U64_MAX = (1n << 64n) - 1n;
const validU64 = (v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint'
  ? /^\d{1,20}$/.test(String(v)) && BigInt(String(v)) <= U64_MAX
  : false;
const DEDUP_MS = 3000;
const PRUNE_MS = 5000;

// Goldberg Emulator listener: UDP 47584 with SO_REUSEADDR so FUME coexists with games running GBE.
// Decodes protobuf Common_Message to track peers, receive in-game chat and invites. DB writes and
// the gbe_chat / gbe_invite / gbe_peer_update / chat / notification pushes are done by gbeEvent;
// the only push emitted here is gbe_friend, which gbeEvent has no equivalent for.
async function startGbe({ db, push = null, port = GBE_PORT, sendPort = port, protoPath, limiter = createLimiter(),
  presenceLimiter = createLimiter({ perIp: { burst: 40, perSec: 10 }, global: { burst: 300, perSec: 100 } }) } = {}) {
  let Common;
  try {
    const protobuf = require('protobufjs');
    const root = await new protobuf.Root().load(protoPath || path.join(__dirname, '..', 'net.proto'), { keepCase: true });
    Common = root.lookupType('Common_Message');
  } catch (e) {
    logWarn('[GBE] proto load failed: ' + e.message);
    return { sendChat: () => false, sendInvite: () => false, stop() {} };
  }

  const peers = new Map();
  const seen = new Map();
  let closed = false;

  function isDup(key) {
    const now = Date.now();
    if (seen.has(key) && now - seen.get(key) < DEDUP_MS) return true;
    seen.set(key, now);
    for (const [k, ts] of seen) if (now - ts > PRUNE_MS) seen.delete(k);
    return false;
  }

  const mySteamId = () => {
    const u = db.prepare('SELECT steam_id FROM users WHERE is_active = 1 LIMIT 1').get();
    return u && u.steam_id ? String(u.steam_id) : '0';
  };

  function handle(cm, fromIp) {
    const srcId = cm.source_id ? cm.source_id.toString() : '0';
    const my = mySteamId();
    const aliases = overrideSteamIds(db);
    const mine = (id) => id === my || aliases.has(id);
    if (mine(srcId) || !isSteamId(srcId)) return;
    if ((cm.announce || cm.friend) && !presenceLimiter.allow(fromIp)) return;

    if (cm.announce) {
      const appid = cm.announce.appid || 0;
      if (isPlayerId(srcId) && appid > 0) {
        peers.set(srcId, { ...(peers.get(srcId) || {}), appid, ip: fromIp, last_seen: Date.now() });
        gbeEvent(db, { type: 'peer_update', steam_id: srcId, appid, ip: fromIp }, { push });
      }
    }

    if (cm.friend && isPlayerId(srcId)) {
      const f = cm.friend;
      const appid = f.appid || 0;
      const lobbyId = f.lobby_id ? f.lobby_id.toString() : null;
      const name = f.name && f.name.length ? clip(Buffer.from(f.name).toString('utf8'), MAX_NAME) : null;
      peers.set(srcId, { ...(peers.get(srcId) || {}), appid, lobby_id: lobbyId, name, ip: fromIp, last_seen: Date.now() });
      emitPush(push, 'gbe_friend', { steam_id: srcId, appid, lobby_id: lobbyId, name, ip: fromIp });
      if (appid > 0) gbeEvent(db, { type: 'peer_update', steam_id: srcId, appid, ip: fromIp, name }, { push });
    }

    // Read-only keeps the peers' addresses (LAN play) and drops what they say.
    if (readOnly(db)) return;

    if (cm.steam_messages) {
      const sm = cm.steam_messages;
      if (sm.type === 0 && sm.message && sm.message.length) {
        const text = clip(Buffer.from(sm.message).toString('utf8'), MAX_MESSAGE);
        const destId = cm.dest_id ? cm.dest_id.toString() : '0';
        if (mine(destId) || destId === '0') {
          if (limiter.allow(fromIp) && !isDup(`chat:${srcId}:${text}`)) {
            logDebug(`[GBE] chat from ${srcId}: ${text}`);
            gbeEvent(db, { type: 'chat', from_steam_id: srcId, message: text, from_ip: fromIp }, { push });
          }
        }
      }
    }

    if (cm.friend_messages) {
      const fm = cm.friend_messages;
      const destId = cm.dest_id ? cm.dest_id.toString() : '0';
      if (mine(destId)) {
        const lobbyId = fm.lobby_id ? fm.lobby_id.toString() : null;
        if (limiter.allow(fromIp) && !isDup(`invite:${srcId}:${fm.type}:${lobbyId}`)) {
          gbeEvent(
            db,
            {
              type: 'invite',
              invite_type: fm.type === 0 ? 'lobby' : 'game',
              from_steam_id: srcId,
              lobby_id: lobbyId,
              connect_str: fm.connect_str && fm.connect_str.length ? clip(Buffer.from(fm.connect_str).toString('utf8'), MAX_MESSAGE) : null,
              from_ip: fromIp,
            },
            { push }
          );
        }
      }
    }
  }

  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('error', (e) => logWarn('[GBE] socket error: ' + e.message));
  sock.on('message', (msg, rinfo) => {
    let cm;
    try {
      cm = Common.decode(msg);
    } catch {
      return;
    }
    try {
      handle(cm, rinfo.address);
    } catch (e) {
      logWarn('[GBE] handle: ' + e.message);
    }
  });

  await new Promise((resolve) => {
    sock.once('error', resolve);
    try {
      sock.bind(port, () => {
        sock.removeListener('error', resolve);
        try { sock.setBroadcast(true); } catch {}
        logInfo(`[GBE] listening on UDP ${port}`);
        resolve();
      });
    } catch (e) {
      logWarn('[GBE] bind: ' + e.message);
      resolve();
    }
  });

  function sendMessage(obj, ip) {
    if (closed) return false;
    if (typeof ip !== 'string' || !net.isIPv4(ip)) {
      logWarn('[GBE] send rejected: invalid ip');
      return false;
    }
    const my = mySteamId();
    if (my === '0') return false;
    try {
      const buf = Buffer.from(Common.encode(Common.fromObject({ source_id: my, ...obj })).finish());
      sock.send(buf, sendPort, ip, (e) => { if (e && !closed) logWarn('[GBE] send: ' + e.message); });
      return true;
    } catch (e) {
      logWarn('[GBE] send error: ' + e.message);
      return false;
    }
  }

  return {
    sendChat(toSteamId, text, ip) {
      if (!validU64(toSteamId) || typeof text !== 'string' || text === '') {
        logWarn('[GBE] sendChat rejected: invalid arguments');
        return false;
      }
      return sendMessage(
        { dest_id: String(toSteamId), steam_messages: { type: 0, message: Buffer.from(String(text), 'utf8').toString('base64') } },
        ip
      );
    },
    sendInvite(toSteamId, lobbyId, ip) {
      if (!validU64(toSteamId) || !validU64(lobbyId)) {
        logWarn('[GBE] sendInvite rejected: invalid arguments');
        return false;
      }
      return sendMessage({ dest_id: String(toSteamId), friend_messages: { type: 0, lobby_id: String(lobbyId || '0') } }, ip);
    },
    stop() {
      if (closed) return;
      closed = true;
      try { sock.close(); } catch {}
    },
  };
}

module.exports = { startGbe, GBE_PORT };
