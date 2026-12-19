'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const vm = require('node:vm');

const { discover, directedBroadcasts } = require('../net/discover');
const { mk } = require('./helpers/harness');
const { freePort, sleep } = require('./helpers/udp');

// Answers every datagram with each of `replies` (objects are JSON-encoded, strings sent raw).
function responder(replies) {
  const s = dgram.createSocket('udp4');
  const got = [];
  s.on('message', (msg, rinfo) => {
    got.push(msg.toString('utf8'));
    for (const r of replies) s.send(Buffer.from(typeof r === 'string' ? r : JSON.stringify(r)), rinfo.port, rinfo.address);
  });
  return new Promise((resolve) => {
    s.bind(0, '127.0.0.1', () => resolve({ got, port: s.address().port, close: () => new Promise((r) => s.close(r)) }));
  });
}

const reply = (over = {}) => ({ type: 'fume_server', v: 1, port: 7070, name: 'Box', ...over });

async function run(replies, opts = {}) {
  const r = await responder(replies);
  try {
    return { found: await discover({ port: r.port, timeoutMs: 400, targets: ['127.0.0.1'], ...opts }), got: r.got };
  } finally {
    await r.close();
  }
}

// The responder is bound to loopback only, so just the 127.0.0.1 target can reach it.
test('discover: sends the probe and builds the url from the sender address', async () => {
  const { found, got } = await run([reply()]);
  assert.deepEqual(found, [{ url: 'http://127.0.0.1:7070', name: 'Box' }]);
  assert.deepEqual(JSON.parse(got[0]), { type: 'fume_probe', v: 1 });
});

test('discover: dedupes by url and keeps distinct ports', async () => {
  const { found } = await run([reply(), reply(), reply({ name: 'Other' }), reply({ port: 8080, name: 'Two' })]);
  assert.deepEqual(found, [{ url: 'http://127.0.0.1:7070', name: 'Box' }, { url: 'http://127.0.0.1:8080', name: 'Two' }]);
});

test('discover: ignores invalid replies and any url they carry; truncates the name', async () => {
  const { found } = await run([
    'garbage', '', 'null', '[]', '7',
    reply({ type: 'fume_probe' }),
    reply({ v: 2 }),
    reply({ port: 0 }),
    reply({ port: 65536 }),
    reply({ port: 80.5 }),
    reply({ port: '7070' }),
    reply({ port: undefined }),
    reply({ name: undefined }),
    reply({ name: 5 }),
    reply({ pad: 'a'.repeat(2000) }),
    reply({ port: 9000, name: 'n'.repeat(100), url: 'http://evil.invalid' }),
  ]);
  assert.deepEqual(found, [{ url: 'http://127.0.0.1:9000', name: 'n'.repeat(64) }]);
});

test('discover: resolves [] after the timeout when nothing answers', async () => {
  const port = await freePort();
  const t0 = Date.now();
  assert.deepEqual(await discover({ port, timeoutMs: 200, targets: ['127.0.0.1'] }), []);
  const took = Date.now() - t0;
  assert.ok(took >= 180 && took < 2000, `took ${took}`);
});

test('discover: never throws on bad input and closes its socket', async (t) => {
  const real = dgram.createSocket;
  let closed = 0;
  t.mock.method(dgram, 'createSocket', (...args) => {
    const s = real.apply(dgram, args);
    s.on('close', () => closed++);
    return s;
  });
  assert.deepEqual(await discover({ port: 0, timeoutMs: 50, targets: ['127.0.0.1', 'not-an-ip', '', null] }), []);
  await sleep(20);
  assert.equal(closed, 1);
});

test('directedBroadcasts: per non-internal IPv4 interface, deduped', () => {
  const nic = (address, netmask, extra = {}) => ({ address, netmask, family: 'IPv4', internal: false, ...extra });
  assert.deepEqual(
    directedBroadcasts({
      lo: [nic('127.0.0.1', '255.0.0.0', { internal: true })],
      eth: [nic('192.168.1.23', '255.255.255.0'), { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false }],
      vpn: [nic('10.8.0.6', '255.255.0.0', { family: 4 })],
      odd: [nic('172.16.5.130', '255.255.255.192')],
      dup: [nic('192.168.1.24', '255.255.255.0')],
      p2p: [nic('100.64.0.2', '255.255.255.255')],
      gone: undefined,
    }),
    ['192.168.1.255', '10.8.255.255', '172.16.5.191']
  );
});

// ---- /api/discover.php ----------------------------------------------------------

