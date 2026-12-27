'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { adminDom } = require('./helpers/admin-dom');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'admin-scan.js'), 'utf8');
const XSS = (name) => `"'><img src=x onerror=PWN_${name}()>`;

function load() {
  const dom = adminDom();
  const toasts = [];
  const window = { fumeToast: (m) => toasts.push(m) };
  vm.runInNewContext(SOURCE, { window, document: dom.document, TextEncoder });
  return { ui: window.fumeScanUi, dom, toasts };
}
const { ui } = load();
const plain = (v) => JSON.parse(JSON.stringify(v));

const exe = (p, size = 1, suggest = 'ignore') => ({ path: p, size, kind: /\.exe$/i.test(p) ? 'exe' : 'bat', suggest });
const SCAN = () => ({
  name: 'Game', appid: null, hidden: 0,
  exes: [exe('Game/game.exe', 900, 'launch'), exe('Game/server.exe', 50), exe('_CommonRedist/vcredist_x64.exe', 10, 'install'), exe('Game/unins000.exe')],
  configs: [
    { path: 'Game/steam_settings/configs.main.ini', size: 6, content: '﻿a=1\r\n', reason: null },
    { path: 'Game/big.ini', size: 999999, content: null, reason: 'Larger than 256 KB' },
    { path: 'Game/nepice_settings/NemirtingasEpicEmu.json', size: 2, content: '{}', reason: null },
  ],
  gbe: { candidates: ['Game', '.'], listen_port: 47000, offline: true },
  nemir: { candidates: ['Game'] },
});

test('editor round trip is byte-identical', () => {
  for (const s of ['﻿a=1\r\nb=2\r\n', 'a\nb', '', 'x\r\n', 'mixed\r\nends\nhere\r']) {
    const m = ui.toEditor(s);
    assert.equal(m.text.includes('\r'), false, 'a textarea gives back LF only');
    assert.equal(ui.fromEditor(m.text, m), s);
  }
  const m = ui.toEditor('﻿a=1\r\nb=2\r\n');
  assert.equal(m.bom, true);
  assert.equal(m.eol, '\r\n');
  assert.equal(ui.fromEditor('a=1\nb=3\n', m), '﻿a=1\r\nb=3\r\n');
  assert.equal(ui.fromEditor('x\r\ny', ui.toEditor('a\nb')), 'x\ny');
});

test('choices become launch commands and install steps', () => {
  const b = ui.toBodies([{ path: 'My Game/bin/g.exe', as: 'launch', label: 'Play', args: '-w', primary: true }, { path: 'r/v.exe', as: 'install', args: '/q', elevate: true }, { path: 'x.exe', as: 'ignore' }]);
  assert.deepEqual(JSON.parse(b.launch_commands_json), [{ label: 'Play', exe_path: 'My Game\\bin', exe_name: 'g.exe', command_line: '-w', primary: true }]);
  assert.deepEqual(JSON.parse(b.install_steps_json), [{ exe: 'r\\v.exe', args: '/q', optional: false, elevate: true }]);
  const root = ui.toBodies([{ path: 'run.bat', as: 'launch', label: '', args: '' }]);
  assert.deepEqual(JSON.parse(root.launch_commands_json), [{ label: '', exe_path: '', exe_name: 'run.bat', command_line: '', primary: false }]);
});

test('without saved actions the scan suggestions are the choices', () => {
  const c = plain(ui.choicesFrom(SCAN(), null));
  assert.deepEqual(c.map((x) => [x.path, x.as, x.primary, x.missing]), [
    ['Game/game.exe', 'launch', true, false],
    ['Game/server.exe', 'ignore', false, false],
    ['_CommonRedist/vcredist_x64.exe', 'install', false, false],
    ['Game/unins000.exe', 'ignore', false, false],
  ]);
  assert.equal(c[0].label, 'Play');
  assert.equal(c[1].label, 'server', 'a row switched to Launch starts with the file name');
});

