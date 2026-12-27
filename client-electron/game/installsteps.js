'use strict';

// Post-install steps / redistributables from the depot manifest. A failed or interrupted run is repeated
// from the first step, so steps must be safe to re-run.

const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs, interpreter } = require('../core/gbe_settings');
const { canonical, isSameOrInside } = require('../core/pathguard');

// 3010: reboot required. 1638: a newer version is already installed.
const SUCCESS_CODES = new Set([0, 3010, 1638]);
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const KILL_GRACE_MS = 5000;
const START_FAILED = 'FUME_STEP_START_FAILED';

// cmd.exe parses a batch file's argument line, so these would chain or redirect commands (or expand variables).
const BATCH_UNSAFE_ARGS = /[&|<>^%\r\n]/;

// ShellExecute through ProcessStartInfo: used for batch files, scripts, msiexec and elevation. Start-Process is not used
// because it reads [ ] and backticks in -FilePath as a wildcard and can start a different file. The script
// is a constant; file, argument line and working dir travel only in the environment.
const INSTALL_STEP_SCRIPT =
  'try { ' +
  '$i = New-Object System.Diagnostics.ProcessStartInfo; ' +
  '$i.FileName = $env:FUME_STEP_FILE; ' +
  '$i.Arguments = $env:FUME_STEP_ARGS; ' +
  '$i.WorkingDirectory = $env:FUME_STEP_CWD; ' +
  '$i.UseShellExecute = $true; ' +
  "if ($env:FUME_STEP_ELEVATE -eq '1') { $i.Verb = 'runas' }; " +
  "if ($env:FUME_STEP_HIDDEN -eq '1') { $i.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden }; " +
  '$p = [System.Diagnostics.Process]::Start($i); ' +
  '$p.WaitForExit(); ' +
  'exit $p.ExitCode ' +
  '} catch { ' +
  '$e = $_.Exception.GetBaseException(); ' +
  `[Console]::Error.WriteLine('${START_FAILED} ' + $e.NativeErrorCode + ' ' + $e.Message); ` +
  'exit 1 }';

const system32 = (...p) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...p);

const abortError = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });
const failed = (name, why) => new Error(`Install step failed: ${name} (${why})`);

// Validated right before the step runs. Returns the real path of the file, which is what gets executed.
function resolveStepExe(exe, installDir) {
  if (path.win32.isAbsolute(exe) || exe.includes(':') || exe.includes('\0')) throw failed(exe, 'exe must be a path relative to the install directory');
  if (exe.split(/[\\/]/).some((s) => /^\.\.[ .]*$/.test(s))) throw failed(exe, 'exe must not contain ".."');
  let real;
  try {
    real = fs.realpathSync.native(path.resolve(installDir, exe));
  } catch {
    throw failed(exe, 'file not found');
  }
  const root = canonical(installDir);
  const file = canonical(real);
  if (file === root || !isSameOrInside(file, root)) throw failed(exe, 'resolves outside the install directory');
  if (!fs.statSync(real).isFile()) throw failed(exe, 'not a file');
  return real;
}

// The whole tree: bootstrappers and batch files do their work in child processes. An elevated process
// cannot be killed from here.
function killTree(child) {
  const kill = () => {
    try {
      child.kill();
    } catch {}
  };
  if (!child.pid) return kill();
  execFile(system32('taskkill.exe'), ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, kill);
}

// start(done) launches the process and returns it; done(error, exitCode) reports how it ended.
function waitFor(start, { signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let child;
    let stopReason = null;
    let grace;
    let settled = false;
    const finish = (error, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (stopReason) reject(stopReason);
      else if (error) reject(error);
      else resolve(code);
    };
    const stop = (reason) => {
      if (stopReason || settled) return;
      stopReason = reason;
      grace = setTimeout(finish, KILL_GRACE_MS);
      killTree(child);
    };
    const onAbort = () => stop(abortError());
    const timer = setTimeout(() => stop(Object.assign(new Error('timed out'), { timedOut: true })), timeoutMs);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      child = start(finish);
    } catch (e) {
      finish(e);
    }
  });
}

function runDirect(file, argv, cwd, { spawnFn, signal, timeoutMs }) {
  return waitFor(
    (done) => {
      // windowsHide would also hide a GUI installer or its error dialog.
      const child = spawnFn(file, argv, { cwd, windowsHide: false, stdio: 'ignore' });
      child.once('error', (e) => done(e));
      child.once('exit', (code, sig) => done(null, code === null ? sig : code));
      return child;
    },
    { signal, timeoutMs }
  );
}

