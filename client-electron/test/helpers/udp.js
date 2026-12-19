'use strict';

const dgram = require('node:dgram');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.once('error', reject);
    s.bind(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// Plain socket on an ephemeral port that collects received datagrams.
function collector() {
  const s = dgram.createSocket('udp4');
  const got = [];
  s.on('message', (msg, rinfo) => got.push({ msg, rinfo }));
  return new Promise((resolve) => {
    s.bind(0, '127.0.0.1', () =>
      resolve({ socket: s, got, port: s.address().port, close: () => new Promise((r) => s.close(r)) })
    );
  });
}

function sendTo(buf, port, ip = '127.0.0.1') {
  const s = dgram.createSocket('udp4');
  return new Promise((resolve, reject) =>
    s.send(buf, port, ip, (e) => {
      s.close();
      e ? reject(e) : resolve();
    })
  );
}

async function waitFor(fn, ms = 3000, step = 25) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, step));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { freePort, collector, sendTo, waitFor, sleep };
