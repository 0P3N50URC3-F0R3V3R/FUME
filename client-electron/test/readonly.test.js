'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-readonly-'));

const { openDb, settingGet, settingSet } = require('../core/db');
const { createRouter } = require('../core/router');
const { trayTemplate } = require('../core/desktop');
const { writeGbeSettings } = require('../core/gbe_settings');
const { startBeacon } = require('../net/beacon');
const { createServerAccount } = require('../core/serveraccount');
const { createRemote } = require('../net/remote');
const { createSaveSync } = require('../game/savesync');
const { mk } = require('./helpers/harness');
const { startRealServer } = require('./helpers/realserver');
const { freePort, sendTo, sleep } = require('./helpers/udp');

const SOCIAL = ['friends', 'chat', 'community', 'players', 'player'];
const get = async (call, p) => call('GET', p);
const html = async (call, p) => (await call('GET', p)).text();

function readOnlyApp() {
  const app = mk();
  settingSet(app.db, 'read_only', '1');
  return app;
}

test('the first start offers read-only and saves the choice', async () => {
  for (const [mode, saved] of [['read_only', '1'], ['full', '0']]) {
    const { db, call } = mk({ seed: false, session: false });
    assert.match(await html(call, '/?page=register'), /<option value="read_only"/);
    const r = await call('POST', '/?page=register', new URLSearchParams({ username: 'solo', password: 'solopass', confirm: 'solopass', mode }).toString(),
      { 'Content-Type': 'application/x-www-form-urlencoded' });
    assert.equal(r.status, 302);
    assert.equal(settingGet(db, 'read_only', '0'), saved, mode);
  }
});

test('a later registration on the same PC does not offer or change the mode', async () => {
  const { db, call } = readOnlyApp();
  assert.doesNotMatch(await html(call, '/?page=register'), /name="mode"/);
  await call('POST', '/?page=register', { username: 'second', password: 'secondpass', confirm: 'secondpass', mode: 'full' });
  assert.equal(settingGet(db, 'read_only', '0'), '1');
});

test('social pages and APIs are closed in read-only mode', async () => {
  const { call } = readOnlyApp();
  for (const page of SOCIAL) {
    for (const popup of ['', '&popup=1']) {
      const r = await get(call, `/?page=${page}${popup}`);
      assert.equal(r.status, 302, page + popup);
      assert.match(r.headers.get('Location'), /page=library$/);
    }
  }
  for (const api of ['friends_list', 'friend_add', 'friend_remove', 'players', 'chat_send', 'chat_delete', 'chat_attachment', 'chat_stream', 'chat_unread', 'gbe_event', 'users']) {
    assert.equal((await call('GET', `/api/${api}.php`)).status, 403, api);
  }
});

test('the frame hides the social entries, and the profile offers to connect', async () => {
  const { db, call } = readOnlyApp();
  const page = await html(call, '/?page=profile');
  for (const gone of ['href="/?page=friends"', 'href="/?page=chat"', 'href="/?page=community"', 'id="chat-icon-btn"', 'id="friends-toggle"']) {
    assert.ok(!page.includes(gone), gone);
  }
  assert.match(page, /href="\/\?page=admin"[^>]*>.*Connect to server/);
  assert.match(await html(call, '/?page=settings'), /<select name="save_sync"[^>]* disabled/);

  settingSet(db, 'read_only', '0');
  const full = await html(call, '/?page=profile');
  assert.ok(full.includes('href="/?page=friends"'));
  assert.ok(!full.includes('Connect to server'));
});

test('the tray drops Friends, Chat and Community', () => {
  const labels = (readOnly) => trayTemplate({ games: [], readOnly }).map((i) => i.label);
  for (const label of ['Community', 'Friends', 'Chat']) {
    assert.ok(!labels(true).includes(label), label);
    assert.ok(labels(false).includes(label), label);
  }
});

test('cloud saves are off, whatever the save setting says', () => {
  const db = openDb(':memory:');
  const sync = createSaveSync({ db, account: {} });
  settingSet(db, 'save_sync', 'both');
  assert.equal(sync.mode(), 'both');
  settingSet(db, 'read_only', '1');
  assert.equal(sync.mode(), 'local');
});

test('read-only keeps LAN presence and drops chat', async () => {
  const [port, heardOn] = [await freePort(), await freePort()];
  const db = openDb(':memory:');
  db.prepare("INSERT INTO users (username, password_hash, steam_id, persona_name, status, is_active) VALUES ('a', 'x', '76561197960265801', 'A', 'online', 1)").run();
  settingSet(db, 'read_only', '1');
  const heard = [];
  const ear = require('node:dgram').createSocket('udp4');
  ear.on('message', (m) => heard.push(m));
  await new Promise((resolve) => ear.bind(heardOn, '127.0.0.1', resolve));
  const beacon = startBeacon({ db, port, intervalSec: 1, extraTargets: [{ ip: '127.0.0.1', port: heardOn }] });
  const from = { steam_id: '76561197960265802', from_steam_id: '76561197960265802' };
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  try {
    await sleep(300);
    await sendTo(Buffer.from(JSON.stringify({ type: 'fume_beacon', persona_name: 'B', ...from })), port);
    await sendTo(Buffer.from(JSON.stringify({ type: 'fume_chat', message: 'hi', ...from })), port);
    await sleep(1200);
    assert.ok(heard.length > 0);
    assert.deepEqual([count('lan_players'), count('chat_messages')], [1, 0]);

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-ro-gbe-'));
    const user = db.prepare('SELECT * FROM users').get();
    const base = writeGbeSettings({ game: { appid: '480', exe_path: path.join(dataDir, 'game.exe') }, user, db, dataDir, gbeDir: dataDir });
    assert.equal(fs.readFileSync(path.join(base, 'custom_broadcasts.txt'), 'utf8'), '127.0.0.1');
  } finally {
    beacon.stop();
    ear.close();
  }
});

test('signing in to the server ends read-only mode; a failed or pending attempt does not', async (t) => {
  const server = await startRealServer();
  t.after(() => server.stop());
  const db = openDb(':memory:');
  db.prepare("INSERT INTO users (id, username, password_hash, steam_id, persona_name, is_active) VALUES (1,'local','x','1','Local',1)").run();
  settingSet(db, 'session_user_id', 1);
  settingSet(db, 'server_url', server.url);
  settingSet(db, 'read_only', '1');
  const remote = createRemote({ db, push: null });
  t.after(() => remote.stop());
  const account = createServerAccount({ db, remote });
  const router = createRouter({ db, services: { remote, account } });
  require('../api/server_account').register(router);
  const post = async (body) => (await router.dispatch(new Request('fume://app/api/server_account.php', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))).json();
  const mode = () => settingGet(db, 'read_only', '0');

  assert.equal((await post({ action: 'login', username: 'nobody', password: 'wrongpass' })).success, false);
  assert.equal(mode(), '1');
  // The first account is the admin; with approval on, the next one waits.
  assert.equal((await post({ action: 'register', username: 'owner', password: 'ownerpass' })).success, true);
  assert.equal(mode(), '0');

  settingSet(db, 'read_only', '1');
  await account.call('/admin/api/settings', { method: 'PUT', json: { registration: 'approval' } });
  const pending = await post({ action: 'register', username: 'later', password: 'laterpass' });
  assert.equal(pending.pending, true);
  assert.equal(mode(), '1');
});
