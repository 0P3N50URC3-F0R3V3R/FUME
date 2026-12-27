'use strict';

// Never spawn a fake .exe/.msi for real and never elevate: stand-ins run under Electron-as-node through
// the injected spawnFn, and the only real runs are harmless non-elevated .cmd and .ps1 files.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { runInstallSteps, INSTALL_STEP_SCRIPT } = require('../game/installsteps');
const { waitFor } = require('./helpers/fake-server');

function mkDirs(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fume-steps-')));
  const install = path.join(root, 'game');
  fs.mkdirSync(install);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const put = (rel, content = '', base = install) => {
    const p = path.join(base, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    return p;
  };
  return { root, install, put };
}

// The "program" is a script file with an .exe name; Electron-as-node runs it.
const nodeSpawn = (calls = []) => (exe, args, opts) => {
  calls.push({ exe, args, opts });
  return spawn(process.execPath, [exe, ...args], { ...opts, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
};

const appendScript = (log, tag, code = 0) =>
  `require('fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(tag)} + ' ' + JSON.stringify(process.argv.slice(2)) + ' ' + process.cwd() + '\\n');process.exit(${code});`;

function fakeChild({ code = 0, error, hang = false } = {}) {
  const c = new EventEmitter();
  c.killed = false;
  c.kill = () => {
    c.killed = true;
    setImmediate(() => c.emit('exit', null, 'SIGTERM'));
    return true;
  };
  if (!hang) {
    setImmediate(() => (error ? c.emit('error', error) : c.emit('exit', code, null)));
  }
  return c;
}

const stubSpawn = (calls, plan = () => ({})) => (exe, args, opts) => {
  const c = fakeChild(plan(exe, args, calls.length));
  calls.push({ exe, args, opts, child: c });
  return c;
};

const never = () => assert.fail('nothing may be executed');

test('two steps run sequentially in order, with parsed args and the exe dir as cwd', async (t) => {
  const { root, install, put } = mkDirs(t);
  const log = path.join(root, 'order.txt');
  put('a.exe', `setTimeout(()=>{${appendScript(log, 'a')}}, 300)`);
  put('redist/b.exe', appendScript(log, 'b'));
  const calls = [];
  await runInstallSteps([{ exe: 'a.exe', args: '/q "two words"' }, { exe: 'redist/b.exe', when: 'after_extract' }], install, () => {}, { spawnFn: nodeSpawn(calls) });
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [
    `a ["/q","two words"] ${install}`,
    `b [] ${path.join(install, 'redist')}`,
  ]);
  assert.equal(calls[0].exe, path.join(install, 'a.exe'));
  assert.equal(calls[0].opts.windowsHide, false);
  assert.equal(calls[0].opts.stdio, 'ignore');
  assert.ok(!calls[0].opts.shell);
});

test('non-optional failure stops the chain and reports the exit code', async (t) => {
  const { root, install, put } = mkDirs(t);
  const log = path.join(root, 'order.txt');
  put('a.exe', appendScript(log, 'a', 5));
  put('b.exe', appendScript(log, 'b'));
  await assert.rejects(runInstallSteps([{ exe: 'a.exe' }, { exe: 'b.exe' }], install, () => {}, { spawnFn: nodeSpawn() }), {
    message: 'Install step failed: a.exe (exit 5)',
  });
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /^b /m);
});

test('optional failure is logged and the chain continues', async (t) => {
  const { root, install, put } = mkDirs(t);
  const log = path.join(root, 'order.txt');
  put('a.exe', appendScript(log, 'a', 2));
  put('b.exe', appendScript(log, 'b'));
  const lines = [];
  await runInstallSteps([{ exe: 'a.exe', optional: true }, { exe: 'b.exe' }], install, (l) => lines.push(l), { spawnFn: nodeSpawn() });
  assert.match(fs.readFileSync(log, 'utf8'), /^b /m);
  assert.ok(lines.some((l) => l.includes('Install step failed: a.exe (exit 2)')), lines.join('|'));
});

test('exit codes 0, 3010 and 1638 are success', async (t) => {
  const { install, put } = mkDirs(t);
  put('a.exe');
  for (const code of [0, 3010, 1638]) {
    const calls = [];
    await runInstallSteps([{ exe: 'a.exe' }, { exe: 'a.exe' }], install, () => {}, { spawnFn: stubSpawn(calls, () => ({ code })) });
    assert.equal(calls.length, 2, String(code));
  }
  for (const code of [1, 1602, 1603, 1618, 1641]) {
    await assert.rejects(runInstallSteps([{ exe: 'a.exe' }], install, () => {}, { spawnFn: stubSpawn([], () => ({ code })) }), {
      message: `Install step failed: a.exe (exit ${code})`,
    });
  }
});

test('containment: escaping, absolute, UNC, drive-relative and non-file targets are rejected before anything runs', async (t) => {
  const { root, install, put } = mkDirs(t);
  const evil = put('evil.exe', '', root);
  put('ok.exe');
  put('sub/ok.exe');
  fs.mkdirSync(path.join(install, 'dir.exe'));
  const outside = path.join(root, 'outside');
  put('evil.exe', '', outside);
  fs.symlinkSync(outside, path.join(install, 'link'), 'junction');
  const drive = path.parse(install).root.slice(0, 2);
  const bad = [
    '..\\evil.exe', '../evil.exe', 'sub\\..\\..\\evil.exe', 'sub/../ok.exe', evil, path.join(install, 'ok.exe'),
    '\\Windows\\System32\\cmd.exe', '/evil.exe', '\\\\server\\share\\evil.exe', '//server/share/evil.exe', '\\\\?\\' + evil,
    `${drive}evil.exe`, `${drive}ok.exe`, 'ok.exe:stream.exe', 'link\\evil.exe', 'dir.exe', 'missing.exe', '', '.',
  ];
  for (const exe of bad) {
    await assert.rejects(
      runInstallSteps([{ exe }], install, () => {}, { spawnFn: never, execFileFn: never }),
      /^Error: Install step failed: /,
      JSON.stringify(exe)
    );
    await assert.rejects(runInstallSteps([{ exe, elevate: true }], install, () => {}, { spawnFn: never, execFileFn: never }), /Install step failed/, JSON.stringify(exe));
  }
});

test('containment: a file symlink pointing outside the install dir is rejected', async (t) => {
  const { root, install, put } = mkDirs(t);
  const evil = put('evil.exe', '', root);
  try {
    fs.symlinkSync(evil, path.join(install, 'flink.exe'), 'file');
  } catch (e) {
    if (e.code === 'EPERM') return t.skip('file symlinks need privilege on this machine');
    throw e;
  }
  await assert.rejects(runInstallSteps([{ exe: 'flink.exe' }], install, () => {}, { spawnFn: never }), /outside the install directory/);
});

test('each step is validated right before it runs (an earlier step may create it)', async (t) => {
  const { install, put } = mkDirs(t);
  put('a.exe');
  const calls = [];
  const spawnFn = stubSpawn(calls, (exe) => {
    if (path.basename(exe) === 'a.exe') put('made.exe');
    return {};
  });
  await runInstallSteps([{ exe: 'a.exe' }, { exe: 'made.exe' }], install, () => {}, { spawnFn });
  assert.equal(calls.length, 2);
});

test('malformed steps: non-array and missing exe fail; optional ones are skipped; other "when" values do not run', async (t) => {
  const { install, put } = mkDirs(t);
  put('a.exe');
  put('notes.txt');
  for (const steps of [{}, 'x', null, undefined]) {
    await assert.rejects(runInstallSteps(steps, install, () => {}, { spawnFn: never }), /Install steps/);
  }
  for (const step of [null, 'a.exe', {}, { exe: 5 }, { exe: 'a.exe', args: ['x'] }, { exe: 'notes.txt' }]) {
    await assert.rejects(runInstallSteps([step], install, () => {}, { spawnFn: never, execFileFn: never }), /Install step failed/, JSON.stringify(step));
  }
  const calls = [];
  const lines = [];
  await runInstallSteps(
    [{ optional: true }, { exe: 7, optional: true }, { exe: '..\\x.exe', optional: true }, { exe: 'a.exe', when: 'before_launch' }, { exe: 'a.exe' }],
    install,
    (l) => lines.push(l),
    { spawnFn: stubSpawn(calls) }
  );
  assert.equal(calls.length, 1);
  assert.ok(lines.length >= 4, lines.join('|'));
});

test('.msi goes through the ProcessStartInfo script: msiexec in env, admin args unchanged, visible window', async (t) => {
  const { install, put } = mkDirs(t);
  const msi = put('redist [x]/vc & co 100%.msi');
  const args = '/qn /norestart TARGETDIR="C:\\Program Files\\a b" PROP="x y & z|<^%PATH%>"';
  const calls = [];
  const step = { exe: 'redist [x]/vc & co 100%.msi' };
  await runInstallSteps([{ ...step, args }, { ...step, args, elevate: true }, step], install, () => {}, { spawnFn: never, execFileFn: stubExecFile(calls) });
  assert.equal(calls.length, 3);
  for (const c of calls) {
    assert.deepEqual(c.argv, ['-NoProfile', '-NonInteractive', '-Command', INSTALL_STEP_SCRIPT]);
    assert.equal(c.opts.env.FUME_STEP_FILE, path.join(process.env.SystemRoot, 'System32', 'msiexec.exe'));
    assert.equal(c.opts.env.FUME_STEP_CWD, path.dirname(msi));
    assert.equal(c.opts.env.FUME_STEP_HIDDEN, '');
  }
  assert.deepEqual(calls.map((c) => c.opts.env.FUME_STEP_ARGS), [`/i "${msi}" ${args}`, `/i "${msi}" ${args}`, `/i "${msi}"`]);
  assert.deepEqual(calls.map((c) => c.opts.env.FUME_STEP_ELEVATE), ['', '1', '']);
});

test('spawn failures: EACCES / 740 ask for elevate and nothing is elevated; other errors fail the step', async (t) => {
  const { install, put } = mkDirs(t);
  put('a.exe');
  const errs = [Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }), Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN', errno: 740 })];
  for (const error of errs) {
    for (const spawnFn of [stubSpawn([], () => ({ error })), () => { throw error; }]) {
      await assert.rejects(runInstallSteps([{ exe: 'a.exe' }], install, () => {}, { spawnFn, execFileFn: never }), /Install step failed: a\.exe .*"elevate": true/);
    }
  }
  const enoent = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
  await assert.rejects(runInstallSteps([{ exe: 'a.exe' }], install, () => {}, { spawnFn: stubSpawn([], () => ({ error: enoent })) }), /Install step failed: a\.exe .*ENOENT/);
});

