'use strict';

// Port of www/api/launch.php. Launch commands come from the manifest cached in games.manifest_json (stored at
// install time and refreshed by sync_games), so launching never touches the network. Falls back to
// games.exe_path / exe_args when no manifest or no launch command is cached.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { settingGet, settingSet, activeUser } = require('../core/db');
const { dataDir: defaultDataDir, logError, logWarn, phpEmpty, phpString, phpTrim, isObject } = require('../core/functions');
const { writeGbeSettings, launchGame } = require('../core/gbe_settings');
const deleting = require('../core/deleting');
const { gameOverrides, overrideInis, withPersona } = require('../core/gameoverrides');
const { applyOverrides, mergeIni, writeContained } = require('./overrides');
const { playerNames, ownIds, ensureGameIdentity, applyGbeIdentity, nemirFile, applyNemirIdentity } = require('./identity');
const { canonical, isSameOrInside } = require('../core/pathguard');
const { emitPush } = require('../core/push');
const { execFile } = require('node:child_process');
const { watchSession, pidAlive, cimFindPids } = require('./procmon');

const { findSseIni, applySseIdentity } = require('./sse');
const { placeholderValues, expandPlaceholders } = require('../core/placeholders');
const SESSIONS_KEY = 'running_sessions';
const HEARTBEAT_MS = 60000;

class LaunchError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'LaunchError';
    this.status = status;
  }
}

const notFound = () => new LaunchError(404, 'Game executable not found');
const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

function cachedManifest(game) {
  if (!game.manifest_json) return null;
  try {
    const m = JSON.parse(game.manifest_json);
    return isObject(m) ? m : null;
  } catch {
    return null;
  }
}

// What a stored "default launch option" (game_gbe_settings.launch_preset) identifies. Not the index:
// the server may reorder or relabel commands.
const commandKey = (c) => JSON.stringify([phpString(c.exe_path), phpString(c.exe_name), phpString(c.command_line)]);

// For the Properties dialog.
function launchOptions(commands) {
  return (Array.isArray(commands) ? commands : []).filter(isObject).map((c, i) => {
    const label = phpString(c.label);
    const exe = phpString(c.exe_name);
    return { key: commandKey(c), label: label && exe ? `${label} (${exe})` : label || exe || `Command ${i + 1}` };
  });
}

// launch.php "Resolve launch command" + "Resolve exe path". -> { exe, args, primary }
// preset: the user's default option, used when no commandIndex is given.
function resolveCommand(game, manifest, commandIndex, extraArgs, preset = '') {
  const cmds = manifest && Array.isArray(manifest.launch_commands) ? manifest.launch_commands : [];
  const objects = (c) => isObject(c);
  let selected = null;
  if (cmds.length > 0) {
    if (commandIndex >= 0 && objects(cmds[commandIndex])) selected = cmds[commandIndex];
    else if (commandIndex < 0 && preset !== '') selected = cmds.find((c) => objects(c) && commandKey(c) === preset) || null;
    if (!selected) {
      selected = cmds.find((c) => objects(c) && !phpEmpty(c.primary)) || null;
      if (!selected) selected = objects(cmds[0]) ? cmds[0] : null;
    }
  }

  const installPath = phpString(game.install_path ?? '').replace(/[\\/]+$/, '');
  let exe;
  let args;
  let primary = true;
  if (selected) {
    const relDir = phpString(selected.exe_path).replace(/^[\\/]+|[\\/]+$/g, '');
    const exeName = phpString(selected.exe_name);
    args = phpTrim(phpString(selected.command_line));
    exe = installPath + (relDir !== '' ? path.sep + relDir : '') + (exeName !== '' ? path.sep + exeName : '');
    primary = !phpEmpty(selected.primary);
  } else {
    exe = phpString(game.exe_path ?? '');
    args = phpTrim(phpString(game.exe_args ?? ''));
  }
  if (extraArgs !== '') args = phpTrim(args + ' ' + extraArgs);
  return { exe, args, primary, installPath };
}

// Unanswered stats by path: each holds a thread of the pool that all file work shares.
const pendingStats = new Map();

