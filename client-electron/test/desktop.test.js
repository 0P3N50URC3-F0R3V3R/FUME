'use strict';

// Main-process behaviour that used to live inline in main.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-desk-'));

const { createTrayState, createOverlayHotkey, createCloseBehavior, exitWarning } = require('../core/desktop');
const { createUnreadWatcher } = require('../core/unread');
const { guardContents, classifyUrl } = require('../core/navguard');
const { fetchAttachment, saveAttachment } = require('../core/attachment');
const { createMessageHandler } = require('../core/messages');
const { rotateLog, guardStartup } = require('../core/startup');
const { gbeEvent } = require('../core/gbe_events');
const { createRemote } = require('../net/remote');
const { mk } = require('./helpers/harness');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('tray: icon follows window visibility and flashes while unread', async () => {
  const icons = [];
  const tray = createTrayState({ setIcon: (n) => icons.push(n), flashMs: 10 });
  tray.setVisible(false);
  tray.setVisible(true);
  assert.deepEqual(icons, ['ok', 'normal']);
  icons.length = 0;
  tray.setUnread(true);
  tray.setUnread(true);
  await sleep(150);
  assert.ok(icons.includes('warning') && icons.includes('normal'), icons.join());
  tray.setUnread(false);
  assert.equal(icons.at(-1), 'normal');
  const n = icons.length;
  await sleep(40);
  assert.equal(icons.length, n);
  tray.setUnread(true);
  tray.stop();
  const m = icons.length;
  await sleep(40);
  assert.equal(icons.length, m);
});

test('unread: follows notification pushes and the notif_stream drain, no server involved', async () => {
  const states = [];
  const sent = [];
  let watcher;
  const { db, call } = mk({ services: { unread: { refresh: () => watcher.refresh() } } });
  db.prepare('UPDATE notifications SET is_read = 1').run();
  watcher = createUnreadWatcher({ db, push: { emit: (t, d) => sent.push([t, d]) }, onChange: (u) => states.push(u) });
  watcher.refresh();
  gbeEvent(db, { type: 'chat', from_steam_id: '42', message: 'hi', from_ip: '10.0.0.1' }, { push: watcher.push });
  assert.ok(sent.some(([t]) => t === 'notification'));
  assert.deepEqual(states, [false, true]);
  await call('GET', '/api/notif_stream.php');
  assert.deepEqual(states, [false, true, false]);
  watcher.push.emit('chat', {});
  assert.equal(states.length, 3);
});

function fakeShortcut() {
  const reg = new Map();
  return {
    reg,
    register: (k, fn) => {
      if (k === 'bad') throw new Error('invalid accelerator');
      reg.set(k, fn);
      return true;
    },
    unregisterAll: () => reg.clear(),
  };
}

test('overlay hotkey: re-registers, tolerates bad input, toggles the window', () => {
  const gs = fakeShortcut();
  const calls = [];
  let shown = false;
  const win = {
    isVisible: () => shown,
    isFocused: () => shown,
    setAlwaysOnTop: (...a) => calls.push(['top', ...a]),
    show: () => { shown = true; },
    hide: () => { shown = false; },
    focus: () => calls.push(['focus']),
  };
  const hotkey = createOverlayHotkey({ globalShortcut: gs, getWindow: () => win });
  hotkey.register('F9');
  hotkey.register('F10');
  assert.deepEqual([...gs.reg.keys()], ['F10']);
  gs.reg.get('F10')();
  assert.equal(shown, true);
  assert.deepEqual(calls[0], ['top', true, 'screen-saver']);
  gs.reg.get('F10')();
  assert.equal(shown, false);
  assert.deepEqual(calls.at(-1), ['top', false]);
  hotkey.register('bad');
  hotkey.register('');
  assert.equal(gs.reg.size, 0);
});

