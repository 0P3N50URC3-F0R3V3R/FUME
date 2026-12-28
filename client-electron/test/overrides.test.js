'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mergeIni, unionLines, applyOverrides, writeContained } = require('../game/overrides');
const { removeTree } = require('../core/saferemove');

function sandbox(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-overrides-'));
  t.after(() => removeTree(base));
  const root = path.join(base, 'game');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  return { base, root, outside };
}

function put(root, rel, data) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  return p;
}

test('mergeIni overrides keys, keeps the rest', () => {
  const out = mergeIni('[main::connectivity]\r\n; c\r\nlisten_port=47584\r\noffline=0\r\n', '[Main::Connectivity]\nOFFLINE=1\n[new]\nk=v\n');
  assert.match(out, /; c\r\nlisten_port=47584\r\n/);
  assert.match(out, /offline=1/i);
  assert.doesNotMatch(out, /offline=0/i);
  assert.match(out, /\[new\]\r\nk=v/);
});

test('mergeIni appends missing keys inside their section and keeps mixed line endings', () => {
  const out = mergeIni('top=1\n[a]\r\nx=1\r\n\r\n[b]\ny=2', 'p=0\n[A]\nz=3\n[b]\nw=4\n');
  assert.equal(out, 'top=1\np=0\r\n[a]\r\nx=1\r\nz=3\r\n\r\n[b]\ny=2\r\nw=4\r\n');
});

test('mergeIni sees a section behind a BOM and ignores comments in the override', () => {
  assert.equal(mergeIni('\uFEFF[a]\nx=1\n', '\uFEFF[a]\n;x=9\n#x=8\nx=2\n'), '\uFEFF[a]\nx=2\n');
  assert.equal(mergeIni('\uFEFF[a]\n', 'p=1\n'), '\uFEFFp=1\n[a]\n');
});

test('mergeIni recognises section headers followed by a comment', () => {
  const base = '[main::general] ; note\nx=1\n[main::stats]\t# t\ny=1\n';
  assert.equal(mergeIni(base, '[main::general]\nx=2\n[main::stats] ;o\ny=2\nz=3\n'), '[main::general] ; note\nx=2\n[main::stats]\t# t\ny=2\nz=3\n');
  assert.equal(mergeIni('[a]\nk=1\n', '[b] ; c\nk=2\n'), '[a]\nk=1\n[b] ; c\nk=2\n');
});

test('mergeIni into an empty base, and with nothing to set', () => {
  assert.equal(mergeIni('', '[a]\nk=v\n'), '[a]\nk=v\n');
  assert.equal(mergeIni('[a]\r\nk=v', ''), '[a]\r\nk=v');
});

test('unionLines', () => assert.equal(unionLines('10.0.0.1\n', '# x\n10.0.0.1\n255.255.255.255\n').trim(), '10.0.0.1\n255.255.255.255'));

test('generated ini is merged and applying twice changes nothing', (t) => {
  const { root } = sandbox(t);
  const generatedDir = path.join(root, 'bin', 'steam_settings');
  const main = put(root, 'bin/steam_settings/configs.main.ini', Buffer.from('[s]\r\nname=\xe9\xe0\r\noffline=0\r\n', 'latin1'));
  const ips = put(root, 'bin/steam_settings/custom_broadcasts.txt', '10.0.0.1');
  const overrides = [
    { path: 'bin/steam_settings/configs.main.ini', content: '[s]\noffline=1\nnick=\u00e0\n' },
    { path: 'BIN/steam_settings/custom_broadcasts.txt', content: '10.0.0.2\n10.0.0.1\n' },
    { path: 'bin/steam_settings/configs.user.ini', content: '[u]\nk=v\n' },
  ];
  const first = applyOverrides(root, overrides, { generatedDir });
  assert.deepEqual(first.skipped, []);
  assert.deepEqual(first.written, overrides.map((o) => o.path));
  const expected = Buffer.concat([
    Buffer.from('[s]\r\nname=\xe9\xe0\r\noffline=1\r\n', 'latin1'),
    Buffer.from('nick=\u00e0\r\n', 'utf8'),
  ]);
  assert.deepEqual(fs.readFileSync(main), expected);
  assert.equal(fs.readFileSync(ips, 'utf8'), '10.0.0.1\n10.0.0.2');
  assert.equal(fs.readFileSync(path.join(generatedDir, 'configs.user.ini'), 'utf8'), '[u]\nk=v\n');
  applyOverrides(root, overrides, { generatedDir });
  assert.deepEqual(fs.readFileSync(main), expected);
  assert.equal(fs.readFileSync(ips, 'utf8'), '10.0.0.1\n10.0.0.2');
});