// Whether Play would be refused for want of the executable. A drive that does not answer in time counts as
// present: launch() checks again.
async function exeMissing(db, appid, { stat = fs.promises.stat, timeoutMs = 1500 } = {}) {
  const game = db.prepare('SELECT * FROM games WHERE appid = ?').get(appid);
  if (!game) return true;
  const preset = db.prepare('SELECT launch_preset FROM game_gbe_settings WHERE appid = ?').get(appid)?.launch_preset;
  const { exe, installPath } = resolveCommand(game, cachedManifest(game), -1, '', phpString(preset));
  if (exe === '' || installPath === '') return true;
  let timer;
  const slow = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, false); });
  let pending = pendingStats.get(exe);
  if (!pending) {
    pending = Promise.resolve(stat(exe)).finally(() => pendingStats.delete(exe));
    pendingStats.set(exe, pending);
  }
  const check = pending
    .then((s) => !s.isFile() || !isSameOrInside(canonical(exe), canonical(installPath)))
    .catch(() => true);
  try {
    return await Promise.race([check, slow]);
  } finally {
    clearTimeout(timer);
  }
}

function createLauncher({
  db, push = null, beacon = null, spawnFn, now = Date.now, dataDir = defaultDataDir(),
  gbeDir = path.join(__dirname, '..', 'gbe'), hooks = null, convertAvatar = null, findPids, isAlive = pidAlive, pollMs, quickExitMs, heartbeatMs = HEARTBEAT_MS, execFileFn,
  uptimeMs = () => os.uptime() * 1000,
}) {
  // appid -> { appid, name, pid, startedAt, watcher }; Map order = launch order (most recent last).
  const sessions = new Map();

  function running() {
    const last = [...sessions.values()].pop();
    return last ? { appid: last.appid, name: last.name, pid: last.pid } : null;
  }

  const isRunning = (appid) => sessions.has(String(appid));

  // Saved files over what FUME generated, then the player's identity over both. Failures are logged, the game still starts.
  function applySavedFilesAndIdentity({ appid, installPath, manifest, user, gbeTarget, legacy }) {
    const m = manifest || {};
    const names = playerNames(user);
    const findNemir = () => nemirFile(installPath, m.nemir_settings_path);
    const step = (what, fn) => {
      try {
        return fn();
      } catch (e) {
        logWarn(`launch: ${what} failed for appid=${appid}: ${e.message}`);
        return null;
      }
    };
    // Adopted before the saved files land: IDs in the admin's saved JSON never become the game's own.
    const before = findNemir();
    if (before) step('adopting Epic IDs', () => ensureGameIdentity(db, appid, { adoptFrom: before }));
    const vars = step('placeholders', () => placeholderValues({ names, steamId: phpString(user.steam_id ?? ''), epic: ownIds(user, ensureGameIdentity(db, appid)) }));
    const { skipped } = applyOverrides(installPath, m.file_overrides, { generatedDir: gbeTarget ? path.join(gbeTarget, 'steam_settings') : null, vars });
    for (const s of skipped) logWarn(`launch: saved file skipped for appid=${appid}: ${s.path} (${s.reason})`);
    step('SmartSteamEmu identity', () => {
      const ini = findSseIni(installPath);
      if (ini) applySseIdentity(ini, { name: names.gbe, steamId: phpString(user.steam_id ?? ''), appid });
    });
    if (gbeTarget) step('GBE identity', () => applyGbeIdentity(gbeTarget, { name: names.gbe, steamId: phpString(user.steam_id ?? ''), legacy }));
    const file = findNemir();
    if (!file) {
      if (m.nemir_settings_path) logWarn(`launch: no Nemir file under "${m.nemir_settings_path}" for appid=${appid}, Epic identity not applied`);
      return vars;
    }
    step('Nemir identity', () => {
      const ids = ownIds(user, ensureGameIdentity(db, appid));
      if (!applyNemirIdentity(file, { userName: names.epic, epicId: ids.epic_id, productId: ids.epic_product_id })) {
        logWarn(`launch: ${file} is not valid JSON, Epic identity not applied`);
      }
    });
    return vars;
  }

  // Over the admin's saved files, which were written after FUME's own settings.
  function reapplyOverrides({ appid, installPath, gbeTarget, own }) {
    for (const [name, ini] of overrideInis(own)) {
      try {
        const file = path.join(gbeTarget, 'steam_settings', name);
        const current = fs.existsSync(file) ? fs.readFileSync(file, 'latin1') : '';
        const next = mergeIni(current, ini);
        if (next !== current) writeContained(installPath, path.relative(installPath, file), Buffer.from(next, 'latin1'));
      } catch (e) {
        logWarn(`launch: per-game ${name} failed for appid=${appid}: ${e.message}`);
      }
    }
  }

  async function launch(appid, { commandIndex = -1, user = null } = {}) {
    if (deleting.has(String(appid))) throw new LaunchError(409, 'The game is being uninstalled');
    appid = phpTrim(phpString(appid));
    const u = user || activeUser(db);
    if (!u) throw new LaunchError(401, 'Not authenticated');

    const game = db.prepare('SELECT * FROM games WHERE appid = ? LIMIT 1').get(appid);
    if (!game) throw new LaunchError(404, 'Game not installed');
    if (game.incomplete) throw new LaunchError(409, 'This game is still updating');

    const manifest = cachedManifest(game);
    if (manifest && Object.hasOwn(manifest, 'gbe_settings_path')) {
      const rel = phpString(manifest.gbe_settings_path);
      if (rel !== phpString(game.gbe_settings_path ?? '')) {
        db.prepare('UPDATE games SET gbe_settings_path = ? WHERE appid = ?').run(rel, appid);
        game.gbe_settings_path = rel;
      }
    }

    const pg = db.prepare('SELECT extra_args, launch_preset FROM game_gbe_settings WHERE appid = ?').get(appid);
    const extraArgs = phpTrim(phpString(pg ? pg.extra_args : ''));
    const { exe, args, primary, installPath } = resolveCommand(game, manifest, commandIndex, extraArgs, phpString(pg ? pg.launch_preset : ''));

    // A hostile or stale manifest must not be able to launch anything outside the game's own directory.
    const inside = () => {
      if (installPath === '' || !fs.existsSync(installPath)) return false;
      return isSameOrInside(canonical(exe), canonical(installPath));
    };
    if (exe === '' || !isFile(exe) || !inside()) {
      logError('launch: exe not found or outside install dir: ' + exe);
      throw notFound();
    }

    game.exe_path = exe;
    let gbeTarget = '';
    let legacy = false;
    // Every emulator is told the same player.
    const own = gameOverrides(db, appid);
    const player = withPersona(u, own);
    try {
      writeGbeSettings({
        game, user: player, vpnIps: phpString(player.vpn_ips ?? ''), opts: { show_console: (own.gbe_show_console ?? settingGet(db, 'gbe_show_console', '0')) === '1' },
        db, dataDir, gbeDir, convertAvatar, onTarget: (dir, info) => { gbeTarget = dir; legacy = info.legacy; },
      });
    } catch (e) {
      logError('api/launch: ' + e.message);
      throw e;
    }
    const vars = applySavedFilesAndIdentity({ appid, installPath, manifest, user: player, gbeTarget, legacy });
    if (gbeTarget && !legacy) reapplyOverrides({ appid, installPath, gbeTarget, own });
    const launchArgs = vars ? expandPlaceholders(args, Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, String(v).replace(/"/g, '')]))) : args;

    let started;
    try {
      started = await launchGame({ exe, args: launchArgs, spawnFn, execFileFn });
    } catch {
      throw new LaunchError(500, 'Failed to spawn process');
    }

    const startedMs = now();
    const ts = Math.floor(startedMs / 1000);
    db.prepare('UPDATE games SET last_played = ? WHERE appid = ?').run(ts, appid);
    const data = { name: game.name };
    const nid = Number(
      db.prepare('INSERT INTO notifications (type, data_json, timestamp, is_read) VALUES (?, ?, ?, 0)').run('game_launched', JSON.stringify(data), ts).lastInsertRowid
    );
    emitPush(push, 'notification', { id: nid, type: 'game_launched', data, timestamp: ts });

    track({ appid, name: game.name, installPath, pid: started.pid, child: started.child, startedAt: startedMs });
    return { pid: started.pid, primary, name: game.name };
  }

  // One tracked session per appid: a relaunch takes over a still-live session, keeping its start time so the
  // minutes are counted once when the last process ends. A session that has already ended (even if its exit
  // hook is still running) is never inherited.
  function track({ appid, name, installPath, pid, child, startedAt }) {
    const prev = sessions.get(appid);
    if (prev) {
      startedAt = prev.startedAt;
      prev.watcher.stop();
      sessions.delete(appid);
    }
    const entry = { appid, name, pid, startedAt, watcher: null };
    entry.watcher = watchSession({
      pid, child, appid, name, installPath, db, beacon, push, now, hooks, startedAt, findPids, isAlive, pollMs, quickExitMs,
      onEnded: () => {
        if (sessions.get(appid) === entry) sessions.delete(appid);
        persist();
      },
    });
    if (!entry.watcher.ended) {
      sessions.set(appid, entry);
      persist();
    }
    entry.watcher.done.then((result) => {
      const other = result && running();
      if (other) {
        try {
          if (beacon) beacon.setRunningGame(other.appid, other.name);
        } catch {}
        emitPush(push, 'running_game', { appid: other.appid, name: other.name });
      }
    });
  }

  // Live sessions survive a crash/kill: {appid, pid, startedAt, lastSeen} in app_settings.running_sessions.
  function persist() {
    try {
      const t = now();
      settingSet(db, SESSIONS_KEY, JSON.stringify([...sessions.values()].map((s) => ({ appid: s.appid, pid: s.pid, startedAt: s.startedAt, lastSeen: t }))));
    } catch {}
  }

  // At startup: adopt sessions whose process is still alive, account the dead ones up to the last heartbeat.
  function reconcile() {
    let list = [];
    try {
      list = JSON.parse(settingGet(db, SESSIONS_KEY, '[]'));
    } catch {}
    if (!Array.isArray(list) || list.length === 0) return;
    try {
      settingSet(db, SESSIONS_KEY, '[]');
    } catch {}
    for (const p of list) {
      try {
        if (!isObject(p)) continue;
        const appid = phpString(p.appid);
        const game = db.prepare('SELECT * FROM games WHERE appid = ?').get(appid);
        const startedAt = Number(p.startedAt);
        if (!game || !Number.isFinite(startedAt)) continue;
        const last = Number.isFinite(Number(p.lastSeen)) ? Number(p.lastSeen) : startedAt;
        // A record last seen before this boot cannot refer to a live game: its pid has been reused.
        const sameBoot = last >= now() - uptimeMs();
        if (sameBoot && Number(p.pid) > 0 && isAlive(Number(p.pid))) {
          track({ appid, name: game.name, installPath: phpString(game.install_path ?? ''), pid: Number(p.pid), child: null, startedAt });
        } else {
          const minutes = Math.max(1, Math.ceil((last - startedAt) / 60000));
          db.prepare('UPDATE games SET playtime_minutes = COALESCE(playtime_minutes, 0) + ?, last_played = ? WHERE appid = ?').run(minutes, Math.floor(last / 1000), appid);
        }
      } catch (e) {
        logError('launcher: session reconcile failed: ' + e.message);
      }
    }
    persist();
  }

  const heartbeat = setInterval(() => {
    if (sessions.size) persist();
  }, heartbeatMs);
  if (heartbeat.unref) heartbeat.unref();

  // stop(): abandon live sessions without accounting (their persisted record stays for the next start).
  // stop({account:true}): app shutdown; write the elapsed minutes and last_played (no hooks, no pushes) and
  // forget the sessions.
  let stopped = false;
  function stop({ account = false } = {}) {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    for (const s of sessions.values()) s.watcher.stop({ account });
    sessions.clear();
    if (account) persist();
  }

  // Force-closes the game: the tracked process tree and anything else started from its folder.
  async function kill(appid) {
    const s = sessions.get(String(appid));
    if (!s) return false;
    const game = db.prepare('SELECT install_path FROM games WHERE appid = ?').get(s.appid);
    const others = await (findPids || cimFindPids)(phpString(game?.install_path ?? '')).catch(() => []);
    const exec = execFileFn || execFile;
    for (const pid of new Set([s.pid, ...others])) {
      if (!(pid > 0) || pid === process.pid) continue;
      await new Promise((resolve) => exec('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve()));
    }
    return true;
  }

  reconcile();
  return { launch, running, isRunning, kill, stop };
}

module.exports = { createLauncher, LaunchError, resolveCommand, launchOptions, exeMissing };
