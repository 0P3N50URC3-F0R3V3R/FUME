'use strict';

const http = require('node:http');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const REPO = '0P3N50URC3-F0R3V3R/FUME';

// A zip of stored entries. Names are written as given, so a test can build a hostile archive.
function makeZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content);
    const nameBytes = Buffer.from(name);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x21, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    parts.push(local, nameBytes, data);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// A local stand-in for the GitHub releases API and the asset downloads.
// add({ tag, products: { 'server-node': { 'server.js': '...' } }, prerelease, draft, sums: 'none'|'bad'|'wrong'|'ok' })
async function fakeGithub() {
  const releases = [];
  const files = new Map();
  const hits = [];
  const fake = { releases, hits, listStatus: 200, listBody: null };

  const server = http.createServer((req, res) => {
    hits.push({ url: req.url, headers: req.headers });
    if (req.url.startsWith(`/repos/${REPO}/releases`)) {
      res.writeHead(fake.listStatus, { 'Content-Type': 'application/json' });
      return res.end(fake.listBody ?? JSON.stringify(releases));
    }
    const file = files.get(req.url);
    if (!file) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Length': file.length });
    res.end(file);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fake.url = `http://127.0.0.1:${server.address().port}`;
  fake.api = fake.url;
  fake.close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });

  fake.add = ({ tag, products = {}, prerelease = false, draft = false, sums = 'ok', body = `notes of ${tag}`, zips = {} }) => {
    const version = tag.replace(/^v/, '');
    const assets = [];
    const lines = [];
    const asset = (name, data) => {
      const url = `/dl/${tag}/${name}`;
      files.set(url, data);
      assets.push({ name, size: data.length, browser_download_url: fake.url + url });
    };
    for (const [product, content] of Object.entries(products)) {
      const name = `fume-${product}-${version}.zip`;
      const zip = zips[product] ?? makeZip(content);
      asset(name, zip);
      if (sums === 'ok') lines.push(`${sha256(zip)}  ${name}`);
      if (sums === 'wrong') lines.push(`${'0'.repeat(64)}  ${name}`);
      if (sums === 'bad') lines.push(`${sha256(zip).slice(2)}  ${name}`);
    }
    if (sums !== 'none') asset('SHA256SUMS.txt', Buffer.from(lines.join('\n') + '\n'));
    releases.push({ tag_name: tag, draft, prerelease, body, assets });
    return releases[releases.length - 1];
  };
  return fake;
}

module.exports = { fakeGithub, makeZip, sha256 };
