'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { adminScript, script } = require('./helpers/admin-dom');
const { mk } = require('./helpers/harness');

const XSS = (name) => `"'><img src=x onerror=PWN_${name}()>`;
const GB = 1024 ** 3;
const MAIN = { id: 'main', path: 'C:\\fume\\depots', available: true, free: 5 * GB, total: 10 * GB, games: 3 };
const EXTRA = { id: '0123456789ab', path: 'E:\\FUME-depots', available: true, free: 0, total: 20 * GB, games: 1 };
const GONE = { id: 'ba9876543210', path: XSS('path'), available: false, free: null, total: null, games: 7 };
const entry = (name, path, extra = {}) => ({ name, path, blocked: false, taken: false, ...extra });

const body = (p, path) => p.changes().filter(([m, at]) => m === 'POST' && at === path).map(([, , b]) => b);

async function storage(responses = {}) {
  const p = adminScript({ storage: { locations: [MAIN, EXTRA, GONE] }, ...responses });
  await p.open('storage');
  p.click = async (label, n = 0) => { const b = p.buttons(label)[n]; if (!b.disabled) await b.onclick(); await p.settle(); };
  p.openFolder = async (name) => {
    await p.find((n) => n.tag === 'button' && n.children.some((c) => c.textContent === name))[0].onclick();
    await p.settle();
  };
  p.path = () => p.find((n) => n.name === 'storage-path')[0];
  return p;
}