function runShell({ file, args, cwd, elevate, hidden }, { execFileFn, signal, timeoutMs }) {
  return waitFor(
    (done) =>
      execFileFn(
        system32('WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', INSTALL_STEP_SCRIPT],
        {
          env: {
            ...process.env,
            FUME_STEP_FILE: file,
            FUME_STEP_ARGS: args,
            FUME_STEP_CWD: cwd,
            FUME_STEP_ELEVATE: elevate ? '1' : '',
            FUME_STEP_HIDDEN: hidden ? '1' : '',
          },
          windowsHide: true,
        },
        (err, _stdout, stderr) => {
          const m = new RegExp(`${START_FAILED} \\d* ?(.*)`).exec(String(stderr || ''));
          if (m) return done(new Error(`could not start: ${m[1].trim()}`));
          if (err && typeof err.code !== 'number') return done(err);
          done(null, err ? err.code : 0);
        }
      ),
    { signal, timeoutMs }
  );
}

const needsElevation = (e) => e.code === 'EACCES' || Math.abs(e.errno) === 740;

async function runStep(step, installDir, onLog, opts) {
  const exe = resolveStepExe(step.exe, installDir);
  const args = step.args || '';
  const cwd = path.dirname(exe);
  const ext = path.extname(exe).toLowerCase();
  const batch = ext === '.bat' || ext === '.cmd';
  const msi = ext === '.msi';
  const script = interpreter(exe, args);
  if (!batch && !msi && !script && ext !== '.exe' && ext !== '.com') {
    throw failed(step.exe, 'unsupported file type; use .exe, .com, .msi, .bat, .cmd, .ps1, .reg, .crt or .sh');
  }
  if (batch && BATCH_UNSAFE_ARGS.test(args)) throw failed(step.exe, 'args of a .bat/.cmd step must not contain & | < > ^ % or line breaks');
  const elevate = step.elevate === true;
  // msiexec parses its raw command line (PROP="a b"), so the admin's string must not be re-quoted by spawn.
  const viaShell = batch || msi || !!script || elevate;
  onLog(`install step: ${step.exe} ${args}${elevate ? ' (elevated)' : ''}`.trimEnd());

  let code;
  try {
    if (viaShell) {
      code = await runShell(
        {
          ...(script || {
            file: msi ? system32('msiexec.exe') : exe,
            args: msi ? `/i "${exe}"${args ? ' ' + args : ''}` : args,
          }),
          cwd,
          elevate,
          hidden: batch || ext === '.ps1' || ext === '.reg',
        },
        opts
      );
    } else {
      code = await runDirect(exe, parseArgs(args), cwd, opts);
    }
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    if (e.timedOut) {
      throw failed(step.exe, `timed out after ${Math.round(opts.timeoutMs / 1000)} s${elevate ? '; the elevated process may still be running' : ''}`);
    }
    if (!viaShell && needsElevation(e)) throw failed(step.exe, 'requires administrator rights; set "elevate": true on this step');
    throw failed(step.exe, e.message);
  }
  if (!SUCCESS_CODES.has(code)) throw failed(step.exe, `exit ${code}`);
  onLog(`install step done: ${step.exe} (exit ${code}${code === 3010 ? ', reboot required' : ''})`);
}

async function runInstallSteps(steps, installDir, onLog = () => {}, { signal, spawnFn = spawn, execFileFn = execFile, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!Array.isArray(steps)) throw new Error('Install steps must be an array');
  for (const [i, step] of steps.entries()) {
    if (signal && signal.aborted) throw abortError();
    const label = `#${i + 1}`;
    try {
      if (!step || typeof step !== 'object') throw failed(label, 'step is not an object');
      if (step.when !== undefined && step.when !== 'after_extract') {
        onLog(`install step ${label} skipped: when=${step.when}`);
        continue;
      }
      if (typeof step.exe !== 'string' || step.exe === '') throw failed(label, 'step has no exe');
      if (step.args !== undefined && step.args !== null && typeof step.args !== 'string') throw failed(step.exe, 'args must be a string');
      await runStep(step, installDir, onLog, { signal, spawnFn, execFileFn, timeoutMs });
    } catch (e) {
      if (e.name === 'AbortError' || !(step && step.optional === true)) throw e;
      onLog(`optional ${e.message}; continuing`);
    }
  }
  if (signal && signal.aborted) throw abortError();
}

module.exports = { runInstallSteps, INSTALL_STEP_SCRIPT };