test('an error message that merely contains 740 gives no elevation hint', async (t) => {
  const { install, put } = mkDirs(t);
  put('a.exe');
  const error = Object.assign(new Error('spawn C:\\Games\\740\\a.exe ENOENT'), { code: 'ENOENT' });
  await assert.rejects(
    runInstallSteps([{ exe: 'a.exe' }], install, () => {}, { spawnFn: stubSpawn([], () => ({ error })), execFileFn: never }),
    (e) => /ENOENT/.test(e.message) && !/"elevate": true/.test(e.message)
  );
});

function stubExecFile(calls, result = { err: null, stderr: '' }) {
  return (file, argv, opts, cb) => {
    calls.push({ file, argv, opts });
    const c = fakeChild({ hang: true });
    setImmediate(() => cb(result.err, '', result.stderr));
    return c;
  };
}

test('elevate and batch steps use the constant script; values travel only in the environment', async (t) => {
  const { install, put } = mkDirs(t);
  const rel = "d $(calc) `x`/s'tep $(1).exe";
  const exe = put(rel);
  const bat = put('b.CMD');
  const msi = put('m 1.msi');
  const args = '/S "a b" $(Remove-Item x) `n ; & whoami \'q\'';
  const batArgs = '/S "a b" $(Remove-Item x) `n ; whoami \'q\'';
  const calls = [];
  await runInstallSteps(
    [{ exe: rel, args, elevate: true }, { exe: 'b.CMD', args: batArgs }, { exe: 'b.CMD', elevate: true }, { exe: 'm 1.msi', args: '/qn', elevate: true }],
    install,
    () => {},
    { spawnFn: never, execFileFn: stubExecFile(calls) }
  );
  assert.equal(calls.length, 4);
  for (const c of calls) {
    assert.equal(c.file, path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
    assert.deepEqual(c.argv, ['-NoProfile', '-NonInteractive', '-Command', INSTALL_STEP_SCRIPT]);
    assert.ok(!c.opts.shell);
    assert.equal(c.opts.windowsHide, true);
  }
  const env = (i) => calls[i].opts.env;
  assert.equal(env(0).FUME_STEP_FILE, exe);
  assert.equal(env(0).FUME_STEP_ARGS, args);
  assert.equal(env(0).FUME_STEP_CWD, path.dirname(exe));
  assert.equal(env(0).FUME_STEP_ELEVATE, '1');
  assert.equal(env(1).FUME_STEP_FILE, bat);
  assert.equal(env(1).FUME_STEP_ARGS, batArgs);
  assert.equal(env(1).FUME_STEP_HIDDEN, '1');
  assert.equal(env(0).FUME_STEP_HIDDEN, '');
  assert.equal(env(1).FUME_STEP_ELEVATE, '');
  assert.equal(env(2).FUME_STEP_ELEVATE, '1');
  assert.equal(env(3).FUME_STEP_FILE, path.join(process.env.SystemRoot, 'System32', 'msiexec.exe'));
  assert.equal(env(3).FUME_STEP_ARGS, `/i "${msi}" /qn`);
  assert.match(INSTALL_STEP_SCRIPT, /System\.Diagnostics\.ProcessStartInfo/);
  assert.match(INSTALL_STEP_SCRIPT, /UseShellExecute = \$true/);
  assert.doesNotMatch(INSTALL_STEP_SCRIPT, /Start-Process|Invoke-Expression/);
});

test('elevate path: exit codes and a canceled UAC prompt', async (t) => {
  const { install, put } = mkDirs(t);
  put('a.exe');
  const run = (result) => runInstallSteps([{ exe: 'a.exe', elevate: true }], install, () => {}, { spawnFn: never, execFileFn: stubExecFile([], result) });
  await run({ err: Object.assign(new Error('x'), { code: 3010 }), stderr: '' });
  await run({ err: Object.assign(new Error('x'), { code: 1638 }), stderr: '' });
  await assert.rejects(run({ err: Object.assign(new Error('x'), { code: 1603 }), stderr: '' }), { message: 'Install step failed: a.exe (exit 1603)' });
  await assert.rejects(
    run({ err: Object.assign(new Error('x'), { code: 1 }), stderr: 'FUME_STEP_START_FAILED 1223 The operation was canceled by the user\r\n' }),
    /Install step failed: a\.exe .*canceled by the user/
  );
  await assert.rejects(run({ err: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), stderr: '' }), /Install step failed: a\.exe .*ENOENT/);
});

