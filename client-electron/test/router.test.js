'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-router-'));

const { openDb, settingGet, settingSet } = require('../core/db');
const { createRouter } = require('../core/router');
const { createApp, CSP } = require('../core/protocol');
const { seedDb } = require('./helpers/seed');

const BASE = 'fume://app';
const golden = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, 'golden', n + '.json'), 'utf8'));

function mkApp({ seed = true, session = false } = {}) {
  const db = openDb(':memory:');
  if (seed) seedDb(db);
  if (session) settingSet(db, 'session_user_id', '1');
  return { db, app: createApp({ db, services: {} }) };
}
const get = (app, p, init) => app.fetch(new Request(BASE + p, { redirect: 'manual', ...init }));
const form = (obj) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(obj).toString(),
});
const search = (res) => new URL(res.headers.get('location'), BASE).search;

test('router: :param, method matching, ctx shape, 500 on throw', async () => {
  const r = createRouter({ db: null, services: { x: 1 } });
  r.add('GET', '/api/item/:id', (ctx) => ({ json: { id: ctx.params.id, q: ctx.query.a, s: ctx.services.x, user: ctx.user ?? null } }));
  r.add('POST', '/api/echo', (ctx) => ({ status: 201, json: ctx.body }));
  r.add('GET', '/api/boom', () => { throw new Error('kaboom'); });
  let res = await r.dispatch(new Request(BASE + '/api/item/a%20b?a=1'));
  assert.deepEqual(await res.json(), { id: 'a b', q: '1', s: 1, user: null });
  res = await r.dispatch(new Request(BASE + '/api/echo', { method: 'POST', body: '{"k":[1]}', headers: { 'content-type': 'application/json' } }));
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { k: [1] });
  res = await r.dispatch(new Request(BASE + '/api/echo'));
  assert.equal(res.status, 404);
  res = await r.dispatch(new Request(BASE + '/api/boom'));
  assert.equal(res.status, 500);
  assert.equal((await res.json()).success, false);
  assert.match(fs.readFileSync(path.join(process.env.FUME_DATA_DIR, 'fume.log'), 'utf8'), /ERROR: .*kaboom/);
});

test('unknown path -> 404 JSON', async () => {
  const { app } = mkApp();
  for (const p of ['/nope', '/api/nope.php']) {
    const res = await get(app, p);
    assert.equal(res.status, 404);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.equal((await res.json()).success, false);
  }
});

test('GET /login escapes injected username', async () => {
  const { app } = mkApp();
  const res = await get(app, '/login?username=' + encodeURIComponent('<script>alert(1)</script>'));
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes('&lt;script&gt;'));
  assert.ok(!body.includes('<script>alert(1)'));
  assert.ok(!body.includes('cdn.jsdelivr.net'));
  assert.ok(res.headers.get('content-security-policy'));
});

test('/api/me.php equals golden me.json', async () => {
  const { app } = mkApp();
  const g = golden('me');
  const res = await get(app, '/api/me.php', { method: 'POST' });
  assert.equal(res.status, g.status);
  assert.deepEqual(await res.json(), g.body);
  const res2 = await get(app, '/api/me.php');
  assert.deepEqual(await res2.json(), g.body);
});

test('/api/me.php with no active user returns nulls', async () => {
  const { app } = mkApp({ seed: false });
  assert.deepEqual(await (await get(app, '/api/me.php')).json(), { steam_id: null, username: null, persona_name: null });
});

