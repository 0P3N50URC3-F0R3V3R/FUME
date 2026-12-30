'use strict';

// Smoke run of the real app (main.js) in real Electron against a THROWAWAY data dir:
//   FUME_DATA_DIR=<temp>/data npx electron scripts/smoke-app.js
// SMOKE_BROKEN=1 corrupts the temp database first and checks that the failed start is shown and quits.
// Nothing may reach the desktop: crashes print and exit, dialogs/tray/hotkey/external browser are stubbed,
// windows stay hidden, and the LAN sockets are moved off the real ports.
process.on('uncaughtException', (e) => { console.log('SMOKE FATAL ' + ((e && e.stack) || e)); process.exit(1); });
process.on('unhandledRejection', (e) => { console.log('SMOKE FATAL ' + ((e && e.stack) || e)); process.exit(1); });
setTimeout(() => { console.log('SMOKE FATAL watchdog timeout'); process.exit(1); }, 150000);

const fs = require('node:fs');
const path = require('node:path');
const dgram = require('node:dgram');
const Module = require('node:module');
const { execFile } = require('node:child_process');
const electron = require('electron');

const BEACON_PORT = 47997;
const GBE_PORT = 47998;
const HOTKEY = 'Ctrl+Alt+Shift+F11';

const root = path.join(__dirname, '..');
const dataDir = process.env.FUME_DATA_DIR && path.resolve(process.env.FUME_DATA_DIR);
const realData = path.join(root, 'data').toLowerCase();
if (!dataDir || (dataDir.toLowerCase() + path.sep).startsWith(realData + path.sep)) {
  console.log('SMOKE FATAL set FUME_DATA_DIR to a throwaway directory');
  process.exit(1);
}
const BROKEN = process.env.SMOKE_BROKEN === '1';
const { app, BrowserWindow, dialog } = electron;
app.setPath('userData', path.join(path.dirname(dataDir), 'userData'));

