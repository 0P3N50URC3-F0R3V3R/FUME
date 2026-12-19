'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const originalFs = require('original-fs');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { extract, checkListing, assertContainedTree } = require('../game/unrar');
const { asarBytes } = require('./helpers/asar');

const TOOLS = path.join(__dirname, '..', 'tools');
const RAR = path.join(TOOLS, 'Rar.exe');
const UNRAR = path.join(TOOLS, 'UnRAR.exe');

const entry = (name, type = 'File') => `        Name: ${name}\r\n        Type: ${type}\r\n  Attributes: ..A....\r\n\r\n`;
const BENIGN = `Archive: C:\\t\\a.rar\r\nDetails: RAR 5\r\n\r\n${entry('bin', 'Directory')}${entry('bin\\a.bin')}`;

// `calls` records extractions; the listing that precedes each one answers `listing`.
function fakeSpawn({ out = [], err = [], code = 0, listing = BENIGN } = {}) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    const listOnly = args[0] === 'vt';
    if (!listOnly) calls.push({ cmd, args, opts });
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.kill = () => c.emit('close', null);
    setImmediate(() => {
      if (listOnly) {
        c.stdout.emit('data', Buffer.from(listing));
        return c.emit('close', 0);
      }
      out.forEach((s) => c.stdout.emit('data', Buffer.from(s)));
      err.forEach((s) => c.stderr.emit('data', Buffer.from(s)));
      c.emit('close', code);
    });
    return c;
  };
  fn.calls = calls;
  return fn;
}

test('extract: argument array without shell, percent parsed, resolves on exit 0', async () => {
  const spawnFn = fakeSpawn({ out: ['Extracting  a.bin\b\b\b\b  10%', '\b\b\b\b 55%', '\b\b\b\b100%\n'] });
  const pcts = [];
  await extract('U-UnRAR.exe', 'T-dl_1.part', 'G-Game', (p) => pcts.push(p), { spawnFn });
  assert.deepEqual(pcts, [10, 55, 100]);
  const c = spawnFn.calls[0];
  assert.equal(c.cmd, 'U-UnRAR.exe');
  assert.deepEqual(c.args.slice(0, 4), ['x', '-y', '-o+', 'T-dl_1.part']);
  assert.equal(c.args[4], 'G-Game' + path.sep);
  assert.notEqual(c.opts.shell, true);
});

test('extract: non-zero exit rejects with last output lines', async () => {
  const spawnFn = fakeSpawn({ out: ['l1\nl2\nl3\nl4\nl5\nl6\n'], err: ['CRC failed in x.bin\n'], code: 3 });
  await assert.rejects(extract('u', 'a', 'd', null, { spawnFn }), (e) => {
    assert.match(e.message, /exit 3/);
    assert.match(e.message, /CRC failed in x\.bin/);
    assert.doesNotMatch(e.message, /l1/);
    return true;
  });
});

test('extract: spawn error rejects; aborted signal rejects with AbortError', async () => {
  const bad = () => { throw new Error('ENOENT'); };
  await assert.rejects(extract('u', 'a', 'd', null, { spawnFn: bad }), /ENOENT/);
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(extract('u', 'a', 'd', null, { spawnFn: fakeSpawn(), signal: ctrl.signal }), { name: 'AbortError' });
});

const MALICIOUS = {
  'absolute path': entry('\\Windows\\evil.exe'),
  'forward-slash absolute path': entry('/etc/x'),
  'drive path': entry('C:\\evil.exe'),
  'UNC path': entry('\\\\host\\share\\x'),
  'parent segment': entry('bin\\..\\..\\evil.exe'),
  'leading parent segment': entry('../evil.exe'),
  'parent segment with trailing space': entry('a\\.. \\x'),
  'alternate data stream': entry('game.exe:stream'),
  'windows symlink': entry('s', 'Windows symbolic link'),
  'unix symlink': entry('s', 'Unix symbolic link'),
  junction: entry('j', 'NTFS junction point'),
  'hard link': entry('h', 'Hard link'),
  'file reference': entry('r', 'File reference'),
  'name that fakes a plain type': '        Name: s\n        Type: File\n        Type: Windows symbolic link\n',
  'nothing listed': '',
};

