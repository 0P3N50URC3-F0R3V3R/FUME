'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-social-'));
const DATA = process.env.FUME_DATA_DIR;

const { settingSet } = require('../core/db');
const { mk, fakeRemote } = require('./helpers/harness');
const { SELF_STEAM_ID, FRIEND_STEAM_ID, OTHER_STEAM_ID } = require('./helpers/seed');

const fakePush = () => {
  const events = [];
  return { events, emit: (type, data) => events.push({ type, data }) };
};
const json = (r) => r.json();

test('notif_count: unread count, no auth needed', async () => {
  const { db, call } = mk({ session: false });
  assert.deepEqual(await json(await call('GET', '/api/notif_count.php')), { unread: 1 });
  db.prepare('UPDATE notifications SET is_read = 1').run();
  assert.deepEqual(await json(await call('GET', '/api/notif_count.php')), { unread: 0 });
});

test('notif_stream: 401 empty without auth; returns unread items and marks them read', async () => {
  let t = mk({ session: false });
  let res = await t.call('GET', '/api/notif_stream.php');
  assert.equal(res.status, 401);
  assert.equal(await res.text(), '');

  t = mk();
  const body = await json(await t.call('GET', '/api/notif_stream.php'));
  assert.deepEqual(body, {
    notifications: [{ id: 1, type: 'chat', data: { from: 'Friendly Tester', message: 'hello there' }, timestamp: 1700000010 }],
  });
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM notifications WHERE is_read = 0').get().c, 0);
  assert.deepEqual(await json(await t.call('GET', '/api/notif_stream.php')), { notifications: [] });
});

test('downloads_clear: method, auth, removes only complete/error rows', async () => {
  let t = mk();
  let res = await t.call('GET', '/api/downloads_clear.php');
  assert.equal(res.status, 405);
  assert.deepEqual(await json(res), { success: false, error: 'POST required' });
  t = mk({ session: false });
  res = await t.call('POST', '/api/downloads_clear.php');
  assert.equal(res.status, 401);
  assert.deepEqual(await json(res), { success: false, error: 'Not authenticated' });

  t = mk();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-dlc-'));
  const rar = path.join(tmp, 'x.rar');
  fs.writeFileSync(rar, 'x');
  t.db.prepare("INSERT INTO downloads (appid, game_name, status, rar_temp_path) VALUES ('3', 'Done', 'complete', ?)").run(rar);
  t.db.prepare("INSERT INTO downloads (appid, game_name, status) VALUES ('4', 'Q', 'queued')").run();
  res = await t.call('POST', '/api/downloads_clear.php');
  assert.deepEqual(await json(res), { success: true });
  const left = t.db.prepare('SELECT status FROM downloads ORDER BY id').all().map((r) => r.status);
  assert.deepEqual(left, ['downloading', 'queued']);
  assert.ok(fs.existsSync(rar), 'without a downloader only rows are deleted');
});

test('download_progress: 401 empty; error rows older than 30 s are hidden; pct capped', async () => {
  let t = mk({ session: false });
  const res = await t.call('GET', '/api/download_progress.php');
  assert.equal(res.status, 401);
  assert.equal(await res.text(), '');

  t = mk();
  const now = Math.floor(Date.now() / 1000);
  t.db.prepare("UPDATE downloads SET finished_at = ? WHERE id = 2").run(now - 100);
  t.db.prepare("INSERT INTO downloads (appid, game_name, status, total_bytes, downloaded_bytes) VALUES ('5', 'Over', 'extracting', 0, 50)").run();
  const body = await json(await t.call('GET', '/api/download_progress.php'));
  assert.deepEqual(body.downloads.map((d) => d.id), [1, 3]);
  assert.equal(body.downloads[1].pct, 100);
  assert.equal(body.downloads[1].total_bytes, 0);
  assert.equal(typeof body.ts, 'number');
});

