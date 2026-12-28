'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const { listEntries, extractFiles } = require('../game/unrar');
const originalFs = require('original-fs');
const { classify, scanArchive, scanFolder } = require('../game/scan');
const { asarBytes } = require('./helpers/asar');

const TOOLS = path.join(__dirname, '..', 'tools');
const RAR = path.join(TOOLS, 'Rar.exe');
const UNRAR = path.join(TOOLS, 'UnRAR.exe');
const skip = fs.existsSync(RAR) && fs.existsSync(UNRAR) ? false : 'tools/Rar.exe or tools/UnRAR.exe missing';

const MAIN_INI = '# [main::connectivity]\r\n[main::general]\r\nnew_app_ticket=1\r\n[main::connectivity]\r\n# listen_port=1\r\nlisten_port=47584\r\noffline=0\r\n';

const SAMPLE = {
  'My Game/game.exe': Buffer.alloc(300000, 1),
  'My Game/tool.exe': 'MZ-tool',
  'My Game/unins000.exe': Buffer.alloc(400000, 2),
  'My Game/start.bat': '@echo off\r\n',
  'My Game/Árvíz.ini': '[a]\r\nname=árvíztűrő tükörfúrógép\r\n',
  'My Game/readme.txt': 'not a config',
  'My Game/_CommonRedist/vcredist_x64.exe': Buffer.alloc(500000, 3),
  'My Game/generate_interfaces_x64.exe': Buffer.alloc(600000, 4),
  'My Game/lobby_connect_x64.exe': Buffer.alloc(700000, 5),
  'My Game/steam_api.dll': 'dll',
  'My Game/steam_api64.dll': 'dll',
  'My Game/steam_settings/configs.main.ini': MAIN_INI,
  'My Game/steam_settings/configs.user.ini': '\uFEFF[user::general]\r\naccount_name=x\r\n',
  'My Game/steam_settings/steam_appid.txt': '480\r\n',
  'My Game/steam_settings/account_avatar.jpg': 'jpg',
  'My Game/steam_settings/fonts/Roboto-Medium.ttf': 'ttf',
  'My Game/steam_settings/controller/MenuControls.txt': 'menu',
  'My Game/steam_settings/branches.EXAMPLE.json': '{}',
  'My Game/steam_settings/mods.example/12345/Readme.txt': 'r',
  'My Game/epic/EOSSDK-Win64-Shipping.dll': 'dll',
  'My Game/epic/nepice_settings/NemirtingasEpicEmu.json': '{"EOSEmu":{}}',
};

function writeTree(root, files) {
  for (const [rel, data] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, data);
  }
}