const log = (k, v) => console.log(`SMOKE ${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
const failures = [];
const check = (name, ok, detail) => {
  log((ok ? 'ok   ' : 'FAIL ') + name, detail === undefined ? '' : detail);
  if (!ok) failures.push(name);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- stubs ----------------------------------------------------------------------------------------
const seen = { errorBoxes: [], external: [], shortcuts: new Map(), trayPaints: 0, trayDestroyed: false, trayMenu: null, trayOpen: null, saveTo: null, pickDir: null };
const fakes = {
  Tray: class {
    setImage() { seen.trayPaints++; }
    setToolTip() {}
    popUpContextMenu(m) { seen.trayMenu = m.items.map((i) => i.label || i.type); }
    on(event, fn) { if (event === 'right-click') seen.trayOpen = fn; }
    destroy() { seen.trayDestroyed = true; }
  },
  globalShortcut: {
    register: (k, fn) => { seen.shortcuts.set(k, fn); return true; },
    unregisterAll: () => seen.shortcuts.clear(),
  },
  shell: { openExternal: async (u) => { seen.external.push(u); } },
  dialog: {
    showErrorBox: (title, message) => { seen.errorBoxes.push([title, message]); log('showErrorBox (stubbed)', [title, message]); },
    showOpenDialog: async () => (seen.pickDir ? { canceled: false, filePaths: [seen.pickDir] } : { canceled: true, filePaths: [] }),
    showSaveDialog: async () => (seen.saveTo ? { canceled: false, filePath: seen.saveTo } : { canceled: true }),
  },
};
dialog.showErrorBox = fakes.dialog.showErrorBox;
const proxy = new Proxy({}, { get: (_t, k) => (Object.hasOwn(fakes, k) ? fakes[k] : electron[k]) });
const load = Module._load;
Module._load = function (request, ...rest) {
  return request === 'electron' ? proxy : load.call(this, request, ...rest);
};
BrowserWindow.prototype.show = function () {};
BrowserWindow.prototype.focus = function () {};
const navguard = require('../core/navguard');
const guard = navguard.guardContents;
navguard.guardContents = (wc, o) => guard(wc, { ...o, popupOptions: (s) => ({ ...o.popupOptions(s), show: false }) });
const gbe = require('../net/gbe');
const startGbe = gbe.startGbe;
gbe.startGbe = (o) => startGbe({ ...o, port: GBE_PORT });

// ---- temp database ---------------------------------------------------------------------------------
const dbFile = path.join(dataDir, 'fume.db');
let versionBefore = null;
let appid = '';
if (BROKEN) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(dbFile, 'this is not a database, '.repeat(200));
} else {
  // Raw writes only: the migration (and its backup) must be done by the app itself.
  const Database = require('better-sqlite3');
  const db = new Database(dbFile);
  versionBefore = db.pragma('user_version', { simple: true });
  const set = db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const findUser = () => db.prepare('SELECT id FROM users ORDER BY is_active DESC, id LIMIT 1').get();
  if (!findUser()) {
    db.exec("INSERT INTO users (username, password_hash, steam_id, persona_name, is_active) VALUES ('smoke', 'x', '76561197960265729', 'Smoke', 1)");
  }
  const user = findUser();
  if (!db.prepare('SELECT 1 FROM games LIMIT 1').get()) {
    db.exec("INSERT INTO games (appid, name) VALUES ('9001', 'Smoke Game')");
  }
  set.run('server_url', '');
  set.run('ui_language', 'en');
  set.run('beacon_port', String(BEACON_PORT));
  set.run('fume_overlay_hotkey', HOTKEY);
  set.run('close_behavior', 'tray');
  set.run('session_user_id', String(user.id));
  db.prepare("DELETE FROM app_settings WHERE key = 'running_sessions'").run();
  db.prepare("UPDATE downloads SET status = 'canceled' WHERE status NOT IN ('complete','canceled','error')").run();
  db.prepare('UPDATE notifications SET is_read = 1').run();
  const g = db.prepare('SELECT appid FROM games ORDER BY id LIMIT 1').get();
  appid = String(g.appid);
  db.prepare("INSERT OR REPLACE INTO games (appid, name, install_path, exe_path) VALUES ('smoke-gone', 'Smoke Gone', ?, ?)")
    .run(path.join(dataDir, 'gone'), path.join(dataDir, 'gone', 'gone.exe'));
  const described = db.prepare('INSERT OR REPLACE INTO games (appid, name, description) VALUES (?, ?, ?)');
  described.run('smoke-hostile', 'Smoke Hostile', '<p style="position:fixed" onclick="window.PWNED=1">kept <b>bold</b></p><script>window.PWNED=1</script><img src=x onerror="window.PWNED=1">'
    + '<a href="javascript:window.PWNED=1">js</a><a href="https://desc.smoke.invalid/" target="_top">web</a><style>body{display:none}</style><iframe src="https://frame.smoke.invalid/"></iframe><svg><a href="https://svg.invalid/">s</a></svg>');
  described.run('smoke-plain', 'Smoke Plain', 'First line\nSecond <name> line');
  const shots = path.join(dataDir, 'games', appid, 'images');
  fs.mkdirSync(shots, { recursive: true });
  fs.copyFileSync(path.join(root, 'www', 'assets', 'img', 'default_cover.png'), path.join(shots, 'screenshot1.png'));
  db.close();
  log('db-before', { user_version: versionBefore, game: appid });
}

app.on('quit', () => {
  if (BROKEN) {
    check('startup failure shown', seen.errorBoxes.length === 1 && seen.errorBoxes[0][0] === 'FUME could not start', seen.errorBoxes);
    check('startup failure logged', /ERROR: startup failed:/.test(fs.readFileSync(path.join(dataDir, 'fume.log'), 'utf8')));
  } else {
    check('quit: tray destroyed', seen.trayDestroyed);
    check('quit: global shortcuts unregistered', seen.shortcuts.size === 0);
  }
  log('RESULT', failures.length ? 'FAIL ' + failures.join('; ') : 'PASS');
  if (failures.length) process.exitCode = 1;
});

require('../main.js');
if (BROKEN) return;

// ---- driver ----------------------------------------------------------------------------------------
const run = (cmd, args) => new Promise((resolve, reject) => execFile(cmd, args, { windowsHide: true, maxBuffer: 1 << 26 }, (e, out) => (e ? reject(e) : resolve(out))));

async function processReport() {
  const json = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress']);
  const all = JSON.parse(json);
  const tree = new Set([process.pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of all) if (tree.has(p.ParentProcessId) && !tree.has(p.ProcessId)) { tree.add(p.ProcessId); grew = true; }
  }
  const names = all.filter((p) => tree.has(p.ProcessId)).map((p) => p.Name + ':' + p.ProcessId);
  const sockets = (await run('netstat', ['-ano'])).split(/\r?\n/).map((l) => l.trim())
    .filter((l) => /^(TCP|UDP)/.test(l) && tree.has(Number(l.split(/\s+/).pop())));
  log('process-tree', names);
  for (const l of sockets) log('netstat', l.replace(/\s+/g, ' '));
  check('no TCP LISTEN owned by the app', !sockets.some((l) => l.startsWith('TCP') && l.includes('LISTENING')));
  check('no php process', !all.some((p) => /^php/i.test(p.Name)), all.filter((p) => /^php/i.test(p.Name)));
}

app.whenReady().then(async () => {
  let win;
  for (let i = 0; i < 150 && !(win = BrowserWindow.getAllWindows()[0]); i++) await sleep(100);
  if (!win) throw new Error('no window');
  const wc = win.webContents;
  let current = 'startup';
  const errors = [];
  const watch = (contents) => contents.on('console-message', (_e, level, message, line, source) => {
    // Parsing the hostile description reports its inline handlers as blocked; nothing is ever attached to the page.
    if (current.endsWith('smoke-hostile') && message.includes('inline event handler')) log('console-expected', current);
    else if (level >= 3) errors.push(`[${current}] ${message} (${source}:${line})`);
    else if (level === 2) log('console-warning', `[${current}] ${message}`);
  });
  watch(wc);
  app.on('web-contents-created', (_e, c) => watch(c));
  let status = 0;
  wc.on('did-navigate', (_e, _url, code) => { status = code; });
  if (wc.isLoading()) await new Promise((r) => wc.once('did-finish-load', r));
  await sleep(500);

  const js = (code) => wc.executeJavaScript(code);
  const visit = async (query, expect, settle = 900) => {
    current = query;
    status = 0;
    const before = errors.length;
    await wc.loadURL('fume://app/?' + query);
    await sleep(settle);
    const marker = await js(`!!document.querySelector(${JSON.stringify(expect)})`);
    const final = wc.getURL();
    check('page ' + query, status === 200 && marker && errors.length === before && final === 'fume://app/?' + query,
      { status, marker, errors: errors.slice(before), final: final === 'fume://app/?' + query ? undefined : final });
  };

  const body = (p) => `body[data-page="${p}"]`;
  const layout = () => js(`(() => { const q = (s) => document.querySelector(s); const box = (s) => q(s).getBoundingClientRect();
    const d = box('#game-description'); const side = box('.fume-game-side'); const columns = box('.fume-game-columns');
    return { beside: q('#game-description').parentElement === q('.fume-game-main'), after: q('.fume-game-columns').nextElementSibling === q('#game-description'),
      left: d.right <= side.left, level: Math.abs(d.top - side.top) < 1, below: d.top >= columns.bottom, cover: Math.round(box('#game-cover').width), width: Math.round(d.width) }; })()`);
  await visit('page=library', body('library') + ' #library-grid');
  await visit('page=game&appid=' + encodeURIComponent(appid), body('game') + ' #game-page', 2000);
  await js("document.querySelector('.fume-shot:not(.fume-shot-video)')?.click(); document.getElementById('game-stage-shot')?.click(); 0");
  await sleep(300);
  check('cached screenshot is shown and opens full size', await js("(() => { const i = document.getElementById('game-shot-full'); return i.naturalWidth > 0 && i.getBoundingClientRect().height > 0; })()"));
  const errorsBefore = errors.length;
  // Only the state: a hidden window runs no animation frames.
  const cover3d = await js(`(() => { const img = document.getElementById('game-cover'); const r = img.getBoundingClientRect();
    img.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: r.x + r.width * 0.8, clientY: r.y + r.height / 2 }));
    return { state: window.fumeCover3d.state, canvases: document.querySelectorAll('.fume-parallax').length }; })()`);
  await sleep(300);
  check('the 3D cover effect attaches or falls back without errors',
    (cover3d.state === 'active' && cover3d.canvases === 1) || (cover3d.state === 'fallback' && cover3d.canvases === 0) || cover3d.state === 'off', { ...cover3d, errors: errors.slice(errorsBefore) });
  check('and logs nothing', errors.length === errorsBefore, errors.slice(errorsBefore));
  const withMedia = await layout();
  check('with media the description stays below the columns', withMedia.after && withMedia.below && !withMedia.beside, withMedia);
  await visit('page=game&appid=smoke-hostile', body('game') + ' #game-description b', 2000);
  const hostile = await js(`(() => { const d = document.getElementById('game-description'); const all = [...d.querySelectorAll('*')];
    return { tags: all.map((e) => e.localName), attributes: all.flatMap((e) => [...e.attributes].map((a) => a.name + '=' + a.value)), text: d.textContent, ran: window.PWNED === 1 }; })()`);
  check('a hostile description is rebuilt from allowed elements only', JSON.stringify(hostile) === JSON.stringify({
    tags: ['p', 'b', 'a'], attributes: ['href=https://desc.smoke.invalid/'], text: 'kept boldjsweb', ran: false }), hostile);
  await js("document.querySelector('#game-description a').click(); 0");
  await sleep(500);
  check('a description link opens outside the app', seen.external.join() === 'https://desc.smoke.invalid/' && wc.getURL() === 'fume://app/?page=game&appid=smoke-hostile', seen.external);
  seen.external.length = 0;
  current = 'editor smoke-hostile';
  const edited = await js(`(() => {
    const el = (tag, props, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };
    const h = { el, button: (label, onclick) => el('button', { type: 'button', textContent: label, onclick }), input: (name, value) => el('input', { name, value }) };
    const editor = window.fumeDescription.editor(h, '');
    document.body.append(editor.node);
    const area = editor.node.querySelector('.fume-editor-area');
    const data = new DataTransfer();
    data.setData('text/html', '<h2 style="color:red" onclick="a()">T</h2><script>a()</scr' + 'ipt><img src=x onerror="a()"><iframe></iframe><style>p{}</style><div><a href="javascript:a()">js</a></div>');
    area.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    const pasted = editor.value;
    const unsafe = area.querySelectorAll('script,img,iframe,style,[style],[onclick],[onerror],a').length;
    area.replaceChildren(document.createElement('br'));
    area.dispatchEvent(new Event('input'));
    const emptied = editor.value;
    editor.value = '<img src=x onerror="a()"><p>x</p>';
    editor.node.remove();
    return [pasted, unsafe, emptied, editor.value];
  })()`);
  check('the description editor sanitizes pasted and assigned HTML', JSON.stringify(edited) === JSON.stringify(['<h2>T</h2><p>js</p>', 0, '', '<p>x</p>']), edited);
  await visit('page=game&appid=smoke-plain', body('game') + ' #game-description br', 2000);
  const plain = await js("[document.getElementById('game-description').innerText, document.querySelectorAll('#game-description *').length]");
  check('a plain description keeps its line breaks and is not markup', plain[0] === 'First line\nSecond <name> line' && plain[1] === 1, plain);
  const noMedia = await layout();
  check('without media the description is a column left of the cover', noMedia.beside && noMedia.left && noMedia.level && noMedia.cover >= 160, noMedia);
  await visit('page=game&appid=smoke-gone', body('game') + ' #btn-play:disabled', 2000);
  await visit('page=library', body('library') + ' .fume-game-card[data-appid="smoke-gone"] [data-action="launch"]:disabled', 1500);
  await visit('page=store', body('store') + ' #store-grid');
  await visit('page=profile', body('profile'));
  await visit('page=settings', body('settings') + ' #settings-form');
  check('no limit for parallel downloads in Settings', await js("!document.querySelector('[name=max_simultaneous_dl]')"));
  const folders = "document.querySelectorAll('#install-locations .fume-location').length";
  const had = await js(folders);
  seen.pickDir = path.join(dataDir, 'second-library');
  await js("document.getElementById('btn-add-location').click(); 0");
  await sleep(700);
  check('an install folder is added through the folder dialog', had >= 1 && (await js(folders)) === had + 1, { had, now: await js(folders) });
  await js("[...document.querySelectorAll('#install-locations .fume-location')].at(-1).querySelector('button:last-of-type').click(); 0");
  await sleep(700);
  check('and removed again', (await js(folders)) === had);
  {
    const Database = require('better-sqlite3');
    const db = new Database(dbFile);
    db.prepare("UPDATE games SET build_id = 'smoke' WHERE appid = 'smoke-gone'").run();
    db.close();
  }
  await visit('page=game&appid=smoke-gone', body('game') + ' #btn-verify-missing', 2000);
  await visit('page=library', body('library') + ' #btn-refresh-library', 1500);
  await js("document.getElementById('btn-refresh-library').click(); 0");
  await sleep(700);
  check('Refresh without a server says so', await js("document.getElementById('toast-container').textContent.includes('Cannot reach the server')"));
  await visit('page=downloads', body('downloads') + ' #downloads-active', 2500);
  await visit('page=chat', body('chat') + ' #chat-messages');
  await js("document.querySelector('.fume-contact').click(); 0");
  await sleep(700);
  await visit('page=friends', body('friends') + ' #add-friend-form');
  await visit('page=community', body('community') + ' #server-news-list');
  await visit('page=console', body('console') + ' #console-in');
  await visit('page=logs', body('logs') + ' #logs-pane', 2500);
  await visit('page=login', 'form.fume-auth-box');
  await visit('page=register', 'form.fume-auth-box');
  for (const p of ['chat', 'friends', 'notifications', 'settings', 'library']) await visit(`popup=1&page=${p}`, body(p));
  check('no renderer console errors', errors.length === 0, errors);

  await visit('page=library', body('library'));
  const bridge = await js('JSON.stringify([typeof window.fume, typeof require, typeof process])');
  check('sandboxed renderer with bridge', bridge === '["object","undefined","undefined"]', bridge);
  check('overlay hotkey loaded at startup', seen.shortcuts.has(HOTKEY), [...seen.shortcuts.keys()]);
  seen.trayOpen?.();
  // Recently installed games come first, so only the fixed part is compared.
  const fixed = ['Open FUME', 'Black Market', 'Library', 'Community', 'Friends', 'Chat', 'Downloads', 'Settings', 'separator', 'Exit FUME'];
  check('tray menu', JSON.stringify(seen.trayMenu?.slice(-fixed.length)) === JSON.stringify(fixed), seen.trayMenu);

  current = 'ipc';
  await js("window.fume.send('set_overlay_hotkey', {hotkey: 'Ctrl+Alt+Shift+F12'}); 0");
  await sleep(300);
  check('set_overlay_hotkey re-registers', [...seen.shortcuts.keys()].join() === 'Ctrl+Alt+Shift+F12');

  // Tray flash: on a page without notifications.js the row stays unread; the library drains it.
  await wc.loadURL('fume://app/?page=login');
  const udp = dgram.createSocket('udp4');
  const datagram = Buffer.from(JSON.stringify({ type: 'fume_chat', from_steam_id: '123456', from_name: 'Smoke', to_steam_id: '', message: 'smoke ' + Date.now() }));
  await new Promise((r) => udp.send(datagram, BEACON_PORT, '127.0.0.1', r));
  udp.close();
  await sleep(600);
  let n = seen.trayPaints;
  await sleep(2200);
  check('tray flashes while a notification is unread', seen.trayPaints - n >= 2, seen.trayPaints - n);
  await wc.loadURL('fume://app/?page=library');
  await sleep(1200);
  n = seen.trayPaints;
  await sleep(1600);
  check('tray stops after the page drained it', seen.trayPaints === n, seen.trayPaints - n);

  current = 'save-as';
  const attachment = path.join(dataDir, 'smoke-attachment.txt');
  fs.writeFileSync(attachment, 'smoke-bytes');
  seen.saveTo = path.join(dataDir, 'smoke-saved.txt');
  {
    const Database = require('better-sqlite3');
    const db = new Database(dbFile);
    const id = db.prepare("INSERT INTO chat_messages (message, attachment_path, attachment_type, attachment_name, timestamp) VALUES ('a', ?, 'text/plain', 'a.txt', 0)").run(attachment).lastInsertRowid;
    db.close();
    await js(`window.fume.send('download_attachment', {url: '/api/chat_attachment.php?id=${id}', filename: 'a.txt'}); 0`);
  }
  await sleep(700);
  check('Save As over IPC writes the file', fs.existsSync(seen.saveTo) && fs.readFileSync(seen.saveTo, 'utf8') === 'smoke-bytes');

  current = 'navguard';
  const windows = () => BrowserWindow.getAllWindows().length;
  await js("location.href = 'https://nav.smoke.invalid/'; 0");
  await sleep(500);
  await js("window.open('https://open.smoke.invalid/'); 0");
  await sleep(500);
  await js("location.href = 'data:text/html,x'; 0");
  await sleep(500);
  check('external links go to the system browser, the window stays in the app',
    wc.getURL() === 'fume://app/?page=library' && windows() === 1 &&
    JSON.stringify(seen.external) === '["https://nav.smoke.invalid/","https://open.smoke.invalid/"]',
    { url: wc.getURL(), windows: windows(), external: seen.external });
  const before = errors.length;
  current = 'popup-window';
  await js("window.open('fume://app/?popup=1&page=chat', 'c', 'width=320,height=420'); 0");
  await sleep(1500);
  const popup = BrowserWindow.getAllWindows().find((w) => w !== win);
  check('in-app popup opens with the bridge', !!popup && (await popup.webContents.executeJavaScript('typeof window.fume')) === 'object' && errors.length === before,
    { size: popup && popup.getSize(), errors: errors.slice(before) });
  popup?.destroy();

  current = 'processes';
  await processReport();

  const dir = fs.readdirSync(dataDir);
  const backups = dir.filter((f) => f.includes('.bak'));
  if (versionBefore < 3) check('database backed up before migration', backups.join() === `fume.db.bak-v${versionBefore}`, backups);
  else log('backup', 'not expected, user_version already ' + versionBefore);
  const logText = fs.readFileSync(path.join(dataDir, 'fume.log'), 'utf8');
  for (const l of logText.split('\n').filter((x) => / (ERROR|WARN):/.test(x))) log('fume.log', l);

  current = 'close';
  win.hide();
  await js("window.fume.send('window_close'); 0");
  await sleep(500);
  check('close with tray behaviour keeps the app running', !win.isDestroyed() && !win.isVisible());
  await js("window.fume.send('set_close_behavior', {behavior: 'exit'}); 0");
  await sleep(200);
  log('quitting', 'via window_close with exit behaviour');
  js("window.fume.send('window_close'); 0").catch(() => {});
});
