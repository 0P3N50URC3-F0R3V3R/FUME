'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const protobuf = require('protobufjs');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-gbe-net-'));

const { openDb } = require('../core/db');
const { startGbe } = require('../net/gbe');
const { freePort, collector, sendTo, waitFor, sleep } = require('./helpers/udp');

const ME = '76561197960265901';
const PEER = '76561197960265902';
const OTHER = '76561197960265903';

const Common = new protobuf.Root().loadSync(path.join(__dirname, '..', 'net.proto'), { keepCase: true }).lookupType('Common_Message');
const enc = (obj) => Buffer.from(Common.encode(Common.fromObject(obj)).finish());
const dec = (buf) => Common.decode(buf);

function mkDb() {
  const db = openDb(':memory:');
  db.prepare(
    `INSERT INTO users (username, password_hash, steam_id, persona_name, status, vpn_ips, is_active)
     VALUES ('me', 'x', ?, 'Me', 'online', '', 1)`
  ).run(ME);
  db.prepare("INSERT INTO games (appid, name) VALUES ('480', 'Spacewar')").run();
  return db;
}

async function setup(extra = {}) {
  const db = mkDb();
  const pushed = [];
  const push = { emit: (type, data) => pushed.push({ type, data }) };
  const port = await freePort();
  const gbe = await startGbe({ db, push, port, sendPort: port, ...extra });
  return { db, pushed, port, gbe, types: () => pushed.map((p) => p.type) };
}

const count = (db, sql, ...a) => db.prepare(sql).get(...a).c;

test('announce with appid -> lan_players row + one gbe_peer_update push', async () => {
  const { db, pushed, port, gbe } = await setup();
  try {
    await sendTo(enc({ source_id: PEER, announce: { appid: 480 } }), port);
    assert.ok(await waitFor(() => db.prepare('SELECT 1 FROM lan_players WHERE steam_id = ?').get(PEER)));
    const row = db.prepare('SELECT * FROM lan_players WHERE steam_id = ?').get(PEER);
    assert.equal(row.current_appid, '480');
    assert.equal(row.current_game, 'Spacewar');
    assert.equal(row.ip_address, '127.0.0.1');
    assert.equal(pushed.filter((p) => p.type === 'gbe_peer_update').length, 1);
    assert.deepEqual(pushed.find((p) => p.type === 'gbe_peer_update').data, { steam_id: PEER, appid: 480, ip: '127.0.0.1' });
  } finally {
    gbe.stop();
  }
});

test('announce with appid 0 or own source id: nothing stored', async () => {
  const { db, port, gbe } = await setup();
  try {
    await sendTo(enc({ source_id: PEER, announce: { appid: 0 } }), port);
    await sendTo(enc({ source_id: ME, announce: { appid: 480 } }), port);
    await sleep(250);
    assert.equal(count(db, 'SELECT COUNT(*) c FROM lan_players'), 0);
  } finally {
    gbe.stop();
  }
});

test('friend presence: gbe_friend push (not covered by gbeEvent) + peer_update with name when appid > 0', async () => {
  const { db, pushed, port, gbe } = await setup();
  try {
    await sendTo(enc({ source_id: PEER, friend: { id: PEER, name: Buffer.from('Zoe').toString('base64'), appid: 480, lobby_id: '1234' } }), port);
    assert.ok(await waitFor(() => db.prepare('SELECT 1 FROM lan_players WHERE steam_id = ?').get(PEER)));
    assert.equal(db.prepare('SELECT persona_name FROM lan_players WHERE steam_id = ?').get(PEER).persona_name, 'Zoe');
    const f = pushed.find((p) => p.type === 'gbe_friend');
    assert.deepEqual(f.data, { steam_id: PEER, appid: 480, lobby_id: '1234', name: 'Zoe', ip: '127.0.0.1' });
    assert.equal(pushed.filter((p) => p.type === 'gbe_peer_update').length, 1);
  } finally {
    gbe.stop();
  }
});

test('FRIEND_CHAT to me delivered twice within 3 s -> stored once, one toast set', async () => {
  const { db, pushed, port, gbe } = await setup();
  try {
    const m = enc({ source_id: PEER, dest_id: ME, steam_messages: { type: 0, message: Buffer.from('hello').toString('base64') } });
    await sendTo(m, port);
    await sendTo(m, port);
    assert.ok(await waitFor(() => count(db, "SELECT COUNT(*) c FROM chat_messages WHERE message='hello'") > 0));
    await sleep(250);
    assert.equal(count(db, "SELECT COUNT(*) c FROM chat_messages WHERE message='hello'"), 1);
    assert.equal(count(db, "SELECT COUNT(*) c FROM notifications WHERE type='message'"), 1);
    for (const t of ['gbe_chat', 'chat', 'notification']) assert.equal(pushed.filter((p) => p.type === t).length, 1, t);
  } finally {
    gbe.stop();
  }
});