test('close behaviour: tray hides, exit quits, quitting never blocks', () => {
  let quits = 0;
  let hidden = 0;
  let prevented = 0;
  const win = { hide: () => hidden++, setAlwaysOnTop: (on) => assert.equal(on, false) };
  const ev = { preventDefault: () => prevented++ };
  const c = createCloseBehavior({ quit: () => quits++ });
  c.onWindowClose(ev, win);
  c.requestClose(win);
  assert.deepEqual([quits, hidden, prevented], [0, 2, 1]);
  c.set('exit');
  c.onWindowClose(ev, win);
  c.requestClose(win);
  assert.deepEqual([quits, hidden, prevented], [2, 2, 1]);
  c.set('anything else');
  c.markQuitting();
  c.onWindowClose(ev, win);
  assert.deepEqual([quits, hidden, prevented], [2, 2, 1]);
});

test('a real exit while uploading asks first, once; hiding to the tray does not', async () => {
  let quits = 0;
  let hidden = 0;
  let prevented = 0;
  let uploading = true;
  const asked = [];
  const win = { hide: () => hidden++, setAlwaysOnTop() {} };
  const ev = { preventDefault: () => prevented++ };
  const c = createCloseBehavior({ quit: () => quits++, busy: () => uploading, confirm: () => new Promise((r) => asked.push(r)) });
  c.onWindowClose(ev, win);
  assert.deepEqual([quits, hidden, prevented, asked.length], [0, 1, 1, 0]);
  c.set('exit');
  c.onWindowClose(ev, win);
  c.requestClose(win);
  c.exit();
  assert.deepEqual([quits, prevented, asked.length], [0, 2, 1]);
  asked[0](false);
  await new Promise(setImmediate);
  assert.equal(quits, 0);
  c.exit();
  asked[1](true);
  await new Promise(setImmediate);
  assert.equal(quits, 1);
  uploading = false;
  c.exit();
  assert.deepEqual([quits, asked.length], [2, 2]);
});

test('the exit question names what would be stopped', () => {
  assert.equal(exitWarning(false, false), null);
  assert.equal(exitWarning(true, false).message, 'An upload is still running');
  assert.equal(exitWarning(false, true).message, 'A download is still running');
  assert.match(exitWarning(false, true).detail, /continues when FUME starts again/);
  assert.equal(exitWarning(true, true).message, 'An upload and a download are still running');
  const source = require('node:fs').readFileSync(require.resolve('../core/uilang'), 'utf8');
  for (const w of [exitWarning(true, false), exitWarning(false, true), exitWarning(true, true)]) {
    for (const text of [w.message, w.detail]) assert.ok(source.includes(`'${text}': `), text);
  }
});

test('navigation guard: only fume://app/ navigates; http(s) goes to the browser; the rest is blocked', () => {
  assert.equal(classifyUrl('fume://app/?page=library'), 'app');
  assert.equal(classifyUrl('https://example.com/'), 'external');
  for (const u of ['fume://apple/', 'fume://other/', 'file:///c:/x', 'about:blank', 'javascript:1', 'steam://run/1', '', undefined]) {
    assert.equal(classifyUrl(u), 'blocked', String(u));
  }
  const handlers = {};
  let openHandler;
  const opened = [];
  guardContents(
    { on: (n, fn) => { handlers[n] = fn; }, setWindowOpenHandler: (fn) => { openHandler = fn; } },
    { openExternal: (u) => opened.push(u), popupOptions: (size) => ({ ...size, frame: true }) }
  );
  for (const name of ['will-navigate', 'will-redirect']) {
    for (const [url, stop] of [['fume://app/x', false], ['http://e.test/', true], ['file:///c:/', true]]) {
      let prevented = false;
      handlers[name]({ preventDefault: () => { prevented = true; } }, url);
      assert.equal(prevented, stop, name + ' ' + url);
    }
  }
  assert.deepEqual(opened, ['http://e.test/', 'http://e.test/']);
  assert.deepEqual(openHandler({ url: 'fume://app/?popup=1', features: 'width=300,height=400' }), {
    action: 'allow', outlivesOpener: true, overrideBrowserWindowOptions: { width: 300, height: 400, frame: true },
  });
  assert.deepEqual(openHandler({ url: 'fume://app/', features: '' }).overrideBrowserWindowOptions, { width: 460, height: 560, frame: true });
  assert.deepEqual(openHandler({ url: 'https://e.test/2', features: '' }), { action: 'deny' });
  assert.deepEqual(openHandler({ url: 'file:///c:/', features: '' }), { action: 'deny' });
  assert.deepEqual(opened.slice(2), ['https://e.test/2']);
});