async function withArchive(files, flags, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-scan-'));
  try {
    const src = path.join(tmp, 'src');
    writeTree(src, files);
    // Archives keep the read-only attribute; cleanup has to cope with it.
    for (const rel of Object.keys(files)) if (rel.endsWith('.ini')) fs.chmodSync(path.join(src, rel), 0o444);
    const archive = path.join(tmp, 'My_Game.v1.2.rar');
    const r = spawnSync(RAR, ['a', '-r', '-ep1', '-idq', ...flags, archive, path.join(src, '*')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const tmpDir = path.join(tmp, 'scan tmp');
    fs.mkdirSync(tmpDir);
    await fn({ tmp, archive, tmpDir });
  } finally {
    for (const rel of Object.keys(files)) if (rel.endsWith('.ini')) fs.chmodSync(path.join(tmp, 'src', rel), 0o644);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const configAt = (s, p) => s.configs.find((c) => c.path === p);

function checkSample(s) {
  assert.equal(s.name, 'My Game v1 2');
  assert.equal(s.appid, '480');
  assert.deepEqual(s.gbe, { candidates: ['My Game'], listen_port: 47584, offline: false });
  assert.deepEqual(s.nemir, { candidates: ['My Game/epic'] });
  assert.deepEqual(Object.fromEntries(s.exes.map((e) => [e.path.slice('My Game/'.length), `${e.kind} ${e.suggest}`])), {
    'game.exe': 'exe launch',
    'generate_interfaces_x64.exe': 'exe ignore',
    'lobby_connect_x64.exe': 'exe ignore',
    'start.bat': 'bat ignore',
    'tool.exe': 'exe ignore',
    'unins000.exe': 'exe ignore',
    '_CommonRedist/vcredist_x64.exe': 'exe install',
  });
  assert.equal(s.exes.find((e) => e.suggest === 'launch').size, 300000);
  assert.deepEqual(s.configs.map((c) => c.path).sort(), [
    'My Game/epic/nepice_settings/NemirtingasEpicEmu.json',
    'My Game/start.bat',
    'My Game/steam_settings/configs.main.ini',
    'My Game/steam_settings/configs.user.ini',
    'My Game/steam_settings/controller/MenuControls.txt',
    'My Game/steam_settings/steam_appid.txt',
    'My Game/Árvíz.ini',
  ].sort());
  assert.ok(configAt(s, 'My Game/Árvíz.ini').content.includes('ő'));
  assert.equal(configAt(s, 'My Game/steam_settings/configs.main.ini').content, MAIN_INI);
  assert.equal(configAt(s, 'My Game/steam_settings/configs.user.ini').content, SAMPLE['My Game/steam_settings/configs.user.ini']);
  assert.ok(s.configs.every((c) => c.reason === null && c.size === Buffer.byteLength(c.content)));
  assert.equal(s.hidden, 4);
}

test('scan of a sample-like archive', { skip }, () => withArchive(SAMPLE, [], async ({ archive, tmpDir }) => {
  const stages = [];
  const s = await scanArchive({ archive, unrarPath: UNRAR, tmpDir, onProgress: (p) => stages.push(p.stage) });
  checkSample(s);
  assert.deepEqual(stages, ['listing', 'reading']);
  assert.deepEqual(fs.readdirSync(tmpDir), []);
}));

test('solid archive (-s) scans the same', { skip }, () => withArchive(SAMPLE, ['-s'], async ({ archive, tmpDir }) => {
  checkSample(await scanArchive({ archive, unrarPath: UNRAR, tmpDir }));
  assert.deepEqual(fs.readdirSync(tmpDir), []);
}));

test('damaged archive rejects and leaves no temp files; abort rejects with AbortError', { skip }, () => withArchive(SAMPLE, ['-m0'], async ({ tmp, archive, tmpDir }) => {
  const bytes = fs.readFileSync(archive);
  const cut = path.join(tmp, 'cut.rar');
  fs.writeFileSync(cut, bytes.subarray(0, bytes.length >> 1));
  await assert.rejects(scanArchive({ archive: cut, unrarPath: UNRAR, tmpDir }), /unrar failed/);
  // Listing stays intact; only the extraction fails.
  const bad = path.join(tmp, 'bad.rar');
  const at = bytes.indexOf('new_app_ticket');
  assert.ok(at > 0);
  bytes[at] ^= 0xff;
  fs.writeFileSync(bad, bytes);
  await assert.rejects(scanArchive({ archive: bad, unrarPath: UNRAR, tmpDir }), /unrar failed/);
  assert.deepEqual(fs.readdirSync(tmpDir), []);

  const before = new AbortController();
  before.abort();
  await assert.rejects(scanArchive({ archive, unrarPath: UNRAR, tmpDir, signal: before.signal }), { name: 'AbortError' });
  for (const nth of [1, 2]) {
    const ctrl = new AbortController();
    let spawned = 0;
    // The abort lands once the caller has attached its listener to the nth child.
    const spawnFn = (...args) => {
      const child = spawn(...args);
      if (++spawned === nth) queueMicrotask(() => ctrl.abort());
      return child;
    };
    await assert.rejects(scanArchive({ archive, unrarPath: UNRAR, tmpDir, signal: ctrl.signal, spawnFn }), { name: 'AbortError' });
    assert.equal(spawned, nth);
  }
  assert.deepEqual(fs.readdirSync(tmpDir), []);
}));

const LIMITS = {
  'big.ini': Buffer.alloc(262145, 'a'),
  'max.ini': Buffer.alloc(262144, 'a'),
  'zero.ini': Buffer.from('a\0b'),
  'latin2.ini': Buffer.from([0x61, 0xf5, 0x62]),
  'wide.ini': Buffer.from('\uFEFFa=\u0151', 'utf16le'),
  'steam_api.dll': 'dll',
  'steam_settings/steam_appid.txt': '1337',
  'steam_settings/configs.main.ini': '[main::connectivity]\noffline=1\nlisten_port=abc\n',
};

test('not editable files carry a reason; root candidate; appid 1337 ignored', { skip }, () => withArchive(LIMITS, [], async ({ archive, tmpDir }) => {
  const s = await scanArchive({ archive, unrarPath: UNRAR, tmpDir });
  const row = (p) => [configAt(s, p).content === null, configAt(s, p).reason, configAt(s, p).size];
  assert.deepEqual(row('big.ini'), [true, 'Larger than 256 KB', 262145]);
  assert.deepEqual(row('max.ini'), [false, null, 262144]);
  assert.deepEqual(row('zero.ini'), [true, 'Not UTF-8 text', 3]);
  assert.equal(configAt(s, 'latin2.ini').content, 'a\u00f5b');
  assert.equal(configAt(s, 'wide.ini').content, '\uFEFFa=\u0151');
  assert.equal(s.appid, null);
  assert.deepEqual(s.gbe, { candidates: ['.'], listen_port: null, offline: true });
  assert.deepEqual(s.nemir, { candidates: [] });
}));

test('only the first 200 configs are read; port still comes from configs.main.ini', { skip }, () => {
  const files = { 'a/b/steam_settings/configs.main.ini': '[main::connectivity]\nlisten_port=5000\n' };
  for (let i = 0; i < 200; i++) files[`c${String(i).padStart(3, '0')}.ini`] = 'x';
  return withArchive(files, [], async ({ archive, tmpDir }) => {
    const s = await scanArchive({ archive, unrarPath: UNRAR, tmpDir });
    assert.equal(s.configs.length, 201);
    assert.equal(s.configs.filter((c) => c.content === 'x').length, 200);
    assert.deepEqual(s.configs[200], { path: 'a/b/steam_settings/configs.main.ini', size: 38, content: null, reason: 'Too many files' });
    assert.equal(s.gbe.listen_port, 5000);
    assert.deepEqual(s.exes, []);
  });
});

test('archive without anything to read scans without extracting', { skip }, () => withArchive({ 'x/data.bin': 'x' }, [], async ({ archive, tmpDir }) => {
  let spawned = 0;
  const s = await scanArchive({ archive, unrarPath: UNRAR, tmpDir, spawnFn: (...a) => { spawned++; return spawn(...a); } });
  assert.equal(spawned, 1);
  assert.deepEqual([s.exes, s.configs, s.hidden], [[], [], 0]);
}));

test('listEntries and extractFiles: "/" paths, only the requested files', { skip }, () => {
  const files = { 'a.ini': 'root', 'd/a.ini': 'deep', 'd/ lead [1] @x.ini': 'odd', '@at.ini': 'at', '-dash.ini': 'dash', 'd/ű.ini': 'u' };
  return withArchive(files, [], async ({ tmp, archive }) => {
    const entries = await listEntries(UNRAR, archive);
    assert.deepEqual(entries.find((e) => e.path === 'd'), { path: 'd', size: 0, dir: true });
    assert.deepEqual(entries.find((e) => e.path === 'd/a.ini'), { path: 'd/a.ini', size: 4, dir: false });
    const wanted = ['a.ini', 'd/ lead [1] @x.ini', '@at.ini', '-dash.ini', 'd/ű.ini'];
    const dest = path.join(tmp, 'out');
    await extractFiles(UNRAR, archive, wanted, dest);
    for (const rel of wanted.filter((p) => p.endsWith('.ini'))) fs.chmodSync(path.join(dest, rel), 0o644);
    const found = fs.readdirSync(dest, { recursive: true }).map((p) => p.split(path.sep).join('/')).sort();
    assert.deepEqual(found, ['d', ...wanted].sort());
    assert.deepEqual(fs.readdirSync(tmp).filter((n) => n.startsWith('out')), ['out']);
  });
});

function listingSpawn(listing) {
  return () => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.kill = () => {};
    setImmediate(() => {
      c.stdout.emit('data', Buffer.from(listing));
      c.emit('close', 0);
    });
    return c;
  };
}

test('listEntries refuses unsafe listings; extractFiles refuses wildcard names', async () => {
  const spawnFn = listingSpawn('        Name: ..\\evil.ini\n        Type: File\n        Size: 1\n');
  await assert.rejects(listEntries('u', 'a', { spawnFn }), /Archive refused/);
  const never = () => assert.fail('spawned');
  await assert.rejects(extractFiles('u', 'a', ['d/*.ini'], 'out', { spawnFn: never }), /Archive refused/);
  await extractFiles('u', 'a', [], 'out', { spawnFn: never });
});

const files = (...paths) => paths.map((p) => ({ path: p, size: 1, dir: false }));

test('classify: root candidates are ".", nothing found gives empty candidates', () => {
  const root = classify(files('steam_settings/configs.main.ini', 'nepice_settings/a.json'));
  assert.deepEqual([root.gbe.candidates, root.nemir.candidates], [['.'], ['.']]);
  const dlls = classify(files('Steam_API64.dll', 'x/EOSSDK-Win64-Shipping.dll'));
  assert.deepEqual([dlls.gbe.candidates, dlls.nemir.candidates], [['.'], ['x']]);
  const none = classify(files('readme.txt', 'x/steam_settings.txt'));
  assert.deepEqual(none, { exes: [], configPaths: [], hidden: 0, gbe: { candidates: [] }, nemir: { candidates: [] } });
});

test('classify: settings folders win over dlls, shallowest candidate first', () => {
  const c = classify([
    ...files('a/b/c/steam_settings/x.ini', 'a/steam_api.dll', 'a.EXAMPLE/steam_settings/y.ini'),
    { path: 'z/steam_settings', size: 0, dir: true },
  ]);
  assert.deepEqual(c.gbe.candidates, ['z', 'a/b/c']);
  assert.deepEqual(c.configPaths, ['a/b/c/steam_settings/x.ini']);
  assert.equal(c.hidden, 1);
});

test('classify: every program is a row; EXAMPLE hides only configs and emulator files', () => {
  const c = classify(files(
    'Examples/game.exe', 'Examples/run.bat', 'Examples/steam_api64.dll', 'Examples/EOSSDK-Win64-Shipping.dll',
    'Examples/settings.ini', 'Examples/data.bin', 'readme.example.md',
    'steam_settings/tool.EXAMPLE.cmd', 'steam_settings/mods.EXAMPLE/m.exe', 'steam_settings/items.EXAMPLE.json',
    'steam_settings/mods.EXAMPLE/mod_file',
  ));
  assert.deepEqual(c.exes.map((e) => `${e.path} ${e.suggest}`), [
    'Examples/game.exe launch', 'Examples/run.bat ignore', 'steam_settings/tool.EXAMPLE.cmd ignore', 'steam_settings/mods.EXAMPLE/m.exe ignore',
  ]);
  assert.deepEqual(c.configPaths, ['Examples/run.bat', 'steam_settings/tool.EXAMPLE.cmd']);
  assert.equal(c.hidden, 3);
  assert.deepEqual(c.nemir.candidates, ['Examples']);
  assert.deepEqual(classify(files('Examples/steam_api64.dll')).gbe.candidates, ['Examples']);
});

test('classify: registry files, certificates and scripts are listed, never suggested and not editable', () => {
  const c = classify([
    { path: 'game.exe', size: 1, dir: false },
    ...['a.reg', 'b.CRT', 'c.sh', 'd.Ps1', '_CommonRedist/e.reg'].map((path) => ({ path, size: 9, dir: false })),
  ]);
  assert.deepEqual(c.exes.map((e) => `${e.path} ${e.kind} ${e.suggest}`), [
    'a.reg reg ignore', 'b.CRT crt ignore', 'c.sh sh ignore', 'd.Ps1 ps1 ignore', 'game.exe exe launch', '_CommonRedist/e.reg reg ignore',
  ]);
  assert.deepEqual(c.configPaths, []);
});

// Renamed inside the archive: Rar would read these names on disk as devices.
const RENAMED = {
  'ren1.ini': 'nul.ini',
  'ren2.ini': 'sub/COM1/a.ini',
  'ren3.txt': 'steam_settings/con.txt',
  'ren4.ini': 'a<b.ini',
  'ren5.ini': 'dir /a.ini',
  'ren6.ini': '%USERNAME%.ini',
};
const UNREADABLE = {
  'game.exe': 'MZ',
  'good.ini': 'good',
  '100%.ini': 'percent',
  ...Object.fromEntries(Object.keys(RENAMED).map((name) => [name, 'x'])),
};

test('names Windows cannot create or UnRAR would expand get a reason; the rest is read', { skip }, () => withArchive(UNREADABLE, [], async ({ archive, tmpDir }) => {
  for (const [from, to] of Object.entries(RENAMED)) assert.equal(spawnSync(RAR, ['rn', '-idq', archive, from, to]).status, 0);
  assert.ok((await listEntries(UNRAR, archive)).some((e) => e.path === 'sub/COM1/a.ini'));
  const s = await scanArchive({ archive, unrarPath: UNRAR, tmpDir });
  assert.deepEqual(Object.fromEntries(s.configs.map((c) => [c.path, c.content ?? c.reason])), {
    'good.ini': 'good',
    '100%.ini': 'percent',
    'nul.ini': 'Could not be read',
    'sub/COM1/a.ini': 'Could not be read',
    'steam_settings/con.txt': 'Could not be read',
    '%USERNAME%.ini': 'Could not be read',
    'a<b.ini': 'Could not be read',
    'dir /a.ini': 'Could not be read',
  });
  assert.deepEqual(s.exes.map((e) => e.path), ['game.exe']);
  assert.deepEqual(fs.readdirSync(tmpDir), []);
}));

// Rewrites the list file before UnRAR sees it, so requested files do not come out.
const withList = (change) => (cmd, args, opts) => {
  const at = args.find((a) => a.startsWith('@'));
  if (at) fs.writeFileSync(at.slice(1), change(fs.readFileSync(at.slice(1), 'utf8')));
  return spawn(cmd, args, opts);
};

test('files missing after extraction get a reason, also when none come out', { skip }, () => withArchive({ 'a.ini': 'a', 'b.ini': 'b' }, [], async ({ archive, tmpDir }) => {
  const rows = async (change) => (await scanArchive({ archive, unrarPath: UNRAR, tmpDir, spawnFn: withList(change) })).configs.map((c) => c.content ?? c.reason);
  assert.deepEqual(await rows((list) => list.replace('b.ini', 'gone.ini')), ['a', 'Could not be read']);
  assert.deepEqual(await rows(() => 'gone.ini\r\n'), ['Could not be read', 'Could not be read']);
  assert.deepEqual(fs.readdirSync(tmpDir), []);
}));

test('a failed cleanup does not replace the scan outcome', { skip }, (t) => withArchive({ 'start.bat': 'cleanup-marker' }, ['-m0'], async ({ tmp, archive, tmpDir }) => {
  const rm = t.mock.method(require('original-fs'), 'rmdirSync', () => { throw new Error('locked'); });
  assert.equal((await scanArchive({ archive, unrarPath: UNRAR, tmpDir })).configs[0].content, 'cleanup-marker');
  const bytes = fs.readFileSync(archive);
  bytes[bytes.indexOf('cleanup-marker')] ^= 0xff;
  const bad = path.join(tmp, 'bad.rar');
  fs.writeFileSync(bad, bytes);
  await assert.rejects(scanArchive({ archive: bad, unrarPath: UNRAR, tmpDir }), /unrar failed/);
  assert.ok(rm.mock.callCount() >= 2);
}));

test('classify: suggestions', () => {
  const c = classify([
    { path: '_commonredist/big.exe', size: 90, dir: false },
    { path: 'VC_redist.x86.exe', size: 80, dir: false },
    { path: 'sub/DXSETUP.exe', size: 70, dir: false },
    { path: 'run.cmd', size: 60, dir: false },
    { path: 'a.exe', size: 10, dir: false },
    { path: 'b.EXE', size: 10, dir: false },
  ]);
  const by = Object.fromEntries(c.exes.map((e) => [e.path, e.suggest]));
  assert.deepEqual(by, { '_commonredist/big.exe': 'install', 'VC_redist.x86.exe': 'install', 'sub/DXSETUP.exe': 'install', 'run.cmd': 'ignore', 'a.exe': 'launch', 'b.EXE': 'ignore' });
  assert.deepEqual(c.configPaths, ['run.cmd']);
});

const SEVEN_ZIP = path.join(TOOLS, '7za.exe');

async function withFolder(files, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-scan-'));
  try {
    const folder = path.join(tmp, 'My_Game.v1.2');
    for (const [rel, data] of Object.entries(files)) {
      const p = path.join(folder, rel);
      originalFs.mkdirSync(path.dirname(p), { recursive: true });
      originalFs.writeFileSync(p, data);
    }
    await fn({ tmp, folder });
  } finally {
    require('../core/saferemove').removeTree(tmp);
  }
}

test('scanFolder of a tree equals scanArchive of the same tree zipped', { skip: skip || !fs.existsSync(SEVEN_ZIP) }, () => withFolder(SAMPLE, async ({ tmp, folder }) => {
  const archive = path.join(tmp, 'zipped.zip');
  const r = spawnSync(SEVEN_ZIP, ['a', '-tzip', archive, path.join(folder, '*')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const stages = [];
  const { name, ...fromFolder } = await scanFolder({ folder, onProgress: (p) => stages.push(p.stage) });
  const { name: zipName, ...fromZip } = await scanArchive({ archive, unrarPath: UNRAR, tmpDir: path.join(tmp, 'tmp') });
  assert.deepEqual(fromFolder, fromZip);
  assert.deepEqual([name, zipName], ['My Game v1 2', 'zipped']);
  checkSample({ name, ...fromFolder });
  assert.deepEqual(stages, ['listing', 'reading']);
}));

test('scanFolder reads no more than the archive scan: same size and count limits', (t) => {
  const files = { 'big.ini': Buffer.alloc(262145, 'a'), 'data.bin': 'x', 'zero.ini': Buffer.from('a\0b'), 'a/b/steam_settings/configs.main.ini': '[main::connectivity]\nlisten_port=5000\n' };
  for (let i = 0; i < 200; i++) files[`c${String(i).padStart(3, '0')}.ini`] = 'x';
  return withFolder(files, async ({ folder }) => {
    const reads = t.mock.method(originalFs, 'readFileSync');
    const s = await scanFolder({ folder });
    const read = new Set(reads.mock.calls.map((c) => path.relative(folder, c.arguments[0]).split(path.sep).join('/')));
    reads.mock.restore();
    assert.equal(read.has('big.ini') || read.has('data.bin'), false);
    // 200 configs (big.ini counts as one of them) and configs.main.ini for the port.
    assert.equal(read.size, 200);
    assert.deepEqual([configAt(s, 'big.ini').reason, configAt(s, 'zero.ini').reason], ['Larger than 256 KB', 'Too many files']);
    assert.deepEqual(configAt(s, 'a/b/steam_settings/configs.main.ini').reason, 'Too many files');
    assert.equal(s.gbe.listen_port, 5000);
  });
});

test('scanFolder: an .asar file is a file, an empty steam_settings folder counts', () => withFolder({ 'resources/app.asar': asarBytes('hidden.exe'), 'g.exe': 'MZ' }, async ({ folder }) => {
  fs.mkdirSync(path.join(folder, 'sub', 'steam_settings'), { recursive: true });
  const s = await scanFolder({ folder });
  assert.deepEqual(s.exes.map((e) => e.path), ['g.exe']);
  assert.deepEqual(s.gbe.candidates, ['sub']);
}));

test('scanFolder refuses a link inside the folder and stops when aborted', () => withFolder({ 'g.exe': 'MZ' }, async ({ tmp, folder }) => {
  const before = new AbortController();
  before.abort();
  await assert.rejects(scanFolder({ folder, signal: before.signal }), { name: 'AbortError' });
  const during = new AbortController();
  await assert.rejects(scanFolder({ folder, signal: during.signal, onProgress: () => during.abort() }), { name: 'AbortError' });
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.ini'), 'secret');
  fs.symlinkSync(outside, path.join(folder, 'link'), 'junction');
  await assert.rejects(scanFolder({ folder }), /folder contains a link: link/);
}));

test('steam_appid.txt anywhere in a game gives the appid, the emulator settings one first', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-appid-'));
  try {
    writeTree(tmp, { 'bin/x64/steam_appid.txt': '620\n', 'steam_appid.txt': '\uFEFF480\r\n' });
    assert.equal((await scanFolder({ folder: tmp })).appid, '480');
    writeTree(tmp, { 'steam_appid.txt': '1337' });
    assert.equal((await scanFolder({ folder: tmp })).appid, '620');
    writeTree(tmp, { 'deep/er/steam_settings/steam_appid.txt': '440' });
    assert.equal((await scanFolder({ folder: tmp })).appid, '440');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
