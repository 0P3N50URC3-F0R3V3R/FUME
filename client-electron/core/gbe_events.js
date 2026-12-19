'use strict';

const { settingSet } = require('./db');
const { logDebug, phpInt, phpString } = require('./functions');
const { emitPush } = require('./push');
const { isHijack } = require('./peers');

const DEDUP_WINDOW_S = 5;

const CHAT_COLUMNS =
  'id, from_steam_id, from_name, to_steam_id, message, timestamp, is_outgoing, attachment_type, attachment_name';

const preview = (s, n) => [...s].slice(0, n).join('');

function senderName(db, steamId) {
  const r = db.prepare('SELECT persona_name FROM lan_players WHERE steam_id = ?').get(steamId);
  return r ? phpString(r.persona_name) : 'Player ' + steamId.slice(-4);
}

function pushNotification(db, push, type, data, ts) {
  const id = db
    .prepare('INSERT INTO notifications (type, data_json, timestamp, is_read) VALUES (?,?,?,0)')
    .run(type, JSON.stringify(data), ts).lastInsertRowid;
  emitPush(push, 'notification', { id: Number(id), type, data, timestamp: ts });
}

function insertGbeChat(db, push, fromSteamId, fromName, message, ts, toSteamId = 'gbe_broadcast') {
  const id = Number(
    db
      .prepare(
        `INSERT INTO chat_messages (from_steam_id, from_name, to_steam_id, message, timestamp, is_read, is_outgoing)
         VALUES (?, ?, ?, ?, ?, 0, 0)`
      )
      .run(fromSteamId, fromName, toSteamId, message, ts).lastInsertRowid
  );
  emitPush(push, 'chat', db.prepare(`SELECT ${CHAT_COLUMNS} FROM chat_messages WHERE id = ?`).get(id));
  return id;
}

// Port of www/api/gbe_event.php. `event` is the decoded JSON body. Returns the same object the
// PHP endpoint echoed ({ok, id?, error?}). Options: now() -> unix seconds (clock injection),
// push -> { emit(type, data) } or a services object containing one.
function gbeEvent(db, event, { now = () => Math.floor(Date.now() / 1000), push = null } = {}) {
  const evt = event && typeof event === 'object' ? event : {};
  const type = phpString(evt.type);

  switch (type) {
    case 'peer_update': {
      const steamId = phpString(evt.steam_id);
      const appid = phpInt(evt.appid);
      const ip = phpString(evt.ip);
      const name = phpString(evt.name) !== '' ? phpString(evt.name) : null;
      if (steamId === '' || isHijack(db, steamId, ip, now())) return { ok: false };

      const ex = db.prepare('SELECT persona_name, current_appid, current_game FROM lan_players WHERE steam_id = ?').get(steamId);
      let gameName = '';
      if (appid > 0) {
        const g = db.prepare('SELECT name FROM games WHERE appid = ?').get(String(appid));
        // A game not installed here: the name the player's beacon announced beats "App N".
        const announced = ex && phpString(ex.current_appid) === String(appid) ? phpString(ex.current_game) : '';
        gameName = g ? phpString(g.name) : announced || 'App ' + appid;
      }
      const persona = name ?? (ex ? ex.persona_name : 'Player');
      db.prepare(
        `INSERT INTO lan_players (steam_id, persona_name, status, current_appid, current_game, ip_address, last_seen)
         VALUES (@sid, @persona, 'online', @appid, @game, @ip, @ts)
         ON CONFLICT(steam_id) DO UPDATE SET
             persona_name  = COALESCE(@name, persona_name),
             current_appid = @appid,
             current_game  = @game,
             ip_address    = @ip,
             last_seen     = @ts`
      ).run({ sid: steamId, persona, name, appid: String(appid), game: gameName, ip, ts: now() });
      emitPush(push, 'gbe_peer_update', { steam_id: steamId, appid, ip });
      return { ok: true };
    }

    case 'chat': {
      const fromSteamId = phpString(evt.from_steam_id);
      const message = phpString(evt.message);
      if (fromSteamId === '' || message === '') return { ok: false };

      const ts = now();
      const dup = db
        .prepare(
          'SELECT id FROM chat_messages WHERE from_steam_id = ? AND timestamp BETWEEN ? AND ? AND message = ? ORDER BY id LIMIT 1'
        )
        .get(fromSteamId, ts - DEDUP_WINDOW_S, ts + DEDUP_WINDOW_S, message);
      if (dup) return { ok: true, id: dup.id };

      // Optional pass-through (FUME beacon chat): verbatim sender name and real destination.
      const verbatimName = evt.from_name !== undefined && evt.from_name !== null;
      const isPeerChat = evt.to_steam_id !== undefined && evt.to_steam_id !== null;
      const toSteamId = evt.to_steam_id !== undefined && evt.to_steam_id !== null ? phpString(evt.to_steam_id) : 'gbe_broadcast';
      const fromName = verbatimName ? phpString(evt.from_name) : senderName(db, fromSteamId);
      const id = insertGbeChat(db, push, fromSteamId, verbatimName || isPeerChat ? fromName : fromName + ' (in-game)', message, ts, toSteamId);
      pushNotification(db, push, 'message', { from: fromName, preview: preview(message, 40) }, ts);
      emitPush(push, 'gbe_chat', { from_steam_id: fromSteamId, message, timestamp: ts, db_id: id });
      logDebug(`[GBE] chat from ${fromSteamId}: ${message}`);
      return { ok: true, id };
    }

    case 'invite': {
      const fromSteamId = phpString(evt.from_steam_id);
      const inviteType = evt.invite_type === undefined || evt.invite_type === null ? 'lobby' : phpString(evt.invite_type);
      const lobbyId = phpString(evt.lobby_id);
      const connectStr = phpString(evt.connect_str);
      const fromIp = phpString(evt.from_ip);
      if (fromSteamId === '') return { ok: false };

      const fromName = senderName(db, fromSteamId);
      const ts = now();
      pushNotification(
        db,
        push,
        'invite',
        {
          from: fromName,
          from_steam_id: fromSteamId,
          from_ip: fromIp,
          invite_type: inviteType,
          lobby_id: lobbyId,
          connect_str: connectStr,
        },
        ts
      );
      const text = inviteType === 'lobby' ? `[LOBBY INVITE] Join lobby: ${lobbyId}` : `[GAME INVITE] Connect: ${connectStr}`;
      insertGbeChat(db, push, fromSteamId, fromName + ' (invite)', text, ts);
      emitPush(push, 'gbe_invite', {
        from: fromName,
        from_steam_id: fromSteamId,
        type: inviteType,
        lobby_id: lobbyId,
        connect_str: connectStr,
        timestamp: ts,
      });
      logDebug(`[GBE] invite from ${fromSteamId} type=${inviteType} lobby=${lobbyId}`);
      return { ok: true };
    }

    case 'my_game': {
      const appid = phpInt(evt.appid);
      const gameName = phpString(evt.name);
      settingSet(db, 'current_game_appid', String(appid));
      settingSet(db, 'current_game_name', gameName);
      logDebug(`[GBE] my_game appid=${appid} name=${gameName}`);
      return { ok: true };
    }

    default:
      return { ok: false, error: 'Unknown type: ' + type };
  }
}

module.exports = { gbeEvent, pushNotification, DEDUP_WINDOW_S };
