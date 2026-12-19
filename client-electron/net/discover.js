'use strict';

const dgram = require('node:dgram');
const net = require('node:net');
const os = require('node:os');

const DISCOVERY_PORT = 47586;
const MAX_REPLY_BYTES = 1024;
const PROBE = Buffer.from(JSON.stringify({ type: 'fume_probe', v: 1 }));

const toInt = (ip) => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
const toIp = (n) => [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join('.');

// 255.255.255.255 only leaves through one interface, so multi-NIC/VPN hosts need these too.
function directedBroadcasts(interfaces = os.networkInterfaces()) {
  const out = new Set();
  for (const a of Object.values(interfaces).flatMap((list) => list || [])) {
    if (a.internal || (a.family !== 'IPv4' && a.family !== 4) || a.netmask === '255.255.255.255') continue;
    out.add(toIp((toInt(a.address) | ~toInt(a.netmask)) >>> 0));
  }
  return [...out];
}

// The url is built from the sender address: the server cannot know which of its addresses we see.
function parseReply(msg, address) {
  if (msg.length > MAX_REPLY_BYTES) return null;
  let p;
  try {
    p = JSON.parse(msg.toString('utf8'));
  } catch {
    return null;
  }
  if (!p || p.type !== 'fume_server' || p.v !== 1) return null;
  if (!Number.isInteger(p.port) || p.port < 1 || p.port > 65535 || typeof p.name !== 'string') return null;
  return { url: `http://${address}:${p.port}`, name: p.name.slice(0, 64) };
}

function discover({ port = DISCOVERY_PORT, timeoutMs = 2000, targets = [] } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    let sock = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { sock?.close(); } catch {}
      resolve([...found.values()]);
    };
    try {
      sock = dgram.createSocket('udp4');
      // Errors must not end the search early; a socket that never bound just times out.
      sock.on('error', () => {});
      sock.on('message', (msg, rinfo) => {
        const server = parseReply(msg, rinfo.address);
        if (server && !found.has(server.url)) found.set(server.url, server);
      });
      sock.bind(0, () => {
        if (done) return;
        try { sock.setBroadcast(true); } catch {}
        const ips = new Set(['255.255.255.255', ...directedBroadcasts(), ...targets.filter((t) => net.isIPv4(t))]);
        for (const ip of ips) {
          try { sock.send(PROBE, port, ip, () => {}); } catch {}
        }
      });
      setTimeout(finish, timeoutMs);
    } catch {
      finish();
    }
  });
}

module.exports = { discover, directedBroadcasts };
