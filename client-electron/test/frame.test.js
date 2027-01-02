'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { mk } = require('./helpers/harness');
const { PAGE_SCRIPTS } = require('../pages/layout');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'app.js'), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 4; i++) await tick(); };
const page = async (call, q) => (await call('GET', '/?' + q)).text();
const tabsOf = (text) => text.match(/<nav class="fume-tabs">[\s\S]*?<\/nav>/)?.[0] ?? '';

test('top tabs lead to the store, library, community and server pages', async () => {
  const tabs = tabsOf(await page(mk().call, 'page=library'));
  for (const slug of ['store', 'library', 'community', 'admin']) assert.ok(tabs.includes(`href="/?page=${slug}"`), slug);
  assert.match(tabs, />Black Market</);
  assert.match(tabs, />Server</);
});

test('the server tab is labelled Admin for an admin account', async () => {
  const { call } = mk({ services: { account: { status: () => ({ role: 'admin' }) } } });
  assert.match(tabsOf(await page(call, 'page=library')), />Admin</);
});

test('one logo menu holds every former menu entry', async () => {
  const text = await page(mk().call, 'page=library');
  assert.equal(text.match(/fume-menu-btn/g).length, 1);
  const menu = text.match(/fume-menu-btn[\s\S]*?<ul class="dropdown-menu[\s\S]*?<\/ul>/)[0];
  for (const p of ['profile', 'settings', 'library', 'store', 'downloads', 'console', 'friends', 'chat', 'community', 'logs', 'logout']) {
    assert.ok(menu.includes(`href="/?page=${p}"`), p);
  }
  for (const id of ['menu-sync-games', 'menu-about', 'fume-exit-btn']) assert.ok(menu.includes(`id="${id}"`), id);
});

test('the frame has each id once and no side navigation', async () => {
  const text = await page(mk().call, 'page=library');
  const ids = 'server-dot server-label notif-btn notif-count notif-panel chat-icon-btn chat-count wc-min wc-max wc-max-icon wc-close toast-container main-content fume-backdrop fume-bottombar bar-downloads friends-toggle friends-count';
  for (const id of ids.split(' ')) assert.equal(text.split(` id="${id}"`).length - 1, 1, id);
  assert.ok(!text.includes('class="fume-sidebar"'));
  assert.ok(!text.includes('class="fume-nav"'));
  assert.match(text, /<a [^>]*href="\/\?page=downloads"[^>]*id="bar-downloads"/);
});

test('a game page keeps the Library tab active', async () => {
  const tabs = tabsOf(await page(mk().call, 'page=game&appid=1001'));
  assert.deepEqual(tabs.match(/<a [^>]*class="active"[^>]*>/g), ['<a href="/?page=library" class="active">']);
});

test('the persona is escaped in the frame', async () => {
  const { db, call } = mk();
  db.prepare('UPDATE users SET persona_name = ? WHERE id = 1').run('<i>x</i>');
  const text = await page(call, 'page=library');
  assert.ok(text.includes('&lt;i&gt;x&lt;/i&gt;'));
  assert.ok(!text.includes('<i>x</i>'));
});

test('each page loads its scripts', async () => {
  const expected = {
    library: ['gamelist.js', 'gamelist-resize.js', 'library.js'],
    store: 'store.js',
    profile: ['description.js', 'profile.js', 'updates.js', 'settings-tabs.js'],
    downloads: 'downloads.js',
    chat: 'chat.js',
    game: ['gamelist.js', 'gamelist-resize.js', 'description.js', 'game.js'],
    admin: ['description.js', 'admin-scan.js', 'admin-art.js', 'admin-ignore.js', 'admin-storage.js', 'admin-wizard.js', 'admin.js'],
    settings: ['description.js', 'profile.js', 'updates.js', 'settings-tabs.js'],
    players: ['description.js', 'players.js'],
  };
  assert.deepEqual(PAGE_SCRIPTS, expected);
  const { call } = mk();
  for (const [slug, scripts] of Object.entries(expected)) {
    const text = await page(call, `page=${slug}&appid=1001`);
    for (const s of [].concat(scripts)) assert.ok(text.includes(`<script src="/assets/js/${s}"></script>`), `${slug}: ${s}`);
  }
});

test('popups have no frame', async () => {
  const text = await page(mk().call, 'page=chat&popup=1');
  for (const s of ['fume-topbar', 'fume-bottombar', 'fume-backdrop', 'fume-main']) assert.ok(!text.includes(s), s);
});

function app({ ids = ['friends-count', 'friends-toggle', 'bar-downloads'], friends = [], downloads = [], uploads = [] } = {}) {
  const element = () => ({
    innerHTML: '', textContent: '', hidden: false, listeners: {}, dataset: {},
    after(node) { byId[node.id] = node; },
    addEventListener(t, fn) { this.listeners[t] = fn; },
    contains(target) { return target === this; },
    querySelectorAll: () => [],
  });
  const byId = Object.fromEntries(ids.map((id) => [id, element()]));
  const listeners = {};
  const fetched = [];
  const intervals = [];
  const opened = [];
  vm.runInNewContext(SRC, {
    URLSearchParams,
    window: { open: (url, name) => opened.push([url, name]) },
    document: {
      readyState: 'complete',
      getElementById: (id) => byId[id] ?? null,
      createElement: () => element(),
      querySelectorAll: () => [],
      addEventListener(t, fn) { listeners[t] = fn; },
    },
    fetch: async (url) => {
      fetched.push(url);
      return { ok: true, json: async () => (url.includes('download_progress') ? { downloads } : url.includes('admin_upload') ? { uploads } : { friends, lan: [] }) };
    },
    setInterval: (fn, ms) => intervals.push([fn.name, ms]),
  });
  return { byId, listeners, fetched, intervals, opened };
}

test('the friends button opens the friends window', () => {
  const { byId, opened } = app();
  byId['friends-toggle'].listeners.click();
  assert.deepEqual(opened, [['/?page=friends&popup=1', '_blank']]);
});

test('a chat link opens a conversation window instead of leaving the page', () => {
  const { listeners, opened } = app();
  let prevented = false;
  const link = { getAttribute: () => '/?page=chat&with=42&name=Pal%20A' };
  listeners.click({ target: { closest: () => link }, preventDefault: () => { prevented = true; } });
  assert.ok(prevented);
  assert.deepEqual(opened, [['/?page=chat&popup=1&with=42&name=Pal%20A', '_blank']]);
});

test('the chat icon opens the friends window', () => {
  const { listeners, opened } = app();
  listeners.click({ target: { closest: (s) => (s.includes('#chat-icon-btn') ? { getAttribute: () => '/?page=chat' } : null) }, preventDefault() {} });
  assert.deepEqual(opened, [['/?page=friends&popup=1', '_blank']]);
});

test('the friends count is the number listed', async () => {
  const friends = [{ steam_id: '1', online: true }, { steam_id: '2', online: true }, { steam_id: '3', online: false }];
  const some = app({ friends });
  const none = app();
  await settle();
  assert.equal(some.byId['friends-count'].textContent, 2);
  assert.equal(none.byId['friends-count'].textContent, 0);
});

test('the download bar shows the running download, escaped, every 2 s', async () => {
  const bar = app({
    downloads: [
      { name: 'Waiting', status: 'queued', pct: 0 },
      { name: '<i>x</i>', status: 'extracting', pct: 42.5 },
    ],
  });
  await settle();
  const out = bar.byId['bar-downloads'].innerHTML;
  assert.ok(out.includes('&lt;i&gt;x&lt;/i&gt;') && !out.includes('<i>x</i>') && !out.includes('Waiting'));
  assert.ok(out.includes('42.5%') && out.includes('width:42.5%'));
  assert.deepEqual(bar.intervals.find(([name]) => name === 'loadDownloadBar'), ['loadDownloadBar', 2000]);
});

test('the download bar falls back to the first entry, then to "No downloads"', async () => {
  const paused = app({ downloads: [{ name: 'Held', status: 'paused', pct: 10 }, { name: 'Next', status: 'queued', pct: 0 }] });
  const idle = app();
  await settle();
  assert.ok(paused.byId['bar-downloads'].innerHTML.includes('Held'));
  assert.equal(idle.byId['bar-downloads'].textContent, 'No downloads');
});

test('the download bar shows the status of a download that is not running, and names a nameless one', async () => {
  for (const status of ['queued', 'paused', 'error']) {
    const idle = app({ downloads: [{ name: null, status, pct: 0 }] });
    await settle();
    const out = idle.byId['bar-downloads'].innerHTML;
    assert.ok(out.includes(`<span class="fume-status-badge ${status}">${status}</span>`), status);
    assert.ok(out.includes('<span class="fume-bar-name">Download</span>') && !out.includes('null'), status);
  }
  const running = app({ downloads: [{ name: 'Run', status: 'downloading', pct: 1 }] });
  await settle();
  assert.ok(!running.byId['bar-downloads'].innerHTML.includes('fume-status-badge'));
  const unpacking = app({ downloads: [{ name: 'Run', status: 'extracting', phase: 'verifying', pct: 40 }] });
  await settle();
  assert.ok(unpacking.byId['bar-downloads'].innerHTML.includes('>verifying</span>'));
});

test('the upload bar shows the running upload and how many wait, beside the downloads', async () => {
  const bar = app({
    uploads: [
      { filename: 'old', status: 'done', sent: 1, total: 1 },
      { filename: 'chk', status: 'uploading', sent: 1, total: 2, check: true },
      { filename: 'wait', status: 'queued', sent: 0, total: 0 },
      { filename: '<i>x</i>', status: 'uploading', sent: 425, total: 1000 },
    ],
  });
  await settle();
  const up = bar.byId['bar-uploads'];
  assert.equal(up.hidden, false);
  assert.equal(up.href, '/?page=admin&tab=uploads');
  assert.ok(up.innerHTML.includes('&lt;i&gt;x&lt;/i&gt;') && !/old|chk|wait/.test(up.innerHTML));
  assert.ok(up.innerHTML.includes('42.5%') && up.innerHTML.includes('width:42.5%') && up.innerHTML.includes('+1 queued'));
  assert.equal(bar.byId['bar-downloads'].dataset.idle, '1');
  assert.deepEqual(bar.intervals.find(([name]) => name === 'loadUploadBar'), ['loadUploadBar', 2000]);
});

test('the upload bar is hidden with nothing running, and shows a step that is not sending', async () => {
  const idle = app({ uploads: [{ filename: 'a', status: 'error', sent: 1, total: 2 }] });
  const unpacking = app({ uploads: [{ filename: 'a.zip', status: 'unpacking', sent: 0, total: 0 }] });
  await settle();
  assert.equal(idle.byId['bar-uploads'].hidden, true);
  assert.ok(unpacking.byId['bar-uploads'].innerHTML.includes('>unpacking</span>'));
  assert.ok(unpacking.byId['bar-uploads'].innerHTML.includes('0%'));
});

test('without the bottom bar nothing is fetched for it', async () => {
  const popup = app({ ids: [] });
  await settle();
  assert.deepEqual(popup.fetched, []);
});

test('only a signed-in admin is told about uploads', async () => {
  const jobs = [{ appid: '1', status: 'uploading' }];
  let who = { signedIn: false };
  const { call } = mk({ services: { account: { status: () => who }, uploader: { list: () => jobs } } });
  const listed = async () => (await (await call('GET', '/api/admin_upload.php')).json()).uploads;
  assert.deepEqual(await listed(), []);
  who = { signedIn: true, role: 'user' };
  assert.deepEqual(await listed(), []);
  who = { signedIn: true, role: 'admin' };
  assert.deepEqual(await listed(), jobs);
});