test('real non-elevated ProcessStartInfo run: [ ] dir is taken literally and the exit code propagates', async (t) => {
  const { root, put } = mkDirs(t);
  const install = path.join(root, 'x [y]');
  const decoy = path.join(root, 'x y');
  const cmd = (tag) => `@echo off\r\necho ${tag} %1 %2> "%~dp0ran.txt"\r\ncd > "%~dp0cwd.txt"\r\nexit /b %1\r\n`;
  put('s [1].cmd', cmd('real'), install);
  put('s 1.cmd', cmd('decoy'), install);
  put('s [1].cmd', cmd('decoy'), decoy);
  const run = (args) => runInstallSteps([{ exe: 's [1].cmd', args }], install, () => {}, { spawnFn: never });
  await run('0 first');
  assert.equal(fs.readFileSync(path.join(install, 'ran.txt'), 'utf8').trim(), 'real 0 first');
  assert.equal(fs.readFileSync(path.join(install, 'cwd.txt'), 'utf8').trim().toLowerCase(), install.toLowerCase());
  await assert.rejects(run('7 "a b"'), { message: 'Install step failed: s [1].cmd (exit 7)' });
  assert.equal(fs.readFileSync(path.join(install, 'ran.txt'), 'utf8').trim(), 'real 7 "a b"');
  await run('3010');
  assert.equal(fs.existsSync(path.join(decoy, 'ran.txt')), false);
});

