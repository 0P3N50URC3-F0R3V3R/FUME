'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Minimal DOM for the admin page scripts: enough to build their views and see where text ends up.
function adminDom() {
  const all = [];
  const walk = (n) => (typeof n === 'string' ? [n] : [n, ...n.children.flatMap(walk)]);
  const byName = (root, sel) => {
    const m = /^\[name="(.+)"\]$/.exec(sel);
    return m ? walk(root).slice(1).find((x) => typeof x !== 'string' && x.name === m[1]) ?? null : null;
  };
  function element(tag) {
    const e = {
      tag, children: [], dataset: {}, style: {}, listeners: {}, value: '', textContent: '', checked: false, files: [], hidden: false, className: '',
      classList: { toggle() {} },
      append(...n) { this.children.push(...n); },
      replaceChildren(...n) { this.children = n; },
      addEventListener(t, fn) { this.listeners[t] = fn; },
      querySelector(sel) { return byName(e, sel) ?? element('input'); },
      focus() {},
      remove() { for (const p of all) p.children = p.children.filter((c) => c !== e); },
    };
    e.elements = { namedItem: (n) => byName(e, `[name="${n}"]`) };
    all.push(e);
    return e;
  }
  const document = { createElement: element };

  // Same shapes as the helpers in admin.js.
  function el(tag, props, ...children) {
    const e = element(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'dataset') Object.assign(e.dataset, v);
      else e[k] = v;
    }
    e.append(...children.filter((c) => c !== null && c !== undefined));
    return e;
  }
  const h = {
    el,
    button: (label, onclick, className = '') => el('button', { type: 'button', className: 'fume-btn ' + className, textContent: label, onclick }),
    card: (title, ...children) => el('div', { className: 'fume-card' }, title ? el('div', { textContent: title }) : null, ...children),
    note: (text) => el('p', { className: 'text-muted-2', textContent: text }),
    field: (label, control, hint) => el('label', null, el('span', { textContent: label }), control, hint ? el('span', { textContent: hint }) : null),
    input: (name, value = '', type = 'text') => el('input', { name, type, value: value ?? '' }),
    area: (name, value, rows) => el('textarea', { name, rows, value: value ?? '' }),
    select(name, options, value, onchange) {
      const s = el('select', { name, onchange }, ...options.map(([v, label]) => el('option', { value: v, textContent: label })));
      s.value = value;
      return s;
    },
  };
  const shown = (root) => walk(root).map((n) => (typeof n === 'string' ? n : `${n.textContent}\n${n.value}`)).join('\n');
  const find = (root, test) => walk(root).filter((n) => typeof n !== 'string' && test(n));
  const buttons = (root, label) => find(root, (n) => n.tag === 'button' && n.textContent === label && !n.hidden);
  return { all, document, element, walk, h, shown, find, buttons };
}

const script = (name) => fs.readFileSync(path.join(__dirname, '..', '..', 'www', 'assets', 'js', name), 'utf8');
const ADMIN_SCRIPTS = ['admin-scan.js', 'admin-art.js', 'admin-ignore.js', 'admin-storage.js', 'admin-wizard.js', 'admin.js'];