test('ANSI and UTF-16 files keep their encoding', (t) => {
  const { root } = sandbox(t);
  const ansi = put(root, 'codex.ini', Buffer.from('; \xa9 \xf5\r\nUserName=CODEX\r\n', 'latin1'));
  const wide = put(root, 'wide.ini', Buffer.from('\uFEFFName=x', 'utf16le'));
  const utf = put(root, 'utf.ini', 'n=\u00e9');
  const overrides = [
    { path: 'codex.ini', content: '; \u00a9 \u00f5\r\nUserName={PlayerName}\r\nx=\u0151\r\n' },
    { path: 'wide.ini', content: 'Name={PlayerName}' },
    { path: 'utf.ini', content: 'n={PlayerName}' },
    { path: 'new.ini', content: 'n=\u00e9' },
  ];
  const vars = { PlayerName: '\u0150rsi P\u00e9ter' };
  const expected = Buffer.concat([Buffer.from('; \xa9 \xf5\r\nUserName=', 'latin1'), Buffer.from(`${vars.PlayerName}\r\nx=\u0151\r\n`)]);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(applyOverrides(root, overrides, { vars }).skipped, []);
    assert.deepEqual(fs.readFileSync(ansi), expected);
    assert.deepEqual(fs.readFileSync(wide), Buffer.from(`\uFEFFName=${vars.PlayerName}`, 'utf16le'));
    assert.equal(fs.readFileSync(utf, 'utf8'), `n=${vars.PlayerName}`);
    assert.equal(fs.readFileSync(path.join(root, 'new.ini'), 'utf8'), 'n=\u00e9');
  }
});

test('other files are replaced whole, folders created, BOM and CRLF byte-exact', (t) => {
  const { root } = sandbox(t);
  const ini = put(root, 'configs.main.ini', '[s]\nold=1\n');
  const content = '\uFEFF[s]\r\nnew=\u00e9\r\n';
  const r = applyOverrides(root, [
    { path: 'configs.main.ini', content },
    { path: 'a/b/c.CFG', content },
    { path: 'a\\d.json', content: '' },
  ], { generatedDir: path.join(root, 'steam_settings') });
  assert.deepEqual(r.skipped, []);
  assert.deepEqual(fs.readFileSync(ini), Buffer.from(content, 'utf8'));
  assert.deepEqual(fs.readFileSync(path.join(root, 'a', 'b', 'c.CFG')), Buffer.from(content, 'utf8'));
  assert.equal(fs.readFileSync(path.join(root, 'a', 'd.json'), 'utf8'), '');
});

test('read-only target is overwritten', (t) => {
  const { root } = sandbox(t);
  const p = put(root, 'x.ini', 'old');
  fs.chmodSync(p, 0o444);
  const r = applyOverrides(root, [{ path: 'x.ini', content: 'new' }]);
  assert.deepEqual(r.skipped, []);
  assert.equal(fs.readFileSync(p, 'utf8'), 'new');
});

test('escaping paths, junctions, bad extensions and non-arrays are skipped, others still written', (t) => {
  const { base, root, outside } = sandbox(t);
  fs.symlinkSync(outside, path.join(root, 'j'), 'junction');
  fs.symlinkSync(outside, path.join(root, 'target.ini'), 'junction');
  fs.symlinkSync(path.join(base, 'missing'), path.join(root, 'dangling'), 'junction');
  put(root, 'dir.ini/keep', '');
  const bad = [
    '', '../x.ini', 'a/../../x.ini', '..\\x.ini', '/x.ini', '\\x.ini', 'C:\\x.ini', 'C:x.ini', 'a.txt:b.ini',
    'a//b.ini', 'a/./b.ini', 'a./b.ini', 'a /b.ini', 'x.ini.', 'x.ini ', 'a\u0001.ini', 'x.exe', 'x', 'x.ini/',
    `${'a'.repeat(257)}.ini`, 'j/x.ini', 'j/sub/x.ini', 'target.ini', 'dangling/x.ini', 'dir.ini',
  ].map((p) => ({ path: p, content: 'bad' }));
  const r = applyOverrides(root, [...bad, { path: 'ok.ini', content: 'ok' }]);
  assert.deepEqual(r.written, ['ok.ini']);
  assert.deepEqual(r.skipped.map((s) => s.path), bad.map((b) => b.path));
  assert.ok(r.skipped.every((s) => s.reason));
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.deepEqual(fs.readdirSync(base).sort(), ['game', 'outside']);
});

test('bad entries and bad content are skipped', (t) => {
  const { root } = sandbox(t);
  const r = applyOverrides(root, [
    null, 'x.ini', {}, { path: 5, content: 'a' }, { path: 'n.ini' }, { path: 'n.ini', content: 5 },
    { path: 'z.ini', content: 'a\0b' }, { path: 'big.ini', content: '\u00e9'.repeat(131073) },
    { path: 'fit.ini', content: 'a'.repeat(262144) },
    { path: 'd/a.ini', content: '1' }, { path: 'D\\A.INI', content: '2' },
  ]);
  assert.deepEqual(r.written, ['fit.ini', 'd/a.ini']);
  assert.equal(r.skipped.length, 9);
  assert.equal(fs.readFileSync(path.join(root, 'd', 'a.ini'), 'utf8'), '1');
});

