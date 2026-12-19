'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-beacon-'));

const { openDb } = require('../core/db');
const { startBeacon } = require('../net/beacon');
const { freePort, collector, sendTo, waitFor, sleep } = require('./helpers/udp');

const SID_A = '76561197960265801';
const SID_B = '76561197960265802';

function mkDb(steamId, persona, vpn = '') {
  const db = openDb(':memory:');
  db.prepare(
    `INSERT INTO users (username, password_hash, steam_id, persona_name, status, vpn_ips, is_active)
     VALUES (?, 'x', ?, ?, 'online', ?, 1)`
  ).run('u' + steamId.slice(-2), steamId, persona, vpn);
  return db;
}

const fakePush = () => {
  const pushed = [];
  return { pushed, emit: (type, data) => pushed.push({ type, data }) };
};

const lan = (db, sid) => db.prepare('SELECT * FROM lan_players WHERE steam_id = ?').get(sid);
const json = (o) => Buffer.from(JSON.stringify(o));

async function pair() {
  const [pa, pb] = [await freePort(), await freePort()];
  const dbA = mkDb(SID_A, 'Alice');
  const dbB = mkDb(SID_B, 'Bob');
  const a = startBeacon({ db: dbA, push: fakePush(), port: pa, intervalSec: 1, extraTargets: [{ ip: '127.0.0.1', port: pb }] });
  const b = startBeacon({ db: dbB, push: fakePush(), port: pb, intervalSec: 1, extraTargets: [{ ip: '127.0.0.1', port: pa }] });
  return { a, b, dbA, dbB, pa, pb };
}

test('two instances see each other within 3 s; own steam_id never stored', async () => {
  const { a, b, dbA, dbB } = await pair();
  try {
    assert.ok(await waitFor(() => lan(dbA, SID_B) && lan(dbB, SID_A), 3000), 'peers not discovered');
    const row = lan(dbA, SID_B);
    assert.equal(row.persona_name, 'Bob');
    assert.equal(row.status, 'online');
    assert.equal(row.current_appid, '0');
    assert.equal(row.current_game, '');
    assert.equal(row.ip_address, '127.0.0.1');
    assert.equal(lan(dbA, SID_A), undefined);
    assert.equal(lan(dbB, SID_B), undefined);
  } finally {
    a.stop();
    b.stop();
  }
});

test('setRunningGame(480, X) shows up in the peer lan_players', async () => {
  const { a, b, dbB } = await pair();
  try {
    assert.ok(await waitFor(() => lan(dbB, SID_A), 3000));
    a.setRunningGame(480, 'X');
    assert.ok(await waitFor(() => lan(dbB, SID_A).current_appid === '480', 3000), 'appid not propagated');
    assert.equal(lan(dbB, SID_A).current_game, 'X');
    a.setRunningGame(0, '');
    assert.ok(await waitFor(() => lan(dbB, SID_A).current_appid === '0', 3000));
    assert.equal(lan(dbB, SID_A).current_game, '');
  } finally {
    a.stop();
    b.stop();
  }
});

test('own beacon datagram ignored; foreign one stored with sender ip', async () => {
  const port = await freePort();
  const db = mkDb(SID_A, 'Alice');
  const bc = startBeacon({ db, push: fakePush(), port, intervalSec: 60 });
  try {
    await sleep(100);
    await sendTo(json({ type: 'fume_beacon', steam_id: SID_A, persona_name: 'Me' }), port);
    await sendTo(json({ type: 'fume_beacon', steam_id: SID_B, persona_name: 'Bob', current_appid: '7', current_game: 'G' }), port);
    assert.ok(await waitFor(() => lan(db, SID_B), 2000));
    assert.equal(lan(db, SID_A), undefined);
    assert.equal(lan(db, SID_B).current_appid, '7');
  } finally {
    bc.stop();
  }
});

test('an empty display name still announces and labels the account name', async () => {
  const [port, peerPort] = [await freePort(), await freePort()];
  const dbA = mkDb(SID_A, '');
  const dbB = mkDb(SID_B, 'Bob');
  const push = fakePush();
  const b = startBeacon({ db: dbB, push, port: peerPort, intervalSec: 60 });
  const a = startBeacon({ db: dbA, push: fakePush(), port, intervalSec: 1, extraTargets: [{ ip: '127.0.0.1', port: peerPort }] });
  try {
    assert.ok(await waitFor(() => lan(dbB, SID_A), 3000));
    assert.equal(lan(dbB, SID_A).persona_name, 'u01');
    await sendTo(json({ type: 'fume_chat', from_steam_id: SID_A, from_name: '', to_steam_id: '', message: 'nameless' }), peerPort);
    assert.ok(await waitFor(() => push.pushed.some((p) => p.type === 'chat'), 2000));
    assert.equal(push.pushed.find((p) => p.type === 'chat').data.from_name, 'u01');
  } finally {
    a.stop();
    b.stop();
  }
});

test('stale lan_players pruned (> 30 s), fresh kept', async () => {
  const port = await freePort();
  const db = mkDb(SID_A, 'Alice');
  const nowS = Math.floor(Date.now() / 1000);
  const ins = db.prepare('INSERT INTO lan_players (steam_id, persona_name, last_seen) VALUES (?, ?, ?)');
  ins.run('1111', 'old', nowS - 31);
  ins.run('2222', 'fresh', nowS - 5);
  const bc = startBeacon({ db, push: fakePush(), port, intervalSec: 60 });
  try {
    assert.equal(lan(db, '1111'), undefined);
    assert.ok(lan(db, '2222'));
  } finally {
    bc.stop();
  }
});

