'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-gbe-'));

const { openDb, settingGet } = require('../core/db');
const { gbeEvent } = require('../core/gbe_events');
const { seedDb, FRIEND_STEAM_ID } = require('./helpers/seed');

function setup() {
  const db = openDb(':memory:');
  seedDb(db);
  let t = 1800000000;
  const pushed = [];
  const opts = { now: () => t, push: { emit: (type, data) => pushed.push({ type, data }) } };
  return { db, opts, pushed, advance: (s) => { t += s; } };
}
const chatCount = (db) => db.prepare('SELECT COUNT(*) c FROM chat_messages WHERE message = ?');

test('gbeEvent chat: same sender+message within 5 s stored once', () => {
  const { db, opts, advance } = setup();
  const a = gbeEvent(db, { type: 'chat', from_steam_id: FRIEND_STEAM_ID, message: 'gg' }, opts);
  advance(3);
  const b = gbeEvent(db, { type: 'chat', from_steam_id: FRIEND_STEAM_ID, message: 'gg' }, opts);
  assert.equal(a.ok, true);
  assert.equal(b.id, a.id);
  assert.equal(chatCount(db).get('gg').c, 1);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM notifications WHERE type = 'message'").get().c, 1);
});

test('gbeEvent chat: different text is a new row; after 5 s same text is a new row', () => {
  const { db, opts, advance } = setup();
  gbeEvent(db, { type: 'chat', from_steam_id: FRIEND_STEAM_ID, message: 'gg' }, opts);
  gbeEvent(db, { type: 'chat', from_steam_id: FRIEND_STEAM_ID, message: 'wp' }, opts);
  assert.equal(chatCount(db).get('gg').c, 1);
  assert.equal(chatCount(db).get('wp').c, 1);
  advance(6);
  const again = gbeEvent(db, { type: 'chat', from_steam_id: FRIEND_STEAM_ID, message: 'gg' }, opts);
  assert.equal(chatCount(db).get('gg').c, 2);
  assert.ok(again.id > 0);
});

test('gbeEvent chat: row shape, name lookup, pushes', () => {
  const { db, opts, pushed } = setup();
  const r = gbeEvent(db, { type: 'chat', from_steam_id: FRIEND_STEAM_ID, message: 'hello' }, opts);
  const row = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(r.id);
  assert.equal(row.from_name, 'Friendly Tester (in-game)');
  assert.equal(row.to_steam_id, 'gbe_broadcast');
  assert.equal(row.is_read, 0);
  assert.equal(row.is_outgoing, 0);
  assert.equal(row.timestamp, 1800000000);
  const types = pushed.map((p) => p.type);
  assert.ok(types.includes('gbe_chat') && types.includes('chat') && types.includes('notification'));
  assert.deepEqual(pushed.find((p) => p.type === 'gbe_chat').data, {
    from_steam_id: FRIEND_STEAM_ID, message: 'hello', timestamp: 1800000000, db_id: r.id,
  });
  const unknown = gbeEvent(db, { type: 'chat', from_steam_id: '99999991234', message: 'x' }, opts);
  assert.equal(db.prepare('SELECT from_name FROM chat_messages WHERE id = ?').get(unknown.id).from_name, 'Player 1234 (in-game)');
});

test('gbeEvent chat: missing fields -> ok false', () => {
  const { db, opts } = setup();
  assert.deepEqual(gbeEvent(db, { type: 'chat', from_steam_id: '', message: 'x' }, opts), { ok: false });
  assert.deepEqual(gbeEvent(db, { type: 'chat', from_steam_id: 'a', message: '' }, opts), { ok: false });
});