function attachmentWorld(storedPath) {
  const w = mk();
  const id = Number(
    w.db
      .prepare("INSERT INTO chat_messages (message, attachment_path, attachment_type, attachment_name) VALUES ('a', ?, 'text/plain', 'a.txt')")
      .run(storedPath).lastInsertRowid
  );
  return { ...w, url: '/api/chat_attachment.php?id=' + id };
}

test('Save As: a server-hosted attachment is fetched through the 302 of the in-app route', async () => {
  const { app, url } = attachmentWorld('http://srv.test:7070/uploads/a.txt');
  const asked = [];
  const remote = { getBuffer: async (u) => { asked.push(u); return Buffer.from('payload'); } };
  assert.equal(String(await fetchAttachment({ url, app, remote })), 'payload');
  assert.deepEqual(asked, ['http://srv.test:7070/uploads/a.txt']);
});

test('Save As: real server round trip through remote.getBuffer', async (t) => {
  const http = require('node:http');
  const srv = http.createServer((_q, r) => r.end('from-server'));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { app, db, url } = attachmentWorld(`http://127.0.0.1:${srv.address().port}/uploads/a.txt`);
  db.prepare("INSERT INTO app_settings (key, value) VALUES ('server_url', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(`http://127.0.0.1:${srv.address().port}`);
  const remote = createRemote({ db, WebSocketImpl: class { on() {} terminate() {} } });
  t.after(() => { remote.stop(); srv.close(); });
  assert.equal(String(await fetchAttachment({ url, app, remote })), 'from-server');
});

test('Save As: local files, absolute URLs and failures', async () => {
  const local = path.join(process.env.FUME_DATA_DIR, 'att.txt');
  fs.writeFileSync(local, 'local-bytes');
  const { app, url } = attachmentWorld(local);
  const remote = { getBuffer: async (u) => (u === 'https://x.test/f' ? Buffer.from('abs') : null) };
  assert.equal(String(await fetchAttachment({ url, app, remote })), 'local-bytes');
  assert.equal(String(await fetchAttachment({ url: 'https://x.test/f', app, remote })), 'abs');
  await assert.rejects(fetchAttachment({ url: 'https://x.test/missing', app, remote }), /download failed/);
  await assert.rejects(fetchAttachment({ url: '/api/chat_attachment.php?id=999', app, remote }), /HTTP 404/);
  await assert.rejects(fetchAttachment({ url: 'file:///c:/windows/win.ini', app, remote }), /Unsupported/);
  const redirecting = { fetch: async () => new Response(null, { status: 302, headers: { Location: 'fume://app/?page=login' } }) };
  await assert.rejects(fetchAttachment({ url: '/x', app: redirecting, remote }), /HTTP 302/);
});

test('Save As: writes the chosen file; cancel writes nothing', async () => {
  const out = path.join(process.env.FUME_DATA_DIR, 'saved.bin');
  const remote = { getBuffer: async () => Buffer.from('z') };
  const dialog = { showSaveDialog: async () => ({ canceled: true }) };
  await saveAttachment({ dialog, window: null, app: null, remote, url: 'http://a/b', filename: 'b' });
  assert.equal(fs.existsSync(out), false);
  dialog.showSaveDialog = async (_w, o) => {
    assert.equal(o.defaultPath, 'b');
    return { canceled: false, filePath: out };
  };
  await saveAttachment({ dialog, window: null, app: null, remote, url: 'http://a/b', filename: 'b' });
  assert.equal(fs.readFileSync(out, 'utf8'), 'z');
});

test('renderer messages reach the matching service or window action', () => {
  const log = [];
  const rec = (n) => (...a) => log.push([n, ...a]);
  let maximized = false;
  const win = {
    minimize: rec('min'),
    maximize: () => { maximized = true; },
    unmaximize: () => { maximized = false; },
    isMaximized: () => maximized,
  };
  const handle = createMessageHandler({
    services: {
      remote: { setUrl: rec('url'), refreshStore: rec('store'), refreshNews: rec('news') },
      gbe: { sendChat: rec('chat'), sendInvite: rec('invite') },
    },
    getWindow: () => win,
    hotkey: { register: rec('hotkey') },
    closing: { set: rec('close-behavior'), requestClose: rec('close') },
    download: rec('download'),
  });
  for (const m of [
    { type: 'set_server_url', url: 'http://a' },
    { type: 'set_server_url' },
    { type: 'set_overlay_hotkey', hotkey: ' F8 ' },
    { type: 'set_overlay_hotkey' },
    { type: 'set_close_behavior', behavior: 'exit' },
    { type: 'window_minimize' },
    { type: 'window_close' },
    { type: 'download_attachment', url: '/u', filename: 'f' },
    { type: 'download_attachment', url: '/u' },
    { type: 'refresh_store' },
    { type: 'refresh_news' },
    { type: 'gbe_send_chat', to_steam_id: '1', message: 'm', to_ip: 'ip' },
    { type: 'gbe_send_invite', to_steam_id: '1', lobby_id: '2', to_ip: 'ip' },
    { type: 'gbe_send_chat', to_steam_id: '1' },
  ]) handle(m);
  assert.deepEqual(log, [
    ['url', 'http://a'], ['hotkey', 'F8'], ['hotkey', ''], ['close-behavior', 'exit'], ['min'], ['close', win],
    ['download', '/u', 'f'], ['store'], ['news'], ['chat', '1', 'm', 'ip'], ['invite', '1', '2', 'ip'],
  ]);
  handle({ type: 'window_maximize' });
  assert.equal(maximized, true);
  handle({ type: 'window_maximize' });
  assert.equal(maximized, false);
});

test('rotateLog renames the previous fume.log and is a no-op without one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-rot-'));
  rotateLog(dir);
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.writeFileSync(path.join(dir, 'fume.log'), 'old');
  rotateLog(dir, new Date('2026-01-02T03:04:05Z'));
  assert.deepEqual(fs.readdirSync(dir), ['fume_2026-01-02-03-04-05.log']);
});