test('fume_chat datagram: stored once through gbeEvent (dedup), pushes emitted, own echo ignored', async () => {
  const port = await freePort();
  const db = mkDb(SID_A, 'Alice');
  const push = fakePush();
  const bc = startBeacon({ db, push, port, intervalSec: 60 });
  try {
    await sleep(100);
    const chat = { type: 'fume_chat', from_steam_id: SID_B, from_name: 'Bob', to_steam_id: SID_A, message: 'yo', ts: Math.floor(Date.now() / 1000) };
    await sendTo(json(chat), port);
    await sendTo(json(chat), port);
    await sendTo(json({ ...chat, from_steam_id: SID_A, message: 'echo' }), port);
    await sendTo(json({ ...chat, message: '' }), port);
    assert.ok(await waitFor(() => db.prepare("SELECT 1 FROM chat_messages WHERE message='yo'").get(), 2000));
    await sleep(200);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM chat_messages WHERE message='yo'").get().c, 1);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM chat_messages WHERE message IN ('echo','')").get().c, 0);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM notifications WHERE type='message'").get().c, 1);
    assert.equal(push.pushed.filter((p) => p.type === 'chat').length, 1);
  } finally {
    bc.stop();
  }
});

test('garbage datagrams do not throw', async () => {
  const port = await freePort();
  const db = mkDb(SID_A, 'Alice');
  const bc = startBeacon({ db, push: fakePush(), port, intervalSec: 60 });
  try {
    await sleep(100);
    for (const b of [Buffer.from('not json'), json([1, 2]), json({ type: 'nope' }), json({ type: 'fume_beacon' }), json(null)]) {
      await sendTo(b, port);
    }
    await sleep(150);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM lan_players').get().c, 0);
  } finally {
    bc.stop();
  }
});

test('sendChat delivers JSON payload to every target:port', async () => {
  const port = await freePort();
  const rx = await collector();
  const db = mkDb(SID_A, 'Alice');
  const bc = startBeacon({ db, push: fakePush(), port, intervalSec: 60 });
  try {
    const payload = { type: 'fume_chat', from_steam_id: SID_A, message: 'hey' };
    bc.sendChat({ port: rx.port, targets: ['127.0.0.1'], payload });
    assert.ok(await waitFor(() => rx.got.length >= 1, 2000));
    assert.deepEqual(JSON.parse(rx.got[0].msg.toString()), payload);
  } finally {
    bc.stop();
    await rx.close();
  }
});

test('vpn_ips unicast: beacon reaches comma/space separated targets on the beacon port', async () => {
  const rx = await collector();
  const db = mkDb(SID_A, 'Alice', ' 127.0.0.1 ,;');
  const bc = startBeacon({ db, push: fakePush(), port: rx.port, listenPort: await freePort(), intervalSec: 60 });
  try {
    assert.ok(await waitFor(() => rx.got.length >= 1, 2000));
    const p = JSON.parse(rx.got[0].msg.toString());
    assert.equal(p.type, 'fume_beacon');
    assert.equal(p.version, '1');
    assert.equal(p.steam_id, SID_A);
    assert.equal(p.current_appid, '0');
    assert.equal(p.current_game, '');
    assert.equal(typeof p.ts, 'number');
  } finally {
    bc.stop();
    await rx.close();
  }
});

test('stop() releases the socket: same port can be started again and works', async () => {
  const port = await freePort();
  const db = mkDb(SID_A, 'Alice');
  const first = startBeacon({ db, push: fakePush(), port, intervalSec: 1 });
  await sleep(100);
  first.stop();
  first.stop();
  await sleep(100);
  const second = startBeacon({ db, push: fakePush(), port, intervalSec: 60 });
  try {
    await sleep(100);
    await sendTo(json({ type: 'fume_beacon', steam_id: SID_B, persona_name: 'Bob' }), port);
    assert.ok(await waitFor(() => lan(db, SID_B), 2000));
  } finally {
    second.stop();
  }
});

test('fume_chat addressing: DM to me keeps to_steam_id; broadcast kept; DM to others dropped; from_name verbatim', async () => {
  const port = await freePort();
  const db = mkDb(SID_A, 'Alice');
  const push = fakePush();
  const bc = startBeacon({ db, push, port, intervalSec: 60 });
  try {
    await sleep(100);
    const ts = Math.floor(Date.now() / 1000);
    const base = { type: 'fume_chat', from_steam_id: SID_B, from_name: 'Bob', ts };
    await sendTo(json({ ...base, to_steam_id: SID_A, message: 'dm' }), port);
    await sendTo(json({ ...base, to_steam_id: '', message: 'all' }), port);
    await sendTo(json({ ...base, to_steam_id: '76561197960269999', message: 'other' }), port);
    assert.ok(await waitFor(() => db.prepare("SELECT 1 FROM chat_messages WHERE message='all'").get(), 2000));
    await sleep(250);
    const row = (m) => db.prepare('SELECT * FROM chat_messages WHERE message = ?').get(m);
    assert.equal(row('dm').to_steam_id, SID_A);
    assert.equal(row('dm').from_name, 'Bob');
    assert.equal(row('all').to_steam_id, '');
    assert.equal(row('other'), undefined);
    const broadcastView = db.prepare("SELECT message FROM chat_messages WHERE to_steam_id = '' OR to_steam_id = 'gbe_broadcast'").all();
    assert.deepEqual(broadcastView.map((r) => r.message), ['all']);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM notifications WHERE type='message'").get().c, 2);
    assert.equal(push.pushed.filter((p) => p.type === 'chat').length, 2);
  } finally {
    bc.stop();
  }
});
