'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { render } = require('../pages/admin');

const { adminScript, script } = require('./helpers/admin-dom');

const SOURCE = script('admin.js');
const SCAN_SOURCE = script('admin-scan.js');
const XSS = (name) => `"'><img src=x onerror=PWN_${name}()>`;

const account = (status) => ({ services: { account: { refresh: async () => {}, status: () => status } }, user: { username: 'local' } });
const page = async (status) => String((await render(account(status))).body);

test('server page: no server, signed out, player and admin each get their own view', async () => {
  assert.match(await page({ url: '', signedIn: false }), /No server is set/);
  const out = await page({ url: 'http://s', signedIn: false });
  assert.match(out, /id="srv-signin"/);
  assert.match(out, /On a new server, the first account created is its admin/);
  assert.doesNotMatch(out, /admin-view/);
  const player = await page({ url: 'http://s', signedIn: true, role: 'user', username: 'bob' });
  assert.match(player, /signed in as a player/);
  assert.doesNotMatch(player, /admin-view/);
  const admin = await page({ url: 'http://s', signedIn: true, role: 'admin', username: 'boss' });
  for (const tab of ['overview', 'games', 'news', 'players', 'chat']) assert.match(admin, new RegExp(`data-tab="${tab}"`));
  assert.match(admin, /id="admin-view" data-server="http:\/\/s"/);
});

test('server page escapes the account name and address', async () => {
  const out = await page({ url: XSS('url'), signedIn: true, role: 'admin', username: XSS('name') });
  assert.doesNotMatch(out, /<img src=x/);
});

const DATA = () => ({
  depots: { depots: [{ appid: '5', name: XSS('game'), version: XSS('ver'), genre: XSS('genre'), is_active: true, file_size: 10, launch_commands: [{ label: XSS('label'), exe_name: 'g.exe' }], description: XSS('desc') }] },
  news: { news: [{ id: 7, title: XSS('title'), body: XSS('body'), created_at: 1, is_published: 1 }] },
  users: { users: [
    { id: 1, username: XSS('boss'), role: 'admin', status: 'active', is_banned: 0, register_date: 1 },
    { id: 2, username: XSS('waiting'), role: 'user', status: 'pending', is_banned: 0, register_date: 1 },
    { id: 3, username: XSS('banned'), role: 'user', status: 'active', is_banned: 1, register_date: 1 },
  ] },
  settings: { registration: 'approval', lanChat: false },
  messages: { messages: [{ id: 4, from_name: XSS('from'), to_steam_id: XSS('to'), message: XSS('msg'), timestamp: 1 }] },
  attachments: { attachments: [{ id: 5, filename: 'f', original_name: XSS('orig'), mime_type: XSS('mime'), uploader: XSS('uploader'), size: 1, timestamp: 1 }] },
});

