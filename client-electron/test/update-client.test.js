'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { mk } = require('./helpers/harness');
const { settingGet, settingSet } = require('../core/db');
const { createUpdateService } = require('../core/updateservice');
const { ALLOWED } = require('../api/settings_save');
const { fakeGithub } = require('./helpers/fake-github');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', f), 'utf8');
const CLIENT = { 'FUME.exe': 'NEW EXE' };

async function world({ mode = 'ask', confirm = async () => false, tags = ['v0.9.1'], prerelease = '0' } = {}) {
  const gh = await fakeGithub();
  for (const tag of tags) gh.add({ tag, products: { 'client-electron': CLIENT }, prerelease: tag.includes('-') });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-upc-'));
  fs.writeFileSync(path.join(dir, 'FUME.exe'), 'OLD');
  const { db, call } = mk();
  settingSet(db, 'update_mode', mode);
  settingSet(db, 'update_prerelease', prerelease);
  const pushed = [];
  const exits = [];
  const prompts = [];
  const service = () => createUpdateService({
    db, push: { emit: (type, data) => pushed.push([type, data]) }, appDir: dir, packaged: true, quit: () => exits.push(1),
    confirm: async (a) => { prompts.push(a.version); return confirm(a); },
    version: '0.9.0', api: gh.api, execPath: path.join(dir, 'FUME.exe'), spawnFn: () => ({ unref() {} }),
  });
  const w = { gh, dir, db, call, pushed, exits, prompts, service, services: null };
  w.close = async () => { await gh.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return w;
}

const notes = (db) => db.prepare("SELECT data_json FROM notifications WHERE type = 'update_available'").all().map((r) => JSON.parse(r.data_json));

test('settings: update_mode and update_prerelease are saved and validated', async () => {
  assert.ok(ALLOWED.includes('update_mode') && ALLOWED.includes('update_prerelease'));
  const { db, call } = mk();
  assert.equal(settingGet(db, 'update_mode', 'ask'), 'ask');
  const ok = await call('POST', '/api/settings_save.php', { update_mode: 'auto', update_prerelease: '1' });
  assert.equal((await ok.json()).success, true);
  assert.deepEqual([settingGet(db, 'update_mode', ''), settingGet(db, 'update_prerelease', '')], ['auto', '1']);
  for (const bad of [{ update_mode: 'sometimes' }, { update_prerelease: '2' }]) {
    const res = await call('POST', '/api/settings_save.php', bad);
    assert.equal(res.status, 400);
  }
  assert.equal(settingGet(db, 'update_mode', ''), 'auto');
});

test('settings page: the Updates card shows the version, the mode and the pre-release box, and loads its script', async () => {
  const { db, call } = mk();
  const html = await (await call('GET', '/?page=settings')).text();
  const block = html.match(/<!-- fume-updates:start -->[\s\S]*?<!-- fume-updates:end -->/)[0];
  assert.match(block, new RegExp(`id="update-current">${require('../package.json').version}<`));
  assert.match(block, /<option value="ask" selected>Ask<\/option>/);
  for (const id of ['update-check', 'update-install', 'update-status']) assert.ok(block.includes(`id="${id}"`));
  assert.match(block, /name="update_prerelease" value="1" >/);
  assert.ok(html.includes('/assets/js/updates.js'));
  settingSet(db, 'update_mode', 'off');
  settingSet(db, 'update_prerelease', '1');
  const again = (await (await call('GET', '/?page=settings')).text()).match(/<!-- fume-updates:start -->[\s\S]*?<!-- fume-updates:end -->/)[0];
  assert.match(again, /<option value="off" selected>Off<\/option>/);
  assert.match(again, /name="update_prerelease" value="1" checked>/);
});

test('every new visible string has a Hungarian text', () => {
  const i18n = read('i18n.js');
  const page = fs.readFileSync(path.join(__dirname, '..', 'pages', 'settings_page.js'), 'utf8').match(/fume-updates:start -->([\s\S]*?)<!-- fume-updates:end/)[1];
  const texts = [...page.matchAll(/>([A-Za-z][^<>$]*?)</g)].map((m) => m[1].trim()).concat(['Auto', 'Ask', 'Ignore', 'Off']);
  for (const t of new Set(texts)) assert.ok(i18n.includes(`'${t}':`), `Hungarian for "${t}"`);
  const js = read('updates.js') + read('notifications.js');
  for (const t of ['Not checked yet.', 'FUME is up to date.', 'Checking...', 'Verifying the download...', 'Unpacking the update...', 'Restarting FUME to finish the update...']) {
    assert.ok(js.includes(t) && i18n.includes(`'${t}':`), t);
  }
  for (const p of ['Update available: {}', 'Update check failed: {}', 'Update failed: {}', 'Downloading update... {}%']) assert.ok(i18n.includes(`['${p}',`), p);
  const { tr } = require('../core/uilang');
  const db = mk().db;
  settingSet(db, 'ui_language', 'hu');
  for (const t of ['FUME update', 'Install now', 'Later', 'A new version of FUME is available', 'Version', 'pre-release']) assert.notEqual(tr(db, t), t, t);
});

test('endpoints: status never touches the network, check does, install starts and reports through events', async () => {
  const w = await world();
  try {
    const service = w.service();
    const { call } = mk({ services: { update: service } });
    const status = await (await call('GET', '/api/update_status.php')).json();
    assert.deepEqual([status.success, status.current, status.available, status.checkedAt, status.mode], [true, '0.9.0', null, null, 'ask']);
    assert.equal(w.gh.hits.length, 0);
    const checked = await (await call('POST', '/api/update_check.php')).json();
    assert.equal(checked.available.version, '0.9.1');
    assert.equal(checked.installable, null);
    assert.equal((await (await call('GET', '/api/update_status.php')).json()).available.version, '0.9.1');
    const hits = w.gh.hits.length;
    await call('GET', '/api/update_status.php');
    assert.equal(w.gh.hits.length, hits);
    assert.equal((await call('GET', '/api/update_check.php')).status, 405);
    assert.equal((await call('GET', '/api/update_install.php')).status, 405);
    const installed = await (await call('POST', '/api/update_install.php')).json();
    assert.equal(installed.success, true);
    for (let i = 0; i < 100 && !w.exits.length; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(w.exits.length, 1);
    const states = w.pushed.filter(([t]) => t === 'update').map(([, d]) => d.state);
    assert.deepEqual([...new Set(states)], ['downloading', 'verifying', 'staging', 'applying']);
    assert.ok(w.pushed.filter(([t]) => t === 'update').every(([, d]) => d.pct >= 0 && d.pct <= 100 && 'error' in d));
    assert.ok(fs.existsSync(path.join(w.dir, 'update', 'apply.cmd')));
  } finally { await w.close(); }
});

test('endpoints: sign-in needed, install says why it cannot, a development checkout reports it', async () => {
  const w = await world();
  try {
    const dev = createUpdateService({ db: w.db, push: null, appDir: w.dir, packaged: false, quit() {}, confirm: async () => false, version: '0.9.0', api: w.gh.api });
    const signedOut = mk({ session: false, services: { update: dev } });
    for (const [method, p] of [['GET', '/api/update_status.php'], ['POST', '/api/update_check.php'], ['POST', '/api/update_install.php']]) {
      assert.equal((await signedOut.call(method, p)).status, 401, p);
    }
    const { call } = mk({ services: { update: dev } });
    assert.equal((await call('POST', '/api/update_install.php')).status, 400);
    await call('POST', '/api/update_check.php');
    const res = await call('POST', '/api/update_install.php');
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /development checkout/);
    const status = await (await call('GET', '/api/update_status.php')).json();
    assert.equal(status.available.version, '0.9.1');
    assert.match(status.installable, /development checkout/);
    assert.equal((await mk().call('GET', '/api/update_status.php')).status, 503);
  } finally { await w.close(); }
});

test('mode off: no request at all', async () => {
  const w = await world({ mode: 'off' });
  try {
    assert.equal(await w.service().startup(), false);
    assert.equal(w.gh.hits.length, 0);
    assert.deepEqual(w.prompts, []);
    const manual = w.service();
    assert.equal((await manual.check()).available.version, '0.9.1');
  } finally { await w.close(); }
});

test('mode ignore: checks, stays silent, shows the result in the status', async () => {
  const w = await world({ mode: 'ignore' });
  try {
    const service = w.service();
    assert.equal(await service.startup(), false);
    assert.ok(w.gh.hits.length > 0);
    assert.deepEqual([notes(w.db), w.prompts, w.pushed], [[], [], []]);
    assert.equal(service.status().available.version, '0.9.1');
  } finally { await w.close(); }
});

test('mode ask: one notification per version, a prompt each start, install only on yes', async () => {
  const w = await world({ mode: 'ask', tags: ['v0.9.1', 'v0.9.2-rc.1'], prerelease: '1' });
  try {
    assert.equal(await w.service().startup(), false);
    assert.deepEqual(notes(w.db), [{ version: '0.9.2-rc.1', prerelease: true }]);
    assert.equal(w.pushed.filter(([t]) => t === 'notification').length, 1);
    assert.equal(w.pushed.find(([t]) => t === 'notification')[1].type, 'update_available');
    assert.deepEqual([w.prompts, w.exits.length], [['0.9.2-rc.1'], 0]);
    assert.equal(fs.existsSync(path.join(w.dir, 'update', 'apply.cmd')), false);
    await w.service().startup();
    assert.equal(notes(w.db).length, 1);
    assert.equal(w.prompts.length, 2);
    w.gh.add({ tag: 'v0.9.3', products: { 'client-electron': CLIENT } });
    // As if the last check were hours old.
    fs.rmSync(path.join(w.dir, 'update', 'last-check.json'));
    await w.service().startup();
    assert.deepEqual(notes(w.db).map((n) => n.version), ['0.9.2-rc.1', '0.9.3']);
  } finally { await w.close(); }
});

test('mode ask: Install now downloads, verifies and applies', async () => {
  const w = await world({ mode: 'ask', confirm: async () => true });
  try {
    await w.service().startup();
    assert.equal(w.exits.length, 1);
    assert.ok(fs.existsSync(path.join(w.dir, 'update', 'apply.cmd')));
    assert.ok(fs.existsSync(path.join(w.dir, 'update', '0.9.1', 'staged', 'FUME.exe')));
  } finally { await w.close(); }
});

test('mode auto: installs without a prompt or a notification, and says it is leaving', async () => {
  const w = await world({ mode: 'auto' });
  try {
    assert.equal(await w.service().startup(), true);
    assert.deepEqual([w.prompts, notes(w.db), w.exits.length], [[], [], 1]);
    assert.ok(fs.existsSync(path.join(w.dir, 'update', 'apply.cmd')));
  } finally { await w.close(); }
});

test('startup runs once and a failed auto install lets the app go on', async () => {
  const w = await world({ mode: 'auto' });
  try {
    const dev = createUpdateService({ db: w.db, push: null, appDir: w.dir, packaged: false, quit: () => w.exits.push(1), confirm: async () => false, version: '0.9.0', api: w.gh.api });
    assert.equal(await dev.startup(), false);
    assert.equal(w.exits.length, 0);
    const hits = w.gh.hits.length;
    await dev.startup();
    assert.equal(w.gh.hits.length, hits);
  } finally { await w.close(); }
});

test('the notification text describes update_available', () => {
  const toasts = [];
  let push;
  const window = { fumeToast: (m) => toasts.push(m), fume: { on: (t, cb) => { if (t === 'notification') push = cb; } }, addEventListener() {} };
  const document = { hidden: false, body: { dataset: {} }, readyState: 'complete', getElementById: () => null, addEventListener() {} };
  new Function('window', 'document', 'fetch', 'Date', read('notifications.js'))(window, document, async () => ({ ok: true, json: async () => ({ notifications: [] }) }), Date);
  push({ id: 1, type: 'update_available', data: { version: '0.9.1', prerelease: false } });
  push({ id: 2, type: 'update_available', data: { version: '0.9.2-rc.1', prerelease: true } });
  assert.deepEqual(toasts, ['Update available: 0.9.1. See Settings.', 'Update available: 0.9.2-rc.1 (pre-release). See Settings.']);
});

function settingsScript(responses) {
  const els = new Map();
  const make = () => {
    const e = { style: {}, listeners: {}, textContent: '', disabled: false, children: [], addEventListener(t, fn) { e.listeners[t] = fn; },
      replaceChildren(...c) { e.children = c; e.textContent = c.filter((x) => typeof x === 'string').join(''); },
      append(...c) { e.children.push(...c); e.textContent += c.filter((x) => typeof x === 'string').join(''); } };
    return e;
  };
  const get = (id) => els.get(id) ?? els.set(id, make()).get(id);
  const calls = [];
  let onUpdate;
  const context = {
    document: { getElementById: get, createElement: make },
    window: { fume: { on: (t, cb) => { if (t === 'update') onUpdate = cb; } } },
    fetch: async (url, init) => { calls.push([init.method, url]); return { json: async () => responses[url] }; },
  };
  vm.runInNewContext(read('updates.js'), context);
  return { get, calls, push: (p) => onUpdate(p) };
}

test('updates.js: shows the state, the Install button and pushed progress, as text', async () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const s = settingsScript({
    '/api/update_status.php': { success: true, checkedAt: null, available: null },
    '/api/update_check.php': { success: true, checkedAt: 1, available: { version: '0.9.1', prerelease: false }, installable: null },
    '/api/update_install.php': { success: true },
  });
  await tick();
  assert.equal(s.get('update-status').textContent, 'Not checked yet.');
  await s.get('update-check').listeners.click();
  assert.equal(s.get('update-status').textContent, 'Update available: 0.9.1');
  assert.equal(s.get('update-install').style.display, '');
  await s.get('update-install').listeners.click();
  assert.equal(s.get('update-install').style.display, 'none');
  s.push({ state: 'downloading', pct: 42, error: null });
  assert.equal(s.get('update-status').textContent, 'Downloading update... 42%');
  s.push({ state: 'error', pct: 0, error: 'the download does not match its SHA-256 checksum' });
  assert.equal(s.get('update-status').textContent, 'Update failed: the download does not match its SHA-256 checksum');
  assert.equal(s.get('update-check').disabled, false);
});
