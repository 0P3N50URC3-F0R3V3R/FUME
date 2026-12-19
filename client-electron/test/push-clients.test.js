'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const JS = path.join(ROOT, 'www', 'assets', 'js');
const read = (f) => fs.readFileSync(path.join(JS, f), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));

for (const f of fs.readdirSync(JS)) {
  test(`${f}: parses; no loopback server, WebSocket or EventSource`, () => {
    const src = read(f);
    new vm.Script(src, { filename: f });
    assert.doesNotMatch(src, /127\.0\.0\.1|localhost|new WebSocket|EventSource/);
  });
}

test('no CDN or legacy loopback port in any shipped client source', () => {
  const bad = /127\.0\.0\.1:5432|jsdelivr|unpkg\.com|cdnjs|fonts\.googleapis/;
  const files = ['main.js', 'preload.js'];
  for (const dir of ['api', 'core', 'game', 'net', 'pages', 'www/assets/js', 'www/assets/css']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) if (f.isFile()) files.push(`${dir}/${f.name}`);
  }
  for (const f of files) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), 'utf8'), bad, f);
});

test('chat.js subscribes only to window.fume and loads history without a poll timer', () => {
  const src = read('chat.js');
  assert.match(src, /window\.fume\.on\('chat'/);
  assert.match(src, /api\/chat_stream\.php/);
  assert.doesNotMatch(src, /fumeWS|setInterval/);
});

test('push event names used by chat.js and notifications.js are ones the handlers emit', () => {
  const used = [...(read('chat.js') + read('notifications.js')).matchAll(/window\.fume\.on\('([a-z_]+)'/g)].map((m) => m[1]);
  const emitters = ['chat', 'chat_delete', 'chat_read', 'notification', 'gbe_peer_update', 'gbe_invite', 'running_game'];
  for (const t of used) assert.ok(emitters.includes(t), t);
});

test('fume-ws.js relays bridge pushes and sends through window.fume', () => {
  const subs = {};
  const sent = [];
  const dot = {};
  const label = {};
  const window = {
    fume: { on: (t, cb) => { subs[t] = cb; }, send: (t, p) => { sent.push([t, p]); return true; } },
  };
  const document = { getElementById: (id) => (id === 'server-dot' ? dot : id === 'server-label' ? label : null) };
  new Function('window', 'document', 'Image', read('fume-ws.js'))(window, document, class {});
  subs.status({ online: true });
  assert.equal(label.textContent, 'online');
  subs.remote_url('http://srv:1');
  const got = [];
  window.fumeWS.on('store_updated', (d) => got.push(d));
  subs.store([{ cover_url: '/c.png', screenshot5_url: '/s.png' }]);
  assert.deepEqual(got, [[{ cover_url: 'http://srv:1/c.png', screenshot5_url: 'http://srv:1/s.png' }]]);
  window.fumeNotifyServerUrlChanged('http://x');
  window.fumeNotifyOverlayHotkeyChanged('F8');
  window.fumeWS.send({ type: 'window_minimize' });
  assert.deepEqual(sent, [
    ['set_server_url', { url: 'http://x' }],
    ['set_overlay_hotkey', { hotkey: 'F8' }],
    ['window_minimize', {}],
  ]);
});

// notifications.js: the tray flashes while rows are unread, so a visible page must mark them read and
// a hidden one must leave them for later.
function notifPage() {
  const toasts = [];
  const unread = [];
  const events = {};
  let push;
  let drains = 0;
  const window = {
    fumeToast: (m) => toasts.push(m),
    fume: { on: (t, cb) => { if (t === 'notification') push = cb; } },
    addEventListener() {},
  };
  const document = {
    hidden: false,
    hasFocus: () => true,
    readyState: 'complete',
    getElementById: () => null,
    addEventListener: (n, fn) => { events[n] = fn; },
  };
  const fetch = async () => {
    drains++;
    const notifications = unread.splice(0);
    return { ok: true, json: async () => ({ notifications }) };
  };
  new Function('window', 'document', 'fetch', read('notifications.js'))(window, document, fetch);
  const arrive = (id, name) => {
    const n = { id, type: 'game_launched', data: { name } };
    unread.push(n);
    push(n);
  };
  return { toasts, unread, arrive, document, visibility: () => events.visibilitychange(), drains: () => drains };
}

test('notifications.js: a live push is toasted once and marked read; no poll timer', async () => {
  const p = notifPage();
  await tick();
  p.arrive(1, 'A');
  await tick();
  await tick();
  assert.deepEqual(p.toasts, ['Launched A']);
  assert.equal(p.unread.length, 0);
  assert.equal(p.drains(), 2);
  assert.doesNotMatch(read('notifications.js'), /setInterval/);
});

test('notifications.js: while hidden rows stay unread, then are toasted once on return', async () => {
  const p = notifPage();
  await tick();
  p.document.hidden = true;
  p.visibility();
  p.arrive(2, 'B');
  await tick();
  assert.deepEqual(p.toasts, []);
  assert.equal(p.unread.length, 1);
  p.document.hidden = false;
  p.visibility();
  await tick();
  await tick();
  assert.deepEqual(p.toasts, ['Launched B']);
  assert.equal(p.unread.length, 0);
});

test('chat.js: a GBE peer update labels a plain LAN contact with the game', () => {
  const subs = {};
  const meta = { textContent: 'on LAN' };
  const contact = { dataset: {}, getAttribute: () => '5', querySelector: () => meta, addEventListener() {} };
  const window = { fume: { on: (t, cb) => { subs[t] = cb; } }, addEventListener() {} };
  const document = {
    hasFocus: () => true,
    querySelectorAll: () => [contact],
    querySelector: () => null,
    getElementById: () => null,
    addEventListener() {},
    body: { getAttribute: () => 'me' },
  };
  new Function('window', 'document', read('chat.js'))(window, document);
  subs.gbe_peer_update({ steam_id: '5', appid: 440 });
  assert.equal(contact.dataset.appid, 440);
  assert.match(meta.textContent, /App 440/);
});

test('chat.js: Save As passes any attachment name through untouched, without inline handlers', () => {
  const subs = {};
  const sent = [];
  let select;
  const contact = {
    classList: { add() {}, remove() {} },
    getAttribute: (n) => (n === 'data-sid' ? '' : 'All'),
    addEventListener: (_n, fn) => { select = fn; },
    dataset: {},
  };
  const rows = [];
  const messagesEl = { innerHTML: '', children: rows, appendChild: (el) => rows.push(el) };
  const createElement = () => {
    const el = { dataset: {}, innerHTML: '', button: null };
    el.querySelector = (sel) => {
      if (sel !== '.fume-dl-btn' || !el.innerHTML.includes('fume-dl-btn')) return null;
      el.button ||= { dataset: {}, listeners: {}, addEventListener(n, fn) { this.listeners[n] = fn; } };
      return el.button;
    };
    return el;
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
  const window = {
    fume: { on: (t, cb) => { subs[t] = cb; }, send: (t, p) => sent.push([t, p]) },
    fumeEscape: esc,
    addEventListener() {},
  };
  const document = {
    hasFocus: () => true,
    querySelectorAll: () => [contact],
    querySelector: () => null,
    getElementById: (id) => (id === 'chat-messages' ? messagesEl : null),
    addEventListener() {},
    createElement,
    body: { getAttribute: () => 'me' },
  };
  new Function('window', 'document', 'fetch', read('chat.js'))(window, document, async () => ({ ok: false }));
  select();
  const names = ["Peter's.png", 'a\\"); alert(1);//.zip', '<img src=x onerror=1>.mp4'];
  const types = ['image/png', 'application/zip', 'video/mp4'];
  names.forEach((name, i) => subs.chat({ id: i + 1, from_steam_id: 'x', to_steam_id: '', attachment_type: types[i], attachment_name: name, message: name }));
  assert.equal(rows.length, 3);
  rows.forEach((row, i) => {
    assert.doesNotMatch(row.innerHTML, /onclick|<img src=x/);
    row.button.listeners.click();
    assert.deepEqual(sent.at(-1), ['download_attachment', { url: '/api/chat_attachment.php?id=' + (i + 1), filename: names[i] }]);
  });
});

test('fume-ws.js warms pictures two at a time, leaving connections for the page', () => {
  const subs = {};
  const images = [];
  const window = { fume: { on: (t, cb) => { subs[t] = cb; } }, requestIdleCallback: (fn) => fn() };
  class Image {
    set src(u) { images.push(this); this.url = u; }
  }
  new Function('window', 'document', 'Image', read('fume-ws.js'))(window, {}, Image);
  subs.store(['a', 'b', 'c', 'd', 'e'].map((n) => ({ cover_url: `/${n}.png` })));
  assert.deepEqual(images.map((i) => i.url), ['/a.png', '/b.png']);
  images[0].onload();
  images[1].onerror();
  assert.deepEqual(images.map((i) => i.url), ['/a.png', '/b.png', '/c.png', '/d.png']);
});
