'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-dlctl-'));

const { createDownloader } = require('../game/downloader');
const { mk } = require('./helpers/harness');
const { waitFor } = require('./helpers/fake-server');

const { settingSet } = require('../core/db');

const never = () => new Promise(() => {});

// A downloader whose jobs stay busy (the server never answers) unless `request` says otherwise.
function setup({ request, sleep } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-dlctl-parts-'));
  const services = {};
  const t = mk({ services });
  t.db.exec('DELETE FROM downloads');
  const remote = { request: request || ((_p, o) => new Promise((_r, reject) => o.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) };
  services.downloader = createDownloader({ db: t.db, remote, tmpDir, unrarPath: 'U', sleep: sleep || never });
  const add = (appid, status) =>
    Number(t.db.prepare("INSERT INTO downloads (appid, game_name, status) VALUES (?, 'G', ?)").run(appid, status).lastInsertRowid);
  const part = (appid) => path.join(tmpDir, appid + '.part');
  const row = (id) => t.db.prepare('SELECT * FROM downloads WHERE id = ?').get(id);
  const control = async (action, id) => {
    const res = await t.call('POST', '/api/download_control.php', { action, id });
    return [res.status, (await res.json()).error];
  };
  return { ...t, dl: services.downloader, add, part, row, control };
}

for (const newer of ['queued', 'downloading', 'verifying', 'extracting', 'paused', 'error']) {
  test(`canceling a stale row keeps the .part a newer ${newer} row of the appid uses`, () => {
    const w = setup();
    const stale = w.add('g1', 'error');
    w.add('g1', newer);
    fs.writeFileSync(w.part('g1'), 'data');
    assert.equal(w.dl.cancel(stale), true);
    assert.equal(w.row(stale).status, 'canceled');
    assert.equal(fs.existsSync(w.part('g1')), true);
  });
}

test('retry and resume refuse a second pending row for the same appid', async () => {
  const w = setup();
  const failed = w.add('g1', 'error');
  w.add('g1', 'paused');
  assert.deepEqual(await w.control('retry', failed), [409, 'Already queued or downloading']);
  assert.equal(w.row(failed).status, 'error');
  const p1 = w.add('g2', 'paused');
  w.add('g2', 'queued');
  assert.deepEqual(await w.control('resume', p1), [409, 'Already queued or downloading']);
  assert.equal(w.row(p1).status, 'paused');
  await w.dl.stop();
});

test('api download_control: auth, method, validation, and the four actions', async () => {
  const w = setup();
  assert.equal((await w.call('GET', '/api/download_control.php?action=cancel&id=1')).status, 405);
  assert.equal((await mk({ session: false }).call('POST', '/api/download_control.php', { action: 'cancel', id: 1 })).status, 401);
  assert.deepEqual(await w.control('stop', 1), [400, 'Bad action']);
  assert.deepEqual(await w.control('clearHistory', 1), [400, 'Bad action']);
  assert.deepEqual(await w.control('cancel', 999), [404, 'Download not found']);

  const id = w.add('g1', 'error');
  assert.deepEqual(await w.control('pause', id), [409, 'This download cannot be paused now']);
  assert.deepEqual(await w.control('retry', id), [200, undefined]);
  assert.equal(w.row(id).status, 'downloading');
  assert.deepEqual(await w.control('pause', id), [200, undefined]);
  assert.ok(await waitFor(() => w.row(id).status === 'paused'));
  assert.deepEqual(await w.control('resume', id), [200, undefined]);
  assert.equal(w.row(id).status, 'downloading');
  assert.deepEqual(await w.control('cancel', id), [200, undefined]);
  assert.ok(await waitFor(() => w.row(id).status === 'canceled'));
  assert.deepEqual(await w.control('retry', id), [409, 'This download cannot be retried now']);
  await w.dl.stop();
});

test('Clear History removes canceled rows too and deletes only orphaned .part files', async () => {
  const w = setup();
  w.add('orphan', 'canceled');
  w.add('orphan', 'error');
  w.add('busy', 'error');
  const keep = w.add('busy', 'paused');
  for (const a of ['orphan', 'busy']) fs.writeFileSync(w.part(a), 'x');
  const page = await (await w.call('GET', '/?page=downloads')).text();
  assert.ok(page.includes('fume-status-badge canceled') && page.includes('data-dl-action="retry"'));
  assert.equal((await w.call('POST', '/api/downloads_clear.php')).status, 200);
  assert.deepEqual(w.db.prepare('SELECT id FROM downloads').all(), [{ id: keep }]);
  assert.deepEqual([fs.existsSync(w.part('orphan')), fs.existsSync(w.part('busy'))], [false, true]);
});

test('with auto resume off the retries have a maximum', async () => {
  const w = setup({ sleep: (_ms, signal) => new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))), request: async () => null });
  settingSet(w.db, 'auto_resume', '0');
  const { id } = { id: w.add('g1', 'queued') };
  await w.dl.resumePending();
  assert.ok(await waitFor(() => w.dl.retryState(id) !== null));
  assert.deepEqual(w.dl.retryState(id), { attempt: 1, max: 8 });
  await w.dl.stop();
});

