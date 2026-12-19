'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const dgram = require('node:dgram');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { loadConfig, discoveryPortSetting } = require('../src/config');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fume-disc-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function bindUdp(port = 0, address = '127.0.0.1') {
    const s = dgram.createSocket('udp4');
    return new Promise((resolve, reject) => {
        s.once('error', (e) => { s.close(); reject(e); });
        s.bind(port, address, () => resolve(s));
    });
}
const closeUdp = (s) => new Promise((r) => s.close(r));

async function freeUdpPort() {
    const s = await bindUdp(0, '0.0.0.0');
    const { port } = s.address();
    await closeUdp(s);
    return port;
}

// Sends each datagram from one socket and returns the parsed replies received within waitMs
// (returns as soon as `want` replies arrived).
async function exchange(port, datagrams, { waitMs = 2000, want = 1 } = {}) {
    const s = await bindUdp();
    const replies = [];
    let done;
    const enough = new Promise((r) => { done = r; });
    s.on('message', (m) => { replies.push(JSON.parse(m.toString('utf8'))); if (replies.length >= want) done(); });
    for (const d of datagrams) s.send(Buffer.from(d), port, '127.0.0.1');
    await Promise.race([enough, sleep(waitMs)]);
    await closeUdp(s);
    return replies;
}

const PROBE = JSON.stringify({ type: 'fume_probe', v: 1 });

async function withApp(opts, config, fn) {
    const dataDir = tmp();
    if (config) fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(config));
    const srv = await createApp({ dataDir, ...opts });
    try { await fn(srv); } finally {
        await srv.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

test('answers a probe with the http port and hostname', async () => {
    const discoveryPort = await freeUdpPort();
    await withApp({ discoveryPort }, null, async (srv) => {
        assert.strictEqual(srv.discoveryPort, discoveryPort);
        const replies = await exchange(discoveryPort, [PROBE]);
        const { server_id } = await (await fetch(`http://127.0.0.1:${srv.port}/api.php?action=ping`)).json();
        assert.match(server_id, /^[0-9a-f]{32}$/);
        assert.deepStrictEqual(replies, [{ type: 'fume_server', v: 1, port: srv.port, name: os.hostname(), server_id }]);
    });
});

test('config server_name is used in the reply', async () => {
    const discoveryPort = await freeUdpPort();
    await withApp({ discoveryPort }, { server_name: 'LAN Box' }, async () => {
        const [reply] = await exchange(discoveryPort, [PROBE]);
        assert.strictEqual(reply.name, 'LAN Box');
    });
});

test('invalid datagrams get no reply and the server stays up', async () => {
    const discoveryPort = await freeUdpPort();
    await withApp({ discoveryPort }, null, async (srv) => {
        const bad = [
            'not json', '{"type":', '', 'null', '42', '"fume_probe"', '[]',
            JSON.stringify({ type: 'fume_beacon', v: 1 }),
            JSON.stringify({ type: 'fume_server', v: 1, port: 1, name: 'x' }),
            JSON.stringify({ type: 'fume_probe' }),
            JSON.stringify({ type: 'fume_probe', v: 2 }),
            JSON.stringify({ type: 'fume_probe', v: 1, pad: 'a'.repeat(600) }),
        ];
        assert.deepStrictEqual(await exchange(discoveryPort, bad, { waitMs: 400 }), []);
        assert.strictEqual((await exchange(discoveryPort, [PROBE])).length, 1);
        const r = await fetch(`http://127.0.0.1:${srv.port}/api.php?action=ping`);
        assert.strictEqual(r.status, 200);
    });
});

test('one source address gets at most 5 replies per second', async () => {
    const discoveryPort = await freeUdpPort();
    await withApp({ discoveryPort }, null, async () => {
        const burst = await exchange(discoveryPort, Array(20).fill(PROBE), { waitMs: 400, want: 20 });
        assert.strictEqual(burst.length, 5);
        // Another source port is the same source.
        assert.deepStrictEqual(await exchange(discoveryPort, [PROBE], { waitMs: 200 }), []);
        await sleep(900);
        assert.strictEqual((await exchange(discoveryPort, [PROBE])).length, 1);
    });
});

test('no discovery socket when discoveryPort is omitted or 0', async (t) => {
    const spy = t.mock.method(dgram, 'createSocket');
    for (const opts of [{}, { discoveryPort: 0 }]) {
        await withApp(opts, null, async (srv) => assert.strictEqual(srv.discoveryPort, null));
    }
    assert.strictEqual(spy.mock.callCount(), 0);
});

test('close() frees the discovery port', async () => {
    const discoveryPort = await freeUdpPort();
    await withApp({ discoveryPort }, null, async () => {
        await assert.rejects(bindUdp(discoveryPort, '0.0.0.0').then(closeUdp), { code: 'EADDRINUSE' });
    });
    await closeUdp(await bindUdp(discoveryPort, '0.0.0.0'));
});

test('bind failure logs a warning and HTTP keeps running', async (t) => {
    const blocker = await bindUdp(0, '0.0.0.0');
    const warn = t.mock.method(console, 'warn', () => {});
    try {
        await withApp({ discoveryPort: blocker.address().port }, null, async (srv) => {
            assert.strictEqual(srv.discoveryPort, null);
            const r = await fetch(`http://127.0.0.1:${srv.port}/api.php?action=ping`);
            assert.strictEqual(r.status, 200);
        });
        assert.strictEqual(warn.mock.callCount(), 1);
    } finally {
        await closeUdp(blocker);
    }
});

test('config: discovery_port defaults to 47586, invalid values are replaced, 0 is kept', () => {
    const d = tmp();
    const file = path.join(d, 'config.json');
    assert.strictEqual(loadConfig(d).discovery_port, 47586);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).discovery_port, 47586);
    for (const [stored, want] of [[0, 0], [5000, 5000], [70000, 47586], ['5000', 47586], [-1, 47586]]) {
        fs.writeFileSync(file, JSON.stringify({ discovery_port: stored }));
        assert.strictEqual(loadConfig(d).discovery_port, want, `stored ${stored}`);
    }
    fs.rmSync(d, { recursive: true, force: true });
});