test('friend_add / friend_remove', async () => {
  let t = mk();
  assert.equal((await t.call('GET', '/api/friend_add.php')).status, 405);
  let res = await t.call('POST', '/api/friend_add.php', { steam_id: ' ', display_name: 'x' });
  assert.equal(res.status, 400);
  assert.deepEqual(await json(res), { success: false, error: 'steam_id and display_name required' });
  res = await t.call('POST', '/api/friend_add.php', { steam_id: ' 123 ', display_name: ' Bob ' });
  assert.deepEqual(await json(res), { success: true });
  let row = t.db.prepare("SELECT * FROM friends WHERE steam_id = '123'").get();
  assert.equal(row.display_name, 'Bob');
  assert.equal(row.is_pinned, 0);
  t.db.prepare("UPDATE friends SET is_pinned = 1 WHERE steam_id = '123'").run();
  await t.call('POST', '/api/friend_add.php', { steam_id: '123', display_name: 'Robert' });
  row = t.db.prepare("SELECT * FROM friends WHERE steam_id = '123'").get();
  assert.deepEqual([row.display_name, row.is_pinned], ['Robert', 1]);

  assert.equal((await t.call('GET', '/api/friend_remove.php')).status, 405);
  res = await t.call('POST', '/api/friend_remove.php', { steam_id: '' });
  assert.equal(res.status, 400);
  assert.deepEqual(await json(res), { success: false, error: 'Missing steam_id' });
  assert.deepEqual(await json(await t.call('POST', '/api/friend_remove.php', { steam_id: '123' })), { success: true, removed: 1 });
  assert.deepEqual(await json(await t.call('POST', '/api/friend_remove.php', { steam_id: '123' })), { success: true, removed: 0 });

  t = mk({ session: false });
  res = await t.call('POST', '/api/friend_add.php', { steam_id: '1', display_name: 'x' });
  assert.equal(res.status, 401);
  res = await t.call('POST', '/api/friend_remove.php', { steam_id: '1' });
  assert.equal(res.status, 401);
});

test('friends_list / players: 401 without auth, stale lan rows excluded', async () => {
  let t = mk({ session: false });
  for (const p of ['friends_list', 'players']) {
    const res = await t.call('GET', `/api/${p}.php`);
    assert.equal(res.status, 401);
    assert.deepEqual(await json(res), { success: false, error: 'Not authenticated' });
  }
  t = mk();
  t.db.prepare('UPDATE lan_players SET last_seen = 1 WHERE steam_id = ?').run(FRIEND_STEAM_ID);
  const fl = await json(await t.call('GET', '/api/friends_list.php'));
  assert.equal(fl.friends[0].online, false);
  assert.equal(fl.friends[0].status, 'offline');
  assert.equal(fl.lan.length, 1);
  const pl = await json(await t.call('GET', '/api/players.php'));
  assert.deepEqual(pl.players.map((p) => p.steam_id), [OTHER_STEAM_ID]);
});

test('friends_list carries the appid a player is running', async () => {
  const t = mk();
  const fl = await json(await t.call('GET', '/api/friends_list.php'));
  assert.equal(fl.friends[0].current_appid, '1001');
  assert.equal(fl.lan.find((p) => p.steam_id === FRIEND_STEAM_ID).current_appid, '1001');
});

test('community: who plays what is spelled out, escaped, live-refreshed', async () => {
  const t = mk();
  t.db.prepare("UPDATE lan_players SET persona_name = '<i>Zed</i>', current_appid = '7', current_game = 'A & B' WHERE steam_id = ?").run(OTHER_STEAM_ID);
  const text = await (await t.call('GET', '/?page=community')).text();
  const block = text.match(/<!-- fume-playing:start -->[\s\S]*?<!-- fume-playing:end -->/)[0];
  assert.match(block, /<strong>Friendly Tester<\/strong> is playing <strong>Alpha Arena<\/strong>/);
  assert.match(block, /<strong>&lt;i&gt;Zed&lt;\/i&gt;<\/strong> is playing <strong>A &amp; B<\/strong>/);
  assert.match(block, /\/api\/players\.php/);
  t.db.prepare("UPDATE lan_players SET current_appid = '0', current_game = ''").run();
  const idle = (await (await t.call('GET', '/?page=community')).text()).match(/<!-- fume-playing:start -->[\s\S]*?<!-- fume-playing:end -->/)[0];
  assert.ok(!idle.includes('is playing'));
  assert.match(idle, /Nobody on the LAN is in a game/);
});

// ---- chat -----------------------------------------------------------------------

function chatServices() {
  const calls = { send: [], post: [], upload: [] };
  const remote = {
    ...fakeRemote(),
    async postJson(p, body, opts) {
      calls.post.push({ path: p, body, opts });
      return { success: true };
    },
    async upload(p, form, opts) {
      calls.upload.push({ path: p, form, opts });
      return { success: true, url: '/files/abc.png' };
    },
  };
  const beacon = { sendChat: (m) => calls.send.push(m) };
  const push = fakePush();
  return { calls, push, services: { remote, beacon, push } };
}

test('chat_send: method, auth, validation', async () => {
  let t = mk();
  assert.equal((await t.call('GET', '/api/chat_send.php')).status, 405);
  let res = await t.call('POST', '/api/chat_send.php', { message: '   ', to_steam_id: '' });
  assert.equal(res.status, 400);
  assert.deepEqual(await json(res), { success: false, error: 'Empty message' });
  t = mk({ session: false });
  res = await t.call('POST', '/api/chat_send.php', { message: 'x' });
  assert.equal(res.status, 401);
});

