'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRouter } = require('./router');
const { registerRoutes } = require('./routes');
const { serveData } = require('./dataroute');
const { NONCE } = require('./nonce');

const ASSETS_DIR = path.join(__dirname, '..', 'www', 'assets');

// No CDN: everything is served from fume://app. http/ws are open because the
// server URL is user-configured and usually a LAN host.
const CSP = [
  "default-src 'self'",
  `script-src 'self' 'nonce-${NONCE}'`,
  "style-src 'self' 'unsafe-inline'",
  'img-src \'self\' data: blob: http: https:',
  "font-src 'self' data:",
  "connect-src 'self' ws: wss: http: https:",
  "media-src 'self' blob: http: https:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ');

const MIME = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
  '.json': 'application/json',
};

function plain(status, text) {
  return new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

function serveAsset(pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname.slice('/assets/'.length));
  } catch {
    return plain(400, 'Bad request');
  }
  if (rel.includes('\0') || rel.includes('\\')) return plain(403, 'Forbidden');
  const full = path.resolve(ASSETS_DIR, rel);
  if (full !== ASSETS_DIR && !full.startsWith(ASSETS_DIR + path.sep)) return plain(403, 'Forbidden');
  let st;
  try {
    st = fs.statSync(full);
  } catch {
    return plain(404, 'Not found');
  }
  if (!st.isFile()) return plain(404, 'Not found');
  const type = MIME[path.extname(full).toLowerCase()] || 'application/octet-stream';
  return new Response(fs.readFileSync(full), { status: 200, headers: { 'Content-Type': type } });
}

function createApp({ db, services = {} }) {
  const router = createRouter({ db, services });
  registerRoutes(router);

  async function fetchHandler(req) {
    const url = new URL(req.url);
    let res;
    let isFile = true;
    if (url.pathname.startsWith('/assets/')) {
      res = serveAsset(url.pathname);
    } else if (url.pathname === '/data_proxy.php') {
      res = serveData(url);
    } else {
      isFile = false;
      res = await router.dispatch(req);
    }
    const headers = new Headers(res.headers);
    headers.set('Content-Security-Policy', CSP);
    if (isFile) headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(res.body, { status: res.status, headers });
  }

  return { router, fetch: fetchHandler };
}

function registerFumeScheme(protocol) {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'fume', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  ]);
}

function registerFumeHandler(protocol, app) {
  protocol.handle('fume', (req) => app.fetch(req));
}

module.exports = { createApp, registerFumeScheme, registerFumeHandler, CSP, ASSETS_DIR };
