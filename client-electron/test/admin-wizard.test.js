'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { adminScript, script } = require('./helpers/admin-dom');

const XSS = (name) => `"'><img src=x onerror=PWN_${name}()>`;

const DATA = () => ({ depots: { depots: [{ appid: '5', name: 'Other', is_active: true }] } });
const SCAN = () => ({
  name: 'Cool Game', appid: '480', hidden: 1,
  exes: [
    { path: 'Game/g.exe', size: 9, kind: 'exe', suggest: 'launch' },
    { path: 'redist/vc_redist.exe', size: 1, kind: 'exe', suggest: 'install' },
  ],
  configs: [{ path: 'Game/steam_settings/configs.main.ini', size: 6, content: '﻿a=1\r\n', reason: null }],
  gbe: { candidates: ['Game'], listen_port: 47000, offline: true },
  nemir: { candidates: [] },
});
const FILE = { name: 'Cool.Game.rar' };

function wizard({ data = DATA(), scan = async () => ({ ok: true, scan: SCAN() }), upload, folder = { ok: true, token: 'tok', name: 'My_Folder.v2' } } = {}) {
  const uploads = [];
  const scanned = [];
  const p = adminScript(data, {
    scanArchive: (source) => { scanned.push(source); return scan(source); },
    pickFolder: async () => folder,
    uploadGame: async (appid, file) => { uploads.push({ appid, file, after: p.changes().length }); return upload ? upload(appid, file) : { ok: true }; },
  });
  p.uploads = uploads;
  p.scanned = scanned;
  p.start = async () => {
    await p.open('games');
    await p.buttons('Add game')[0].onclick();
    await p.settle();
  };
  p.picker = () => p.find((n) => n.tag === 'input' && n.type === 'file' && n.accept === '.rar,.zip,.7z')[0];
  p.pick = async (file = FILE) => {
    p.picker().files = [file];
    p.picker().onchange();
    await p.settle();
  };
  p.click = async (label) => {
    const b = p.buttons(label)[0];
    assert.ok(b, 'button ' + label);
    if (!b.disabled) await b.onclick();
    await p.settle();
  };
  p.named = (name) => p.find((n) => n.name === name)[0];
  p.step = () => p.find((n) => n.className === 'active' && n.tag === 'li')[0]?.textContent;
  return p;
}

const editConfig = async (p, text) => {
  p.buttons('Edit')[0].onclick();
  p.find((n) => n.tag === 'textarea' && n.name === 'content')[0].value = text;
  await p.buttons('Save')[0].onclick();
};