test('the storage script never builds markup from strings', () => {
  assert.doesNotMatch(script('admin-storage.js'), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
});

test('the tab lists the locations; main has no Remove', async () => {
  const p = await storage();
  const rows = p.find((n) => n.tag === 'tbody')[0].children.map((r) => r.children.map((c) => p.walk(c).map((n) => n.textContent ?? n).filter(Boolean).join('|')));
  assert.deepEqual(rows, [
    ['C:\\fume\\depots|Main depot folder', '5.0 GB', '10.0 GB', 'Available', '3', ''],
    ['E:\\FUME-depots', '0 B', '20.0 GB', 'Available', '1', 'Remove'],
    [XSS('path'), '—', '—', 'Drive unavailable', '7', 'Remove'],
  ]);
  const path = p.find((n) => n.textContent === XSS('path'))[0];
  assert.equal(path.dataset.noI18n, '');
  for (const n of p.all) for (const k of Object.keys(n)) assert.ok(!/html/i.test(k), `${n.tag} got ${k}`);
  await p.click('Remove');
  assert.deepEqual(p.changes(), [['DELETE', 'storage/0123456789ab', null]]);
});

test('a refused removal shows why', async () => {
  const p = await storage({ 'DELETE storage/0123456789ab': { success: false, error: 'Games still use this location' } });
  await p.click('Remove');
  assert.deepEqual(p.toasts, ['Games still use this location']);
});

test('Add browses the server; a picked folder and a typed one are posted', async () => {
  const browse = { path: '', entries: [entry('C:\\', 'C:\\', { taken: true }), entry(XSS('drive'), 'E:\\')] };
  const p = await storage({ 'POST storage/browse': browse, 'POST storage': { location: EXTRA, imported: [{ appid: '9', name: 'Nine', notes: [] }], skipped: [{ folder: 'x', reason: 'bad' }] } });
  await p.click('Add location');
  assert.deepEqual(body(p, 'storage/browse'), [{ path: '' }]);
  assert.ok(p.shown().includes(XSS('drive')));
  assert.deepEqual(p.buttons('Pick').map((b) => b.disabled), [true, false]);
  await p.click('Add this folder');
  assert.deepEqual(body(p, 'storage'), []);
  assert.equal(p.toasts.at(-1), 'Pick a folder or type its path first');
  await p.click('Pick', 1);
  assert.equal(p.path().value, 'E:\\');
  p.path().value = ' E:\\new one ';
  await p.click('Add this folder');
  assert.deepEqual(body(p, 'storage'), [{ path: 'E:\\new one' }]);
  assert.match(p.shown(), /Imported 9 \(Nine\)[\s\S]*Skipped x: bad/);
  assert.equal(p.path(), undefined, 'the browser is closed');
});

test('blocked and taken folders open but are not picked; Up goes back', async () => {
  const answers = { 'POST storage/browse': { path: '', entries: [entry('/', '/', { blocked: true, taken: true })] } };
  const p = await storage(answers);
  await p.click('Add location');
  assert.equal(p.buttons('Pick')[0].disabled, true);
  assert.equal(p.buttons('Up')[0].disabled, true);
  answers['POST storage/browse'] = { path: '/', entries: [entry('mnt', '/mnt', { taken: true })] };
  Object.assign(p.responses, answers);
  await p.openFolder('/');
  assert.equal(p.path().value, '');
  p.responses['POST storage/browse'] = { path: '/mnt', entries: [entry('disk', '/mnt/disk')] };
  await p.openFolder('mnt');
  assert.equal(p.path().value, '');
  p.responses['POST storage/browse'] = { path: '/mnt/disk', entries: [] };
  await p.openFolder('disk');
  assert.equal(p.path().value, '/mnt/disk');
  assert.match(p.shown(), /No folders here/);
  await p.click('Up');
  await p.click('Up');
  assert.deepEqual(body(p, 'storage/browse').map((b) => b.path), ['', '/', '/mnt', '/mnt/disk', '/mnt', '/']);
  assert.equal(p.path().value, '');
});

test('a path typed while the drives are still being read stays', async () => {
  const p = await storage({ 'POST storage/browse': { path: '', entries: [entry('E:\\', 'E:\\')] } });
  let release;
  p.hold = new Promise((r) => { release = r; });
  await p.click('Add location');
  p.path().value = 'E:\\Games';
  release();
  await p.settle();
  assert.equal(p.buttons('Pick').length, 1);
  assert.equal(p.path().value, 'E:\\Games');
});

test('a typed path stays when folders are opened and on Up; a cleared field is filled again', async () => {
  const p = await storage({ 'POST storage/browse': { path: '', entries: [entry('E:\\', 'E:\\'), entry('F:\\', 'F:\\', { taken: true })] } });
  await p.click('Add location');
  await p.openFolder('E:\\');
  assert.equal(p.path().value, 'E:\\');
  p.path().value = 'E:\\typed';
  await p.openFolder('E:\\');
  assert.equal(p.path().value, 'E:\\typed');
  await p.openFolder('F:\\');
  await p.click('Up');
  assert.equal(p.path().value, 'E:\\typed');
  p.path().value = '';
  await p.openFolder('E:\\');
  assert.equal(p.path().value, 'E:\\');
  await p.click('Pick');
  await p.openFolder('F:\\');
  assert.equal(p.path().value, '', 'a picked path is the browser\'s to replace');
});

test('while an add runs, Cancel and Add location are disabled, also after the tab is opened again', async () => {
  for (const answer of [{ location: EXTRA, imported: [], skipped: [] }, { success: false, error: 'No' }]) {
    const p = await storage({ 'POST storage/browse': { path: '', entries: [] }, 'POST storage': answer });
    await p.click('Add location');
    p.path().value = 'E:\\';
    let release;
    p.hold = new Promise((r) => { release = r; });
    p.buttons('Add this folder')[0].onclick();
    await p.settle();
    const disabled = () => ['Add location', 'Cancel', 'Add this folder'].flatMap((label) => p.buttons(label).map((b) => !!b.disabled));
    assert.deepEqual(disabled(), [true, true, true]);
    await p.open('storage');
    assert.deepEqual(disabled(), [true]);
    release();
    await p.settle();
    assert.deepEqual(disabled(), [false]);
    assert.equal(body(p, 'storage').length, 1);
  }
});

test('a refused add enables the buttons again', async () => {
  const p = await storage({ 'POST storage/browse': { path: '', entries: [] }, 'POST storage': { success: false, error: 'No' } });
  await p.click('Add location');
  p.path().value = 'E:\\';
  await p.click('Add this folder');
  assert.deepEqual(['Add location', 'Cancel', 'Add this folder'].map((label) => !!p.buttons(label)[0].disabled), [false, false, false]);
});

test('a refused folder keeps the browser open with the typed path', async () => {
  const p = await storage({ 'POST storage/browse': { path: '', entries: [] }, 'POST storage': { success: false, error: 'System folders cannot hold depots' } });
  await p.click('Add location');
  p.path().value = 'C:\\Windows';
  await p.click('Add this folder');
  assert.equal(p.toasts.at(-1), 'System folders cannot hold depots');
  assert.equal(p.path().value, 'C:\\Windows');
  assert.equal(p.buttons('Add this folder')[0].disabled, false);
});

test('a server without locations says so', async () => {
  const p = await storage({ storage: { httpStatus: 404 } });
  assert.match(p.shown(), /Update the server to use this/);
  assert.equal(p.buttons('Add location').length, 0);
  assert.deepEqual(p.toasts, []);
});

async function wizard(locations) {
  const p = adminScript({ depots: { depots: [] }, ...(locations && { storage: { locations } }) }, { scanArchive: async () => ({ ok: false, error: 'x' }) });
  const click = async (label) => { await p.buttons(label)[0].onclick(); await p.settle(); };
  await p.open('games');
  await click('Add game');
  const picker = p.find((n) => n.type === 'file')[0];
  picker.files = [{ name: 'Game.rar' }];
  picker.onchange();
  await p.settle();
  await click('Next');
  await click('Next');
  p.place = () => p.find((n) => n.name === 'location_id')[0];
  p.next = () => click('Next');
  p.back = () => click('Back');
  return p;
}

test('add game asks for the location when two or more are available', async () => {
  const p = await wizard([MAIN, EXTRA, GONE]);
  assert.deepEqual(p.place().children.map((o) => [o.value, o.textContent]), [['main', 'C:\\fume\\depots (5.0 GB free)'], [EXTRA.id, 'E:\\FUME-depots (0 B free)']]);
  assert.equal(p.place().value, 'main');
  p.place().value = EXTRA.id;
  await p.next();
  const [post, put] = p.changes();
  assert.deepEqual(post, ['POST', 'depots', { appid: 'noid_1', name: 'Game', is_active: 0, location_id: EXTRA.id }]);
  assert.ok(!('location_id' in put[2]));
  await p.back();
  assert.equal(p.place().disabled, true);
});

test('add game does not ask with one available location or an old server', async () => {
  for (const locations of [[MAIN, GONE], undefined]) {
    const p = await wizard(locations);
    assert.equal(p.place(), undefined);
    await p.next();
    assert.deepEqual(p.changes()[0][2], { appid: 'noid_1', name: 'Game', is_active: 0 });
    assert.deepEqual(p.toasts, []);
  }
});

test('add game does not open when the locations cannot be read', async () => {
  const p = adminScript({ depots: { depots: [] } });
  await p.open('games');
  p.failGet.add('storage');
  await p.buttons('Add game')[0].onclick();
  await p.settle();
  assert.deepEqual(p.toasts, ['Refused read']);
  assert.equal(p.buttons('Pick folder').length, 0);
});

test('the game list marks games on a missing drive', async () => {
  for (const [extra, marked] of [[{ available: false }, true], [{ available: true }, false], [{}, false]]) {
    const p = adminScript({ depots: { depots: [{ appid: '5', name: 'G', is_active: true, ...extra }] } });
    await p.open('games');
    assert.equal(p.shown().includes('Drive unavailable'), marked);
  }
});

test('admin relay: storage paths pass; only adding gets the time an import needs', async () => {
  const calls = [];
  const account = { status: () => ({ signedIn: true }), call: async (path, options) => { calls.push([options.method, path, options.timeout]); return { status: 200, data: { success: true } }; } };
  const { call } = mk({ services: { account } });
  const send = async (method, path) => (await call('POST', '/api/admin.php', { method, path, body: {} })).status;
  for (const [method, path] of [['GET', 'storage'], ['POST', 'storage/browse'], ['POST', 'storage'], ['DELETE', 'storage/0123456789ab']]) assert.equal(await send(method, path), 200);
  assert.deepEqual(calls, [
    ['GET', '/admin/api/storage', undefined], ['POST', '/admin/api/storage/browse', undefined],
    ['POST', '/admin/api/storage', 10 * 60_000], ['DELETE', '/admin/api/storage/0123456789ab', undefined],
  ]);
  assert.equal(await send('GET', 'storage/../users'), 400);
});
