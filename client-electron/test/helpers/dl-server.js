'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { CHUNK_SIZE, packChunk } = require('../../game/chunks');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// Publishes depot.tree ({ path: Buffer|string }) and depot.dirs as a chunked build. Like the real server, only
// the chunks of the current build are kept.
async function publish(d) {
  const store = new Map();
  const files = [];
  for (const rel of Object.keys(d.tree).sort()) {
    const buf = Buffer.from(d.tree[rel]);
    const chunks = [];
    for (let at = 0; at < buf.length; at += CHUNK_SIZE) {
      const packed = await packChunk(buf.subarray(at, at + CHUNK_SIZE));
      store.set(packed.hash, packed);
      chunks.push([packed.hash, packed.data.length, packed.zstd]);
    }
    files.push({ path: rel, size: buf.length, chunks });
  }
  d.list = { v: 1, chunk_size: CHUNK_SIZE, dirs: d.dirs || [], files };
  d.listBytes = d.rawList || Buffer.from(JSON.stringify(d.list));
  d.build = sha256(d.listBytes);
  d.store = store;
  d.stored = files.reduce((sum, f) => sum + f.chunks.reduce((s, c) => s + c[1], 0), 0);
}

// Fake FUME server for downloader tests: manifest + Range/ETag-capable download endpoint.
// depots[appid] = { name, version, file:Buffer, manifest?:{overrides}, dropAfter?:n (once, then connection is destroyed),
//   ignoreRange?:bool (always 200 full body), gate?:Promise (body stalls after the first chunk until it resolves),
//   dropPlan?:[n,...] (per-request drop offsets), refuse?:n (destroy the next n download requests; Infinity ok),
//   refuseAfterDrop?:n (sets refuse after a drop), badFirst?:bool (first full response is corrupted), chunk?:n }
// A depot with `tree` is a chunked build instead (see publish): rawList?:Buffer (served as the list),
//   corrupt?:n (the next n chunks are served damaged), onChunk?:async (hash) => {} (runs before a chunk is served),
//   stallBody?:n (the next n chunks send half their body, then nothing).
async function startDlServer(depots) {
  const st = { depots, requests: [], active: 0, maxActive: 0, sockets: new Set(), manifestHits: 0, downloadHits: 0 };
  for (const d of Object.values(depots)) if (d.tree) await publish(d);
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const rec = { path: u.pathname + u.search, range: req.headers.range, action: u.searchParams.get('action') };
    st.requests.push(rec);
    const appid = u.searchParams.get('appid');
    const d = depots[appid];
    const json = (o, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (u.pathname !== '/api.php') {
      res.writeHead(404);
      return res.end();
    }
    if (st.signIn) return json({ success: false, error: 'Sign in required' }, 401);
    // { message?, unavailable?, only?: [actions] }: what those actions answer while it is set; no message = a bare 503.
    if (st.maintenance && (st.maintenance.only || ['manifest', 'filelist', 'chunk', 'download']).includes(rec.action)) {
      const { message, unavailable } = st.maintenance;
      if (unavailable) return json({ success: false, unavailable: true, error: 'Game storage is unavailable' }, 503);
      return json(message ? { success: false, maintenance: true, error: message } : { success: false }, 503);
    }
    if (rec.action === 'depot_list') return json({ success: true, games: Object.entries(depots).map(([id, x]) => ({ appid: id, name: x.name })) });
    if (rec.action === 'manifest') {
      st.manifestHits++;
      if (!d) return json({ success: false, error: 'Not found' }, 404);
      return json({
        success: true,
        appid,
        name: d.name,
        version: d.version || '1.0',
        size: d.tree ? d.stored : d.file.length,
        sha256: d.tree ? null : sha256(d.file),
        build: d.tree ? d.build : null,
        install_size: d.tree ? d.list.files.reduce((sum, f) => sum + f.size, 0) : 0,
        launch_commands: [],
        install_steps: [],
        save_paths: [],
        images: {},
        ...(d.manifest || {}),
      });
    }
    if (d && d.tree && (rec.action === 'filelist' || rec.action === 'chunk')) {
      const hash = u.searchParams.get('hash');
      if (d.onChunk && rec.action === 'chunk') await d.onChunk(hash);
      const found = rec.action === 'filelist' ? d.listBytes : d.store.get(hash)?.data;
      if (!found) return json({ success: false, error: 'Not found' }, 404);
      let body = found;
      if (rec.action === 'chunk' && d.corrupt > 0) {
        d.corrupt--;
        body = Buffer.from(found);
        body[body.length >> 1] ^= 0xff;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length });
      if (rec.action === 'chunk' && d.stallBody > 0) {
        d.stallBody--;
        return res.write(body.subarray(0, body.length >> 1));
      }
      return res.end(body);
    }
    if (rec.action !== 'download' || !d) {
      res.writeHead(404);
      return res.end();
    }
    st.downloadHits++;
    if (d.refuse > 0) {
      d.refuse--;
      return req.socket.destroy();
    }
    let body = d.file;
    if (d.badFirst && !d.badServed) {
      d.badServed = true;
      body = Buffer.from(d.file);
      body[0] ^= 0xff;
    }
    const total = body.length;
    let start = 0;
    let status = 200;
    const headers = { ETag: `"${sha256(d.file)}"`, 'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream' };
    const m = !d.ignoreRange && /^bytes=(\d+)-$/.exec(req.headers.range || '');
    if (m) {
      start = Number(m[1]);
      if (start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${total - 1}/${total}`;
    }
    headers['Content-Length'] = total - start;
    res.writeHead(status, headers);
    st.active++;
    st.maxActive = Math.max(st.maxActive, st.active);
    let closed = false;
    res.on('close', () => {
      closed = true;
      st.active--;
    });
    const fromPlan = d.dropPlan && d.dropPlan.length > 0;
    const dropAt = fromPlan ? d.dropPlan.shift() : d.dropAfter;
    const step = d.chunk || 16 * 1024;
    let sent = 0;
    for (let pos = start; pos < total && !closed; pos += step) {
      const piece = body.subarray(pos, Math.min(total, pos + step));
      if (dropAt != null && sent + piece.length >= dropAt) {
        const rest = dropAt - sent;
        if (!fromPlan && !d.dropAlways) d.dropAfter = null;
        if (d.refuseAfterDrop) d.refuse = d.refuseAfterDrop;
        res.write(piece.subarray(0, rest));
        await new Promise((r) => setTimeout(r, 30));
        return req.socket.destroy();
      }
      if (!res.write(piece)) await new Promise((r) => res.once('drain', r));
      sent += piece.length;
      if (d.gate && sent >= step) await Promise.race([d.gate, new Promise((r) => res.once('close', r))]);
      else if (d.slow) await new Promise((r) => setTimeout(r, d.slow));
    }
    if (!closed) res.end();
  });
  server.on('connection', (s) => {
    st.sockets.add(s);
    s.on('close', () => st.sockets.delete(s));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  st.url = `http://127.0.0.1:${server.address().port}`;
  st.downloads = () => st.requests.filter((r) => r.action === 'download');
  st.chunks = () => st.requests.filter((r) => r.action === 'chunk').map((r) => new URL(r.path, 'http://x').searchParams.get('hash'));
  st.lists = () => st.requests.filter((r) => r.action === 'filelist').length;
  st.publish = (appid) => publish(depots[appid]);
  st.close = () =>
    new Promise((r) => {
      for (const s of st.sockets) s.destroy();
      server.close(() => r());
    });
  return st;
}

module.exports = { startDlServer, sha256, publish };