test('chat_send: stores row, broadcasts over beacon, mirrors to server, pushes chat', async () => {
  const { calls, push, services } = chatServices();
  const t = mk({ services });
  t.db.prepare("UPDATE users SET vpn_ips = '10.0.0.9, 10.0.0.8;' WHERE id = 1").run();
  settingSet(t.db, 'beacon_port', '47123');
  const res = await t.call('POST', '/api/chat_send.php', { message: ' hi ', to_steam_id: '' });
  const body = await json(res);
  assert.equal(body.success, true);
  const row = t.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(body.id);
  assert.deepEqual(
    [row.from_steam_id, row.from_name, row.to_steam_id, row.message, row.is_read, row.is_outgoing, row.attachment_path],
    [SELF_STEAM_ID, 'Test Persona', '', 'hi', 1, 1, null]
  );
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].port, 47123);
  assert.deepEqual(calls.send[0].targets, ['255.255.255.255', '10.0.0.9', '10.0.0.8']);
  assert.equal(calls.send[0].payload.type, 'fume_chat');
  assert.equal(calls.send[0].payload.message, 'hi');
  assert.equal(calls.send[0].payload.ts, body.timestamp);
  assert.equal(calls.post[0].path, '/api/chat_message');
  assert.equal(calls.post[0].body.client_id, body.id);
  assert.equal(calls.post[0].opts.timeout, 3000);
  assert.equal(push.events[0].type, 'chat');
  assert.equal(push.events[0].data.id, body.id);
});

test('chat_send: direct message targets the lan_players ip (broadcast when unknown)', async () => {
  const { calls, services } = chatServices();
  const t = mk({ services });
  await t.call('POST', '/api/chat_send.php', { message: 'a', to_steam_id: FRIEND_STEAM_ID });
  assert.deepEqual(calls.send[0].targets, ['10.0.0.2']);
  await t.call('POST', '/api/chat_send.php', { message: 'b', to_steam_id: 'nobody' });
  assert.deepEqual(calls.send[1].targets, ['255.255.255.255']);
});

test('chat_send: an empty display name falls back to the account name', async () => {
  const { calls, services } = chatServices();
  const t = mk({ services });
  t.db.prepare("UPDATE users SET persona_name = '' WHERE id = 1").run();
  const { username } = t.db.prepare('SELECT username FROM users WHERE id = 1').get();
  const body = await json(await t.call('POST', '/api/chat_send.php', { message: 'who' }));
  assert.equal(body.from_name, username);
  assert.equal(calls.send[0].payload.from_name, username);
  assert.equal(t.db.prepare('SELECT from_name FROM chat_messages WHERE id = ?').get(body.id).from_name, username);
});

test('profile_update: a blank display name is stored as the account name', async () => {
  const t = mk();
  await t.call('POST', '/api/profile_update.php', { persona_name: '   ' });
  const u = t.db.prepare('SELECT username, persona_name FROM users WHERE id = 1').get();
  assert.equal(u.persona_name, u.username);
});

test('chat_send: works with no services at all', async () => {
  const t = mk();
  const body = await json(await t.call('POST', '/api/chat_send.php', { message: 'solo' }));
  assert.equal(body.success, true);
});

test('chat_send: attachment uploads to server, stores url, no UDP, message defaults to filename', async () => {
  const { calls, services } = chatServices();
  const t = mk({ services });
  const fd = new FormData();
  fd.append('to_steam_id', '');
  fd.append('message', '');
  fd.append('attachment', new File([Buffer.from('PNGDATA')], '../evil name.png', { type: 'image/png' }));
  const res = await t.call('POST', '/api/chat_send.php', fd);
  const body = await json(res);
  assert.equal(body.success, true);
  const row = t.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(body.id);
  assert.equal(row.attachment_path, 'http://srv.invalid:7070/files/abc.png');
  assert.equal(row.attachment_type, 'image/png');
  assert.equal(row.attachment_name, 'evil name.png'.replace(' ', ' '));
  assert.equal(row.message, 'evil name.png');
  assert.equal(calls.upload[0].path, '/api/attachment');
  assert.equal(calls.upload[0].opts.timeout, 30000);
  assert.deepEqual(calls.upload[0].form.fields, { uploader: SELF_STEAM_ID });
  assert.equal(calls.upload[0].form.file.name, 'evil name.png');
  assert.equal(calls.upload[0].form.file.type, 'image/png');
  assert.equal(calls.upload[0].form.file.data.toString(), 'PNGDATA');
  assert.equal(calls.send.length, 0);
  assert.equal(calls.post[0].body.attachment_url, row.attachment_path);
});

