'use strict';

const dgram = require('node:dgram');
const { settingGet } = require('../core/db');
const { readOnly } = require('../core/readonly');
const { logWarn, phpInt, phpString, phpTrim, displayName } = require('../core/functions');
const { gbeEvent } = require('../core/gbe_events');
const { ownProfile, saveProfile } = require('../core/playerprofile');
const { MAX_MESSAGE, MAX_NAME, MAX_GAME_NAME, isSteamId, clip, createLimiter, isHijack } = require('../core/peers');

const BROADCAST = '255.255.255.255';
const STALE_AFTER_S = 30;
const PRUNE_EVERY_MS = 10000;

const splitIps = (s) => phpString(s).split(/[\s,;]+/).map(phpTrim).filter((x) => x !== '');

// Port of www/beacon.php: LAN presence over UDP JSON datagrams.
function startBeacon({ db, push = null, port, intervalSec, extraTargets = [], listenPort, limiter = createLimiter(),
  presenceLimiter = createLimiter({ perIp: { burst: 20, perSec: 5 }, global: { burst: 300, perSec: 100 } }) } = {}) {
  const bport = port ?? phpInt(settingGet(db, 'beacon_port', '47585'));
  const interval = Math.max(1, intervalSec ?? phpInt(settingGet(db, 'beacon_interval', '3')));
  const lport = listenPort ?? bport;
  const nowS = () => Math.floor(Date.now() / 1000);

  let running = { appid: '0', name: '' };
  let closed = false;

  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const activeUser = () => db.prepare('SELECT * FROM users WHERE is_active = 1 LIMIT 1').get();

  function send(buf, targetPort, ip) {
    if (closed) return;
    try {
      sock.send(buf, targetPort, ip, (e) => {
        if (e && !closed) logWarn(`beacon send to ${ip}:${targetPort}: ${e.message}`);
      });
    } catch (e) {
      logWarn(`beacon send to ${ip}:${targetPort}: ${e.message}`);
    }
  }

  function broadcastPresence() {
    if (closed) return;
    try {
      const u = activeUser();
      if (!u) return;
      const msg = Buffer.from(
        JSON.stringify({
          type: 'fume_beacon',
          version: '1',
          steam_id: phpString(u.steam_id),
          username: phpString(u.username),
          persona_name: displayName(u),
          status: phpString(u.status ?? 'online'),
          current_appid: running.appid,
          current_game: running.name,
          profile: ownProfile(db, u),
          ts: nowS(),
        })
      );
      send(msg, bport, BROADCAST);
      for (const ip of splitIps(u.vpn_ips)) send(msg, bport, ip);
      for (const t of extraTargets) send(msg, t.port, t.ip);
    } catch (e) {
      logWarn('beacon broadcast: ' + e.message);
    }
  }

  function prune() {
    try {
      db.prepare('DELETE FROM lan_players WHERE last_seen < ?').run(nowS() - STALE_AFTER_S);
    } catch (e) {
      logWarn('beacon cleanup: ' + e.message);
    }
  }

  function handleBeacon(p, fromIp) {
    const sid = phpTrim(phpString(p.steam_id));
    if (!isSteamId(sid)) return;
    const u = activeUser();
    if (u && phpString(u.steam_id) === sid) return;
    if (isHijack(db, sid, fromIp, nowS())) return;
    const text = (v, max) => clip(phpString(v), max);
    db.prepare(
      `INSERT INTO lan_players (steam_id, username, persona_name, status, current_appid, current_game, ip_address, last_seen)
       VALUES (@sid, @u, @p, @st, @ca, @cg, @ip, @ls)
       ON CONFLICT(steam_id) DO UPDATE SET
          username      = excluded.username,
          persona_name  = excluded.persona_name,
          status        = excluded.status,
          current_appid = excluded.current_appid,
          current_game  = excluded.current_game,
          ip_address    = excluded.ip_address,
          last_seen     = excluded.last_seen`
    ).run({
      sid,
      u: text(p.username, MAX_NAME),
      p: text(p.persona_name, MAX_NAME),
      st: p.status === undefined || p.status === null ? 'online' : text(p.status, 16),
      ca: p.current_appid === undefined || p.current_appid === null ? '0' : text(p.current_appid, 20),
      cg: text(p.current_game, MAX_GAME_NAME),
      ip: fromIp,
      ls: nowS(),
    });
    saveProfile(db, sid, text(p.persona_name, MAX_NAME), p.profile, nowS());
  }

  function handleChat(p) {
    const from = phpTrim(phpString(p.from_steam_id));
    const message = clip(phpString(p.message), MAX_MESSAGE);
    if (!isSteamId(from) || message === '') return;
    const u = activeUser();
    if (u && phpString(u.steam_id) === from) return;
    const to = phpTrim(phpString(p.to_steam_id));
    if (to !== '' && to !== 'gbe_broadcast' && (!u || to !== phpString(u.steam_id))) return;
    gbeEvent(
      db,
      { type: 'chat', from_steam_id: from, message, to_steam_id: to, from_name: clip(phpTrim(phpString(p.from_name)), MAX_NAME) || null },
      { push }
    );
  }

  sock.on('error', (e) => logWarn('beacon socket: ' + e.message));
  sock.on('message', (msg, rinfo) => {
    try {
      const p = JSON.parse(msg.toString('utf8'));
      if (!p || typeof p !== 'object' || Array.isArray(p) || !p.type) return;
      if (p.type === 'fume_beacon') {
        if (presenceLimiter.allow(rinfo.address)) handleBeacon(p, rinfo.address);
      }
      else if (p.type === 'fume_chat' && !readOnly(db) && limiter.allow(rinfo.address)) handleChat(p);
    } catch (e) {
      if (!(e instanceof SyntaxError)) logWarn('beacon handle: ' + e.message);
    }
  });

  try {
    sock.bind(lport, '0.0.0.0', () => {
      if (closed) return;
      try { sock.setBroadcast(true); } catch (e) { logWarn('beacon setBroadcast: ' + e.message); }
      broadcastPresence();
    });
  } catch (e) {
    logWarn('beacon bind: ' + e.message);
  }

  prune();
  const bTimer = setInterval(broadcastPresence, interval * 1000);
  const pTimer = setInterval(prune, PRUNE_EVERY_MS);
  bTimer.unref();
  pTimer.unref();

  return {
    stop() {
      if (closed) return;
      closed = true;
      clearInterval(bTimer);
      clearInterval(pTimer);
      try { sock.close(); } catch {}
    },
    setRunningGame(appid, name) {
      const id = phpString(appid ?? '');
      running = id !== '' && id !== '0' ? { appid: id, name: phpString(name) } : { appid: '0', name: '' };
      broadcastPresence();
    },
    sendChat({ port: p, targets, payload }) {
      const buf = Buffer.from(JSON.stringify(payload));
      for (const ip of targets || []) send(buf, p, ip);
    },
  };
}

module.exports = { startBeacon };