test('chat for another dest id ignored; dest 0 accepted', async () => {
  const { db, port, gbe } = await setup();
  try {
    await sendTo(enc({ source_id: PEER, dest_id: OTHER, steam_messages: { type: 0, message: Buffer.from('nope').toString('base64') } }), port);
    await sendTo(enc({ source_id: PEER, steam_messages: { type: 0, message: Buffer.from('all').toString('base64') } }), port);
    assert.ok(await waitFor(() => count(db, "SELECT COUNT(*) c FROM chat_messages WHERE message='all'") > 0));
    assert.equal(count(db, "SELECT COUNT(*) c FROM chat_messages WHERE message='nope'"), 0);
  } finally {
    gbe.stop();
  }
});

test('invite delivered twice within 3 s -> one notification; invite to someone else ignored', async () => {
  const { db, pushed, port, gbe } = await setup();
  try {
    const m = enc({ source_id: PEER, dest_id: ME, friend_messages: { type: 0, lobby_id: '555' } });
    await sendTo(m, port);
    await sendTo(m, port);
    await sendTo(enc({ source_id: PEER, dest_id: OTHER, friend_messages: { type: 0, lobby_id: '666' } }), port);
    assert.ok(await waitFor(() => count(db, "SELECT COUNT(*) c FROM notifications WHERE type='invite'") > 0));
    await sleep(250);
    assert.equal(count(db, "SELECT COUNT(*) c FROM notifications WHERE type='invite'"), 1);
    const n = JSON.parse(db.prepare("SELECT data_json FROM notifications WHERE type='invite'").get().data_json);
    assert.equal(n.lobby_id, '555');
    assert.equal(n.invite_type, 'lobby');
    assert.equal(pushed.filter((p) => p.type === 'gbe_invite').length, 1);
  } finally {
    gbe.stop();
  }
});

test('game invite carries connect_str', async () => {
  const { db, port, gbe } = await setup();
  try {
    await sendTo(enc({ source_id: PEER, dest_id: ME, friend_messages: { type: 1, connect_str: Buffer.from('+connect 1.2.3.4').toString('base64') } }), port);
    assert.ok(await waitFor(() => count(db, "SELECT COUNT(*) c FROM notifications WHERE type='invite'") > 0));
    const n = JSON.parse(db.prepare("SELECT data_json FROM notifications WHERE type='invite'").get().data_json);
    assert.equal(n.invite_type, 'game');
    assert.equal(n.connect_str, '+connect 1.2.3.4');
  } finally {
    gbe.stop();
  }
});

test('my steam id is read at message time (profile switch)', async () => {
  const { db, port, gbe } = await setup();
  try {
    db.prepare('UPDATE users SET is_active = 0').run();
    db.prepare(
      "INSERT INTO users (username, password_hash, steam_id, persona_name, is_active) VALUES ('two', 'x', ?, 'Two', 1)"
    ).run(OTHER);
    await sendTo(enc({ source_id: PEER, dest_id: OTHER, steam_messages: { type: 0, message: Buffer.from('hi2').toString('base64') } }), port);
    await sendTo(enc({ source_id: PEER, dest_id: ME, steam_messages: { type: 0, message: Buffer.from('hi1').toString('base64') } }), port);
    assert.ok(await waitFor(() => count(db, "SELECT COUNT(*) c FROM chat_messages WHERE message='hi2'") > 0));
    await sleep(200);
    assert.equal(count(db, "SELECT COUNT(*) c FROM chat_messages WHERE message='hi1'"), 0);
  } finally {
    gbe.stop();
  }
});

test('malformed datagrams ignored without throwing; listener keeps working', async () => {
  const { db, port, gbe } = await setup();
  try {
    await sendTo(Buffer.from('{"type":"fume_beacon"}'), port);
    await sendTo(Buffer.from([0xff, 0xff, 0xff, 0x01, 0x02]), port);
    await sendTo(Buffer.alloc(0), port);
    await sendTo(enc({ source_id: PEER, announce: { appid: 480 } }), port);
    assert.ok(await waitFor(() => db.prepare('SELECT 1 FROM lan_players').get()));
  } finally {
    gbe.stop();
  }
});