for (const [label, bad] of Object.entries(MALICIOUS)) {
  test(`extract: refuses an archive with ${label} before extracting anything`, async () => {
    const listing = bad === '' ? '' : BENIGN + bad;
    const spawnFn = fakeSpawn({ listing });
    await assert.rejects(extract('u', 'a', 'd', null, { spawnFn }), /Archive refused/);
    assert.equal(spawnFn.calls.length, 0);
  });
}

test('checkListing accepts dotted names that do not climb', () => {
  checkListing(BENIGN + entry('..config\\a..b\\...x') + entry('.hidden'));
});

test('assertContainedTree: plain trees pass, a junction fails', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-tree-'));
  try {
    const root = path.join(tmp, 'install');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(root, 'bin', 'a'), 'a');
    assertContainedTree(root);
    assertContainedTree(path.join(tmp, 'missing'));
    fs.symlinkSync(outside, path.join(root, 'bin', 'j'), 'junction');
    assert.throws(() => assertContainedTree(root), /contains a link/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const haveTools = fs.existsSync(RAR) && fs.existsSync(UNRAR);
test('extract: a real archive holding a junction or hard link is refused', {
  skip: haveTools ? false : 'tools/Rar.exe or tools/UnRAR.exe missing',
}, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-rar-bad-'));
  try {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    for (const [name, make] of [
      ['junction', (src) => fs.symlinkSync(outside, path.join(src, 'j'), 'junction')],
      ['hardlink', (src) => fs.linkSync(path.join(src, 'a.txt'), path.join(src, 'b.txt'))],
    ]) {
      const src = path.join(tmp, name);
      fs.mkdirSync(src);
      fs.writeFileSync(path.join(src, 'a.txt'), 'content '.repeat(100));
      make(src);
      const rar = path.join(tmp, name + '.rar');
      const r = spawnSync(RAR, ['a', '-r', '-ep1', '-ol', '-oh', rar, path.join(src, '*')], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const dest = path.join(tmp, name + '-out');
      fs.mkdirSync(dest);
      await assert.rejects(extract(UNRAR, rar, dest, null), /Archive refused: it contains a link/, name);
      assert.deepEqual(fs.readdirSync(dest), [], name);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('extract: real RAR round trip with tools/Rar.exe + tools/UnRAR.exe', {
  skip: haveTools ? false : 'tools/Rar.exe or tools/UnRAR.exe missing',
}, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-rar-'));
  try {
    const src = path.join(tmp, 'src');
    fs.mkdirSync(path.join(src, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(src, 'game.exe'), 'MZ-game');
    fs.writeFileSync(path.join(src, 'bin', 'árvíz tűrő.txt'), 'u');
    fs.writeFileSync(path.join(src, 'bin', 'data.bin'), Buffer.alloc(200000, 7));
    const rar = path.join(tmp, 'a.rar');
    const r = spawnSync(RAR, ['a', '-r', '-ep1', rar, path.join(src, '*')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const dest = path.join(tmp, 'out dir');
    fs.mkdirSync(dest);
    const pcts = [];
    await extract(UNRAR, rar, dest, (p) => pcts.push(p));
    assert.equal(fs.readFileSync(path.join(dest, 'game.exe'), 'utf8'), 'MZ-game');
    assert.equal(fs.statSync(path.join(dest, 'bin', 'data.bin')).size, 200000);
    assert.equal(pcts[pcts.length - 1], 100);
    await assert.rejects(extract(UNRAR, path.join(tmp, 'missing.rar'), dest, null), /unrar failed/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('assertContainedTree: an .asar archive is a plain file and is not left open', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-asar-'));
  const asar = path.join(dir, 'app.asar');
  originalFs.writeFileSync(asar, asarBytes());
  assertContainedTree(dir);
  originalFs.unlinkSync(asar);
  originalFs.rmdirSync(dir);
});