test('chat_send: upload failure / no remote -> 500; oversize -> 400', async () => {
  const fd = () => {
    const f = new FormData();
    f.append('message', 'x');
    f.append('attachment', new File([Buffer.from('d')], 'a.bin'));
    return f;
  };
  let t = mk({ services: { remote: { ...fakeRemote(), upload: async () => ({ success: false, error: 'nope' }) } } });
  let res = await t.call('POST', '/api/chat_send.php', fd());
  assert.equal(res.status, 500);
  assert.deepEqual(await json(res), { success: false, error: 'Attachment upload to server failed' });
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM chat_messages').get().c, 2);

  t = mk();
  res = await t.call('POST', '/api/chat_send.php', fd());
  assert.equal(res.status, 500);

  const big = new FormData();
  big.append('attachment', new File([Buffer.alloc(50 * 1024 * 1024 + 1)], 'big.bin'));
  t = mk({ services: chatServices().services });
  res = await t.call('POST', '/api/chat_send.php', big);
  assert.equal(res.status, 400);
  assert.deepEqual(await json(res), { success: false, error: 'File too large (max 50 MB)' });
});

test('chat_send: failing mirror/beacon do not fail the send', async () => {
  const t = mk({
    services: {
      remote: { ...fakeRemote(), postJson: async () => { throw new Error('down'); } },
      beacon: { sendChat: () => { throw new Error('udp'); } },
    },
  });
  const body = await json(await t.call('POST', '/api/chat_send.php', { message: 'ok' }));
  assert.equal(body.success, true);
});

test('chat_delete: removes row, emits chat_delete push; id<=0 -> ok false', async () => {
  const push = fakePush();
  const t = mk({ services: { push } });
  assert.deepEqual(await json(await t.call('GET', '/api/chat_delete.php?id=1')), { ok: true });
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM chat_messages WHERE id = 1').get().c, 0);
  assert.deepEqual(push.events, [{ type: 'chat_delete', data: { id: 1 } }]);
  assert.deepEqual(await json(await t.call('GET', '/api/chat_delete.php?id=0')), { ok: false });
  assert.deepEqual(await json(await t.call('GET', '/api/chat_delete.php')), { ok: false });
});

test('chat_delete: only unlinks attachment files inside the data dir', async () => {
  const t = mk();
  const inside = path.join(DATA, 'legacy-att.bin');
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fume-out-')), 'keep.bin');
  fs.writeFileSync(inside, 'x');
  fs.writeFileSync(outside, 'x');
  t.db.prepare('UPDATE chat_messages SET attachment_path = ? WHERE id = 1').run(inside);
  t.db.prepare('UPDATE chat_messages SET attachment_path = ? WHERE id = 2').run(outside);
  await t.call('GET', '/api/chat_delete.php?id=1');
  await t.call('GET', '/api/chat_delete.php?id=2');
  assert.ok(!fs.existsSync(inside));
  assert.ok(fs.existsSync(outside));
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM chat_messages').get().c, 0);
});

test('chat_attachment: auth, id, 404, redirect, contained local file', async () => {
  let t = mk({ session: false });
  assert.equal((await t.call('GET', '/api/chat_attachment.php?id=1')).status, 401);
  t = mk();
  assert.equal((await t.call('GET', '/api/chat_attachment.php')).status, 400);
  assert.equal((await t.call('GET', '/api/chat_attachment.php?id=999')).status, 404);
  assert.equal((await t.call('GET', '/api/chat_attachment.php?id=1')).status, 404);

  t.db.prepare("UPDATE chat_messages SET attachment_path = 'https://srv.invalid/f/a.png' WHERE id = 1").run();
  const red = await t.call('GET', '/api/chat_attachment.php?id=1');
  assert.equal(red.status, 302);
  assert.equal(red.headers.get('Location'), 'https://srv.invalid/f/a.png');

  const inside = path.join(DATA, 'att.txt');
  fs.writeFileSync(inside, 'hello');
  t.db.prepare("UPDATE chat_messages SET attachment_path = ?, attachment_type = 'text/plain', attachment_name = 'a\"b.txt' WHERE id = 2").run(inside);
  const ok = await t.call('GET', '/api/chat_attachment.php?id=2');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Content-Type'), 'text/plain');
  assert.equal(ok.headers.get('Content-Disposition'), 'inline; filename="ab.txt"');
  assert.equal(ok.headers.get('Content-Length'), '5');
  assert.equal(await ok.text(), 'hello');

  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fume-out-')), 'secret.txt');
  fs.writeFileSync(outside, 'secret');
  t.db.prepare('UPDATE chat_messages SET attachment_path = ? WHERE id = 2').run(outside);
  assert.equal((await t.call('GET', '/api/chat_attachment.php?id=2')).status, 404);
});