test('the admin script never builds markup from strings', () => {
  assert.doesNotMatch(SOURCE, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
  assert.doesNotMatch(SOURCE, /prompt\(/, 'Electron has no prompt()');
});

test('every view shows server data as text', async () => {
  const p = adminScript(DATA());
  const expected = { overview: ['title'], games: ['game', 'ver', 'genre'], news: ['title'], players: ['boss', 'waiting', 'banned'], chat: ['from', 'to', 'msg', 'orig', 'mime', 'uploader'] };
  for (const [tab, names] of Object.entries(expected)) {
    await p.open(tab);
    for (const n of names) assert.ok(p.shown().includes(XSS(n)), `${tab} shows ${n}`);
  }
});

test('player actions call the matching admin endpoints', async () => {
  const p = adminScript(DATA());
  await p.open('players');
  const click = async (label) => { await p.buttons(label)[0].onclick(); await p.settle(); };
  for (const label of ['Approve', 'Reject', 'Ban', 'Unban']) await click(label);
  const roles = p.walk(p.view).filter((n) => n.tag === 'select');
  await roles[roles.length - 1].onchange({ target: { value: 'admin' } });
  await roles[0].onchange({ target: { value: 'closed' } });
  await p.settle();
  assert.deepEqual(p.requests.filter((r) => r.method !== 'GET').map((r) => [r.method, r.path, JSON.parse(JSON.stringify(r.body ?? null))]), [
    ['POST', 'users/2/approve', null],
    ['POST', 'users/2/reject', null],
    ['POST', 'users/1/ban', null],
    ['POST', 'users/3/unban', null],
    ['PUT', 'users/3/role', { role: 'admin' }],
    ['PUT', 'settings', { registration: 'closed' }],
  ]);
});

test('news, chat and game list actions call the matching admin endpoints', async () => {
  const p = adminScript(DATA());
  const click = async (label) => { await p.buttons(label)[0].onclick(); await p.settle(); };
  await p.open('games');
  await click('Hide');
  await click('Delete');
  await p.open('news');
  await click('Delete');
  await p.open('chat');
  await click('Delete');
  await click('Delete all messages');
  await click('Delete all attachments');
  assert.deepEqual(p.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`),
    ['PUT depots/5', 'DELETE depots/5', 'DELETE news/7', 'DELETE messages/4', 'DELETE messages', 'DELETE attachments']);
});

test('the admin page loads the scan views and the wizard before the admin script', () => {
  const out = String(require('../pages/layout').layout({ title: 'Server', active: 'admin', body: '' }));
  assert.match(out, /<script src="\/assets\/js\/admin-scan\.js"><\/script>\s*<script src="\/assets\/js\/admin-art\.js"><\/script>\s*<script src="\/assets\/js\/admin-ignore\.js"><\/script>\s*<script src="\/assets\/js\/admin-storage\.js"><\/script>\s*<script src="\/assets\/js\/admin-wizard\.js"><\/script>\s*<script src="\/assets\/js\/admin\.js"><\/script>/);
});

const FILES = () => ({ files: [{ path: 'Game/settings.ini', content: '\uFEFFa=1\r\n' }] });
const editFirstGame = async (p) => {
  await p.open('games');
  await p.buttons('Edit')[0].onclick();
  await p.settle();
};

test('edit game: saved files can be edited and reverted; nemir folder field is sent', async () => {
  const p = adminScript({ ...DATA(), 'depots/5/files': FILES() });
  await editFirstGame(p);
  assert.ok(p.shown().includes('Game/settings.ini'));
  assert.ok(p.shown().includes('Nemir folder (contains nepice_settings; empty = none)'));

  p.buttons('Edit').at(-1).onclick();
  const area = p.find((n) => n.tag === 'textarea' && n.name === 'content')[0];
  assert.equal(area.value, 'a=1\n');
  await p.buttons('Save')[0].onclick();
  await p.settle();
  assert.deepEqual(p.changes(), [], 'an unchanged file is not sent');

  p.buttons('Edit').at(-1).onclick();
  p.find((n) => n.tag === 'textarea' && n.name === 'content')[0].value = 'a=2\n';
  await p.buttons('Save')[0].onclick();
  await p.settle();
  await p.buttons('Revert')[0].onclick();
  await p.settle();

  p.find((n) => n.name === 'nemir_settings_path')[0].value = 'Game/Bin';
  await p.find((n) => n.tag === 'form')[0].listeners.submit({ preventDefault() {} });
  await p.settle();
  const changes = p.changes();
  assert.deepEqual(changes.slice(0, 2), [
    ['PUT', 'depots/5/files', { path: 'Game/settings.ini', content: '\uFEFFa=2\r\n' }],
    ['DELETE', 'depots/5/files', { path: 'Game/settings.ini' }],
  ]);
  assert.equal(changes[2][1], 'depots/5');
  assert.equal(changes[2][2].nemir_settings_path, 'Game/Bin');
});

const SCAN = () => ({
  name: 'Game', appid: null, hidden: 2,
  exes: [
    { path: 'Game/g.exe', size: 9, kind: 'exe', suggest: 'launch' },
    { path: 'redist/vc_redist.exe', size: 1, kind: 'exe', suggest: 'install' },
  ],
  configs: [{ path: 'game/settings.ini', size: 6, content: '\uFEFFa=1\r\n', reason: null }, { path: 'Game/new.ini', size: 1, content: 'n=1', reason: null }],
  gbe: { candidates: ['Game'], listen_port: 47000, offline: false },
  nemir: { candidates: [] },
});

async function rescan(p) {
  p.find((n) => n.id === 'rar-input')[0].files = [{ name: 'Game.rar' }];
  await p.buttons('Rescan')[0].onclick();
  await p.settle();
}

test('rescan keeps saved actions the archive lacks, shows the scan and saves it', async () => {
  const data = DATA();
  data.depots.depots[0] = { ...data.depots.depots[0], launch_commands: [{ label: 'Old', exe_path: 'Old', exe_name: 'old.exe', command_line: '-x', primary: true }], install_steps: [], gbe_settings_path: '', gbe_listen_port: 47584, gbe_offline: false, nemir_settings_path: '' };
  let stage;
  const p = adminScript({ ...data, 'depots/5/files': { files: [{ path: 'Game/settings.ini', content: 'a=1' }, { path: 'Gone/x.ini', content: 'x' }] } }, {
    scanArchive: async () => { stage({ stage: 'reading' }); return { ok: true, scan: SCAN() }; },
  });
  await editFirstGame(p);
  stage = (s) => p.pushes.scan(s);
  await rescan(p);
  const text = p.shown();
  for (const s of ['Game/g.exe', 'Old/old.exe', 'Not in this scan', 'Gone/x.ini', 'Game/new.ini']) assert.ok(text.includes(s), s);
  assert.match(text, /Launch commands: 1 of 50/);

  p.find((n) => n.name === 'remove')[0].checked = true;
  await p.buttons('Save rescan')[0].onclick();
  await p.settle();
  const changes = p.changes();
  assert.deepEqual(changes.map(([m, path]) => `${m} ${path}`), ['DELETE depots/5/files', 'PUT depots/5'], 'files first, the depot last');
  const body = changes[1][2];
  assert.deepEqual(JSON.parse(body.launch_commands_json), [{ label: 'Old', exe_path: 'Old', exe_name: 'old.exe', command_line: '-x', primary: true }]);
  assert.deepEqual(JSON.parse(body.install_steps_json), []);
  assert.deepEqual([body.gbe_settings_path, body.gbe_listen_port, body.gbe_offline, body.nemir_settings_path], ['', 47584, 0, ''], 'saved empty folders stay empty');
  assert.deepEqual(changes[0][2], { path: 'Gone/x.ini' });
});

test('rescan: over 50 launch commands blocks saving with a message', async () => {
  const data = DATA();
  const many = Array.from({ length: 51 }, (_, i) => ({ label: 'L' + i, exe_path: '', exe_name: `a${i}.exe` }));
  data.depots.depots[0] = { ...data.depots.depots[0], launch_commands: many };
  const p = adminScript({ ...data, 'depots/5/files': { files: [] } }, { scanArchive: async () => ({ ok: true, scan: SCAN() }) });
  await editFirstGame(p);
  await rescan(p);
  await p.buttons('Save rescan')[0].onclick();
  await p.settle();
  assert.deepEqual(p.changes(), []);
  assert.match(p.toasts.at(-1), /launch commands.*51.*50/i);
});

test('rescan: a failed or cancelled scan says why and saves nothing', async () => {
  const p = adminScript({ ...DATA(), 'depots/5/files': { files: [] } }, { scanArchive: async () => ({ ok: false, error: XSS('why') }) });
  await editFirstGame(p);
  await rescan(p);
  assert.ok(p.shown().includes(XSS('why')));
  assert.equal(p.buttons('Save rescan').length, 0);
  assert.deepEqual(p.changes(), []);
});

test('rescan: Cancel scan asks the client to stop', async () => {
  let finish;
  const p = adminScript({ ...DATA(), 'depots/5/files': { files: [] } }, { scanArchive: () => new Promise((r) => { finish = r; }) });
  await editFirstGame(p);
  const running = rescan(p);
  await p.settle();
  p.pushes.scan({ stage: 'listing' });
  assert.match(p.shown(), /Listing the files/);
  p.buttons('Cancel scan')[0].onclick();
  assert.deepEqual(p.sent, ['scan_cancel']);
  finish({ ok: false, error: 'Cancelled' });
  await running;
  assert.match(p.shown(), /Scan cancelled/);
});

test('hostile file names and contents are never markup', async () => {
  assert.doesNotMatch(SCAN_SOURCE, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
  const scan = SCAN();
  scan.exes.push({ path: XSS('exe') + '.exe', size: 1, kind: 'exe', suggest: 'ignore' });
  scan.configs.push({ path: XSS('ini') + '.ini', size: 1, content: XSS('content'), reason: null });
  scan.gbe.candidates.push(XSS('gbe'));
  const p = adminScript({ ...DATA(), 'depots/5/files': { files: [{ path: XSS('saved') + '.ini', content: XSS('savedcontent') }] } }, { scanArchive: async () => ({ ok: true, scan }) });
  await editFirstGame(p);
  for (const b of p.buttons('Edit').slice(-1)) b.onclick();
  await rescan(p);
  for (const b of p.buttons('Edit')) b.onclick();
  const text = p.shown();
  for (const n of ['exe', 'ini', 'content', 'gbe', 'saved', 'savedcontent']) assert.ok(text.includes(XSS(n)), n);
  for (const n of p.all) for (const k of Object.keys(n)) assert.ok(!/html/i.test(k), `${n.tag} got ${k}`);
});

const RESCAN_GAME = () => {
  const data = DATA();
  data.depots.depots[0] = { ...data.depots.depots[0], launch_commands: [], install_steps: [], gbe_settings_path: '', gbe_listen_port: 47584, gbe_offline: false, nemir_settings_path: '' };
  return data;
};
const editIn = (p, root, text) => {
  p.walk(root).find((n) => n.tag === 'button' && n.textContent === 'Edit' && !n.hidden).onclick();
  p.walk(root).find((n) => n.tag === 'textarea' && n.name === 'content').value = text;
  return p.walk(root).find((n) => n.tag === 'button' && n.textContent === 'Save').onclick();
};
const panelOf = (p) => p.find((n) => n.className === 'fume-scan')[0];
const filesCardOf = (p) => p.find((n) => n.className === 'fume-card fume-admin-card' && n.children[0]?.textContent === 'Files')[0];

test('rescan: a refused file write leaves the game untouched and refreshes the Files card', async () => {
  const responses = RESCAN_GAME();
  const saved = [{ path: 'Game/settings.ini', content: 'a=1' }, { path: 'Gone/x.ini', content: 'x' }];
  const deleted = () => p.changes().filter(([m]) => m === 'DELETE').map(([, , b]) => b.path);
  Object.defineProperty(responses, 'depots/5/files', { enumerable: true, get: () => ({ files: saved.filter((f) => !deleted().includes(f.path)) }) });
  const p = adminScript(responses, { scanArchive: async () => ({ ok: true, scan: SCAN() }) });
  await editFirstGame(p);
  await rescan(p);
  p.find((n) => n.name === 'remove')[0].checked = true;
  editIn(p, panelOf(p), 'n=2\n');
  p.refuse.add(2);
  const before = p.requests.length;
  await p.buttons('Save rescan')[0].onclick();
  await p.settle();
  assert.deepEqual(p.changes().map(([m, path]) => `${m} ${path}`), ['DELETE depots/5/files', 'PUT depots/5/files'], 'the depot is not written');
  assert.ok(p.requests.slice(before).filter((r) => r.method === 'GET' && r.path === 'depots/5/files').length >= 2, 'the Files card is reloaded');
  assert.equal(p.walk(filesCardOf(p)).some((n) => n.textContent === 'Gone/x.ini'), false);
  assert.match(p.toasts.join('\n'), /Refused write 2/);
});

test('rescan: files changed in the Files card after the scan are never overwritten by the panel', async () => {
  const responses = { ...RESCAN_GAME(), 'depots/5/files': { files: [{ path: 'game/settings.ini', content: 'a=1' }] } };
  const p = adminScript(responses, { scanArchive: async () => ({ ok: true, scan: SCAN() }) });
  await editFirstGame(p);
  await rescan(p);
  await editIn(p, filesCardOf(p), 'a=2');
  await p.settle();
  responses['depots/5/files'] = { files: [{ path: 'game/settings.ini', content: 'a=2' }] };
  editIn(p, panelOf(p), 'a=3\n');
  const writes = p.changes().length;
  await p.buttons('Save rescan')[0].onclick();
  await p.settle();
  assert.equal(p.changes().length, writes, 'nothing written');
  assert.match(p.toasts.at(-1), /changed since/i);
});

test('rescan: a scan that throws or saved files that cannot be loaded are reported', async () => {
  const p = adminScript({ ...DATA(), 'depots/5/files': { files: [] } }, { scanArchive: async () => { throw new Error(XSS('ipc')); } });
  await editFirstGame(p);
  await rescan(p);
  assert.ok(p.shown().includes('Scan failed: ' + XSS('ipc')));
  assert.equal(p.buttons('Rescan')[0].disabled, false);

  const q = adminScript({ ...DATA(), 'depots/5/files': { files: [] } }, { scanArchive: async () => ({ ok: true, scan: SCAN() }) });
  await editFirstGame(q);
  q.failGet.add('depots/5/files');
  await rescan(q);
  assert.match(q.shown(), /saved files could not be loaded/i);
  assert.equal(q.buttons('Save rescan').length, 0);
});

test('an uploaded picture is previewed even while the game is hidden', async () => {
  const p = adminScript({ ...DATA(), 'depots/5/files': FILES() });
  await editFirstGame(p);
  const file = p.find((n) => n.id === 'img-cover')[0];
  file.files = [{ name: 'mine.png' }];
  await p.buttons('Upload cover')[0].onclick();
  assert.equal(p.find((n) => n.tag === 'img' && n.src === 'blob:mine.png' && !n.hidden).length, 1);
});

const gameWith = (fields) => {
  const data = DATA();
  data.depots.depots[0] = { ...data.depots.depots[0], ...fields };
  return { ...data, 'depots/5/files': { files: [] } };
};

test('edit game names the current build with its installed size, or the archive', async () => {
  const build = adminScript(gameWith({ build: 'abcdef0123456789', install_size: 3 * 1024 ** 2, file_size: 1024, rar_filename: '' }));
  await editFirstGame(build);
  assert.match(build.shown(), /Current build: abcdef01 \(installed size 3\.0 MB, compressed on server 1\.0 KB\)/);
  assert.doesNotMatch(build.shown(), /No archive|No build/);

  const archive = adminScript(gameWith({ build: null, rar_filename: 'old.rar', file_size: 2048 }));
  await editFirstGame(archive);
  assert.match(archive.shown(), /Current archive: old\.rar \(compressed 2\.0 KB\)/);

  const none = adminScript(gameWith({ build: null, rar_filename: '' }));
  await editFirstGame(none);
  assert.match(none.shown(), /No build uploaded yet\./);
});

test('edit game: upload progress texts, and the build line is read again when done', async () => {
  const data = gameWith({ build: null, rar_filename: 'old.rar', file_size: 2048 });
  const p = adminScript(data);
  await editFirstGame(p);
  const push = (status) => p.pushes.upload({ appid: '5', status, sent: 1024, total: 1024, filename: 'Dir', error: null });
  push('unpacking');
  assert.match(p.shown(), /^Unpacking Dir$/m);
  push('finishing');
  assert.match(p.shown(), /Dir: the server is checking the build/);
  data.depots = { depots: [{ ...data.depots.depots[0], build: '1234567890', install_size: 1024, file_size: 100, rar_filename: '' }] };
  push('done');
  await p.settle();
  assert.match(p.shown(), /Dir: upload complete, installed size 1\.0 KB/);
  assert.match(p.shown(), /Current build: 12345678 \(installed size 1\.0 KB, compressed on server 100 B\)/);

  const sized = (status) => p.pushes.upload({ appid: '5', status, sent: 512, total: 1024, stored: 200, filename: 'Dir', error: null });
  sized('uploading');
  assert.match(p.shown(), /^Dir: 50% \(512 B of 1\.0 KB, 200 B compressed\)$/m);
  sized('done');
  assert.match(p.shown(), /^Dir: upload complete, installed size 1\.0 KB, compressed 200 B$/m);
});

test('edit game: Upload new build and Rescan take a picked folder or a file, whichever was picked last', async () => {
  const uploaded = [];
  const scanned = [];
  const p = adminScript(gameWith({}), {
    pickFolder: async () => ({ ok: true, token: 'tok', name: XSS('dir') }),
    uploadGame: async (appid, source) => { uploaded.push(source); return { ok: true }; },
    scanArchive: async (source) => { scanned.push(source); return { ok: true, scan: SCAN() }; },
  });
  await editFirstGame(p);
  const click = async (label) => { await p.buttons(label)[0].onclick(); await p.settle(); };
  await click('Upload new build');
  assert.match(p.toasts.at(-1), /Pick a folder or an archive first/);
  await click('Rescan');
  assert.equal(uploaded.length + scanned.length, 0);

  await click('Pick folder');
  assert.ok(p.shown().includes('Picked folder: ' + XSS('dir')));
  assert.deepEqual(p.find((n) => n.textContent === 'Rescan' || n.name === 'ignore_rules').map((n) => n.name ?? n.textContent), ['Rescan', 'ignore_rules']);
  await click('Upload new build');
  await click('Rescan');
  assert.deepEqual([uploaded[0].token, scanned[0].token], ['tok', 'tok']);

  const picker = p.find((n) => n.id === 'rar-input')[0];
  picker.files = [{ name: 'Game.rar' }];
  picker.onchange();
  assert.ok(!p.shown().includes('Picked folder'));
  await click('Upload new build');
  assert.equal(uploaded[1].name, 'Game.rar');
});

test('the game list shows installed and compressed size', async () => {
  const p = adminScript(gameWith({ build: 'abcdef0123456789', install_size: 3 * 1024 ** 2, file_size: 1024 ** 2 }));
  await p.open('games');
  const cells = p.find((n) => n.tag === 'th' || n.tag === 'td').map((n) => n.textContent || n.children.join(''));
  assert.deepEqual([cells[4], cells[5]], ['Installed size', 'Compressed']);
  assert.ok(cells.includes('3.0 MB') && cells.includes('1.0 MB'));

  const archive = adminScript(gameWith({ build: null, file_size: 2048 }));
  await archive.open('games');
  const row = archive.find((n) => n.tag === 'td').map((n) => n.children.join(''));
  assert.deepEqual([row[4], row[5]], ['\u2014', '2.0 KB']);
});

test('screenshots can be added, replaced and removed', async () => {
  const p = adminScript(gameWith({ screenshot2_url: '/data/depots/5/images/screenshot2.png' }));
  await editFirstGame(p);
  for (let i = 1; i <= 6; i++) assert.equal(p.buttons('Upload screenshot' + i).length, 1, 'slot ' + i);
  assert.equal(p.buttons('Remove screenshot1').length, 0);

  const file = p.find((n) => n.id === 'img-screenshot1')[0];
  file.files = [{ name: 'shot.png' }];
  await p.buttons('Upload screenshot1')[0].onclick();
  assert.equal(p.buttons('Remove screenshot1').length, 1);

  await p.buttons('Remove screenshot2')[0].onclick();
  assert.deepEqual(p.changes(), [['DELETE', 'depots/5/images/screenshot2', null]]);
  assert.equal(p.buttons('Remove screenshot2').length, 0);
});

const MANY = () => ({ depots: { depots: [
  { appid: '620', name: 'Portal 2', genre: 'Puzzle; Co-op', dev: 'Valve', is_active: true },
  { appid: '70', name: 'Half-Life', genre: 'Action', dev: 'Valve', is_active: true },
  { appid: 'rr3', name: 'Rush Rally', genre: 'Racing', dev: 'Brownmonster', is_active: true },
] } });

test('the game list is searched by name, appid, genre and developer, and keeps the search', async () => {
  const p = adminScript(MANY());
  await p.open('games');
  const names = () => p.find((n) => n.tag === 'tr' && !n.hidden).slice(1).map((r) => r.children[2].children[0].value);
  const search = (v) => {
    const box = p.find((n) => n.name === 'game-search')[0];
    box.value = v;
    box.oninput();
  };
  for (const [query, found] of [['portal', ['Portal 2']], ['70', ['Half-Life']], ['RACING', ['Rush Rally']], ['valve', ['Portal 2', 'Half-Life']], ['valve action', ['Half-Life']], ['', ['Portal 2', 'Half-Life', 'Rush Rally']]]) {
    search(query);
    assert.deepEqual(names(), found, query);
  }
  search('nothing like it');
  assert.deepEqual(names(), []);
  assert.equal(p.find((n) => n.textContent === 'No game matches the search.' && !n.hidden).length, 1);
  search('rush');
  await p.buttons('Hide')[0].onclick();
  await p.settle();
  assert.equal(p.find((n) => n.name === 'game-search')[0].value, 'rush');
  assert.deepEqual(names(), ['Rush Rally']);
});

const INLINE = () => ({ depots: { depots: Array.from({ length: 30 }, (_, i) => ({ appid: String(i + 1), name: 'Game ' + String(i + 1).padStart(2, '0'), genre: 'Action', collection: i === 29 ? 'Classics' : '', is_active: true })) } });
const listRows = (p) => p.find((n) => n.tag === 'tr').slice(1);
const cell = (p, row, name) => listRows(p)[row].children.flatMap((td) => td.children).find((n) => n.name === name);
const type = (p, row, name, value) => { const box = cell(p, row, name); box.value = value; box.oninput(); };
const searchFor = (p, value) => { const box = p.find((n) => n.name === 'game-search')[0]; box.value = value; box.oninput(); };
const saveAll = (p) => p.find((n) => n.tag === 'button' && String(n.textContent).startsWith('Save all'))[0];
const click = async (p, b) => { await b.onclick(); await p.settle(); };
const session = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };

test('game list: a row save sends only the changed fields', async () => {
  const p = adminScript(INLINE());
  await p.open('games');
  assert.equal(p.buttons('Save')[0].disabled, true);
  type(p, 0, 'genre', 'Puzzle');
  assert.equal(p.buttons('Save')[0].disabled, false);
  assert.match(cell(p, 0, 'genre').className, /dirty/);
  await click(p, p.buttons('Save')[0]);
  assert.deepEqual(p.changes(), [['PUT', 'depots/1', { genre: 'Puzzle' }]]);
  assert.equal(p.buttons('Save')[0].disabled, true);
  assert.equal(cell(p, 0, 'genre').value, 'Puzzle');
});

test('game list: typing the saved value back is no change', async () => {
  const p = adminScript(INLINE());
  await p.open('games');
  type(p, 0, 'name', 'x');
  type(p, 0, 'name', 'Game 01');
  assert.equal(p.buttons('Save')[0].disabled, true);
  assert.equal(saveAll(p).disabled, true);
});

test('game list: without a search, save all covers the current page; other edits stay', async () => {
  const p = adminScript(INLINE());
  await p.open('games');
  type(p, 0, 'genre', 'One');
  await click(p, p.buttons('Next')[0]);
  type(p, 0, 'genre', 'Two');
  assert.equal(saveAll(p).textContent, 'Save all (1)');
  await click(p, saveAll(p));
  assert.deepEqual(p.changes(), [['PUT', 'depots/26', { genre: 'Two' }]]);
  await click(p, p.buttons('Prev')[0]);
  assert.equal(cell(p, 0, 'genre').value, 'One');
});

test('game list: with a search, save all covers every filtered page', async () => {
  const p = adminScript(INLINE());
  await p.open('games');
  type(p, 0, 'collection', 'A');
  await click(p, p.buttons('Next')[0]);
  type(p, 0, 'collection', 'B');
  searchFor(p, 'action');
  assert.equal(saveAll(p).textContent, 'Save all (2)');
  await click(p, saveAll(p));
  assert.deepEqual(p.changes(), [['PUT', 'depots/1', { collection: 'A' }], ['PUT', 'depots/26', { collection: 'B' }]]);
  assert.ok(p.toasts.includes('Games saved: 2'));
});

test('game list: save all stops at a failure and keeps what was not saved', async () => {
  const p = adminScript(INLINE());
  await p.open('games');
  for (const row of [0, 1, 2]) type(p, row, 'genre', 'New ' + row);
  p.refuse.add(2);
  await click(p, saveAll(p));
  assert.equal(p.changes().length, 2);
  assert.equal(saveAll(p).textContent, 'Save all (2)');
  assert.ok(p.toasts.includes('Refused write 2'));
});

test('game list: a blank name is not sent', async () => {
  const p = adminScript(INLINE());
  await p.open('games');
  type(p, 0, 'name', '  ');
  type(p, 1, 'genre', 'x');
  await click(p, saveAll(p));
  await click(p, p.buttons('Save')[0]);
  assert.deepEqual(p.changes(), []);
  assert.ok(p.toasts.includes('A name is required'));
});

test('game list: search finds a game by collection', async () => {
  const p = adminScript(INLINE());
  await p.open('games');
  searchFor(p, 'classics');
  assert.equal(listRows(p).length, 1);
  assert.equal(cell(p, 0, 'name').value, 'Game 30');
});

test('game list: unsaved edits survive leaving the page, for the same server only', async () => {
  const sessionStorage = session();
  const first = adminScript(INLINE(), {}, undefined, { sessionStorage });
  await first.open('games');
  type(first, 0, 'name', 'Renamed');
  const next = adminScript(INLINE(), {}, undefined, { sessionStorage });
  await next.open('games');
  assert.equal(cell(next, 0, 'name').value, 'Renamed');
  const other = adminScript(INLINE(), {}, undefined, { sessionStorage, server: 'http://other' });
  await other.open('games');
  assert.equal(cell(other, 0, 'name').value, 'Game 01');
});

test('game list: deleting a game drops its unsaved edit', async () => {
  const p = adminScript(INLINE());
  await p.open('games');
  type(p, 0, 'name', 'Renamed');
  await click(p, p.buttons('Delete')[0]);
  assert.equal(cell(p, 0, 'name').value, 'Game 01');
});

test('game list: a save in the full editor drops the unsaved inline edit', async () => {
  const p = adminScript({ ...INLINE(), 'depots/1/files': { files: [] } });
  await p.open('games');
  type(p, 0, 'genre', 'Draft');
  await click(p, p.buttons('Edit')[0]);
  await p.find((n) => n.tag === 'form')[0].listeners.submit({ preventDefault() {} });
  await p.settle();
  await p.open('games');
  assert.equal(cell(p, 0, 'genre').value, 'Action');
});

test('game list: reopened during a save, it is not left with the old values or dead buttons', async () => {
  const p = adminScript(INLINE());
  await p.open('games');
  type(p, 0, 'genre', 'New');
  let release;
  p.hold = new Promise((r) => { release = r; });
  const running = saveAll(p).onclick();
  await p.open('games');
  type(p, 1, 'genre', 'Next');
  release();
  await running;
  await p.settle();
  assert.equal(cell(p, 0, 'genre').value, 'New');
  assert.equal(p.buttons('Save')[0].disabled, true);
  assert.equal(p.buttons('Save')[1].disabled, false);
  assert.equal(saveAll(p).disabled, false);
});

const COLL = () => ({ depots: { depots: [
  { appid: '1', name: 'Alpha', collection: 'Saga', is_active: true },
  { appid: '2', name: 'Beta', collection: ' saga ', is_active: true },
  { appid: '3', name: 'Gamma', collection: 'Other', is_active: true },
  { appid: '4', name: 'Delta', collection: '', is_active: true },
] } });
const withClass = (p, name) => p.find((n) => String(n.className).split(' ').includes(name));
const collectionNames = (p) => withClass(p, 'fume-collection-item').map((n) => n.children.map((c) => c.textContent).join(' '));
const gamesIn = (p, zone) => withClass(p, zone)[0] && p.walk(withClass(p, zone)[0]).filter((n) => typeof n !== 'string' && n.className === 'fume-collection-game');
const titles = (p, zone) => gamesIn(p, zone).map((r) => r.children[0].textContent);
const drag = async (p, row, target) => {
  const event = { preventDefault() {}, dataTransfer: { setData() {} } };
  row.ondragstart(event);
  target.ondrop(event);
  await p.settle();
};
const openCollections = async (responses = COLL()) => {
  const p = adminScript(responses);
  p.persist = true;
  await p.open('collections');
  return p;
};
const item = (p, name) => withClass(p, 'fume-collection-item').find((n) => n.children[0].textContent === name);
const named = (p, name) => p.find((n) => n.name === name)[0];

test('collections: games sharing a name are one collection; the first is open', async () => {
  const p = await openCollections();
  assert.deepEqual(collectionNames(p), ['Other 1', 'Saga 2']);
  assert.deepEqual(titles(p, 'fume-collection-members'), ['Gamma']);
  assert.deepEqual(titles(p, 'fume-collection-others'), ['Alpha', 'Beta', 'Delta']);
});

test('collections: dragging adds, removes and moves a game', async () => {
  const p = await openCollections();
  item(p, 'Saga').onclick();
  await p.settle();
  await drag(p, gamesIn(p, 'fume-collection-others').at(-2), withClass(p, 'fume-collection-members')[0]);
  await drag(p, gamesIn(p, 'fume-collection-members')[0], withClass(p, 'fume-collection-others')[0]);
  await drag(p, gamesIn(p, 'fume-collection-members')[0], item(p, 'Other'));
  assert.deepEqual(p.changes(), [
    ['PUT', 'depots/4', { collection: 'Saga' }],
    ['PUT', 'depots/1', { collection: '' }],
    ['PUT', 'depots/2', { collection: 'Other' }],
  ]);
});

test('collections: dropping an outside game back outside changes nothing', async () => {
  const p = await openCollections();
  await drag(p, gamesIn(p, 'fume-collection-others')[0], withClass(p, 'fume-collection-others')[0]);
  assert.deepEqual(p.changes(), []);
});

test('collections: a new one waits empty for its first game; the buttons work without dragging', async () => {
  const p = await openCollections();
  named(p, 'new-collection').value = '  Fresh ';
  await p.buttons('Create')[0].onclick();
  await p.settle();
  assert.deepEqual(collectionNames(p), ['Fresh 0', 'Other 1', 'Saga 2']);
  await p.buttons('Add')[0].onclick();
  await p.settle();
  assert.deepEqual(p.changes(), [['PUT', 'depots/1', { collection: 'Fresh' }]]);
});

test('collections: emptying one keeps it on the list', async () => {
  const p = await openCollections();
  await p.buttons('Remove')[0].onclick();
  await p.settle();
  assert.deepEqual(collectionNames(p), ['Other 0', 'Saga 2']);
});

test('collections: rename writes every member, delete clears them', async () => {
  const p = await openCollections();
  item(p, 'Saga').onclick();
  await p.settle();
  named(p, 'collection-name').value = 'Epic';
  await p.buttons('Rename')[0].onclick();
  await p.settle();
  assert.deepEqual(collectionNames(p), ['Epic 2', 'Other 1']);
  await p.buttons('Delete collection')[0].onclick();
  await p.settle();
  assert.deepEqual(p.changes(), ['Epic', 'Epic', '', ''].map((collection, i) => ['PUT', 'depots/' + [1, 2][i % 2], { collection }]));
  assert.deepEqual(collectionNames(p), ['Other 1']);
});

test('collections: renaming onto another name merges into it', async () => {
  const p = await openCollections();
  named(p, 'collection-name').value = 'SAGA';
  await p.buttons('Rename')[0].onclick();
  await p.settle();
  assert.deepEqual(p.changes(), [['PUT', 'depots/3', { collection: 'Saga' }]]);
  assert.deepEqual(collectionNames(p), ['Saga 3']);
});

test('collections: the other games are searched, and a failed write stops the rest', async () => {
  const p = await openCollections();
  const box = named(p, 'collection-search');
  box.value = 'delt';
  box.oninput();
  assert.deepEqual(titles(p, 'fume-collection-others'), ['Delta']);
  item(p, 'Saga').onclick();
  await p.settle();
  p.refuse.add(1);
  await p.buttons('Delete collection')[0].onclick();
  await p.settle();
  assert.equal(p.changes().length, 1);
  assert.deepEqual(collectionNames(p), ['Other 1', 'Saga 2']);
});

test('collections: a write drops the unsaved collection cell of the game list', async () => {
  const p = adminScript(COLL());
  p.persist = true;
  await p.open('games');
  type(p, 0, 'collection', 'Draft');
  await p.open('collections');
  item(p, 'Saga').onclick();
  await p.settle();
  await p.buttons('Remove')[0].onclick();
  await p.settle();
  await p.open('games');
  assert.equal(cell(p, 0, 'collection').value, '');
});

test('the game list sorts by a clicked column heading, and again for descending', async () => {
  const p = adminScript(MANY());
  await p.open('games');
  const names = () => p.find((n) => n.tag === 'tr').slice(1).map((r) => r.children[2].children[0].value);
  const head = (label) => p.find((n) => n.tag === 'th' && String(n.textContent).startsWith(label))[0];
  head('Name').onclick();
  assert.deepEqual(names(), ['Half-Life', 'Portal 2', 'Rush Rally']);
  head('Name').onclick();
  assert.deepEqual(names(), ['Rush Rally', 'Portal 2', 'Half-Life']);
});

test('the game list keeps its order for the next visit', async () => {
  const saved = new Map();
  const storage = { getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v) };
  const first = adminScript(MANY(), {}, storage);
  await first.open('games');
  const head = first.find((n) => n.tag === 'th' && String(n.textContent).startsWith('Name'))[0];
  head.onclick();
  first.find((n) => n.tag === 'th' && String(n.textContent).startsWith('Name'))[0].onclick();
  const next = adminScript(MANY(), {}, storage);
  await next.open('games');
  assert.deepEqual(next.find((n) => n.tag === 'tr').slice(1).map((r) => r.children[2].children[0].value), ['Rush Rally', 'Portal 2', 'Half-Life']);
});

test('edit game: the description comes from the editor, with the Steam button on its own row below', async () => {
  const p = adminScript(gameWith({ description: '<p>old</p>' }));
  await editFirstGame(p);
  const area = p.find((n) => n.name === 'description')[0];
  assert.equal(area.value, '<p>old</p>');
  const rows = p.find((n) => n.dataset.pane === 'description')[0].children[0].children;
  const at = rows.findIndex((r) => p.walk(r).includes(area));
  assert.equal(rows[at + 1].children[0].textContent, 'Fill empty fields from Steam');
  area.value = '<p>new</p>';
  await p.find((n) => n.tag === 'form')[0].listeners.submit({ preventDefault() {} });
  await p.settle();
  assert.equal(p.changes()[0][2].description, '<p>new</p>');
});

test('edit game: the Base data tab has its own Steam button, filling the same fields as the Description one', async () => {
  const p = adminScript(gameWith({ description: '', dev: '', genre: '', release_year: null }));
  p.artwork = (body) => {
    if (body.action === 'search') return { matches: [{ steam: 620, name: 'Portal 2' }] };
    if (body.action === 'details') return { details: { name: 'Portal 2', description: '<p>Cake</p>', dev: 'Valve', genre: 'Puzzle', release_year: '2011' } };
    return {};
  };
  await editFirstGame(p);
  const buttons = p.buttons('Fill empty fields from Steam');
  const inPane = (pane) => buttons.filter((b) => p.walk(p.find((n) => n.dataset.pane === pane)[0]).includes(b)).length;
  assert.deepEqual([buttons.length, inPane('base'), inPane('description')], [2, 1, 1]);
  const base = buttons.find((b) => p.walk(p.find((n) => n.dataset.pane === 'base')[0]).includes(b));
  await base.onclick();
  await p.settle();
  const field = (name) => p.find((n) => n.name === name)[0];
  assert.deepEqual(['dev', 'genre', 'release_year', 'description'].map((n) => field(n).value), ['Valve', 'Puzzle', '2011', '<p>Cake</p>']);
});

test('Find online adds ticked Steam screenshots into the free slots only', async () => {
  const p = adminScript(gameWith({ screenshot1_url: '/a.png', screenshot3_url: '/b.png' }));
  const used = [];
  const shots = Array.from({ length: 6 }, (_, i) => ({ url: 'u' + i, thumb: 't' + i, source: 'Steam' }));
  p.artwork = (body) => {
    if (body.action === 'search') return { matches: [{ steam: 620, name: 'G' }] };
    if (body.action === 'images') return { images: { screenshot: shots } };
    if (body.action === 'use') used.push([body.type, body.url]);
    return { hasKey: false };
  };
  await editFirstGame(p);
  p.buttons('Find online')[0].onclick();
  await p.settle();
  assert.match(p.shown(), /Icons come from SteamGridDB/);
  const picks = p.find((n) => n.tag === 'button' && String(n.className).startsWith('fume-art-pick'));
  assert.equal(picks.length, 6);
  for (const b of picks.slice(0, 5)) b.onclick();
  assert.match(p.shown(), /4 selected, 4 of 6 screenshot slots free/);
  assert.match(p.toasts.at(-1), /free slot/);
  picks[1].onclick();
  await p.buttons('Add selected screenshots')[0].onclick();
  await p.settle();
  assert.deepEqual(used, [['screenshot2', 'u0'], ['screenshot4', 'u2'], ['screenshot5', 'u3']]);
  assert.equal(p.buttons('Remove screenshot2').length, 1);
  assert.match(p.shown(), /0 selected, 1 of 6 screenshot slots free/);
});

test('games: importing copied depot folders reports what was added and what was not', async () => {
  const p = adminScript({ ...DATA(), 'POST depots/import': {
    imported: [{ appid: '7', name: XSS('imported'), notes: [XSS('note')] }],
    skipped: [{ folder: XSS('folder'), reason: XSS('reason') }],
  } });
  await p.open('games');
  await p.buttons('Import depot folders')[0].onclick();
  await p.settle();
  assert.deepEqual(p.changes(), [['POST', 'depots/import', null]]);
  for (const name of ['imported', 'note', 'folder', 'reason']) assert.ok(p.shown().includes(XSS(name)), name);
  await p.open('games');
  assert.ok(!p.shown().includes(XSS('reason')), 'the report is shown once');
});

test('games: an import that finds nothing says so', async () => {
  const p = adminScript({ ...DATA(), 'POST depots/import': { imported: [], skipped: [] } });
  await p.open('games');
  await p.buttons('Import depot folders')[0].onclick();
  await p.settle();
  assert.ok(p.shown().includes('Nothing to import.'));
});

test('a trailer is picked, previewed, saved through the server and removed', async () => {
  const p = adminScript(gameWith({}));
  const sent = [];
  p.artwork = (body) => {
    if (body.action === 'search') return { matches: [{ steam: 620, name: 'G' }] };
    if (body.action === 'images') return { images: { trailer: [{ url: 'u.m3u8', thumb: 't.jpg', name: 'Launch', source: 'Steam' }] } };
    if (body.action === 'trailer') sent.push(body.url);
    return { hasKey: false };
  };
  await editFirstGame(p);
  p.buttons('Find online')[0].onclick();
  await p.settle();
  await p.buttons('Use this trailer')[0].onclick();
  assert.deepEqual(sent, []);
  p.find((n) => n.tag === 'button' && n.title === 'Launch')[0].onclick();
  assert.equal(p.find((n) => n.tag === 'video' && n.src === 'u.m3u8').length, 1);
  await p.buttons('Use this trailer')[0].onclick();
  await p.settle();
  assert.deepEqual(sent, ['u.m3u8']);
  assert.equal(p.buttons('Remove trailer')[0].hidden, false);
});

const upload = (appid, status, extra = {}) => ({ appid, filename: appid + '.zip', sent: 1, total: 1, stored: 1, status, error: null, ...extra });

test('an upload of a game already in the store offers no second publish', async () => {
  const p = adminScript({
    depots: { depots: [{ appid: '5', name: 'Five', is_active: 1 }, { appid: '6', name: 'Six', is_active: 0 }] },
    '/api/admin_upload.php': [upload('5', 'done'), upload('6', 'done')],
  });
  await p.open('uploads');
  assert.equal(p.buttons('Publish').length, 1);
});

test('the finished uploads can be cleared from the queue', async () => {
  const data = { depots: { depots: [] }, '/api/admin_upload.php': [upload('5', 'uploading')] };
  const p = adminScript(data);
  await p.open('uploads');
  assert.equal(p.buttons('Clear finished').length, 0);
  for (const status of ['error', 'cancelled', 'checked']) {
    data['/api/admin_upload.php'] = [upload('7', status)];
    await p.open('uploads');
    assert.equal(p.buttons('Clear finished').length, 1, status);
  }
  data['/api/admin_upload.php'] = [upload('6', 'done')];
  await p.open('uploads');
  p.buttons('Clear finished')[0].onclick();
  await p.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(p.uploadPosts)), [{ clear: true }]);
});

test('auto remove takes only uploads that were published automatically off the queue', async () => {
  const store = new Map();
  const data = {
    depots: { depots: [] },
    '/api/admin_upload.php': [upload('5', 'done', { publish: true, published: true }), upload('6', 'done'),
      upload('7', 'done', { publish: true, publishError: 'x' }), upload('8', 'error', { publish: true })],
  };
  const p = adminScript(data, {}, { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) });
  const rows = () => [...p.shown().matchAll(/\((\d)\)/g)].map((m) => m[1]);
  await p.open('uploads');
  assert.deepEqual(rows(), ['5', '6', '7', '8']);
  assert.equal(p.uploadPosts.length, 0);
  const box = () => p.find((n) => n.name === 'auto_remove')[0];
  box().checked = true;
  box().onchange();
  await p.settle();
  assert.deepEqual(rows(), ['6', '7', '8']);
  assert.deepEqual(JSON.parse(JSON.stringify(p.uploadPosts)), [{ clear: 'published' }]);

  await p.open('uploads');
  assert.equal(box().checked, true, 'the choice is remembered');
  p.pushes.upload(upload('9', 'done', { publish: true }));
  assert.deepEqual(rows(), ['6', '7', '8', '9'], 'not yet published');
  p.pushes.upload(upload('9', 'done', { publish: true, published: true }));
  await p.settle();
  assert.deepEqual(rows(), ['6', '7', '8']);
});

const tabPanes = (p) => p.find((n) => n.dataset.pane);
const openPanes = (p) => tabPanes(p).filter((n) => !n.hidden).map((n) => n.dataset.pane);

test('the game editor is split into tabs and keeps unsaved fields while switching', async () => {
  const p = adminScript(gameWith({}));
  await editFirstGame(p);
  assert.deepEqual(openPanes(p), ['base']);
  p.find((n) => n.name === 'version')[0].value = '2.0';
  for (const [label, panes] of [['Description', ['description']], ['Start and Goldberg', ['start']], ['Install and saves', ['install', 'edited']], ['Files and media', ['media']], ['Base data', ['base']]]) {
    p.buttons(label)[0].onclick();
    assert.deepEqual(openPanes(p), panes);
    assert.equal(p.find((n) => n.tag === 'form')[0].hidden, label === 'Files and media');
  }
  assert.equal(p.find((n) => n.name === 'version')[0].value, '2.0');
});

test('the video of a hidden game can be watched once the media tab is opened', async () => {
  const p = adminScript(gameWith({ is_active: 0, trailer_url: '/data/depots/5/images/trailer.mp4' }));
  await editFirstGame(p);
  assert.equal(p.downloads.length, 0);
  p.buttons('Files and media')[0].onclick();
  p.buttons('Base data')[0].onclick();
  p.buttons('Files and media')[0].onclick();
  await p.settle();
  assert.equal(p.downloads.length, 1);
  assert.match(p.downloads[0], /admin_download\.php\?appid=.+&type=trailer$/);
  const video = p.find((n) => n.tag === 'video' && n.className === 'fume-trailer' && !n.hidden)[0];
  assert.equal(video.src, 'blob:video/mp4');
});

test('a trailer picked online for a hidden game is played from the stored file, not the source', async () => {
  const p = adminScript(gameWith({ is_active: 0 }));
  p.artwork = (body) => {
    if (body.action === 'search') return { matches: [{ steam: 620, name: 'G' }] };
    if (body.action === 'images') return { images: { trailer: [{ url: 'u.m3u8', thumb: 't.jpg', name: 'Launch', source: 'Steam' }] } };
    if (body.action === 'trailer') return { url: '/data/depots/5/images/trailer.mp4' };
    return { hasKey: false };
  };
  await editFirstGame(p);
  p.buttons('Files and media')[0].onclick();
  p.buttons('Find online')[0].onclick();
  await p.settle();
  p.find((n) => n.tag === 'button' && n.title === 'Launch')[0].onclick();
  await p.buttons('Use this trailer')[0].onclick();
  await p.settle();
  assert.equal(p.downloads.length, 1);
  assert.equal(p.find((n) => n.tag === 'video' && n.src === 'blob:video/mp4' && !n.hidden).length, 1);
});

test('a finished upload is announced once, and the publish that follows adds only its own line', async () => {
  const p = adminScript({ depots: { depots: [] }, '/api/admin_upload.php': [] });
  await p.open('uploads');
  p.pushes.upload(upload('5', 'uploading'));
  p.pushes.upload(upload('5', 'done'));
  p.pushes.upload(upload('5', 'done', { published: true }));
  p.pushes.upload(upload('5', 'done', { published: true }));
  assert.deepEqual(p.toasts, ['5.zip uploaded', '5.zip published']);
  p.pushes.upload(upload('5', 'uploading'));
  p.pushes.upload(upload('5', 'done'));
  assert.deepEqual(p.toasts, ['5.zip uploaded', '5.zip published', '5.zip uploaded'], 'a new upload of the same game is announced again');
});

test('a failed upload and a failed publish are each announced once', async () => {
  const p = adminScript({ depots: { depots: [] }, '/api/admin_upload.php': [] });
  await p.open('uploads');
  p.pushes.upload(upload('6', 'done'));
  p.pushes.upload(upload('6', 'done', { publishError: 'locked' }));
  p.pushes.upload(upload('6', 'done', { publishError: 'locked' }));
  p.pushes.upload(upload('7', 'error', { error: 'disk full' }));
  p.pushes.upload(upload('7', 'error', { error: 'disk full' }));
  assert.deepEqual(p.toasts, ['6.zip uploaded', 'Publishing failed: locked', 'Upload failed: disk full']);
});

test('edit game: a server that does not know tools has the type locked, and says why', async () => {
  for (const [extra, locked] of [[{}, true], [{ kind: 'game' }, false]]) {
    const p = adminScript(gameWith(extra));
    await editFirstGame(p);
    const type = p.find((n) => n.tag === 'select' && n.name === 'kind')[0];
    assert.equal(!!type.disabled, locked);
    assert.equal(p.shown().includes('Update the server to use this'), locked);
    await p.find((n) => n.tag === 'form')[0].listeners.submit({ preventDefault() {} });
    await p.settle();
    assert.equal('kind' in p.changes()[0][2], !locked);
  }
});

test('upload rules: one line per entry, saved and reset on the server', async () => {
  const p = adminScript({ uploadrules: { success: true, folders: ['%SystemRoot%', 'D:\\Private'], only: ['%ProgramFiles%'], files: [] } });
  await p.open('rules');
  const box = (name) => p.find((n) => n.tag === 'textarea' && n.name === name)[0];
  assert.equal(box('folders').value, '%SystemRoot%\nD:\\Private');
  box('files').value = '*.key\n\n  pagefile.sys  ';
  await p.buttons('Save rules')[0].onclick();
  await p.buttons('Restore defaults')[0].onclick();
  await p.settle();
  assert.deepEqual(p.changes(), [
    ['PUT', 'uploadrules', { folders: ['%SystemRoot%', 'D:\\Private'], only: ['%ProgramFiles%'], files: ['*.key', 'pagefile.sys'] }],
    ['PUT', 'uploadrules', { reset: true }],
  ]);
});

test('the address can name the tab to open', async () => {
  const p = adminScript(DATA(), {}, undefined, { search: '?page=admin&tab=players' });
  await p.settle();
  assert.ok(p.shown().includes(XSS('boss')));
});

test('coming back to the Uploads tab tells the tray it was seen', async () => {
  const p = adminScript({ depots: { depots: [] }, news: { news: [] } });
  const seen = () => p.requests.filter((r) => r.what === 'uploads').length;
  const back = async () => { p.pushes['document:visibilitychange'](); await p.settle(); };
  await p.open('uploads');
  const before = seen();
  await back();
  assert.equal(seen(), before + 1);
  await p.open('news');
  await back();
  assert.equal(seen(), before + 1);
});
