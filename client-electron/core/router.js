'use strict';

const { currentUser } = require('./auth');
const { parseBody, logError } = require('./functions');
const { readOnly, SOCIAL_APIS } = require('./readonly');

function compile(pattern) {
  const names = [];
  const src = pattern
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':')) {
        names.push(seg.slice(1));
        return '([^/]+)';
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { re: new RegExp('^' + src + '/?$'), names };
}

function toResponse(result, reqUrl) {
  const r = result || {};
  const headers = new Headers({ 'Cache-Control': 'no-store', ...(r.headers || {}) });
  const status = r.status || 200;
  if (headers.has('Location')) headers.set('Location', new URL(headers.get('Location'), reqUrl).href);

  let body = null;
  if (r.json !== undefined) {
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json; charset=utf-8');
    body = JSON.stringify(r.json);
  } else if (r.html !== undefined) {
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'text/html; charset=utf-8');
    body = String(r.html);
  } else if (r.body !== undefined) {
    body = r.body;
  }
  if ([101, 204, 205, 304].includes(status)) body = null;
  return new Response(body, { status, headers });
}

function jsonError(status, error) {
  return toResponse({ status, json: { success: false, error } }, 'fume://app/');
}

function createRouter({ db = null, services = {} } = {}) {
  const routes = [];

  function add(method, pattern, handler) {
    const methods = (Array.isArray(method) ? method : [method]).map((m) => m.toUpperCase());
    routes.push({ methods, handler, ...compile(pattern) });
  }

  async function dispatch(req) {
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    let route = null;
    let params = {};
    for (const r of routes) {
      if (!r.methods.includes(method) && !r.methods.includes('*')) continue;
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      route = r;
      params = Object.fromEntries(r.names.map((n, i) => [n, decodeURIComponent(m[i + 1])]));
      break;
    }

    if (!route) {
      const wantsHtml = (req.headers.get('accept') || '').includes('text/html') && !url.pathname.startsWith('/api/');
      if (wantsHtml) {
        return toResponse({ status: 404, html: '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>FUME - Not found</title></head><body><h1>404</h1><p>Not found</p></body></html>' }, req.url);
      }
      return jsonError(404, 'Not found');
    }

    if (db && SOCIAL_APIS.has(url.pathname) && readOnly(db)) return jsonError(403, 'Not available in read-only mode');

    try {
      const { fields: body, files } = method === 'GET' || method === 'HEAD' ? { fields: {}, files: {} } : await parseBody(req);
      const ctx = {
        req,
        url,
        query: Object.fromEntries(url.searchParams),
        params,
        body,
        files,
        db,
        user: db ? currentUser(db) : undefined,
        services,
      };
      return toResponse(await route.handler(ctx), req.url);
    } catch (e) {
      logError(`${method} ${url.pathname}: ${e && e.stack ? e.stack : e}`);
      return jsonError(500, 'Internal error');
    }
  }

  return { add, dispatch };
}

module.exports = { createRouter, toResponse };
