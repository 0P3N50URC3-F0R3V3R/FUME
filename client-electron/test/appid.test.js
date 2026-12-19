'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDownloader } = require('../game/downloader');
const { applyManifest } = require('../game/manifests');
const { isAppId } = require('../core/functions');
const { mk, fakeRemote } = require('./helpers/harness');

const EVIL = "x');fetch('/api/settings_save.php');('";

test('isAppId: 1-64 of [A-Za-z0-9_-]', () => {
  for (const ok of ['1', 'g_1-A', 'a'.repeat(64)]) assert.ok(isAppId(ok), ok);
  for (const bad of ['', 'a'.repeat(65), EVIL, '../x', 'a b', 'a\n', 5, null]) assert.ok(!isAppId(bad), String(bad));
});

test('enqueue refuses a bad appid and a manifest for another appid', async () => {
  const { db } = mk();
  const asked = [];
  const answer = { success: true, appid: 'other', name: 'X', size: 1 };
  const remote = { request: async (p) => (asked.push(p), new Response(JSON.stringify(answer))) };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-appid-'));
  const dl = createDownloader({ db, remote, tmpDir, unrarPath: 'U' });
  const rows = () => db.prepare('SELECT COUNT(*) n FROM downloads').get().n;
  const before = rows();
  await assert.rejects(dl.enqueue(EVIL), { status: 400, message: 'Invalid appid' });
  assert.equal(asked.length, 0);
  await assert.rejects(dl.enqueue('mine'), { status: 502 });
  assert.equal(rows(), before);
  await dl.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('a launch manifest for another appid is not stored', () => {
  const { db } = mk();
  const appid = db.prepare('SELECT appid FROM games LIMIT 1').get().appid;
  const before = db.prepare('SELECT manifest_json m FROM games WHERE appid = ?').get(appid).m;
  applyManifest(db, appid, { success: true, appid: 'other', version: '9' });
  applyManifest(db, appid, { success: true, version: '9' });
  assert.equal(db.prepare('SELECT manifest_json m FROM games WHERE appid = ?').get(appid).m, before);
});

test('the cached depot list drops entries with unusable appids', async () => {
  const games = [{ appid: 'ok_1' }, { appid: EVIL }, { appid: 7 }, { name: 'none' }, null];
  const remote = fakeRemote({ routes: { '/api.php?action=depot_list': { success: true, games } } });
  const { db, call } = mk({ services: { remote } });
  const list = await (await call('GET', '/api/store_list.php')).json();
  assert.deepEqual(list.games.map((g) => g.appid), ['ok_1']);
  assert.ok(!db.prepare("SELECT value v FROM app_settings WHERE key = 'store_cache_data'").get().v.includes('fetch'));
});

test('downloads page carries the appid as data', async () => {
  const { db, call } = mk();
  db.prepare("INSERT INTO downloads (appid, game_name, status, finished_at) VALUES (?, 'G', 'complete', 1)").run(EVIL);
  const page = await (await call('GET', '/?page=downloads')).text();
  assert.ok(page.includes('data-launch-appid="x&#039;);fetch('));
  assert.ok(!page.includes('onclick'));
});
