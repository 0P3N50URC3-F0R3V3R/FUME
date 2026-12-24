'use strict';
// Who counts as "on the LAN". Everyone else has to sign in.
const net = require('node:net');

const lan = new net.BlockList();
// 25/8 and 26/8 are what Hamachi and Radmin VPN hand out; 100.64/10 is Tailscale.
for (const [address, prefix] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16],
    ['169.254.0.0', 16], ['100.64.0.0', 10], ['25.0.0.0', 8], ['26.0.0.0', 8]]) lan.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]]) lan.addSubnet(address, prefix, 'ipv6');

function isLanAddress(ip) {
    const address = String(ip ?? '').replace(/^::ffff:/, '');
    const family = net.isIP(address);
    // Test hook: lets one loopback address stand in for a stranger. It can only take trust away.
    if (address === process.env.FUME_WAN_ADDRESS) return false;
    return family !== 0 && lan.check(address, `ipv${family}`);
}

// A proxy or tunnel on this machine makes everyone look local, so a forwarded request never does.
const forwarded = (req) => !!(req.headers['x-forwarded-for'] || req.headers.forwarded);

function isTrusted(req, mode) {
    if (mode === 'all') return true;
    return mode === 'lan' && !forwarded(req) && isLanAddress(req.socket.remoteAddress);
}

const peerOf = (req) => (req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');

// A proxy on this machine needs no configuring.
const isProxy = (ip, listed) => {
    const address = String(ip ?? '').replace(/^::ffff:/, '');
    return address === '::1' || (address.startsWith('127.') && address !== process.env.FUME_WAN_ADDRESS) || listed.includes(address);
};

// Who is really calling: behind a proxy, the entry that proxy added. Only for limits and logs, never for trust.
function clientIp(req, listed) {
    const peer = peerOf(req);
    const last = String(req.headers['x-forwarded-for'] ?? '').split(',').pop().trim();
    return net.isIP(last) && isProxy(peer, listed) ? last : peer;
}

module.exports = { isLanAddress, isTrusted, isProxy, clientIp, peerOf };