test('gbeEvent peer_update upserts lan_players, keeping persona when name absent', () => {
  const { db, opts } = setup();
  assert.deepEqual(gbeEvent(db, { type: 'peer_update', steam_id: FRIEND_STEAM_ID, appid: 1001, ip: '10.9.9.9' }, opts), { ok: true });
  const row = db.prepare('SELECT * FROM lan_players WHERE steam_id = ?').get(FRIEND_STEAM_ID);
  assert.equal(row.persona_name, 'Friendly Tester');
  assert.equal(row.current_game, 'Alpha Arena');
  assert.equal(row.ip_address, '10.9.9.9');
  assert.equal(row.last_seen, 1800000000);
  gbeEvent(db, { type: 'peer_update', steam_id: 'new1', appid: 777, ip: '1.2.3.4', name: 'Newbie' }, opts);
  const n = db.prepare("SELECT * FROM lan_players WHERE steam_id = 'new1'").get();
  assert.equal(n.persona_name, 'Newbie');
  assert.equal(n.current_game, 'App 777');
  assert.equal(n.status, 'online');
  gbeEvent(db, { type: 'peer_update', steam_id: 'new2', appid: 0 }, opts);
  assert.equal(db.prepare("SELECT persona_name FROM lan_players WHERE steam_id = 'new2'").get().persona_name, 'Player');
  assert.deepEqual(gbeEvent(db, { type: 'peer_update', steam_id: '' }, opts), { ok: false });
});

test('peer_update for a game this PC lacks keeps the name the beacon announced', () => {
  const { db, opts } = setup();
  db.prepare(
    `INSERT INTO lan_players (steam_id, persona_name, status, current_appid, current_game, ip_address, last_seen)
     VALUES ('p1', 'Alice', 'online', '480', 'Spacewar', '1.2.3.4', 1)`
  ).run();
  gbeEvent(db, { type: 'peer_update', steam_id: 'p1', appid: 480, ip: '1.2.3.4' }, opts);
  assert.equal(db.prepare("SELECT current_game FROM lan_players WHERE steam_id = 'p1'").get().current_game, 'Spacewar');
  gbeEvent(db, { type: 'peer_update', steam_id: 'p1', appid: 481, ip: '1.2.3.4' }, opts);
  assert.equal(db.prepare("SELECT current_game FROM lan_players WHERE steam_id = 'p1'").get().current_game, 'App 481');
});

test('gbeEvent invite stores notification and chat row', () => {
  const { db, opts, pushed } = setup();
  assert.deepEqual(gbeEvent(db, { type: 'invite', from_steam_id: FRIEND_STEAM_ID, invite_type: 'lobby', lobby_id: '42' }, opts), { ok: true });
  const n = db.prepare("SELECT * FROM notifications WHERE type = 'invite' ORDER BY id DESC").get();
  assert.equal(JSON.parse(n.data_json).lobby_id, '42');
  const c = db.prepare("SELECT * FROM chat_messages WHERE from_name = 'Friendly Tester (invite)'").get();
  assert.equal(c.message, '[LOBBY INVITE] Join lobby: 42');
  gbeEvent(db, { type: 'invite', from_steam_id: FRIEND_STEAM_ID, invite_type: 'game', connect_str: '1.2.3.4' }, opts);
  assert.ok(db.prepare("SELECT 1 FROM chat_messages WHERE message = '[GAME INVITE] Connect: 1.2.3.4'").get());
  assert.ok(pushed.some((p) => p.type === 'gbe_invite'));
});

test('gbeEvent my_game and unknown type', () => {
  const { db, opts } = setup();
  assert.deepEqual(gbeEvent(db, { type: 'my_game', appid: 1001, name: 'Alpha Arena' }, opts), { ok: true });
  assert.equal(settingGet(db, 'current_game_appid', ''), '1001');
  assert.equal(settingGet(db, 'current_game_name', ''), 'Alpha Arena');
  assert.deepEqual(gbeEvent(db, { type: 'nope' }, opts), { ok: false, error: 'Unknown type: nope' });
});

test('gbeEvent chat: optional to_steam_id / from_name pass through verbatim; defaults unchanged', () => {
  const { db, opts } = setup();
  const a = gbeEvent(db, { type: 'chat', from_steam_id: FRIEND_STEAM_ID, message: 'plain' }, opts);
  const b = gbeEvent(db, { type: 'chat', from_steam_id: FRIEND_STEAM_ID, message: 'dm', to_steam_id: 'me123', from_name: 'Zed' }, opts);
  const get = (id) => db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id);
  assert.equal(get(a.id).to_steam_id, 'gbe_broadcast');
  assert.match(get(a.id).from_name, /\(in-game\)$/);
  assert.equal(get(b.id).to_steam_id, 'me123');
  assert.equal(get(b.id).from_name, 'Zed');
});
