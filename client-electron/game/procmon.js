'use strict';

// Play-session tracking for a launched game: the launcher hands over the spawned child; its exit ends the session. Launcher/wrapper
// stubs that exit within QUICK_EXIT_MS are followed to the processes they started (found through a CIM
// query on the install dir) until those are gone.

const { execFile } = require('node:child_process');
const { logError, logWarn } = require('../core/functions');
const { gbeEvent } = require('../core/gbe_events');
const { emitPush } = require('../core/push');

const QUICK_EXIT_MS = 3000;
const POLL_MS = 2000;

// The install path travels in an environment variable: nothing user- or server-controlled is
// interpolated into the PowerShell script. The trailing separator keeps "Foo" from matching "Foobar".
const CIM_SCRIPT =
  '$p = $env:FUME_INSTALL_PATH; ' +
  'Get-CimInstance Win32_Process | ' +
  "Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($p, 'OrdinalIgnoreCase') } | " +
  'Select-Object -ExpandProperty ProcessId';

function cimFindPids(installPath, { execFileFn = execFile } = {}) {
  const dir = /[\\/]$/.test(installPath) ? installPath : installPath + '\\';
  return new Promise((resolve) => {
    try {
      execFileFn(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', CIM_SCRIPT],
        { env: { ...process.env, FUME_INSTALL_PATH: dir }, windowsHide: true, timeout: 15000 },
        (err, stdout) => {
          if (err) {
            logWarn('procmon: CIM scan failed: ' + err.message);
            resolve([]);
            return;
          }
          const pids = String(stdout)
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => /^\d+$/.test(l))
            .map(Number);
          resolve([...new Set(pids)]);
        }
      );
    } catch (e) {
      logWarn('procmon: CIM scan failed: ' + e.message);
      resolve([]);
    }
  });
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// watchSession({ pid, child?, appid, name, installPath, db, beacon, push, now?, hooks?, startedAt?, findPids?, isAlive?, pollMs?, quickExitMs?, onEnded? })
//   -> { stop({account}?), ended, done: Promise<{minutes}|undefined> }
// stop() abandons the session without accounting (a relaunch taking over); stop({account:true}) writes the
// elapsed minutes and last_played but skips hooks and pushes (app shutdown). done then resolves with
// undefined. startedAt (ms) lets a relaunch keep the first launch's start time. onEnded() runs synchronously
// when the session ends, before the (possibly slow) onGameExit hook is awaited; `ended` reflects it.
function watchSession({
  pid, child = null, appid, name, installPath, db, beacon, push, now = Date.now, hooks = null, startedAt,
  findPids = cimFindPids, isAlive = pidAlive, pollMs = POLL_MS, quickExitMs = QUICK_EXIT_MS, onEnded = null,
}) {
  const procStart = now();
  const t0 = startedAt === undefined ? procStart : startedAt;
  let ended = false;
  let stopped = false;
  let timer = null;
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });

  const safely = (what, fn) => {
    try {
      return fn();
    } catch (e) {
      logError(`procmon: ${what} failed: ${e.message}`);
    }
  };

  safely('beacon', () => beacon && beacon.setRunningGame(appid, name));
  emitPush(push, 'running_game', { appid, name });
  safely('my_game', () => gbeEvent(db, { type: 'my_game', appid, name }, { push }));

  function clearTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function recordPlaytime(endedAt) {
    const minutes = Math.max(1, Math.ceil((endedAt - t0) / 60000));
    safely('playtime update', () =>
      db
        .prepare('UPDATE games SET playtime_minutes = COALESCE(playtime_minutes, 0) + ?, last_played = ? WHERE appid = ?')
        .run(minutes, Math.floor(endedAt / 1000), String(appid))
    );
    return minutes;
  }

  async function end() {
    if (ended || stopped) return;
    ended = true;
    clearTimer();
    safely('onEnded', () => onEnded && onEnded());
    const endedAt = now();
    const minutes = recordPlaytime(endedAt);
    safely('beacon', () => beacon && beacon.setRunningGame(0, ''));
    emitPush(push, 'running_game', null);
    safely('my_game', () => gbeEvent(db, { type: 'my_game', appid: 0, name: null }, { push }));
    if (hooks && typeof hooks.onGameExit === 'function') {
      try {
        await hooks.onGameExit(String(appid), { startedAt: t0, endedAt, minutes });
      } catch (e) {
        logError('procmon: onGameExit hook failed: ' + (e && e.message));
      }
    }
    emitPush(push, 'game_exited', { appid: String(appid), minutes });
    resolveDone({ minutes });
  }

  function follow(pids) {
    let live = pids;
    timer = setInterval(async () => {
      if (stopped || ended) return clearTimer();
      live = live.filter((p) => isAlive(p));
      if (live.length) return;
      clearTimer();
      // A launcher chain: the last process seen may have started the game before it exited.
      const next = (await siblings()).filter((p) => isAlive(p));
      if (stopped || ended) return;
      if (next.length) follow(next);
      else end();
    }, pollMs);
  }

  async function siblings() {
    try {
      return (await findPids(installPath)).filter((p) => p !== pid && p !== process.pid);
    } catch (e) {
      logWarn('procmon: sibling scan failed: ' + e.message);
      return [];
    }
  }

  async function onMainExit() {
    if (ended || stopped) return;
    if (now() - procStart < quickExitMs) {
      const pids = await siblings();
      if (stopped) return;
      if (pids.length) return follow(pids);
    }
    end();
  }

  if (child) {
    let handled = false;
    const once = () => {
      if (handled) return;
      handled = true;
      onMainExit();
    };
    child.on('exit', once);
    if (child.exitCode !== null && child.exitCode !== undefined) once();
  } else {
    timer = setInterval(() => {
      if (stopped || ended) return clearTimer();
      if (!isAlive(pid)) {
        clearTimer();
        onMainExit();
      }
    }, pollMs);
  }

  return {
    done,
    get ended() {
      return ended;
    },
    stop({ account = false } = {}) {
      if (stopped || ended) return;
      stopped = true;
      clearTimer();
      if (account) recordPlaytime(now());
      resolveDone(undefined);
    },
  };
}

module.exports = { watchSession, cimFindPids, pidAlive, QUICK_EXIT_MS };