test('a lost connection is reported with its retry number until data flows', async () => {
  const manifest = { success: true, appid: 'g1', name: 'G', size: 8, sha256: null };
  let up = false;
  let finish;
  const waits = [];
  const w = setup({
    sleep: () => new Promise((r) => waits.push(r)),
    request: async (p) => {
      if (p.includes('action=manifest')) return new Response(JSON.stringify(manifest));
      if (!up) return null;
      return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(4)); finish = () => c.close(); } }));
    },
  });
  const { id } = await w.dl.enqueue('g1');
  const progress = async () => (await (await w.call('GET', '/api/download_progress.php')).json()).downloads[0];
  assert.ok(await waitFor(() => waits.length === 1));
  // Auto resume, the default, never gives up: there is no maximum to show.
  assert.deepEqual((await progress()).retry, { attempt: 1, max: null });
  waits[0]();
  assert.ok(await waitFor(() => waits.length === 2));
  assert.deepEqual((await progress()).retry, { attempt: 2, max: null });
  up = true;
  waits[1]();
  assert.ok(await waitFor(() => finish && w.dl.retryState(id) === null));
  assert.equal((await progress()).retry, undefined);
  await w.dl.stop();
});

test('downloads.js: buttons per state, the retry message, and Cancel asks first', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'downloads.js'), 'utf8');
  const rows = { innerHTML: '', contains: () => true };
  const events = {};
  const posts = [];
  let confirmed = false;
  const item = (id, status, extra = {}) => ({ id, status, appid: 'a', name: 'n', pct: 0, downloaded_bytes: 0, total_bytes: 1, ...extra });
  const downloads = [item(1, 'downloading'), item(2, 'paused'), item(3, 'error'), item(4, 'downloading', { retry: { attempt: 3, max: 8 } }), item(5, 'downloading', { retry: { attempt: 16, max: null } })];
  const context = {
    window: { fumeEscape: String, fumeToast() {}, addEventListener() {}, location: { reload() {} } },
    document: {
      getElementById: (id) => (id === 'downloads-active' ? { appendChild() {} } : { style: {} }),
      createElement: () => rows,
      addEventListener: (t, fn) => { events[t] = fn; },
    },
    fetch: async (url, init) => {
      if (url.includes('download_control')) posts.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ success: true, downloads }) };
    },
    confirm: () => confirmed,
    setInterval: () => 1,
    clearInterval() {},
  };
  vm.runInNewContext(src, context);
  assert.ok(await waitFor(() => rows.innerHTML !== ''));
  const actions = rows.innerHTML.split('class="fume-download-item"').slice(1)
    .map((h) => [...h.matchAll(/data-dl-action="(\w+)"/g)].map((m) => m[1]));
  assert.deepEqual(actions, [['pause', 'cancel'], ['resume', 'cancel'], ['retry'], ['pause', 'cancel'], ['pause', 'cancel']]);
  assert.ok(rows.innerHTML.includes('Connection lost — retrying (3/8)'));
  assert.ok(rows.innerHTML.includes('Connection lost — retrying (attempt 16)'));
  const click = (action) => events.click({ target: { closest: () => ({ dataset: { dlAction: action, dlId: '2' } }) } });
  await click('cancel');
  assert.deepEqual(posts, []);
  confirmed = true;
  await click('cancel');
  await click('resume');
  assert.deepEqual(posts, [{ action: 'cancel', id: 2 }, { action: 'resume', id: 2 }]);
});

test('downloads.js: cancelling a build does not say the data is deleted', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'downloads.js'), 'utf8');
  const rows = { innerHTML: '', contains: () => true };
  const events = {};
  const asked = [];
  const item = (id, extra) => ({ id, status: 'downloading', appid: 'a', name: 'n', pct: 0, downloaded_bytes: 0, total_bytes: 1, ...extra });
  const downloads = [item(1, { build: true }), item(2, { build: false })];
  const context = {
    window: { fumeEscape: String, fumeToast() {}, addEventListener() {}, location: { reload() {} } },
    document: {
      getElementById: (id) => (id === 'downloads-active' ? { appendChild() {} } : { style: {} }),
      createElement: () => rows,
      addEventListener: (t, fn) => { events[t] = fn; },
    },
    fetch: async () => ({ ok: true, json: async () => ({ success: true, downloads }) }),
    confirm: (q) => { asked.push(q); return false; },
    setInterval: () => 1,
    clearInterval() {},
  };
  vm.runInNewContext(src, context);
  assert.ok(await waitFor(() => rows.innerHTML !== ''));
  const items = rows.innerHTML.split('class="fume-download-item"').slice(1);
  assert.ok(items[0].includes('data-dl-action="cancel" data-dl-id="1" data-dl-build="1"'));
  assert.ok(!items[1].includes('data-dl-build'));
  const click = (dataset) => events.click({ target: { closest: () => ({ dataset: { dlAction: 'cancel', ...dataset } }) } });
  await click({ dlId: '1', dlBuild: '1' });
  await click({ dlId: '2' });
  assert.deepEqual(asked, ['Cancel this download?', 'Cancel this download? The downloaded data is deleted.']);
});