test('saved actions win over suggestions, keep their order and survive a scan that lacks them', () => {
  const saved = {
    launch_commands: [
      { label: 'Server', exe_path: 'game/', exe_name: 'SERVER.exe', command_line: '-dedicated ', primary: 0, icon: 'keep' },
      { label: 'Old', exe_path: 'Old\\Bin', exe_name: 'old.exe', command_line: '', primary: 1 },
      { label: 'Play', exe_path: 'Game', exe_name: 'game.exe', command_line: '', primary: false },
    ],
    install_steps: [{ exe: 'gone\\setup.exe', args: '/s', optional: true, elevate: false, when: 'after_extract' }],
  };
  const c = ui.choicesFrom(SCAN(), saved);
  assert.deepEqual(plain(c).map((x) => [x.path, x.as, x.missing]), [
    ['Game/server.exe', 'launch', false],
    ['Old/Bin/old.exe', 'launch', true],
    ['Game/game.exe', 'launch', false],
    ['gone/setup.exe', 'install', true],
    ['_CommonRedist/vcredist_x64.exe', 'ignore', false],
    ['Game/unins000.exe', 'ignore', false],
  ]);
  assert.equal(c[4].suggest, 'install', 'the suggestion is still shown');
  const b = ui.toBodies(c);
  assert.deepEqual(JSON.parse(b.launch_commands_json), saved.launch_commands.map((x) => ({ ...x, primary: !!x.primary })),
    'an untouched rescan keeps every saved command, its exact path text and its extra keys');
  assert.deepEqual(JSON.parse(b.install_steps_json), saved.install_steps);
});

test('the same program saved twice gives two rows', () => {
  const saved = { launch_commands: [{ label: 'A', exe_path: 'Game', exe_name: 'game.exe' }, { label: 'B', exe_path: 'Game', exe_name: 'game.exe', command_line: '-b' }] };
  const c = ui.choicesFrom(SCAN(), saved);
  assert.deepEqual(plain(c.filter((x) => x.path === 'Game/game.exe').map((x) => x.label)), ['A', 'B']);
  assert.equal(JSON.parse(ui.toBodies(c).launch_commands_json).length, 2);
});

test('more than 50 of either kind is refused', () => {
  const many = (as, n) => Array.from({ length: n }, (_, i) => ({ path: `a${i}.exe`, as }));
  assert.equal(ui.limitError([...many('launch', 50), ...many('install', 50)]), null);
  assert.match(ui.limitError(many('launch', 51)), /launch commands.*51.*50/i);
  assert.match(ui.limitError(many('install', 51)), /install steps.*51.*50/i);
});

test('actions view reads back what the admin chose and counts against the limit', () => {
  const { ui, dom } = load();
  const v = ui.actionsView(dom.h, ui.choicesFrom(SCAN(), null));
  assert.match(dom.shown(v.node), /Launch commands: 1 of 50\. Install steps: 1 of 50\./);
  const selects = dom.find(v.node, (n) => n.tag === 'select');
  selects[1].value = 'install';
  selects[1].onchange({ target: selects[1] });
  assert.match(dom.shown(v.node), /Launch commands: 1 of 50\. Install steps: 2 of 50\./);
  const args = dom.find(v.node, (n) => n.name === 'args');
  args[1].value = '/quiet';
  const elevate = dom.find(v.node, (n) => n.name === 'elevate');
  elevate[1].checked = true;
  const read = plain(v.read());
  assert.deepEqual([read[1].as, read[1].args, read[1].elevate], ['install', '/quiet', true]);
  assert.deepEqual(JSON.parse(ui.toBodies(read).install_steps_json)[0], { exe: 'Game\\server.exe', args: '/quiet', optional: false, elevate: true });
});

