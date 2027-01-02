'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { mk } = require('./helpers/harness');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'notifications.js'), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));

test('api chat_unread counts received messages and POST marks them read', async () => {
  const { db, call } = mk();
  db.exec('DELETE FROM chat_messages');
  const ins = db.prepare('INSERT INTO chat_messages (message, is_read, is_outgoing) VALUES (?,?,?)');
  ins.run('a', 0, 0);
  ins.run('b', 0, 0);
  ins.run('mine', 0, 1);
  ins.run('seen', 1, 0);
  const get = async (method) => (await (await call(method, '/api/chat_unread.php')).json()).unread;
  assert.equal(await get('GET'), 2);
  assert.equal(await get('GET'), 2);
  assert.equal(await get('POST'), 0);
  assert.equal(await get('GET'), 0);
  assert.equal((await mk({ session: false }).call('POST', '/api/chat_unread.php')).status, 401);
});

test('api notif_recent: the last 20, newest first, without marking them read', async () => {
  const { db, call } = mk();
  db.exec('DELETE FROM notifications');
  for (let i = 1; i <= 25; i++) {
    db.prepare("INSERT INTO notifications (type, data_json, timestamp, is_read) VALUES ('game_launched', ?, ?, 0)").run(JSON.stringify({ name: 'G' + i }), i);
  }
  const body = await (await call('GET', '/api/notif_recent.php')).json();
  assert.equal(body.notifications.length, 20);
  assert.deepEqual([body.notifications[0].data.name, body.notifications[19].data.name], ['G25', 'G6']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM notifications WHERE is_read = 0').get().n, 25);
  assert.equal((await mk({ session: false }).call('GET', '/api/notif_recent.php')).status, 401);
});

function topbar({ page = 'library', unread = 3, recent = [] } = {}) {
  const subs = {};
  const element = () => ({
    style: {}, textContent: '', className: '', children: [], listeners: {},
    addEventListener(t, fn) { this.listeners[t] = fn; },
    append(...c) { this.children.push(...c); },
    replaceChildren(...c) { this.children = c; },
  });
  const byId = { 'chat-count': element(), 'notif-count': element(), 'notif-btn': element(), 'notif-panel': element() };
  const state = { unread, posted: [] };
  vm.runInNewContext(SRC, {
    window: { fume: { on: (t, cb) => { subs[t] = cb; } } },
    document: { hidden: false, readyState: 'complete', body: { dataset: { page } }, getElementById: (id) => byId[id], createElement: element, addEventListener() {} },
    fetch: async (url, init) => {
      if (init?.method === 'POST') state.posted.push(url);
      if (url.includes('notif_clear')) recent = [];
      return {
        ok: true,
        json: async () => (url.includes('chat_unread') ? { unread: state.unread } : url.includes('clear') ? { success: true } : { notifications: url.includes('recent') ? recent : [] }),
      };
    },
  });
  return { subs, byId, state };
}

const settle = async () => { for (let i = 0; i < 4; i++) await tick(); };

test('the chat badge shows the unread count and follows incoming messages', async () => {
  const bar = topbar();
  await settle();
  assert.deepEqual([bar.byId['chat-count'].textContent, bar.byId['chat-count'].style.display], ['3', '']);
  bar.state.unread = 4;
  bar.subs.chat({ is_outgoing: 0 });
  await settle();
  assert.equal(bar.byId['chat-count'].textContent, '4');
  const onChat = topbar({ page: 'chat' });
  await settle();
  assert.equal(onChat.byId['chat-count'].style.display, 'none');
});

test('the bell fills its panel with messages and times, as text', async () => {
  const bar = topbar({ recent: [{ id: 2, type: 'message', data: { from: '<b>x</b>', preview: 'yo' }, timestamp: 1790000000 }] });
  bar.byId['notif-btn'].listeners.click();
  await settle();
  const [, item] = bar.byId['notif-panel'].children;
  assert.deepEqual(item.children.map((c) => c.textContent), ['<b>x</b>: yo', new Date(1790000000 * 1000).toLocaleString()]);
  const empty = topbar({ page: 'notifications' });
  await settle();
  assert.equal(empty.byId['notif-panel'].children[0].textContent, 'No notifications yet.');
});

test('Clear all empties the list and the badge without closing the dropdown', async () => {
  const bar = topbar({ recent: [{ id: 2, type: 'game_launched', data: { name: 'G' }, timestamp: 0 }] });
  bar.byId['notif-count'].textContent = '5';
  bar.byId['notif-btn'].listeners.click();
  await settle();
  const [clear] = bar.byId['notif-panel'].children;
  assert.equal(clear.textContent, 'Clear all');
  let stopped = false;
  clear.listeners.click({ stopPropagation: () => { stopped = true; } });
  await settle();
  assert.ok(stopped);
  assert.deepEqual(bar.state.posted, ['/api/notif_clear.php']);
  assert.deepEqual(bar.byId['notif-panel'].children.map((c) => c.textContent), ['No notifications yet.']);
  assert.equal(bar.byId['notif-count'].style.display, 'none');
});

test('layout has the bell panel; the notifications popup is the list; popups load fume-ws.js', async () => {
  const { call } = mk();
  const text = async (q) => (await call('GET', '/?' + q)).text();
  assert.match(await text('page=library'), /id="notif-btn"[^>]*data-bs-toggle="dropdown"[\s\S]*id="notif-panel"/);
  const popup = await text('page=notifications&popup=1');
  assert.ok(popup.includes('id="notif-panel"') && popup.includes('notifications.js') && !popup.includes('library-grid'));
  for (const q of ['page=settings&popup=1', 'page=chat&popup=1']) {
    const page = await text(q);
    assert.ok(page.indexOf('fume-ws.js') > 0 && page.indexOf('fume-ws.js') < page.indexOf('assets/js/app.js'), q);
  }
});