test('real batch run in a dir with cmd metacharacters', async (t) => {
  const { root, put } = mkDirs(t);
  const install = path.join(root, 'a & b (x86) ^c');
  put('go (1).bat', '@echo off\r\necho ok> "%~dp0ran.txt"\r\nexit /b 4\r\n', install);
  await assert.rejects(runInstallSteps([{ exe: 'go (1).bat' }], install, () => {}, { spawnFn: never }), { message: 'Install step failed: go (1).bat (exit 4)' });
  assert.equal(fs.readFileSync(path.join(install, 'ran.txt'), 'utf8').trim(), 'ok');
});

test('timeout kills the child and fails the step', async (t) => {
  const { root, install, put } = mkDirs(t);
  const pidFile = path.join(root, 'pid');
  put('a.exe', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));setInterval(()=>{}, 1000)`);
  await assert.rejects(runInstallSteps([{ exe: 'a.exe' }, { exe: 'a.exe' }], install, () => {}, { spawnFn: nodeSpawn(), timeoutMs: 3000 }), /Install step failed: a\.exe \(timed out/);
  assert.ok(await waitFor(() => !alive(Number(fs.readFileSync(pidFile, 'utf8')))));

  const calls = [];
  await runInstallSteps([{ exe: 'a.exe', optional: true }, { exe: 'a.exe' }], install, () => {}, {
    spawnFn: stubSpawn(calls, (e, a, i) => ({ hang: i === 0 })),
    timeoutMs: 100,
  });
  assert.equal(calls[0].child.killed, true);
  assert.equal(calls.length, 2);
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('abort kills the running child, rejects with AbortError and runs no further steps (optional included)', async (t) => {
  const { root, install, put } = mkDirs(t);
  const pidFile = path.join(root, 'pid');
  put('a.exe', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));setInterval(()=>{}, 1000)`);
  const ctrl = new AbortController();
  const calls = [];
  const p = runInstallSteps([{ exe: 'a.exe', optional: true }, { exe: 'a.exe' }], install, () => {}, { spawnFn: nodeSpawn(calls), signal: ctrl.signal });
  const rejected = assert.rejects(p, { name: 'AbortError' });
  assert.ok(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== ''));
  ctrl.abort();
  await rejected;
  assert.equal(calls.length, 1);
  assert.ok(await waitFor(() => !alive(Number(fs.readFileSync(pidFile, 'utf8')))));
  await assert.rejects(runInstallSteps([{ exe: 'a.exe' }], install, () => {}, { spawnFn: never, signal: ctrl.signal }), { name: 'AbortError' });
});