test('files view: edit, revert, untouched saves send nothing, gone edits can be removed', () => {
  const { ui, dom } = load();
  const saved = [{ path: 'game/steam_settings/configs.main.ini', content: '﻿a=2\r\n' }, { path: 'Game/old.ini', content: 'x' }];
  const v = ui.filesView(dom.h, { configs: SCAN().configs, saved });
  const text = dom.shown(v.node);
  assert.match(text, /Larger than 256 KB/);
  assert.match(text, /Game\/old\.ini/);
  assert.match(text, /Not in this scan/);

  const edit = () => dom.buttons(v.node, 'Edit');
  assert.equal(edit().length, 2, 'the unreadable file has no Edit');
  edit()[0].onclick();
  const area = dom.find(v.node, (n) => n.tag === 'textarea')[0];
  assert.equal(area.value, 'a=2\n', 'the saved edit is what the editor opens');
  dom.buttons(v.node, 'Save')[0].onclick();
  assert.deepEqual(plain(v.edits()), [], 'saving without a change is no edit');

  edit()[0].onclick();
  dom.find(v.node, (n) => n.tag === 'textarea')[0].value = 'a=3\n';
  dom.buttons(v.node, 'Save')[0].onclick();
  assert.deepEqual(plain(v.edits()), [{ path: 'Game/steam_settings/configs.main.ini', content: '﻿a=3\r\n' }]);
  assert.deepEqual(plain(v.removed()), []);

  dom.buttons(v.node, 'Revert')[0].onclick();
  assert.deepEqual(plain(v.edits()), []);
  assert.deepEqual(plain(v.removed()), ['game/steam_settings/configs.main.ini'], 'revert drops the saved edit too');

  dom.find(v.node, (n) => n.name === 'remove')[0].checked = true;
  assert.deepEqual(plain(v.removed()), ['game/steam_settings/configs.main.ini', 'Game/old.ini']);
});

test('the Nemir JSON editor says which keys are set per player', () => {
  const { ui, dom } = load();
  const v = ui.filesView(dom.h, { configs: SCAN().configs, saved: [] });
  dom.buttons(v.node, 'Edit')[1].onclick();
  assert.match(dom.shown(v.node), /UserName, EpicId and ProductUserId are set per player at launch\./);
});

test('an edit over 256 KB is refused in the editor', () => {
  const { ui, dom, toasts } = load();
  const v = ui.filesView(dom.h, { configs: SCAN().configs, saved: [] });
  dom.buttons(v.node, 'Edit')[0].onclick();
  dom.find(v.node, (n) => n.tag === 'textarea')[0].value = 'é'.repeat(131073);
  dom.buttons(v.node, 'Save')[0].onclick();
  assert.deepEqual(plain(v.edits()), []);
  assert.match(toasts[0], /256 KB/);
});

test('emulator view: scan values for a new game, saved values when editing', () => {
  const { ui, dom } = load();
  const fresh = ui.emulatorView(dom.h, SCAN(), null);
  assert.deepEqual(plain(fresh.read()), { gbe_settings_path: 'Game', gbe_listen_port: 47000, gbe_offline: 1, nemir_settings_path: 'Game' });
  assert.match(dom.shown(fresh.node), /top folder/);
  const pick = dom.find(fresh.node, (n) => n.tag === 'select')[0];
  pick.value = '.';
  pick.onchange({ target: pick });
  assert.equal(fresh.read().gbe_settings_path, '.');

  const none = ui.emulatorView(dom.h, { ...SCAN(), gbe: { candidates: [], listen_port: null, offline: null }, nemir: { candidates: [] } }, null);
  assert.deepEqual(plain(none.read()), { gbe_settings_path: '', gbe_listen_port: 47584, gbe_offline: 0, nemir_settings_path: '' });

  const kept = ui.emulatorView(dom.h, SCAN(), { gbe_settings_path: 'Bin', gbe_listen_port: 5000, gbe_offline: false, nemir_settings_path: '' });
  assert.deepEqual(plain(kept.read()), { gbe_settings_path: 'Bin', gbe_listen_port: 5000, gbe_offline: 0, nemir_settings_path: '' },
    'a saved empty folder stays empty');
});