test('guardStartup: a failing start is logged, shown and quits', async () => {
  const seen = [];
  const io = { showError: (t, m) => seen.push(['show', t, m]), quit: () => seen.push(['quit']) };
  await guardStartup(async () => {}, io);
  assert.deepEqual(seen, []);
  await guardStartup(async () => { throw new Error('db is broken'); }, io);
  assert.equal(seen[0][1], 'FUME could not start');
  assert.match(seen[0][2], /db is broken/);
  assert.deepEqual(seen[1], ['quit']);
  assert.match(fs.readFileSync(path.join(process.env.FUME_DATA_DIR, 'fume.log'), 'utf8'), /ERROR: startup failed: Error: db is broken/);
});

test('popup with no page of its own falls back to the library body', async () => {
  const { call } = mk();
  for (const page of ['bogus']) {
    const res = await call('GET', `/?page=${page}&popup=1`);
    assert.equal(res.status, 200, page);
    const body = await res.text();
    assert.ok(body.includes(`data-page="${page}"`) && body.includes('library-grid'), page);
  }
  assert.ok(!(await (await call('GET', '/?page=friends&popup=1')).text()).includes('friends.js'));
});

test('settings_save applies the overlay hotkey and close behavior; the later IPC message is harmless', async () => {
  const active = new Map();
  const globalShortcut = {
    unregisterAll: () => active.clear(),
    register: (a, fn) => (active.has(a) ? false : (active.set(a, fn), true)),
  };
  const hotkey = createOverlayHotkey({ globalShortcut, getWindow: () => null });
  let quits = 0;
  const closing = createCloseBehavior({ quit: () => quits++ });
  const services = { desktop: { hotkey, closing } };
  const { call } = mk({ services });
  const save = async (body) => (await (await call('POST', '/api/settings_save.php', body)).json()).success;

  assert.equal(await save({ fume_overlay_hotkey: ' F8 ', close_behavior: 'exit' }), true);
  assert.deepEqual([...active.keys()], ['F8']);
  closing.requestClose(null);
  assert.equal(quits, 1);

  const handle = createMessageHandler({ services, hotkey, closing, getWindow: () => null });
  handle({ type: 'set_overlay_hotkey', hotkey: 'F8' });
  handle({ type: 'set_close_behavior', behavior: 'exit' });
  assert.deepEqual([...active.keys()], ['F8']);

  assert.equal(await save({ theme: 'dark' }), true);
  assert.deepEqual([...active.keys()], ['F8']);
  closing.requestClose(null);
  assert.equal(quits, 2);

  assert.equal(await save({ fume_overlay_hotkey: '', close_behavior: 'tray' }), true);
  assert.equal(active.size, 0);
  closing.requestClose(null);
  assert.equal(quits, 2);

  assert.equal((await call('POST', '/api/settings_save.php', { fume_overlay_hotkey: 'F9', server_url: 'ftp://x' })).status, 400);
  assert.equal(active.size, 0, 'a rejected save applies nothing');

  const bare = mk();
  assert.equal((await (await bare.call('POST', '/api/settings_save.php', { fume_overlay_hotkey: 'F8', close_behavior: 'exit' })).json()).success, true);
});