test('discoveryPortSetting: env overrides config and nothing is written', () => {
    const d = tmp();
    const file = path.join(d, 'config.json');
    assert.strictEqual(discoveryPortSetting(d, undefined), 47586);
    assert.ok(!fs.existsSync(file), 'must not create config.json (createApp reports the generated admin password)');
    fs.writeFileSync(file, JSON.stringify({ discovery_port: 5000 }));
    assert.strictEqual(discoveryPortSetting(d, undefined), 5000);
    assert.strictEqual(discoveryPortSetting(d, ''), 5000);
    assert.strictEqual(discoveryPortSetting(d, '6000'), 6000);
    assert.strictEqual(discoveryPortSetting(d, '0'), 0);
    assert.strictEqual(discoveryPortSetting(d, 'abc'), 5000);
    assert.strictEqual(discoveryPortSetting(d, '70000'), 5000);
    fs.rmSync(d, { recursive: true, force: true });
});

test('config: server_id is generated once, keeps the other keys and replaces a malformed value', () => {
    const d = tmp();
    const file = path.join(d, 'config.json');
    const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    try {
        fs.writeFileSync(file, JSON.stringify({ adminPass: 'keep-me', custom: { a: 1 } }));
        const { server_id } = loadConfig(d);
        assert.match(server_id, /^[0-9a-f]{32}$/);
        assert.deepStrictEqual([read().server_id, read().adminPass, read().custom], [server_id, undefined, { a: 1 }]);
        assert.strictEqual(loadConfig(d).server_id, server_id);
        for (const bad of ['', 'short', 'Z'.repeat(32), 5, [server_id]]) {
            fs.writeFileSync(file, JSON.stringify({ ...read(), server_id: bad }));
            const next = loadConfig(d).server_id;
            assert.match(next, /^[0-9a-f]{32}$/, JSON.stringify(bad));
            assert.strictEqual(read().server_id, next);
        }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
