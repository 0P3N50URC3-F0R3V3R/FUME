'use strict';
const dgram = require('dgram');
const { createRateLimiter } = require('./ratelimit');
const { isLanAddress } = require('./netguard');
const log = require('./log');

const MAX_PROBE_BYTES = 512;

function isProbe(msg) {
    if (msg.length > MAX_PROBE_BYTES) return false;
    try {
        const p = JSON.parse(msg.toString('utf8'));
        return !!p && p.type === 'fume_probe' && p.v === 1;
    } catch {
        return false;
    }
}

// Resolves { port, close() }, or null when the port cannot be bound (the HTTP server runs without discovery).
function startDiscovery({ port, httpPort, name, serverId }) {
    const sock = dgram.createSocket('udp4');
    const reply = Buffer.from(JSON.stringify(
        { type: 'fume_server', v: 1, port: httpPort, name: name.slice(0, 64), server_id: serverId }));
    const warn = (e) => log.warn(`LAN discovery (UDP ${port}): ${e.message}`);

    // Source addresses can be spoofed: this caps what can be reflected at any one of them.
    const replies = createRateLimiter({ max: 5, windowMs: 1000 });

    sock.on('message', (msg, rinfo) => {
        if (!isLanAddress(rinfo.address) || !isProbe(msg) || replies.take(rinfo.address)) return;
        // send() throws synchronously for a spoofed source port of 0
        try { sock.send(reply, rinfo.port, rinfo.address, () => {}); } catch (e) { warn(e); }
    });

    return new Promise((resolve) => {
        const failed = (e) => { warn(e); sock.close(); resolve(null); };
        sock.once('error', failed);
        sock.bind(port, '0.0.0.0', () => {
            sock.off('error', failed);
            sock.on('error', warn);
            resolve({ port, close: () => new Promise((r) => sock.close(r)) });
        });
    });
}

module.exports = { startDiscovery };
