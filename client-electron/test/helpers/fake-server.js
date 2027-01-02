'use strict';

const http = require('node:http');
const { WebSocketServer } = require('ws');

// Minimal stand-in for server-node: /api.php?action=depot_list|news|ping, /api/attachment,
// /api/chat_message, /slow (never answers) and /ws pushes.
async function startFakeServer({ port = 0, games = [{ id: 1, name: 'G1' }], news = [{ id: 1, title: 'N1' }], serverId } = {}) {
  const st = {
    serverId,
    wsEnabled: true,
    depotDelay: 0,
    games,
    unavailable: undefined, // as from an old server
    news,
    hits: [],
    uploads: [],
    posts: [],
    wsConnections: 0,
    wsAuth: [],
    clients: new Set(),
    sockets: new Set(),
  };
  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    st.hits.push(u.pathname + u.search);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const json = (o, code = 200) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(o));
      };
      if (u.pathname === '/slow') return;
      // With st.token set, only that sign-in gets past the ping.
      const refused = () => st.token && req.headers.authorization !== `Bearer ${st.token}`;
      if (u.searchParams.get('action') !== 'ping' && refused()) return json({ success: false, error: 'Sign in required' }, 401);
      if (u.pathname === '/api.php') {
        const a = u.searchParams.get('action');
        if (a === 'depot_list') {
          if (st.depotDelay) await new Promise((r) => setTimeout(r, st.depotDelay));
          return json({ success: true, games: st.games, unavailable: st.unavailable });
        }
        if (a === 'news') return json({ success: true, news: st.news });
        if (a === 'ping') return json({ success: true, version: '2.2.0', ...(st.serverId ? { server_id: st.serverId } : {}), ...(st.signIn ? { sign_in: true } : {}) });
        if (a === 'bad') return json({ error: 'nope' }, 500);
        if (a === 'html') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          return res.end('<html>');
        }
      }
      if (u.pathname === '/api/attachment') {
        const fd = await new Response(body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
        const file = fd.get('file');
        st.uploads.push({
          fields: Object.fromEntries([...fd.entries()].filter(([k]) => k !== 'file')),
          name: file.name,
          type: file.type,
          data: Buffer.from(await file.arrayBuffer()),
          ctype: req.headers['content-type'],
        });
        return json({ success: true, url: '/uploads/x.bin' });
      }
      if (u.pathname === '/api/chat_message') {
        st.posts.push({ body: JSON.parse(body.toString()), ctype: req.headers['content-type'] });
        return json({ success: true });
      }
      if (u.pathname === '/img.bin') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(Buffer.from([1, 2, 3, 250]));
      }
      res.writeHead(404);
      res.end();
    });
  });
  server.on('connection', (s) => {
    st.sockets.add(s);
    s.on('close', () => st.sockets.delete(s));
  });
  server.on('upgrade', (req, socket, head) => {
    if (!st.wsEnabled || !req.url.startsWith('/ws')) return socket.destroy();
    if (st.token && req.headers.authorization !== `Bearer ${st.token}`) return socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
    wss.handleUpgrade(req, socket, head, (ws) => {
      st.wsConnections++;
      st.wsAuth.push(req.headers.authorization || '');
      st.clients.add(ws);
      ws.on('close', () => st.clients.delete(ws));
      ws.send(JSON.stringify({ type: 'store', data: st.games, unavailable: st.unavailable }));
      ws.send(JSON.stringify({ type: 'news', data: st.news }));
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  st.port = server.address().port;
  st.url = `http://127.0.0.1:${st.port}`;
  st.send = (type, data, extra) => {
    for (const c of st.clients) c.send(JSON.stringify({ type, data, ...extra }));
  };
  st.dropWs = () => {
    for (const c of st.clients) c.terminate();
  };
  st.close = () =>
    new Promise((r) => {
      for (const c of st.clients) c.terminate();
      for (const s of st.sockets) s.destroy();
      server.close(() => r());
    });
  return st;
}

const fakePush = () => {
  const events = [];
  return { events, emit: (type, data) => events.push({ type, data }) };
};

async function waitFor(cond, ms = 3000, step = 10) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return !!(await cond());
}

module.exports = { startFakeServer, fakePush, waitFor };
