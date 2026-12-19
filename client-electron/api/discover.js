'use strict';

const net = require('node:net');
const { NOT_AUTH } = require('./_util');
const { discover } = require('../net/discover');

async function discoverServers(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const targets = [...new Set(String(ctx.user.vpn_ips || '').split(/[\s,;]+/).filter((ip) => net.isIPv4(ip)))];
  const find = (ctx.services && ctx.services.discover) || discover;
  return { json: { success: true, servers: await find({ targets }) } };
}

function register(router) {
  router.add('GET', '/api/discover.php', discoverServers);
}

module.exports = { register };