test('the wizard script never builds markup from strings', () => {
  assert.doesNotMatch(script('admin-wizard.js'), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
});

test('full run: calls in order, game created hidden, published only after upload done', async () => {
  const p = wizard();
  await p.start();
  assert.match(p.step(), /Game files/);
  assert.match(p.shown(), /Pick the game's folder or its \.rar, \.zip or \.7z\./);
  await p.pick();
  await p.click('Next');
  assert.match(p.step(), /Actions and files/);
  assert.match(p.shown(), /Launch commands: 1 of 50\. Install steps: 1 of 50\./);
  await editConfig(p, 'a=2\n');
  await p.click('Next');
  assert.match(p.step(), /Details/);
  assert.equal(p.named('appid').value, '480');
  assert.equal(p.named('name').value, 'Cool Game');
  p.named('genre').value = 'Shooter';
  assert.deepEqual(p.changes(), [], 'nothing is written before Details');
  await p.click('Next');

  assert.match(p.step(), /Images/);
  const changes = p.changes();
  assert.deepEqual(changes.map(([m, path]) => `${m} ${path}`), ['POST depots', 'PUT depots/480', 'PUT depots/480/files']);
  assert.deepEqual(changes[0][2], { appid: '480', name: 'Cool Game', is_active: 0 });
  const body = changes[1][2];
  assert.equal(body.is_active, 0);
  assert.equal(body.genre, 'Shooter');
  assert.deepEqual(JSON.parse(body.launch_commands_json), [{ exe_path: 'Game', exe_name: 'g.exe', label: 'Play', command_line: '', primary: true }]);
  assert.deepEqual(JSON.parse(body.install_steps_json), [{ exe: 'redist\\vc_redist.exe', args: '', optional: false, elevate: false }]);
  assert.deepEqual([body.gbe_settings_path, body.gbe_listen_port, body.gbe_offline, body.nemir_settings_path], ['Game', 47000, 1, '']);
  assert.deepEqual(changes[2][2], { path: 'Game/steam_settings/configs.main.ini', content: '﻿a=2\r\n' });
  assert.equal(p.uploads.length, 1);
  assert.equal(p.uploads[0].appid, '480');
  assert.equal(p.uploads[0].file, FILE);
  assert.equal(p.uploads[0].after, 3, 'the upload starts after the game and its files are saved');
  assert.ok(p.buttons('Upload icon').length, 'image uploads');
  assert.equal(p.buttons('Upload video').length, 5, 'the wizard has the video places too');

  await p.click('Next');
  assert.match(p.step(), /Publish/);
  await p.click('Publish');
  p.pushes.upload({ appid: '480', status: 'uploading', sent: 1, total: 2, filename: 'Cool.Game.rar' });
  await p.click('Publish');
  p.pushes.upload({ appid: 'other', status: 'done', sent: 2, total: 2, filename: 'x.rar' });
  await p.click('Publish');
  assert.equal(p.changes().length, 3, 'no publish before the upload is done');
  assert.equal(p.buttons('Publish')[0].disabled, true);
  p.pushes.upload({ appid: '480', status: 'done', sent: 2, total: 2, filename: 'Cool.Game.rar' });
  assert.equal(p.buttons('Publish')[0].disabled, false);
  assert.match(p.shown(), /upload complete/);
  await p.click('Publish');
  assert.deepEqual(p.changes().at(-1), ['PUT', 'depots/480', { is_active: 1 }]);
  assert.equal(p.changes().length, 4);
});

test('unpacking counts as a running upload', async () => {
  const p = wizard();
  await p.start();
  await p.pick();
  for (let i = 0; i < 4; i++) await p.click('Next');
  p.pushes.upload({ appid: '480', status: 'unpacking', sent: 1, total: 2, filename: 'Cool.Game.rar' });
  assert.match(p.shown(), /^Unpacking Cool\.Game\.rar$/m);
  assert.equal(p.buttons('Cancel upload').length, 1);
  assert.equal(p.buttons('Upload again').length, 0);
  assert.equal(p.buttons('Publish')[0].disabled, true);
});

test('scan failure allows continuing with an empty actions list', async () => {
  const p = wizard({ scan: async () => ({ ok: false, error: XSS('bad') }) });
  await p.start();
  await p.pick();
  assert.ok(p.shown().includes('Scan failed: ' + XSS('bad')));
  await p.click('Next');
  assert.match(p.step(), /Actions and files/);
  assert.match(p.shown(), /No programs found/);
  await p.click('Next');
  assert.equal(p.named('name').value, 'Cool Game');
  assert.equal(p.named('appid').value, 'noid_1');
  await p.click('Next');
  const body = p.changes()[1][2];
  assert.deepEqual([body.launch_commands_json, body.install_steps_json, body.gbe_settings_path, body.nemir_settings_path], ['[]', '[]', '', '']);
  assert.equal(p.uploads.length, 1);
  assert.match(p.step(), /Images/);
});

test('back and forward keeps choices and edits', async () => {
  const p = wizard();
  await p.start();
  await p.pick();
  await p.click('Next');
  p.named('label').value = 'Start';
  p.named('args').value = '-lan';
  await editConfig(p, 'b=1\n');
  await p.click('Next');
  p.named('name').value = 'Renamed';
  p.named('appid').value = '4242';
  await p.click('Back');
  await p.click('Back');
  assert.match(p.step(), /Game files/);
  assert.equal(p.picker().files[0], FILE);
  assert.ok(p.shown().includes('Cool.Game.rar'));
  await p.click('Next');
  assert.equal(p.named('label').value, 'Start');
  assert.equal(p.named('args').value, '-lan');
  await p.click('Next');
  assert.equal(p.named('name').value, 'Renamed');
  await p.click('Next');
  const changes = p.changes();
  assert.deepEqual(changes[0][2], { appid: '4242', name: 'Renamed', is_active: 0 });
  assert.equal(JSON.parse(changes[1][2].launch_commands_json)[0].label, 'Start');
  assert.equal(JSON.parse(changes[1][2].launch_commands_json)[0].command_line, '-lan');
  assert.deepEqual(changes[2][2], { path: 'Game/steam_settings/configs.main.ini', content: '﻿b=1\r\n' });
  assert.equal(p.uploads[0].file, FILE);

  // Back again after creating: the App ID is locked, a revert removes the saved file, nothing is uploaded twice.
  await p.click('Back');
  assert.equal(p.named('appid').disabled, true);
  await p.click('Back');
  await p.click('Revert');
  await p.click('Next');
  await p.click('Next');
  assert.deepEqual(p.changes().slice(3).map(([m, path, b]) => `${m} ${path} ${b.path || ''}`.trim()),
    ['PUT depots/4242', 'DELETE depots/4242/files Game/steam_settings/configs.main.ini']);
  assert.equal(p.uploads.length, 1);
});

test('taken app id stays on details; retry after a failed file save creates one depot', async () => {
  const data = DATA();
  data.depots.depots[0].appid = '480';
  const p = wizard({ data });
  await p.start();
  await p.pick();
  await p.click('Next');
  await editConfig(p, 'a=2\n');
  await p.click('Next');
  assert.equal(p.named('appid').value, '', 'a taken steam_appid.txt is not suggested');

  p.named('appid').value = '480';
  await p.click('Next');
  assert.deepEqual(p.changes(), [], 'a known taken id is not posted');
  assert.match(p.toasts.at(-1), /480.*already/);
  assert.match(p.step(), /Details/);

  p.named('appid').value = '555';
  p.refuse.add(1);
  await p.click('Next');
  assert.match(p.step(), /Details/);
  assert.equal(p.named('appid').disabled, false, 'a refused create leaves the id editable');

  p.refuse.add(4);
  await p.click('Next');
  assert.match(p.step(), /Details/);
  assert.match(p.toasts.at(-1), /Refused write 4/);
  assert.equal(p.uploads.length, 0);
  assert.equal(p.named('appid').disabled, true);

  p.named('appid').value = '777';
  await p.click('Next');
  assert.match(p.step(), /Images/);
  assert.deepEqual(p.changes().map(([m, path]) => `${m} ${path}`), [
    'POST depots', 'POST depots', 'PUT depots/555', 'PUT depots/555/files', 'PUT depots/555', 'PUT depots/555/files',
  ]);
  assert.equal(p.uploads.length, 1);
  assert.equal(p.uploads[0].appid, '555');
});

test('an app id taken in another case is neither suggested nor posted', async () => {
  const data = DATA();
  data.depots.depots[0].appid = 'noid_1';
  const p = wizard({ data, scan: async () => ({ ok: true, scan: { ...SCAN(), appid: null } }) });
  await p.start();
  await p.pick();
  await p.click('Next');
  await p.click('Next');
  assert.equal(p.named('appid').value, 'noid_2');
  p.named('appid').value = 'NOID_1';
  await p.click('Next');
  assert.deepEqual(p.changes(), []);
  assert.match(p.toasts.at(-1), /NOID_1.*already/);
});

test('the scan summary counts in singular and plural', async () => {
  const one = SCAN();
  one.exes = one.exes.slice(0, 1);
  const p = wizard({ scan: async () => ({ ok: true, scan: one }) });
  await p.start();
  await p.pick();
  assert.match(p.shown(), /Cool\.Game\.rar: 1 program, 1 config file\./);
  const none = wizard({ scan: async () => ({ ok: true, scan: { ...SCAN(), exes: [], configs: [] } }) });
  await none.start();
  await none.pick();
  assert.match(none.shown(), /Cool\.Game\.rar: 0 programs, 0 config files\./);
  const two = wizard();
  await two.start();
  await two.pick();
  assert.match(two.shown(), /Cool\.Game\.rar: 2 programs, 1 config file\./);
});

test('a refused upload start stays on details and a retry starts it once', async () => {
  let refuse = true;
  const p = wizard({ upload: async () => (refuse ? { ok: false, error: 'The folder or file cannot be read' } : { ok: true }) });
  await p.start();
  await p.pick();
  await p.click('Next');
  await p.click('Next');
  await p.click('Next');
  assert.match(p.step(), /Details/);
  assert.match(p.toasts.at(-1), /cannot be read/);
  refuse = false;
  await p.click('Next');
  await p.click('Next');
  assert.match(p.step(), /Publish/);
  await p.click('Back');
  await p.click('Back');
  await p.click('Next');
  assert.equal(p.uploads.length, 2);
  assert.equal(p.changes().filter(([m]) => m === 'POST').length, 1);
});

test('a failed or cancelled upload can be started again from Publish', async () => {
  const p = wizard();
  await p.start();
  await p.pick();
  await p.click('Next');
  await p.click('Next');
  await p.click('Next');
  await p.click('Next');
  assert.equal(p.buttons('Upload again').length, 0);
  p.pushes.upload({ appid: '480', status: 'error', sent: 1, total: 2, filename: 'Cool.Game.rar', error: XSS('net') });
  assert.ok(p.shown().includes('Upload failed: ' + XSS('net')));
  await p.click('Upload again');
  assert.equal(p.uploads.length, 2);
  assert.equal(p.uploads[1].file, FILE);
});

test('a done from an earlier upload of the same app id never enables Publish', async () => {
  let refuse = true;
  const p = wizard({ upload: async () => (refuse ? { ok: false, error: 'This game is already uploading' } : { ok: true }) });
  await p.start();
  await p.pick();
  await p.click('Next');
  await p.click('Next');
  await p.click('Next');
  assert.match(p.step(), /Details/);
  p.pushes.upload({ appid: '480', status: 'done', sent: 2, total: 2, filename: 'old.rar' });
  refuse = false;
  await p.click('Next');
  await p.click('Next');
  assert.match(p.step(), /Publish/);
  assert.equal(p.buttons('Publish')[0].disabled, true);
  await p.click('Publish');
  assert.equal(p.changes().filter(([, path, b]) => path === 'depots/480' && b.is_active === 1).length, 0);

  p.pushes.upload({ appid: '480', status: 'error', sent: 1, total: 2, filename: 'Cool.Game.rar', error: 'x' });
  refuse = true;
  await p.click('Upload again');
  assert.equal(p.buttons('Upload again').length, 1, 'a refused Upload again can be tried again');
  p.pushes.upload({ appid: '480', status: 'done', sent: 2, total: 2, filename: 'old.rar' });
  assert.equal(p.buttons('Publish')[0].disabled, true, 'pushes of a job this wizard did not start are ignored');
});

test('pushes of the new upload sent before its start returns are read back from the upload list', async () => {
  const data = DATA();
  const done = { appid: '480', status: 'done', sent: 2, total: 2, filename: 'Cool.Game.rar', error: null };
  const p = wizard({ data, upload: async () => { p.pushes.upload(done); data['/api/admin_upload.php'] = [done]; return { ok: true }; } });
  await p.start();
  await p.pick();
  await p.click('Next');
  await p.click('Next');
  await p.click('Next');
  await p.click('Next');
  assert.match(p.step(), /Publish/);
  assert.equal(p.buttons('Publish')[0].disabled, false);
  await p.click('Publish');
  assert.deepEqual(p.changes().at(-1), ['PUT', 'depots/480', { is_active: 1 }]);
});

test('leaving the wizard cancels a running scan', async () => {
  const p = wizard({ scan: () => new Promise(() => {}) });
  await p.start();
  await p.pick();
  p.pushes.scan({ stage: 'listing' });
  assert.match(p.shown(), /Listing the files/);
  assert.equal(p.buttons('Next')[0].disabled, true);
  await p.open('games');
  assert.deepEqual(p.sent, ['scan_cancel']);

  const r = wizard({ scan: () => new Promise(() => {}) });
  await r.start();
  await r.pick();
  r.pushes['window:pagehide']();
  assert.deepEqual(r.sent, ['scan_cancel'], 'going to another page');

  const q = wizard({ scan: () => new Promise(() => {}) });
  await q.start();
  await q.pick();
  await q.click('Cancel');
  assert.deepEqual(q.sent, ['scan_cancel']);
});

test('leaving the wizard does not cancel a running upload', async () => {
  const p = wizard();
  await p.start();
  await p.pick();
  await p.click('Next');
  await p.click('Next');
  await p.click('Next');
  p.pushes.upload({ appid: '480', status: 'uploading', sent: 1, total: 2, filename: 'Cool.Game.rar' });
  await p.open('games');
  await p.start();
  assert.deepEqual(p.uploadPosts, []);
  assert.deepEqual(p.sent, []);
});

test('hostile archive names and contents are never markup', async () => {
  const scan = SCAN();
  scan.name = XSS('name');
  scan.appid = XSS('appid');
  const p = wizard({ scan: async () => ({ ok: true, scan }) });
  await p.start();
  await p.pick({ name: XSS('file') + '.rar' });
  assert.ok(p.shown().includes(XSS('file')));
  await p.click('Next');
  await p.click('Next');
  assert.equal(p.named('name').value, XSS('name'));
  for (const n of p.all) for (const k of Object.keys(n)) assert.ok(!/html/i.test(k), `${n.tag} got ${k}`);
});

test('details says the App ID is the Steam App ID and shows a differing steam_appid.txt', async () => {
  const p = wizard();
  await p.start();
  await p.pick();
  await p.click('Next');
  await p.click('Next');
  assert.match(p.shown(), /written as the game's Steam App ID for GBE/);
  assert.doesNotMatch(p.shown(), /in the game says/);
  p.named('appid').value = '4242';
  p.named('appid').oninput();
  assert.match(p.shown(), /steam_appid\.txt in the game says 480/);
  p.named('appid').value = ' 480 ';
  p.named('appid').oninput();
  assert.doesNotMatch(p.shown(), /in the game says/);

  const scan = SCAN();
  scan.appid = XSS('appid');
  const q = wizard({ scan: async () => ({ ok: true, scan }) });
  await q.start();
  await q.pick();
  await q.click('Next');
  await q.click('Next');
  assert.ok(q.shown().includes('steam_appid.txt in the game says ' + XSS('appid')));
  for (const n of q.all) for (const k of Object.keys(n)) assert.ok(!/html/i.test(k), `${n.tag} got ${k}`);
});

test('Pick folder scans, prefills the name from the folder and Next uploads with the token', async () => {
  const p = wizard({ scan: async () => ({ ok: false, error: 'no' }) });
  await p.start();
  assert.equal(p.buttons('Next')[0].disabled, true);
  await p.click('Pick folder');
  assert.equal(p.scanned.length, 0, 'the ignore list comes first');
  assert.equal(p.buttons('Next')[0].disabled, true);
  await p.click('Scan');
  assert.deepEqual(JSON.parse(JSON.stringify(p.scanned)), [{ token: 'tok', name: 'My_Folder.v2' }]);
  assert.match(p.shown(), /Picked: My_Folder\.v2/);
  await p.click('Scan again');
  assert.equal(p.scanned[1].token, 'tok');
  await p.click('Next');
  await p.click('Next');
  assert.equal(p.named('name').value, 'My Folder v2');
  await p.click('Next');
  assert.equal(p.uploads[0].file.token, 'tok');
  await p.click('Next');
  assert.match(p.shown(), /My_Folder\.v2/);
});

test('a cancelled folder dialog keeps what was picked; the last pick wins', async () => {
  const folder = { ok: false, error: 'Cancelled' };
  const p = wizard({ folder });
  await p.start();
  await p.pick();
  await p.click('Pick folder');
  assert.equal(p.scanned.length, 1);
  assert.match(p.shown(), /Picked: Cool\.Game\.rar/);
  Object.assign(folder, { ok: true, token: 'tok', name: 'Dir' });
  await p.click('Pick folder');
  assert.match(p.shown(), /Picked: Dir/);
  assert.equal(p.picker().value, '', 'the same archive can be picked again');
  await p.pick();
  assert.match(p.shown(), /Picked: Cool\.Game\.rar/);
});

test('no second folder is picked while scanning or after the game is created', async () => {
  const p = wizard({ scan: () => new Promise(() => {}) });
  await p.start();
  await p.pick();
  assert.equal(p.buttons('Pick folder')[0].disabled, true);

  const q = wizard();
  await q.start();
  await q.pick();
  for (let i = 0; i < 3; i++) await q.click('Next');
  for (let i = 0; i < 3; i++) await q.click('Back');
  assert.equal(q.buttons('Pick folder')[0].disabled, true);
});

test('the wizard locks the type for a server that does not know tools', async () => {
  for (const [extra, locked] of [[{}, true], [{ kind: 'game' }, false]]) {
    const data = DATA();
    Object.assign(data.depots.depots[0], extra);
    const p = wizard({ data, scan: async () => ({ ok: false, error: 'x' }) });
    await p.start();
    await p.pick();
    await p.click('Next');
    await p.click('Next');
    const type = p.find((n) => n.tag === 'select' && n.children.some((o) => o.value === 'tool'))[0];
    assert.equal(!!type.disabled, locked);
    assert.equal(p.shown().includes('Update the server to use this'), locked);
  }
});

test('ignore rules go to the scan and the upload, are saved with the new game, and a change asks for a new scan', async () => {
  const sent = [];
  const p = adminScript(DATA(), {
    pickFolder: async () => ({ ok: true, token: 'tok', name: 'Dir' }),
    scanArchive: async (source, ignore) => { sent.push(['scan', [...ignore]]); return { ok: true, scan: SCAN() }; },
    uploadGame: async (appid, source, mode, publish, ignore) => { sent.push(['upload', [...ignore]]); return { ok: true }; },
  });
  const click = async (label) => { const b = p.buttons(label)[0]; if (!b.disabled) await b.onclick(); await p.settle(); };
  const named = (name) => p.find((n) => n.name === name)[0];
  await p.open('games');
  await click('Add game');
  await click('Pick folder');
  const type = (text) => { named('ignore_rules').value = text; named('ignore_rules').oninput(); };
  const order = () => p.find(() => true).filter((n) => n.textContent === 'Scan' || n.name === 'ignore_rules').map((n) => n.name ?? n.textContent);
  assert.deepEqual(order(), ['Scan', 'ignore_rules'], 'Scan is above the ignore list');
  type('saves/\n\n *.log ');
  await click('Scan');
  type('saves/');
  assert.equal(p.buttons('Next')[0].disabled, true);
  await click('Scan');
  named('ignore_name').value = 'Mine';
  await click('Next');
  await click('Next');
  await click('Next');
  assert.deepEqual(sent, [['scan', ['saves/', '*.log']], ['scan', ['saves/']], ['upload', ['saves/']]]);
  assert.deepEqual(p.changes().filter(([, path]) => path.endsWith('ignorelists')), [['PUT', 'depots/480/ignorelists', { name: 'Mine', rules: ['saves/'] }]]);
});

test('edit game: a saved list is loaded into the rules; ticking adds and removes a rooted rule', async () => {
  const uploaded = [];
  const p = adminScript({ depots: DATA().depots, 'depots/5/files': { files: [] }, 'depots/5/ignorelists': { lists: [{ name: 'Mine', rules: ['*.log'] }] } }, {
    pickFolder: async () => ({ ok: true, token: 'tok', name: 'Dir' }),
    listFolder: async () => ({ ok: true, entries: [{ name: 'saves', dir: true }, { name: 'a.dll', dir: false }] }),
    uploadGame: async (appid, source, mode, publish, ignore) => { uploaded.push([...ignore]); return { ok: true }; },
  });
  const click = async (label) => { await p.buttons(label)[0].onclick(); await p.settle(); };
  const named = (name) => p.find((n) => n.name === name)[0];
  await p.open('games');
  await click('Edit');
  await p.settle();
  assert.equal(named('ignore_rules').value, '');
  named('ignore_list').value = 'Mine';
  named('ignore_list').onchange();
  assert.equal(named('ignore_rules').value, '*.log');
  await click('Pick folder');
  await click('Tick files and folders');
  const boxes = p.find((n) => n.tag === 'input' && n.type === 'checkbox' && n.onchange && !n.name);
  for (const box of boxes) { box.checked = true; box.onchange(); }
  assert.equal(named('ignore_rules').value, '*.log\n/saves/\n/a.dll');
  boxes[1].checked = false;
  boxes[1].onchange();
  await click('Upload new build');
  assert.deepEqual(uploaded, [['*.log', '/saves/']]);
});

test('a server without ignore lists: saving is off and says why, typed rules still apply', async () => {
  const uploaded = [];
  const p = adminScript({ depots: DATA().depots, 'depots/5/files': { files: [] }, 'depots/5/ignorelists': { httpStatus: 404 } }, {
    pickFolder: async () => ({ ok: true, token: 'tok', name: 'Dir' }),
    uploadGame: async (appid, source, mode, publish, ignore) => { uploaded.push([...ignore]); return { ok: true }; },
  });
  await p.open('games');
  await p.buttons('Edit')[0].onclick();
  await p.settle();
  assert.match(p.shown(), /Update the server to save ignore lists/);
  assert.equal(p.buttons('Save as new')[0].disabled, true);
  await p.buttons('Pick folder')[0].onclick();
  const rules = p.find((n) => n.name === 'ignore_rules')[0];
  rules.value = '*.log';
  await p.buttons('Upload new build')[0].onclick();
  assert.deepEqual(uploaded, [['*.log']]);
});

test('a list name the server would refuse is told before the game is created', async () => {
  const p = wizard();
  await p.start();
  await p.click('Pick folder');
  p.named('ignore_rules').value = '*.log';
  await p.click('Scan');
  p.named('ignore_name').value = 'Game: my mods';
  await p.click('Next');
  assert.match(p.step(), /Game files/);
  assert.equal(p.toasts.at(-1), 'Bad list name');
  p.named('ignore_name').value = 'My mods';
  await p.click('Next');
  assert.match(p.step(), /Actions and files/);
});

test('changing the rules during a scan gives the pickers back', async () => {
  const p = wizard({ scan: () => new Promise(() => {}) });
  await p.start();
  await p.click('Pick folder');
  p.buttons('Scan')[0].onclick();
  await p.settle();
  assert.equal(p.buttons('Pick folder')[0].disabled, true);
  p.named('ignore_rules').oninput();
  assert.deepEqual([p.buttons('Pick folder')[0].disabled, p.picker().disabled, p.buttons('Scan')[0].disabled], [false, false, false]);
});
