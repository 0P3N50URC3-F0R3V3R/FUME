'use strict';

// The console's network diagnostics: ICMP echoes to a LAN player or an address, and what this client can see.
const net = require('node:net');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { phpString, phpTrim, logError } = require('../core/functions');
const { NOT_AUTH, err, remoteGet } = require('./_util');
const { discover } = require('../net/discover');

const SENT = 4;

// No reply makes ping exit with an error; its output is still the answer.
function runPing(ip, exec = execFile) {
  return new Promise((resolve, reject) => {
    exec('ping', ['-n', String(SENT), '-w', '1000', ip], { windowsHide: true }, (error, stdout) => {
      if (error && typeof error.code !== 'number') reject(error);
      else resolve(String(stdout));
    });
  });
}

// Only reply lines carry TTL=, in every language of Windows.
const replyTimes = (output) => output.split('\n').map((line) => /[=<](\d+)\D+TTL=/i.exec(line)).filter(Boolean).map((m) => Number(m[1]));

function addressOf(db, target) {
  if (net.isIPv4(target)) return target;
  const row = db.prepare('SELECT ip_address AS ip FROM lan_players WHERE persona_name = ? OR username = ? ORDER BY last_seen DESC').get(target, target);
  return row && net.isIPv4(row.ip) ? row.ip : null;
}

async function ping(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const ip = addressOf(ctx.db, phpTrim(phpString(ctx.body.target)));
  if (!ip) return err(400, 'Unknown target');
  try {
    const times = replyTimes(await (ctx.services?.ping ?? runPing)(ip));
    const n = times.length;
    return {
      json: {
        success: true, ip, sent: SENT, received: n,
        min: n ? Math.min(...times) : null, avg: n ? Math.round(times.reduce((a, b) => a + b, 0) / n) : null, max: n ? Math.max(...times) : null,
      },
    };
  } catch (e) {
    logError('api/ping: ' + e.message);
    return err(500, e.message);
  }
}

async function netdiag(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const url = ctx.services?.remote?.url() ?? '';
  const t0 = Date.now();
  const online = url !== '' && (await remoteGet(ctx, '/api.php?action=ping', 3)) !== null;
  const latency = Date.now() - t0;
  const targets = [...new Set(String(ctx.user.vpn_ips || '').split(/[\s,;]+/).filter((ip) => net.isIPv4(ip)))];
  const addresses = Object.values(os.networkInterfaces()).flat().filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address);
  const players = ctx.db.prepare('SELECT COUNT(*) AS n FROM lan_players WHERE last_seen >= ?').get(Math.floor(Date.now() / 1000) - 30).n;
  return { json: { success: true, addresses, server: { url, online, latency_ms: latency }, discovered: await (ctx.services?.discover ?? discover)({ targets }), players } };
}

function register(router) {
  router.add('POST', '/api/ping.php', ping);
  router.add('GET', '/api/netdiag.php', netdiag);
}

module.exports = { register, runPing };