test('chat_stream: auth, broadcast vs with filter, since', async () => {
  let t = mk({ session: false });
  assert.equal((await t.call('GET', '/api/chat_stream.php')).status, 401);
  t = mk();
  const q = (s) => t.call('GET', '/api/chat_stream.php' + s).then(json);
  let b = await q('?since=0');
  assert.deepEqual(b, { messages: [], since: 0 });
  b = await q(`?since=0&with=${FRIEND_STEAM_ID}`);
  assert.deepEqual(b.messages.map((m) => m.id), [1, 2]);
  assert.equal(b.since, 1700000020);
  assert.deepEqual(Object.keys(b.messages[0]).sort(), [
    'attachment_name', 'attachment_type', 'from_name', 'from_steam_id', 'id', 'is_outgoing', 'message', 'timestamp', 'to_steam_id',
  ]);
  t.db.prepare("INSERT INTO chat_messages (from_steam_id, from_name, to_steam_id, message, timestamp) VALUES ('s', 'S', 'gbe_broadcast', 'bc', 1700000030)").run();
  b = await q('?since=1700000000');
  assert.deepEqual(b.messages.map((m) => m.message), ['bc']);
  b = await q(`?since=1700000025&with=${FRIEND_STEAM_ID}`);
  assert.deepEqual(b, { messages: [], since: 1700000025 });
});

test('gbe_event route: 405 on non-POST, dispatches to gbeEvent with push', async () => {
  const push = fakePush();
  const t = mk({ session: false, services: { push } });
  assert.equal((await t.call('GET', '/api/gbe_event.php')).status, 405);
  const res = await t.call('POST', '/api/gbe_event.php', { type: 'chat', from_steam_id: FRIEND_STEAM_ID, message: 'yo' });
  const body = await json(res);
  assert.equal(body.ok, true);
  assert.ok(body.id > 0);
  assert.ok(push.events.some((e) => e.type === 'gbe_chat'));
  assert.deepEqual(await json(await t.call('POST', '/api/gbe_event.php', { type: 'zzz' })), { ok: false, error: 'Unknown type: zzz' });
});

test('exit: 401 without auth; quits the app after responding', async () => {
  let quits = 0;
  let t = mk({ session: false, services: { app: { quit: () => quits++ } } });
  assert.equal((await t.call('GET', '/api/exit.php')).status, 401);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(quits, 0);

  t = mk({ services: { app: { quit: () => quits++ } } });
  const res = await t.call('GET', '/api/exit.php');
  assert.deepEqual(await json(res), { success: true });
  assert.equal(quits, 0, 'quit is deferred until after the response');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(quits, 1);

  t = mk();
  assert.deepEqual(await json(await t.call('GET', '/api/exit.php')), { success: true });
});

test('pages: downloads/friends/chat/community render', async () => {
  const t = mk();
  for (const p of ['downloads', 'friends', 'chat', 'community']) {
    const res = await t.call('GET', `/?page=${p}`);
    assert.equal(res.status, 200);
  }
  const text = await (await t.call('GET', '/?page=chat&with=%3Cx%3E&name=N')).text();
  assert.match(text, /window\.__chatInitWith = "<x>"|window\.__chatInitWith = "\\u003Cx\\u003E"|__chatInitWith/);
});

test('unread messages are counted and read per conversation', async () => {
  const { db, call } = mk();
  db.prepare('DELETE FROM chat_messages').run();
  const add = db.prepare('INSERT INTO chat_messages (from_steam_id, from_name, to_steam_id, message, timestamp, is_read, is_outgoing) VALUES (?, ?, ?, ?, ?, 0, 0)');
  add.run('2', 'b', '1', 'hi', 10);
  add.run('3', 'c', '1', 'yo', 11);
  add.run('2', 'b', '', 'all', 12);
  assert.deepEqual((await (await call('GET', '/api/chat_unread.php')).json()).by, { '': 1, 2: 1, 3: 1 });
  assert.deepEqual((await (await call('POST', '/api/chat_unread.php?with=2')).json()).by, { '': 1, 3: 1 });
  assert.equal((await (await call('POST', '/api/chat_unread.php?with=')).json()).unread, 1);
});
