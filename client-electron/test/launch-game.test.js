'use strict';

// launchGame's ShellExecute fallback (elevation, .bat/.cmd), with spawn and execFile injected.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-lg-log-'));

const { launchGame, SHELL_EXECUTE_SCRIPT } = require('../core/gbe_settings');
const { waitFor } = require('./helpers/fake-server');
const { pidAlive: alive } = require('../game/procmon');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fume-lg O'Brien $(x) "));
const file = (name) => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, 'x');
  return p;
};
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const HOSTILE = '-name "Big Bob" $(calc) `whoami` & del x | more ; Remove-Item y %PATH% \'q\'';

function execStub(result = { stdout: '4321\r\n' }) {
  const calls = [];
  const fn = (f, args, opts, cb) => {
    calls.push({ file: f, args, opts });
    setImmediate(() => cb(result.err || null, result.stdout || '', ''));
  };
  fn.calls = calls;
  return fn;
}
const errorWith = (props) => Object.assign(new Error('spawn failed'), props);
const throwingSpawn = (props) => () => { throw errorWith(props); };
const emittingSpawn = (props) => () => {
  const c = new EventEmitter();
  setImmediate(() => c.emit('error', errorWith(props)));
  return c;
};

test('the ShellExecute script is a constant ProcessStartInfo over environment variables', () => {
  assert.equal(
    SHELL_EXECUTE_SCRIPT,
    '$i = New-Object System.Diagnostics.ProcessStartInfo; $i.FileName = $env:FUME_EXE; ' +
      '$i.WorkingDirectory = $env:FUME_CWD; $i.UseShellExecute = $true; ' +
      'if ($env:FUME_ARGS) { $i.Arguments = $env:FUME_ARGS }; ' +
      '[System.Diagnostics.Process]::Start($i) | ForEach-Object { $_.Id }'
  );
});

for (const [label, spawnFn] of [
  ['EACCES thrown', throwingSpawn({ code: 'EACCES' })],
  ['EINVAL thrown', throwingSpawn({ code: 'EINVAL' })],
  ['errno 740 thrown', throwingSpawn({ code: 'UNKNOWN', errno: 740 })],
  ['EACCES error event', emittingSpawn({ code: 'EACCES' })],
]) {
  test(`spawn ${label}: falls back to ShellExecute; values travel only in the environment`, async () => {
    const exe = file('setup.exe');
    const execFileFn = execStub();
    const r = await launchGame({ exe, args: HOSTILE, spawnFn, execFileFn });
    assert.deepEqual(r, { child: null, pid: 4321 });
    assert.equal(execFileFn.calls.length, 1);
    const c = execFileFn.calls[0];
    assert.equal(c.file, 'powershell.exe');
    assert.deepEqual(c.args, ['-NoProfile', '-NonInteractive', '-Command', SHELL_EXECUTE_SCRIPT]);
    assert.equal(c.opts.env.FUME_EXE, exe);
    assert.equal(c.opts.env.FUME_CWD, dir);
    assert.equal(c.opts.env.FUME_ARGS, HOSTILE);
    assert.equal(c.opts.windowsHide, true);
  });
}

test('.cmd and .bat targets go straight to ShellExecute without spawn', async () => {
  for (const name of ['start.cmd', 'START.BAT']) {
    let spawned = 0;
    const execFileFn = execStub({ stdout: 'noise\r\n99\r\n\r\n' });
    const r = await launchGame({ exe: file(name), args: '', spawnFn: () => { spawned++; }, execFileFn });
    assert.deepEqual(r, { child: null, pid: 99 });
    assert.equal(spawned, 0);
    assert.equal(execFileFn.calls[0].opts.env.FUME_ARGS, '');
    assert.equal(execFileFn.calls[0].args.at(-1), SHELL_EXECUTE_SCRIPT);
  }
});

test('ShellExecute failures reject: execFile error, no pid, execFile throwing', async () => {
  const exe = file('a.cmd');
  await assert.rejects(launchGame({ exe, execFileFn: execStub({ err: new Error('canceled by the user') }) }), /canceled/);
  await assert.rejects(launchGame({ exe, execFileFn: execStub({ stdout: 'Start-Process : nope\r\n' }) }), /no pid/);
  await assert.rejects(launchGame({ exe, execFileFn: () => { throw new Error('no powershell'); } }), /no powershell/);
});

test('other spawn errors do not fall back', async () => {
  const execFileFn = execStub();
  await assert.rejects(launchGame({ exe: file('b.exe'), spawnFn: throwingSpawn({ code: 'ENOENT' }), execFileFn }));
  await assert.rejects(launchGame({ exe: file('c.exe'), spawnFn: emittingSpawn({ code: 'EPERM' }), execFileFn }));
  assert.equal(execFileFn.calls.length, 0);
});