test('abort of a real batch step also kills what the batch started', async (t) => {
  const { root, install, put } = mkDirs(t);
  const pidFile = path.join(root, 'pid');
  const script = put('wait.js', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));setTimeout(()=>{}, 60000)`);
  put('w.cmd', `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "${script}"\r\n`);
  const ctrl = new AbortController();
  const rejected = assert.rejects(runInstallSteps([{ exe: 'w.cmd' }], install, () => {}, { signal: ctrl.signal }), { name: 'AbortError' });
  assert.ok(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== '', 20000));
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => {
    if (alive(pid)) process.kill(pid);
  });
  ctrl.abort();
  await rejected;
  assert.ok(await waitFor(() => !alive(pid), 10000));
});

test('real script: a start failure is reported with the marker the runner parses', async (t) => {
  const { install } = mkDirs(t);
  const execFileFn = (file, argv, opts, cb) =>
    require('node:child_process').execFile(file, argv, { ...opts, env: { ...opts.env, FUME_STEP_FILE: path.join(install, 'gone.cmd') } }, cb);
  fs.writeFileSync(path.join(install, 'a.cmd'), '@exit /b 0');
  await assert.rejects(runInstallSteps([{ exe: 'a.cmd' }], install, () => {}, { execFileFn }), /Install step failed: a\.cmd \(could not start: \S/);
});

test('batch args with cmd metacharacters are rejected before anything runs; optional rules apply', async (t) => {
  const { install, put } = mkDirs(t);
  put('a.cmd');
  put('b.BaT');
  for (const bad of ['&', '|', '<', '>', '^', '%', '\r', '\n']) {
    for (const [exe, elevate] of [['a.cmd', false], ['b.BaT', true]]) {
      await assert.rejects(
        runInstallSteps([{ exe, args: `x ${bad} y`, elevate }], install, () => {}, { spawnFn: never, execFileFn: never }),
        /^Error: Install step failed: .*args of a \.bat\/\.cmd step must not contain/,
        JSON.stringify([exe, bad])
      );
    }
  }
  const calls = [];
  const lines = [];
  await runInstallSteps([{ exe: 'a.cmd', args: 'a&b', optional: true }, { exe: 'a.cmd' }], install, (l) => lines.push(l), { execFileFn: stubExecFile(calls) });
  assert.equal(calls.length, 1);
  assert.ok(lines.some((l) => l.includes('must not contain')), lines.join('|'));
});

test('real batch step: a command chained in args does not run', async (t) => {
  const { root, install, put } = mkDirs(t);
  put('go.cmd', '@echo off\r\necho ran> "%~dp0ran.txt"\r\nexit /b 0\r\n');
  const injected = path.join(root, 'inj.txt');
  await assert.rejects(runInstallSteps([{ exe: 'go.cmd', args: `x & echo injected> "${injected}"` }], install, () => {}, { spawnFn: never }), /must not contain/);
  assert.equal(fs.existsSync(injected), false);
  assert.equal(fs.existsSync(path.join(install, 'ran.txt')), false);
});

test('.ps1, .reg, .crt and .sh steps go to their program through ShellExecute', async (t) => {
  const { install, put } = mkDirs(t);
  const [ps1, reg, crt, sh] = ['a b.PS1', 'r.reg', 'c.crt', 's.sh'].map((name) => put(name));
  const calls = [];
  await runInstallSteps([{ exe: 'a b.PS1', args: '-X "y z"' }, { exe: 'r.reg' }, { exe: 'c.crt', args: 'ignored' }, { exe: 's.sh', args: 'one' }], install, () => {}, {
    spawnFn: never, execFileFn: stubExecFile(calls),
  });
  const system32 = path.join(process.env.SystemRoot, 'System32');
  assert.deepEqual(calls.map((c) => [c.opts.env.FUME_STEP_FILE, c.opts.env.FUME_STEP_ARGS, c.opts.env.FUME_STEP_HIDDEN]), [
    [path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), `-NoProfile -ExecutionPolicy Bypass -File "${ps1}" -X "y z"`, '1'],
    [path.join(system32, 'reg.exe'), `import "${reg}"`, '1'],
    [path.join(system32, 'certutil.exe'), `-user -addstore Root "${crt}"`, ''],
    [sh, 'one', ''],
  ]);
});

test('real .ps1 step: runs in its folder and its exit code counts', async (t) => {
  const { install, put } = mkDirs(t);
  put('go [1].ps1', 'Set-Content -LiteralPath (Join-Path $PSScriptRoot "ran.txt") -Value "$args"\r\nexit 4\r\n');
  await assert.rejects(runInstallSteps([{ exe: 'go [1].ps1', args: 'ok' }], install, () => {}, { spawnFn: never }), { message: 'Install step failed: go [1].ps1 (exit 4)' });
  assert.equal(fs.readFileSync(path.join(install, 'ran.txt'), 'utf8').trim(), 'ok');
});