test('main.js exposes the hotkey and close behavior to the API handlers', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /services\.desktop\s*=\s*\{\s*hotkey,\s*closing\s*\}/);
});

test('developer shortcuts: free in a checkout, packaged only with dev_mode on', () => {
  const { handleDevShortcut } = require('../core/desktop');
  const run = (packaged, dev) => {
    const done = [];
    const wc = { toggleDevTools: () => done.push('tools'), reload: () => done.push('reload') };
    const opts = { packaged, devMode: () => dev };
    handleDevShortcut(wc, { type: 'keyDown', control: true, shift: true, key: 'I' }, opts);
    handleDevShortcut(wc, { type: 'keyDown', key: 'F5' }, opts);
    handleDevShortcut(wc, { type: 'keyUp', key: 'F5' }, opts);
    return done;
  };
  assert.deepEqual(run(false, false), ['tools', 'reload']);
  assert.deepEqual(run(true, true), ['tools', 'reload']);
  assert.deepEqual(run(true, false), []);
});

test('tray menu lists the given games first and each entry does its own thing', () => {
  const { trayTemplate } = require('../core/desktop');
  const calls = [];
  const note = (what) => (arg) => calls.push([what, arg]);
  const menu = trayTemplate({ games: [{ appid: '7', name: 'Cut & Run' }], show: note('show'), open: note('open'), launch: note('launch'), quit: note('quit') });
  assert.equal(menu[0].label, 'Cut && Run');
  menu[0].click();
  menu.find((i) => i.label === 'Black Market').click();
  assert.deepEqual(calls, [['launch', '7'], ['open', 'store']]);
  assert.equal(menu.at(-1).label, 'Exit FUME');
  assert.equal(trayTemplate({ games: [] })[0].label, 'Open FUME');
  calls.length = 0;
  const labels = menu.map((i) => i.label);
  assert.equal(labels.indexOf('Profile') + 1, labels.indexOf('Settings'));
  menu.find((i) => i.label === 'Profile').click();
  menu.find((i) => i.label === 'Settings').click();
  assert.deepEqual(calls, [['open', 'profile'], ['open', 'settings']]);
});

test('the friends window cannot be maximised and a second chat is offset from the first', () => {
  const { popupId, popupPlacement } = require('../core/windowstate');
  assert.equal(popupId('fume://app/?page=chat&popup=1&with=42&name=a'), popupId('fume://app/?page=chat&popup=1&with=42&name=b'));
  const friends = popupPlacement('fume://app/?page=friends&popup=1', { x: 1, y: 2, width: 300, height: 600, maximized: true }, []);
  assert.equal(friends.maximizable, false);
  assert.equal('maximized' in friends, false);
  const second = popupPlacement('fume://app/?page=chat&popup=1&with=43', null, [['chat|42', { x: 100, y: 50 }]]);
  assert.deepEqual([second.x, second.y], [130, 80]);
});