// Wildcard-interpreting launchers (Start-Process) read [ ] and backticks as a pattern and can start a sibling.
test('real PowerShell: brackets in the dir and file name launch exactly that file, in that dir', { skip: process.platform !== 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-lg-real-'));
  const make = (d, name, tag) => {
    fs.mkdirSync(path.join(root, d), { recursive: true });
    const script = ['@echo off', 'cd > cwd.txt', 'echo ' + tag + '> "%~dp0ran-' + tag + '.txt"', ''];
    fs.writeFileSync(path.join(root, d, name), script.join('\r\n'));
    return path.join(root, d, name);
  };
  const exe = make('Game [x]', 'run [y].cmd', 'right');
  make('Game x', 'run y.cmd', 'decoy-dir');
  make('Game x', 'run [y].cmd', 'decoy-samename');
  make('Game [x]', 'run y.cmd', 'decoy-file');
  try {
    const { pid } = await launchGame({ exe, args: '' });
    assert.ok(pid > 0);
    const right = path.join(root, 'Game [x]');
    assert.ok(await waitFor(() => fs.existsSync(path.join(right, 'ran-right.txt')), 15000), 'the requested script ran');
    assert.ok(await waitFor(() => !alive(pid), 15000));
    const ran = [];
    for (const d of ['Game x', 'Game [x]']) ran.push(...fs.readdirSync(path.join(root, d)).filter((f) => f.startsWith('ran-')));
    assert.deepEqual(ran, ['ran-right.txt']);
    assert.equal(fs.existsSync(path.join(root, 'Game x', 'cwd.txt')), false);
    const cwd = fs.readFileSync(path.join(right, 'cwd.txt'), 'utf8').trim();
    assert.equal(fs.realpathSync.native(cwd).toLowerCase(), fs.realpathSync.native(right).toLowerCase());
  } finally {
    await waitFor(() => {
      try {
        fs.rmSync(root, { recursive: true, force: true });
        return true;
      } catch {
        return false;
      }
    }, 5000);
  }
});

test('real PowerShell: backtick+bracket file name never launches the escaped-name decoy', { skip: process.platform !== 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-lg-tick-'));
  const make = (name, tag) => {
    fs.writeFileSync(path.join(root, name), ['@echo off', 'echo ' + tag + '> "%~dp0ran-' + tag + '.txt"', ''].join('\r\n'));
    return path.join(root, name);
  };
  const exe = make('a`[1`].cmd', 'right');
  make('a``[1``].cmd', 'decoy');
  const ran = () => fs.readdirSync(root).filter((f) => f.startsWith('ran-'));
  try {
    const { pid } = await launchGame({ exe, args: '' });
    assert.ok(pid > 0);
    assert.ok(await waitFor(() => ran().length > 0, 15000));
    assert.ok(await waitFor(() => !alive(pid), 15000));
    assert.deepEqual(ran(), ['ran-right.txt']);
  } finally {
    await waitFor(() => {
      try {
        fs.rmSync(root, { recursive: true, force: true });
        return true;
      } catch {
        return false;
      }
    }, 5000);
  }
});

// d
test('an error message that merely contains 740 does not trigger ShellExecute', async () => {
  const execFileFn = execStub();
  const spawnFn = throwingSpawn({ code: 'ENOENT', message: 'spawn C:\\Games\\740\\x.exe ENOENT' });
  await assert.rejects(launchGame({ exe: file('d.exe'), spawnFn, execFileFn }), /ENOENT/);
  assert.equal(execFileFn.calls.length, 0);
});

test('scripts go straight to ShellExecute with their program, in the script folder', async () => {
  const exe = file('start.ps1');
  let spawned = 0;
  const execFileFn = execStub({ stdout: '77\r\n' });
  await launchGame({ exe, args: '-a', spawnFn: () => { spawned++; }, execFileFn });
  const { env } = execFileFn.calls[0].opts;
  assert.equal(spawned, 0);
  assert.equal(path.basename(env.FUME_EXE), 'powershell.exe');
  assert.equal(env.FUME_ARGS, `-NoProfile -ExecutionPolicy Bypass -File "${exe}" -a`);
  assert.equal(env.FUME_CWD, path.dirname(exe));
});

test('a shortcut to a script targets its program, in the script folder', () => {
  const { createShortcut } = require('../core/shortcut');
  const exe = file('menu.ps1');
  const game = { name: 'G', install_path: path.dirname(exe), exe_path: exe };
  let made;
  createShortcut({ prepare: () => ({ get: () => game }) }, '1', { index: -1, desktopDir: () => path.dirname(exe), writeShortcut: (_f, o) => (made = o) });
  assert.equal(path.basename(made.target), 'powershell.exe');
  assert.equal(made.args, `-NoProfile -ExecutionPolicy Bypass -File "${exe}"`);
  assert.equal(made.cwd, path.dirname(exe));
});