test('emulator view: a saved empty folder is kept, found folders are offered and can be undone', () => {
  const { ui, dom } = load();
  const v = ui.emulatorView(dom.h, SCAN(), { gbe_settings_path: '', gbe_listen_port: 47584, gbe_offline: 1, nemir_settings_path: '' });
  assert.deepEqual(plain(v.read()), { gbe_settings_path: '', gbe_listen_port: 47584, gbe_offline: 1, nemir_settings_path: '' });
  const text = dom.shown(v.node);
  assert.match(text, /Saved: folder of the EXE, found: Game, \(top folder\)/);
  assert.match(text, /Saved: none, found: Game/);
  const [gbePick, nemirPick] = dom.find(v.node, (n) => n.tag === 'select');
  assert.ok(nemirPick, 'one found folder is offered too when editing');
  nemirPick.value = 'Game';
  nemirPick.onchange({ target: nemirPick });
  assert.equal(v.read().nemir_settings_path, 'Game');
  nemirPick.value = '';
  nemirPick.onchange({ target: nemirPick });
  assert.equal(v.read().nemir_settings_path, '');
  assert.ok(dom.find(gbePick, (n) => n.tag === 'option' && n.value === '' && /keep empty/i.test(n.textContent)).length);
  const zero = ui.emulatorView(dom.h, SCAN(), { gbe_settings_path: '', gbe_offline: 0, nemir_settings_path: '' });
  assert.equal(zero.read().gbe_offline, 0);
});

test('hostile file names and contents are never markup', () => {
  assert.doesNotMatch(SOURCE, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
  const { ui, dom } = load();
  const scan = {
    exes: [exe(XSS('exe') + '.exe', 1, 'launch')],
    configs: [{ path: XSS('ini') + '.ini', size: 1, content: XSS('content'), reason: null }, { path: XSS('bad') + '.ini', size: 1, content: null, reason: XSS('reason') }],
    gbe: { candidates: [XSS('gbe'), '.'], listen_port: null, offline: null },
    nemir: { candidates: [XSS('nemir')] },
  };
  const saved = [{ path: XSS('saved') + '.ini', content: 'x' }];
  const nodes = [
    ui.actionsView(dom.h, ui.choicesFrom(scan, { launch_commands: [{ label: XSS('label'), exe_path: XSS('dir'), exe_name: 'a.exe' }] })).node,
    ui.filesView(dom.h, { configs: scan.configs, saved }).node,
    ui.emulatorView(dom.h, scan, null).node,
  ];
  const root = dom.h.el('div', null, ...nodes);
  dom.buttons(root, 'Edit')[0].onclick();
  const text = dom.shown(root);
  for (const n of ['exe', 'ini', 'content', 'reason', 'gbe', 'nemir', 'saved', 'label', 'dir']) assert.ok(text.includes(XSS(n)), n);
  for (const n of dom.all) for (const k of Object.keys(n)) assert.ok(!/html/i.test(k), `${n.tag} got ${k}`);
});

test('a .json edit that does not parse is not saved; an untouched file is left alone', () => {
  const { ui, dom, toasts } = load();
  const configs = [{ path: 'g/a.JSON', content: '\uFEFF{"a":1}\r\n' }, { path: 'g/broken.json', content: '{oops' }, { path: 'g/c.ini', content: 'x' }];
  const v = ui.filesView(dom.h, { configs, saved: [] });
  const open = (i, value) => {
    dom.buttons(v.node, 'Edit')[i].onclick();
    if (value !== undefined) dom.find(v.node, (n) => n.tag === 'textarea')[0].value = value;
    dom.buttons(v.node, 'Save')[0].onclick();
  };
  open(1);
  assert.deepEqual([toasts.length, dom.find(v.node, (n) => n.tag === 'textarea').length, plain(v.edits())], [0, 0, []]);
  open(0, '{"a":2,}\n');
  assert.match(toasts[0], /g\/a\.JSON.*JSON/);
  assert.deepEqual(plain(v.edits()), []);
  assert.equal(dom.find(v.node, (n) => n.tag === 'textarea')[0].value, '{"a":2,}\n', 'the editor stays open');
  open(0, '{"a":2}\n');
  open(2, '{oops');
  assert.deepEqual(plain(v.edits()), [{ path: 'g/a.JSON', content: '\uFEFF{"a":2}\r\n' }, { path: 'g/c.ini', content: '{oops' }]);
  assert.equal(toasts.length, 1);
});

test('script types are labelled, also saved entries the scan no longer has', () => {
  const saved = { install_steps: ['a.reg', 'b.CRT', 'c.sh', 'd.ps1', 'e.cmd'].map((e) => ({ exe: e })) };
  const choices = plain(ui.choicesFrom({ exes: [] }, saved));
  assert.deepEqual(choices.map((c) => c.kind), ['reg', 'crt', 'sh', 'ps1', 'bat']);
});