test('only 30 files per game', (t) => {
  const { root } = sandbox(t);
  const r = applyOverrides(root, Array.from({ length: 32 }, (_, i) => ({ path: `f${i}.txt`, content: 'a' })));
  assert.equal(r.written.length, 30);
  assert.deepEqual(r.skipped.map((s) => s.path), ['f30.txt', 'f31.txt']);
});

test('never throws on unusable input', (t) => {
  const { root } = sandbox(t);
  assert.deepEqual(applyOverrides(root, undefined), { written: [], skipped: [] });
  assert.deepEqual(applyOverrides(root, null), { written: [], skipped: [] });
  for (const v of [{}, 'x', 5]) assert.equal(applyOverrides(root, v).skipped.length, 1);
  for (const r of [undefined, '', 'relative']) {
    const out = applyOverrides(r, [{ path: 'x.ini', content: 'a' }]);
    assert.deepEqual(out.written, []);
    assert.equal(out.skipped.length, 1);
  }
});

test('a hard-linked target is not written through or merged', (t) => {
  const { root, outside } = sandbox(t);
  const secret = put(outside, 'configs.main.ini', '[s]\nk=1\n');
  const generatedDir = path.join(root, 'steam_settings');
  fs.mkdirSync(generatedDir);
  fs.linkSync(secret, path.join(generatedDir, 'configs.main.ini'));
  fs.chmodSync(secret, 0o444);
  const r = applyOverrides(root, [{ path: 'steam_settings/configs.main.ini', content: '[s]\nk=2\n' }], { generatedDir });
  assert.deepEqual(r.written, []);
  assert.equal(r.skipped.length, 1);
  assert.equal(fs.readFileSync(secret, 'utf8'), '[s]\nk=1\n');
  assert.throws(() => fs.writeFileSync(secret, 'x'));
  fs.chmodSync(secret, 0o666);
});

test('writeContained throws outside the folder or through a link', (t) => {
  const { root, outside } = sandbox(t);
  fs.symlinkSync(outside, path.join(root, 'j'), 'junction');
  for (const rel of ['../x.bin', 'j/x.bin', 'j', path.join(outside, 'x.bin'), '']) {
    assert.throws(() => writeContained(root, rel, Buffer.from('a')), undefined, rel);
  }
  assert.deepEqual(fs.readdirSync(outside), []);
  writeContained(root, 'sub/x.bin', Buffer.from([0, 255]));
  assert.deepEqual(fs.readFileSync(path.join(root, 'sub', 'x.bin')), Buffer.from([0, 255]));
});

test('an install folder reached through a junction still works', (t) => {
  const { base, root } = sandbox(t);
  const alias = path.join(base, 'alias');
  fs.symlinkSync(root, alias, 'junction');
  assert.deepEqual(applyOverrides(alias, [{ path: 'x.ini', content: 'a' }]).written, ['x.ini']);
  assert.equal(fs.readFileSync(path.join(root, 'x.ini'), 'utf8'), 'a');
});

test('Windows device names are refused before anything touches the disk', (t) => {
  const { root } = sandbox(t);
  // Stubbed: a real write to such a name would reach a device or leave an undeletable file.
  const write = t.mock.method(fs, 'writeFileSync', () => {});
  const mkdir = t.mock.method(fs, 'mkdirSync', () => {});
  const names = ['CON.ini', 'nul.txt', 'COM1.cfg', 'lpt9.json', 'aux/x.ini', 'a\\PRN .ini', 'conin$.bat', 'com\u00b9.cmd'];
  const { written, skipped } = applyOverrides(root, names.map((p) => ({ path: p, content: '' })));
  assert.deepEqual(written, []);
  assert.deepEqual(skipped.map((s) => s.path), names);
  assert.equal(write.mock.callCount() + mkdir.mock.callCount(), 0);
  assert.deepEqual(applyOverrides(root, [{ path: 'console.ini', content: '' }, { path: 'com10.cfg', content: '' }]).skipped, []);
});

// Electron's own fs shows an .asar file as a folder.
test('resolveContained and writeContained see an .asar archive as a file', (t) => {
  const originalFs = require('original-fs');
  const { asarBytes } = require('./helpers/asar');
  const { resolveContained } = require('../game/overrides');
  const { root } = sandbox(t);
  originalFs.mkdirSync(path.join(root, 'resources'));
  originalFs.writeFileSync(path.join(root, 'resources', 'app.asar'), asarBytes());
  assert.equal(resolveContained(root, 'resources/app.asar').stat.isFile(), true);
  writeContained(root, 'resources/app.asar', Buffer.from('plain'));
  assert.equal(originalFs.readFileSync(path.join(root, 'resources', 'app.asar'), 'utf8'), 'plain');
});