test('sendChat / sendInvite produce datagrams the proto decodes', async () => {
  const rx = await collector();
  const { gbe } = await setup({ sendPort: rx.port });
  try {
    assert.equal(gbe.sendChat(PEER, 'héllo', '127.0.0.1'), true);
    assert.equal(gbe.sendInvite(PEER, '9007199254740993', '127.0.0.1'), true);
    assert.ok(await waitFor(() => rx.got.length >= 2));
    const chat = dec(rx.got[0].msg);
    assert.equal(chat.source_id.toString(), ME);
    assert.equal(chat.dest_id.toString(), PEER);
    assert.equal(chat.steam_messages.type, 0);
    assert.equal(Buffer.from(chat.steam_messages.message).toString('utf8'), 'héllo');
    const inv = dec(rx.got[1].msg);
    assert.equal(inv.source_id.toString(), ME);
    assert.equal(inv.dest_id.toString(), PEER);
    assert.equal(inv.friend_messages.type, 0);
    assert.equal(inv.friend_messages.lobby_id.toString(), '9007199254740993');
  } finally {
    gbe.stop();
    await rx.close();
  }
});

test('send returns false without an active user, and after stop', async () => {
  const rx = await collector();
  const { db, gbe } = await setup({ sendPort: rx.port });
  try {
    db.prepare('UPDATE users SET is_active = 0').run();
    assert.equal(gbe.sendChat(PEER, 'x', '127.0.0.1'), false);
    db.prepare('UPDATE users SET is_active = 1').run();
    gbe.stop();
    assert.equal(gbe.sendChat(PEER, 'x', '127.0.0.1'), false);
    assert.equal(gbe.sendInvite(PEER, '1', '127.0.0.1'), false);
  } finally {
    gbe.stop();
    await rx.close();
  }
});

test('stop() releases the port; startGbe on the same port works again', async () => {
  const { db, port, gbe } = await setup();
  gbe.stop();
  const again = await startGbe({ db, push: null, port });
  try {
    await sendTo(enc({ source_id: PEER, announce: { appid: 480 } }), port);
    assert.ok(await waitFor(() => db.prepare('SELECT 1 FROM lan_players').get()));
  } finally {
    again.stop();
  }
});

test('send validation: invalid ids / ips return false and send no datagram; valid sends', async () => {
  const rx = await collector();
  const { gbe } = await setup({ sendPort: rx.port });
  try {
    const badIds = ['abc', '', '12abc', '1'.repeat(21), '18446744073709551616', null, undefined, ' 12', '-1', '1.5'];
    for (const id of badIds) {
      assert.equal(gbe.sendChat(id, 'x', '127.0.0.1'), false, 'chat id ' + id);
      assert.equal(gbe.sendInvite(id, '5', '127.0.0.1'), false, 'invite id ' + id);
      assert.equal(gbe.sendInvite(PEER, id, '127.0.0.1'), false, 'invite lobby ' + id);
    }
    for (const ip of ['localhost', 'example.invalid', '::1', '', null, undefined, '999.1.1.1']) {
      assert.equal(gbe.sendChat(PEER, 'x', ip), false, 'ip ' + ip);
      assert.equal(gbe.sendInvite(PEER, '5', ip), false, 'ip ' + ip);
    }
    assert.equal(gbe.sendChat(PEER, '', '127.0.0.1'), false);
    await sleep(250);
    assert.equal(rx.got.length, 0);
    assert.equal(gbe.sendChat('18446744073709551615', 'ok', '127.0.0.1'), true);
    assert.equal(gbe.sendInvite(PEER, '5', '127.0.0.1'), true);
    assert.ok(await waitFor(() => rx.got.length >= 2));
  } finally {
    gbe.stop();
    await rx.close();
  }
});

test('game server ids announced by a running game are not listed as players', async () => {
  const { db, port, gbe } = await setup();
  try {
    await sendTo(enc({ source_id: '85568397231226735', announce: { appid: 480 } }), port);
    await sendTo(enc({ source_id: '85568398021202293', friend: { id: '85568398021202293', appid: 480 } }), port);
    await sendTo(enc({ source_id: PEER, announce: { appid: 480 } }), port);
    assert.ok(await waitFor(() => db.prepare('SELECT 1 FROM lan_players WHERE steam_id = ?').get(PEER)));
    assert.equal(count(db, 'SELECT COUNT(*) c FROM lan_players'), 1);
  } finally {
    gbe.stop();
  }
});

test('a steam id a game overrides is this player too: its announce is not a peer, chat to it arrives', async () => {
  const { db, port, gbe } = await setup();
  try {
    db.prepare("INSERT INTO game_gbe_settings (appid, overrides_json) VALUES ('480', ?)").run(JSON.stringify({ steam_id: OTHER }));
    await sendTo(enc({ source_id: OTHER, announce: { appid: 480 } }), port);
    await sendTo(enc({ source_id: PEER, dest_id: OTHER, steam_messages: { type: 0, message: Buffer.from('for the alias').toString('base64') } }), port);
    assert.ok(await waitFor(() => count(db, "SELECT COUNT(*) c FROM chat_messages WHERE message='for the alias'") > 0));
    assert.equal(count(db, 'SELECT COUNT(*) c FROM lan_players WHERE steam_id = ?', OTHER), 0);
  } finally {
    gbe.stop();
  }
});