test('api discover: 401 without a session, and no probe is sent', async () => {
  let calls = 0;
  const { call } = mk({ session: false, services: { discover: async () => (calls++, []) } });
  const res = await call('GET', '/api/discover.php');
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { success: false, error: 'Not authenticated' });
  assert.equal(calls, 0);
});

test('api discover: success shape; vpn_ips become unicast targets (valid IPv4 only)', async () => {
  const seen = [];
  const servers = [{ url: 'http://10.0.0.9:7070', name: 'Box' }];
  const { db, call } = mk({ services: { discover: async (o) => (seen.push(o), servers) } });
  db.prepare('UPDATE users SET vpn_ips = ? WHERE id = 1').run(' 10.0.0.1,10.0.0.2;\n10.0.0.3  host.local 999.1.1.1 ::1 10.0.0.1 ');
  const res = await call('GET', '/api/discover.php');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { success: true, servers });
  assert.deepEqual(seen, [{ targets: ['10.0.0.1', '10.0.0.2', '10.0.0.3'] }]);
});

// ---- settings page "Find server" script -----------------------------------------

async function pageScript(response) {
  const { call } = mk();
  const page = await (await call('GET', '/?page=settings')).text();
  const block = /<!-- fume-discover:start -->([\s\S]*?)<!-- fume-discover:end -->/.exec(page);
  assert.ok(block, 'discover block present');
  const code = /<script[^>]*>([\s\S]*?)<\/script>/.exec(block[1])[1];

  const element = () => {
    const el = {
      children: [], listeners: {}, textContent: '', value: '', disabled: false,
      addEventListener: (type, fn) => { el.listeners[type] = fn; },
      appendChild: (c) => el.children.push(c),
      replaceChildren: (...c) => { el.children = c; },
      set innerHTML(_) { throw new Error('innerHTML must not be used'); },
    };
    return el;
  };
  const byId = { 'fume-find-server': element(), 'fume-server-results': element() };
  const input = element();
  const toasts = [];
  const fetched = [];
  vm.runInNewContext(code, {
    document: {
      getElementById: (id) => byId[id],
      querySelector: (q) => (q === '#settings-form input[name="server_url"]' ? input : null),
      createElement: element,
    },
    window: { fumeToast: (msg, type) => toasts.push([msg, type]) },
    fetch: async (url, init) => {
      fetched.push([url, init]);
      if (response instanceof Error) throw response;
      return { json: async () => response };
    },
  });
  const button = byId['fume-find-server'];
  await button.listeners.click();
  assert.deepEqual(fetched, [['/api/discover.php', undefined]], 'only the discovery call: nothing is saved');
  assert.equal(button.disabled, false);
  return { input, results: byId['fume-server-results'], toasts };
}

test('settings script: even a single result is only offered, never filled in by itself', async () => {
  const { input, results } = await pageScript({ success: true, servers: [{ url: 'http://10.0.0.9:7070', name: 'Box' }] });
  assert.equal(input.value, '');
  assert.equal(results.children.length, 1);
  assert.equal(results.children[0].textContent, 'Box (http://10.0.0.9:7070)');
  results.children[0].listeners.click();
  assert.equal(input.value, 'http://10.0.0.9:7070');
});

test('settings script: several results render pick buttons with textContent', async () => {
  const servers = [{ url: 'http://10.0.0.9:7070', name: '<img src=x onerror=alert(1)>' }, { url: 'http://10.0.0.8:7070', name: 'Two' }];
  const { input, results } = await pageScript({ success: true, servers });
  assert.equal(input.value, '');
  assert.equal(results.children.length, 2);
  assert.equal(results.children[0].textContent, '<img src=x onerror=alert(1)> (http://10.0.0.9:7070)');
  assert.equal(results.children[0].type, 'button');
  results.children[1].listeners.click();
  assert.equal(input.value, 'http://10.0.0.8:7070');
});

test('settings script: nothing found, API error and network error show a toast', async () => {
  const none = await pageScript({ success: true, servers: [] });
  assert.deepEqual(none.toasts, [['No server found on the network', 'error']]);
  const denied = await pageScript({ success: false, error: 'Not authenticated' });
  assert.deepEqual(denied.toasts, [['Not authenticated', 'error']]);
  const down = await pageScript(new Error('boom'));
  assert.deepEqual(down.toasts, [['Network error: boom', 'error']]);
  assert.equal(none.input.value + denied.input.value + down.input.value, '');
});
