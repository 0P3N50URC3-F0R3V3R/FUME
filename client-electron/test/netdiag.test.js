'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mk, fakeRemote } = require('./helpers/harness');
const { runPing } = require('../api/netdiag');

const ENGLISH = 'Reply from 10.0.0.5: bytes=32 time=5ms TTL=64\r\nReply from 10.0.0.5: bytes=32 time<1ms TTL=64\r\nRequest timed out.\r\nReply from 10.0.0.5: bytes=32 time=9ms TTL=64\r\n';
const HUNGARIAN = 'Válasz 10.0.0.5: bájtok=32 idő=5ms TTL=64\r\nVálasz 10.0.0.5: bájtok=32 idő<1ms TTL=64\r\nA kérésre nem érkezett válasz.\r\nVálasz 10.0.0.5: bájtok=32 idő=9ms TTL=64\r\n';

function setup(output = ENGLISH) {
  const pinged = [];
  const ping = async (ip) => { pinged.push(ip); return output; };
  const env = mk({ services: { ping, remote: fakeRemote(), discover: async () => [{ url: 'http://10.0.0.2:7070', name: 'box' }] } });
  env.db.prepare("INSERT OR REPLACE INTO lan_players (steam_id, username, persona_name, ip_address, last_seen) VALUES ('76561198000000009','ann','Ann Lee','10.0.0.5',?)")
    .run(Math.floor(Date.now() / 1000));
  const send = async (target) => {
    const r = await env.call('POST', '/api/ping.php', { target });
    return { status: r.status, body: await r.json() };
  };
  return { ...env, pinged, send };
}

test('ping: English and Hungarian output give the same figures', async () => {
  for (const output of [ENGLISH, HUNGARIAN]) {
    const { send } = setup(output);
    assert.deepEqual((await send('10.0.0.5')).body, { success: true, ip: '10.0.0.5', sent: 4, received: 3, min: 1, avg: 5, max: 9 });
  }
});

test('ping: "unreachable" is not a reply', async () => {
  const { send } = setup('Reply from 10.0.0.1: Destination host unreachable.\r\n'.repeat(4));
  assert.deepEqual((await send('10.0.0.5')).body, { success: true, ip: '10.0.0.5', sent: 4, received: 0, min: null, avg: null, max: null });
});

test('ping: a LAN player by name, spaces included', async () => {
  for (const target of ['Ann Lee', 'ann']) {
    const { send, pinged } = setup();
    assert.equal((await send(target)).body.ip, '10.0.0.5');
    assert.deepEqual(pinged, ['10.0.0.5']);
  }
});

test('ping: anything else is refused and nothing runs', async () => {
  const { send, pinged } = setup();
  for (const target of ['-t', '1.1.1.1 & calc', 'nobody', '', 'example.com', '::1']) {
    assert.deepEqual(await send(target), { status: 400, body: { success: false, error: 'Unknown target' } }, target);
  }
  assert.deepEqual(pinged, []);
});

test('ping: a non-zero exit is an answer, a program that cannot start is not', async () => {
  const exit1 = (cmd, args, opts, done) => done(Object.assign(new Error('exit 1'), { code: 1 }), 'Request timed out.\r\n');
  assert.equal(await runPing('10.0.0.5', exit1), 'Request timed out.\r\n');
  const missing = (cmd, args, opts, done) => done(Object.assign(new Error('spawn ping ENOENT'), { code: 'ENOENT' }), '');
  await assert.rejects(runPing('10.0.0.5', missing), /ENOENT/);
});

test('netdiag: addresses, server, discovery and players', async () => {
  const { call } = setup();
  const body = await (await call('GET', '/api/netdiag.php')).json();
  assert.equal(body.success, true);
  assert.ok(Array.isArray(body.addresses));
  assert.deepEqual([body.server.url, body.server.online], ['http://srv.invalid:7070', false]);
  assert.deepEqual(body.discovered, [{ url: 'http://10.0.0.2:7070', name: 'box' }]);
  assert.ok(body.players >= 1);
});
