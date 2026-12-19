'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { openDb, settingSet } = require('../core/db');
const { createRemote } = require('../net/remote');
const { fetchAttachment } = require('../core/attachment');
const { fakePush } = require('./helpers/fake-server');

const MB = 1024 * 1024;

async function listen(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    handler(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    hits,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}

// /declared?n= sends Content-Length; /chunked?n= does not.
function bytes(req, res) {
  const u = new URL(req.url, 'http://x');
  const n = Number(u.searchParams.get('n'));
  if (u.pathname === '/declared') res.writeHead(200, { 'Content-Length': n });
  res.on('error', () => {});
  let left = n;
  const pump = () => {
    while (left > 0 && !res.destroyed) {
      const piece = Buffer.alloc(Math.min(left, 64 * 1024));
      left -= piece.length;
      if (!res.write(piece)) return res.once('drain', pump);
    }
    res.end();
  };
  pump();
}

test('getBuffer fetches only the server origin, follows no redirect and enforces the size cap', async () => {
  const other = await listen((req, res) => res.end('secret'));
  const srv = await listen((req, res) => {
    if (req.url.startsWith('/api.php')) return res.end(JSON.stringify({ success: false }));
    if (req.url === '/away') return res.writeHead(302, { Location: other.url + '/internal' }).end();
    return bytes(req, res);
  });
  const db = openDb(':memory:');
  settingSet(db, 'server_url', srv.url);
  class NoWs { on() {} terminate() {} }
  const remote = createRemote({ db, push: fakePush(), WebSocketImpl: NoWs, intervals: { store: 3.6e6, news: 3.6e6 } });
  try {
    assert.equal(await remote.getBuffer(other.url + '/internal'), null);
    assert.equal(await remote.getBuffer(srv.url.replace('127.0.0.1', 'localhost') + '/declared?n=4'), null);
    assert.equal(await remote.getBuffer(srv.url + '/away'), null);
    assert.deepEqual(other.hits, []);
    for (const kind of ['declared', 'chunked']) {
      assert.equal((await remote.getBuffer(`${srv.url}/${kind}?n=${20 * MB}`)).length, 20 * MB, kind);
      assert.equal(await remote.getBuffer(`${srv.url}/${kind}?n=${20 * MB + 1}`), null, kind);
      assert.equal(await remote.getBuffer(`${srv.url}/${kind}?n=101`, { maxBytes: 100 }), null, kind);
    }
    // Save As allows larger files.
    assert.equal((await fetchAttachment({ url: `${srv.url}/chunked?n=${50 * MB}`, remote })).length, 50 * MB);
    await assert.rejects(fetchAttachment({ url: `${srv.url}/chunked?n=${60 * MB + 1}`, remote }), /download failed/);
  } finally {
    remote.stop();
    await srv.close();
    await other.close();
  }
});