test('static: serves assets with MIME types', async () => {
  const { app } = mkApp();
  const css = await get(app, '/assets/css/style.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /^text\/css/);
  const js = await get(app, '/assets/js/app.js');
  assert.match(js.headers.get('content-type'), /javascript/);
  const png = await get(app, '/assets/img/Logo.png');
  assert.equal(png.headers.get('content-type'), 'image/png');
  assert.equal((await get(app, '/assets/css/missing.css')).status, 404);
});

test('static: path traversal rejected', async () => {
  const { app } = mkApp();
  for (const p of [
    '/assets/..%2f..%2fwindows/win.ini',
    '/assets/..%2f..%2f..%2f..%2fwindows%2fwin.ini',
    '/assets/%2e%2e%2f%2e%2e%2fmain.js',
    '/assets/..%5c..%5cmain.js',
    '/assets/css%00/../../main.js',
    '/assets/../../main.js',
    '/assets/%252e%252e%252fmain.js',
  ]) {
    const res = await get(app, p);
    assert.ok([403, 404].includes(res.status), `${p} -> ${res.status}`);
    const t = await res.text();
    assert.ok(!t.includes('require('), p);
  }
  assert.equal((await get(app, '/assets/..%2f..%2fwindows/win.ini')).status, 403);
});

test('index: no users -> register; no session -> login; session -> page in layout', async () => {
  let { app } = mkApp({ seed: false });
  let res = await get(app, '/');
  assert.equal(res.status, 302);
  assert.equal(search(res), '?page=register');

  ({ app } = mkApp());
  res = await get(app, '/?page=library');
  assert.equal(res.status, 302);
  assert.equal(search(res), '?page=login');
  res = await get(app, '/?page=login');
  assert.equal(res.status, 200);

  ({ app } = mkApp({ session: true }));
  res = await get(app, '/?page=chat');
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.ok(body.includes('fume-topbar'));
  assert.ok(body.includes('Chat'));
  assert.ok(body.includes('data-username="testuser"'));
  assert.ok(body.includes('fume-chat-wrap'));
  res = await get(app, '/?page=bogus');
  assert.ok((await res.text()).includes('data-page="library"'));
});

test('login flow: wrong password renders error, right password redirects, logout clears', async () => {
  const bcrypt = require('../core/bcrypt');
  const { db, app } = mkApp();
  db.prepare('UPDATE users SET password_hash = ?, is_active = 0').run(bcrypt.hash('test1234'));
  let res = await get(app, '/?page=login', form({ username: 'testuser', password: 'nope' }));
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes('<div class="error">Invalid username or password.</div>'));
  assert.equal(settingGet(db, 'session_user_id'), undefined);

  res = await get(app, '/?page=login', form({ username: 'testuser', password: 'test1234' }));
  assert.equal(res.status, 302);
  assert.equal(search(res), '?page=library');
  assert.equal(settingGet(db, 'session_user_id'), '1');
  assert.equal(db.prepare('SELECT is_active FROM users WHERE id = 1').get().is_active, 1);

  res = await get(app, '/?page=logout');
  assert.equal(res.status, 302);
  assert.equal(search(res), '?page=login');
  assert.equal(settingGet(db, 'session_user_id'), undefined);
  assert.equal(db.prepare('SELECT is_active FROM users WHERE id = 1').get().is_active, 0);
});

test('register flow: mismatch error, validation error, success logs in', async () => {
  const { db, app } = mkApp({ seed: false });
  let res = await get(app, '/?page=register', form({ username: 'bob', password: 'abcd', confirm: 'abce' }));
  assert.ok((await res.text()).includes('Passwords do not match.'));
  res = await get(app, '/?page=register', form({ username: 'bo', password: 'abcd', confirm: 'abcd' }));
  assert.ok((await res.text()).includes('Username must be at least 3 characters.'));
  res = await get(app, '/?page=register', form({ username: 'bob', password: 'abcd', confirm: 'abcd', email: '' }));
  assert.equal(res.status, 302);
  assert.equal(search(res), '?page=library');
  const bob = db.prepare("SELECT id, email FROM users WHERE username = 'bob'").get();
  assert.equal(bob.email, null);
  assert.equal(settingGet(db, 'session_user_id'), String(bob.id));
});

test('CSP media-src allows server-hosted chat video (the attachment route redirects to http)', () => {
  assert.ok(CSP.split(';').map((d) => d.trim()).includes("media-src 'self' blob: http: https:"));
});

test('CSP has no CDN and allows LAN http/ws', () => {
  assert.ok(!CSP.includes('jsdelivr'));
  assert.ok(CSP.includes("default-src 'self'"));
  assert.ok(CSP.includes('connect-src') && CSP.includes('ws:') && CSP.includes('http:'));
});
