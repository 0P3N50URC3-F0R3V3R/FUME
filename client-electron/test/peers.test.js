'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { openDb } = require('../core/db');
const { gbeEvent } = require('../core/gbe_events');
const { isSteamId, clip, createLimiter, isHijack } = require('../core/peers');
const { startBeacon } = require('../net/beacon');
const { freePort, sendTo, waitFor, sleep } = require('./helpers/udp');

const FRIEND = '76561197960265802';
const OTHER = '76561197960265803';
const json = (o) => Buffer.from(JSON.stringify(o));

test('isSteamId and clip', () => {
  assert.ok(isSteamId('1') && isSteamId('7'.repeat(20)));
  for (const bad of ['', '7'.repeat(21), '12"]', 'abc', ' 1', 1]) assert.ok(!isSteamId(bad), String(bad));
  assert.equal(clip('abc', 5), 'abc');
  assert.equal(clip('\u{1F600}'.repeat(10), 3), '\u{1F600}'.repeat(3));
});

test('limiter: burst per source, a global cap across sources, refill over time', () => {
  let t = 0;
  const l = createLimiter({ perIp: { burst: 3, perSec: 1 }, global: { burst: 5, perSec: 1 }, now: () => t });
  const take = (ip, n) => Array.from({ length: n }, () => l.allow(ip)).filter(Boolean).length;
  assert.equal(take('a', 10), 3);
  assert.equal(take('b', 10), 2, 'global bucket');
  t += 2000;
  assert.equal(take('a', 10), 2);
});

test('a friend seen under 30 s ago keeps their address; others and stale rows move', () => {
  const db = openDb(':memory:');
  db.prepare('INSERT INTO friends (steam_id, display_name) VALUES (?, ?)').run(FRIEND, 'F');
  const ins = db.prepare('INSERT INTO lan_players (steam_id, persona_name, ip_address, last_seen) VALUES (?,?,?,?)');
  ins.run(FRIEND, 'F', '10.0.0.7', 1000);
  ins.run(OTHER, 'O', '10.0.0.8', 1000);
  assert.equal(isHijack(db, FRIEND, '10.0.0.66', 1029), true);
  assert.equal(isHijack(db, FRIEND, '10.0.0.7', 1029), false);
  assert.equal(isHijack(db, OTHER, '10.0.0.66', 1001), false);
  assert.equal(isHijack(db, FRIEND, '10.0.0.66', 1030), false);

  assert.deepEqual(gbeEvent(db, { type: 'peer_update', steam_id: FRIEND, appid: 1, ip: '10.0.0.66', name: 'Mallory' }, { now: () => 1010 }), { ok: false });
  const row = () => db.prepare('SELECT persona_name n, ip_address ip, last_seen s FROM lan_players WHERE steam_id = ?').get(FRIEND);
  assert.deepEqual(row(), { n: 'F', ip: '10.0.0.7', s: 1000 });
});

test('beacon datagrams: bad ids are dropped, text is capped, a chat flood is limited, a friend is not moved', async () => {
  const port = await freePort();
  const db = openDb(':memory:');
  db.prepare("INSERT INTO users (username, password_hash, steam_id, persona_name, is_active) VALUES ('me','x','1','Me',1)").run();
  db.prepare('INSERT INTO friends (steam_id, display_name) VALUES (?, ?)').run(FRIEND, 'F');
  db.prepare('INSERT INTO lan_players (steam_id, persona_name, ip_address, last_seen) VALUES (?,?,?,?)').run(FRIEND, 'F', '10.0.0.7', Math.floor(Date.now() / 1000));
  const limiter = createLimiter({ perIp: { burst: 5, perSec: 0 }, global: { burst: 50, perSec: 0 } });
  const b = startBeacon({ db, port: await freePort(), listenPort: port, intervalSec: 60, limiter });
  const count = (sql) => db.prepare(sql).get().n;
  try {
    await sleep(100);
    await sendTo(json({ type: 'fume_beacon', steam_id: 'x"]', persona_name: 'bad' }), port);
    await sendTo(json({ type: 'fume_chat', from_steam_id: 'x"]', message: 'bad id' }), port);
    await sendTo(json({ type: 'fume_beacon', steam_id: FRIEND, persona_name: 'Mallory' }), port);
    await sendTo(json({ type: 'fume_beacon', steam_id: OTHER, persona_name: 'n'.repeat(500), current_game: 'g'.repeat(500) }), port);
    await sendTo(json({ type: 'fume_chat', from_steam_id: OTHER, from_name: 'f'.repeat(500), message: 'm'.repeat(5000) }), port);
    for (let i = 0; i < 40; i++) await sendTo(json({ type: 'fume_chat', from_steam_id: OTHER, message: 'flood ' + i }), port);
    assert.ok(await waitFor(() => count('SELECT COUNT(*) n FROM chat_messages') >= 4));
    await sleep(200);
    // The rejected chat spent one of the five tokens.
    assert.equal(count('SELECT COUNT(*) n FROM chat_messages'), 4);
    const long = db.prepare("SELECT message, from_name FROM chat_messages WHERE message LIKE 'm%'").get();
    assert.equal(long.message.length, 2000);
    assert.equal(long.from_name.length, 64);
    const p = db.prepare('SELECT persona_name, current_game FROM lan_players WHERE steam_id = ?').get(OTHER);
    assert.deepEqual([p.persona_name.length, p.current_game.length], [64, 128]);
    assert.equal(count('SELECT COUNT(*) n FROM lan_players'), 2);
    assert.equal(db.prepare('SELECT ip_address ip FROM lan_players WHERE steam_id = ?').get(FRIEND).ip, '10.0.0.7');
  } finally {
    b.stop();
  }
});

test('the chat dedup lookup uses the (sender, time) index', () => {
  const db = openDb(':memory:');
  const plan = db
    .prepare('EXPLAIN QUERY PLAN SELECT id FROM chat_messages WHERE from_steam_id = ? AND timestamp BETWEEN ? AND ? AND message = ? ORDER BY id LIMIT 1')
    .all('1', 0, 1, 'm')
    .map((r) => r.detail)
    .join(' ');
  assert.match(plan, /idx_chat_from_ts/);
});

test('chat.js builds no selector from peer strings', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'chat.js'), 'utf8');
  assert.doesNotMatch(src, /querySelector(All)?\([^)]*\$\{/);
});