// Runs the admin page scripts together, in page order, against the minimal DOM.
function adminScript(responses, fume = {}, localStorage = undefined, { sessionStorage, server = 'http://s', search = '' } = {}) {
  const requests = [];
  const toasts = [];
  const uploadPosts = [];
  const downloads = [];
  const dom = adminDom();
  const { element, walk } = dom;
  const view = Object.assign(element('div'), { dataset: { server } });
  const tabs = ['overview', 'games', 'collections', 'uploads', 'news', 'players', 'chat', 'rules', 'storage'].map((tab) => Object.assign(element('button'), { dataset: { tab } }));
  const pushes = {};
  const sent = [];
  const refuse = new Set();
  const failGet = new Set();
  let writes = 0;
  const context = {
    document: {
      createElement: element,
      getElementById: (id) => (id === 'admin-view' ? view : null),
      querySelectorAll: () => tabs,
      addEventListener(type, fn) { pushes['document:' + type] = fn; },
    },
    window: {
      localStorage,
      sessionStorage,
      fume: { on(type, cb) { pushes[type] = cb; }, send(type) { sent.push(type); return true; }, uploadGame: async () => ({ ok: true }), ...fume },
      fumeToast: (m) => toasts.push(m),
      addEventListener(type, fn) { pushes['window:' + type] = fn; },
    },
    setTimeout: (fn) => setTimeout(fn, 0),
    location: { reload() {}, search },
    confirm: () => true,
    TextEncoder,
    URL: { createObjectURL: (f) => 'blob:' + (f.name ?? f.type), revokeObjectURL() {} },
    FormData: class { append() {} },
    fetch: async (url, init) => {
      if (url === '/api/admin_upload.php') {
        if (init) uploadPosts.push(JSON.parse(init.body));
        return { status: 200, json: async () => ({ success: true, uploads: responses['/api/admin_upload.php'] ?? [] }) };
      }
      if (url.startsWith('/api/admin_download.php')) {
        downloads.push(url);
        return { ok: true, status: 200, blob: async () => ({ size: 1, slice: (a, b, type) => ({ type }) }) };
      }
      if (url === '/api/admin_artwork.php') return { status: 200, json: async () => ({ success: true, ...result.artwork(JSON.parse(init.body)) }) };
      if (url === '/api/admin_image.php') return { status: 200, json: async () => ({ success: true, url: '/img' }) };
      const req = JSON.parse(init.body);
      requests.push(req);
      if (req.method !== 'GET') await result.hold;
      if (req.method === 'GET' && failGet.has(req.path)) return { status: 400, json: async () => ({ success: false, error: 'Refused read' }) };
      if (req.method !== 'GET' && refuse.has(++writes)) return { status: 400, json: async () => ({ success: false, error: 'Refused write ' + writes }) };
      const answer = responses[req.method === 'GET' ? req.path : `${req.method} ${req.path}`];
      // A server from before depot locations, unless the test gives some.
      if (req.path === 'storage' && req.method === 'GET' && !answer) return { status: 404, json: async () => ({}) };
      if (answer?.httpStatus) return { status: answer.httpStatus, json: async () => ({}) };
      // With persist set, a game write changes what the next read says, as on a server.
      const written = req.method !== 'GET' && result.persist && req.method === 'PUT' && responses.depots?.depots.find((d) => req.path === 'depots/' + d.appid);
      if (written) Object.assign(written, req.body);
      return { status: 200, json: async () => ({ success: true, ...(answer ?? {}) }) };
    },
  };
  context.window.document = context.document;
  // The editor needs a real DOM (see scripts/smoke-app.js); here it is a plain field.
  context.window.fumeDescription = {
    editor(h, initial) {
      const node = element('textarea');
      Object.assign(node, { name: 'description', value: initial ?? '' });
      return { node, get value() { return node.value; }, set value(v) { node.value = v; } };
    },
  };
  for (const name of ADMIN_SCRIPTS) vm.runInNewContext(script(name), context);
  const settle = () => new Promise((r) => setTimeout(r, 10));
  const shown = () => dom.shown(view);
  const buttons = (label) => dom.buttons(view, label);
  const find = (test) => dom.find(view, test);
  const open = async (name) => { tabs.find((t) => t.dataset.tab === name).listeners.click(); await settle(); };
  const changes = () => requests.filter((r) => r.method !== 'GET').map((r) => [r.method, r.path, JSON.parse(JSON.stringify(r.body ?? null))]);
  const result = { responses, artwork: () => ({}), refuse, failGet, requests, toasts, uploadPosts, downloads, pushes, sent, all: dom.all, walk, view, shown, buttons, find, open, settle, changes };
  return result;
}

module.exports = { adminDom, adminScript, script };
