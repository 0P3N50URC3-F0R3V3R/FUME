'use strict';

// Electron's fs shows an .asar file as a folder, and games ship them.
const fs = require('original-fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable, Transform, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { listLocations, defaultLocation } = require('../core/locations');
const { settingGet, settingSet } = require('../core/db');
const { refusalMessage, dataDir: defaultDataDir, logInfo, logWarn, logError, safeFilename, phpInt, phpString, isAppId } = require('../core/functions');
const { isSystemPath, canonical, isSameOrInside } = require('../core/pathguard');
const { emitPush } = require('../core/push');
const { extract } = require('./archive');
const { runInstallSteps } = require('./installsteps');
const { cacheGame } = require('./metadata');
const { applyOverrides } = require('./overrides');
const { ensureGameIdentity, nemirFile } = require('./identity');
const { MAX_LIST_BYTES } = require('./chunks');
const { parseList, readInstalled, writeInstalled, pendingList, checkpoint, planBuild, applyBuild } = require('./fetchbuild');
const { installSaveMatcher, saveFiles, backupBeforeInstall, holdSaves, recoverSaves, recoverAllSaves, askKey, olderBackup, rememberSavePaths, backupPaths, rootKey } = require('./saves');

// Consecutive-failure budget; the counter resets whenever new bytes were written since the last failure.
const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000];
const PROGRESS_BYTES = 1024 * 1024;
const PROGRESS_MS = 1000;
const SKIP_EXE = new Set(['unins000.exe', 'setup.exe', 'install.exe', 'redist.exe']);
// Rows that will (or may still) write their appid's .part; at most one per appid.
const PENDING = "('queued','downloading','verifying','extracting','paused')";
// New file lists fetched because the build changed while it was downloading.
const MAX_BUILD_RESTARTS = 3;
// How often a running build download records which files are completely written.
const CHECKPOINT_MS = 10000;

// Error carrying the HTTP status the API layer should answer with.
class DownloadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const fatal = (message) => Object.assign(new Error(message), { fatal: true });
const transient = (message) => Object.assign(new Error(message), { transient: true });
const buildChanged = () => Object.assign(new Error('The game changed on the server'), { buildChanged: true });
const isBuild = (m) => typeof m.build === 'string' && m.build !== '';
const abortError = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });

// Windows refuses to delete a running exe with EPERM, and to open a file the game holds with EBUSY.
function diskError(e) {
  if (e.code === 'EBUSY' || (e.code === 'EPERM' && e.syscall === 'unlink')) return new Error('Close the game, then retry');
  if (e.code === 'ENOSPC') return new Error('Not enough disk space on the game drive');
  return e;
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

const fileSize = (p) => {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
};

const rmQuiet = (p) => {
  try {
    fs.rmSync(p, { force: true });
  } catch {}
};

function parseManifest(json) {
  try {
    const m = JSON.parse(json);
    return m && typeof m === 'object' && !Array.isArray(m) ? m : null;
  } catch {
    return null;
  }
}

const driveOf = (p) => path.parse(path.resolve(p)).root.toLowerCase();
const folderName = (name, appid) => safeFilename(name + '_' + appid);
const gameName = (m, appid) => phpString(m.name) || 'App ' + appid;
const shortage = (need, free) => `Not enough disk space: need ${need} bytes, free ${free}`;

// Port of find_first_exe() in download_worker.php (same DFS order).
function findFirstExe(dir) {
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let names;
    try {
      names = fs.readdirSync(cur).sort();
    } catch {
      continue;
    }
    for (const f of names) {
      const p = path.join(cur, f);
      let st;
      try {
        st = fs.statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        stack.push(p);
        continue;
      }
      if (path.extname(f).toLowerCase() === '.exe' && !SKIP_EXE.has(f.toLowerCase())) return p;
    }
  }
  return null;
}

// Primary launch command (else the first) -> <install>/<exe_path>/<exe_name>, as launch.php builds it.
function resolveExe(installRoot, manifest) {
  const cmds = Array.isArray(manifest.launch_commands) ? manifest.launch_commands.filter((c) => c && typeof c === 'object') : [];
  const cmd = cmds.find((c) => c.primary) || cmds[0];
  if (cmd) {
    const rel = phpString(cmd.exe_path).replace(/^[\\/]+|[\\/]+$/g, '');
    const name = phpString(cmd.exe_name);
    if (name !== '') {
      const p = path.resolve(installRoot, rel, name);
      if (isSameOrInside(canonical(p), canonical(installRoot)) && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    }
  }
  return findFirstExe(installRoot) || '';
}

// A game installed before per-game Epic IDs keeps the ones its saves are tied to; new files may overwrite them.
function adoptOldIds(db, appid, manifest) {
  const installed = db.prepare('SELECT install_path FROM games WHERE appid = ?').get(appid);
  const oldNemir = installed && nemirFile(phpString(installed.install_path ?? ''), manifest.nemir_settings_path);
  if (oldNemir) ensureGameIdentity(db, appid, { adoptFrom: oldNemir });
}

function applySavedFiles(db, appid, installRoot, manifest, tag) {
  const { skipped } = applyOverrides(installRoot, manifest.file_overrides);
  for (const s of skipped) logWarn(`${tag} saved file skipped: ${s.path} (${s.reason})`);
  // Without a Nemir file there is nothing to tie IDs to yet: the ones found later are adopted at launch.
  if (nemirFile(installRoot, manifest.nemir_settings_path)) ensureGameIdentity(db, appid);
}

// A game without launch commands keeps an executable that still exists.
function refreshExe(db, appid, installRoot, manifest) {
  const current = phpString(db.prepare('SELECT exe_path FROM games WHERE appid = ?').get(appid)?.exe_path ?? '');
  if (!manifest.launch_commands?.length && current && fs.existsSync(current)) return;
  const exe = resolveExe(installRoot, manifest);
  if (exe) db.prepare('UPDATE games SET exe_path = ? WHERE appid = ?').run(exe, appid);
}

const isJson = (file) => {
  try {
    JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return true;
  } catch {
    return false;
  }
};

const sameBytes = (a, b) => {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
};

async function sha256File(file, signal, onBytes) {
  const h = crypto.createHash('sha256');
  await pipeline(
    fs.createReadStream(file),
    new Writable({
      write(chunk, _enc, cb) {
        h.update(chunk);
        onBytes?.(chunk.length);
        cb();
      },
    }),
    { signal }
  );
  return h.digest('hex');
}

// Below this an extraction is stopped.
const LOW_SPACE = 32 * 1024 * 1024;

const DISK_ERRORS = new Set(['ENOSPC', 'EACCES', 'EPERM', 'EBUSY', 'EIO', 'EROFS', 'ENOENT', 'EISDIR', 'ENOTDIR', 'EMFILE', 'ENFILE', 'ENAMETOOLONG', 'EFBIG', 'EDQUOT']);

function createDownloader({ db, remote, push, tmpDir, dataDir = defaultDataDir(), unrarPath, extractFn = extract, installStepsFn = runInstallSteps, statfs = fs.promises.statfs, now = Date.now, sleep = defaultSleep, stallMs = 30000, parallel, saves = {}, isRunning = () => false, onInstalled = () => {} }) {
  const running = new Map();
  const idleWaiters = [];
  let stopped = false;

  const getRow = (id) => db.prepare('SELECT * FROM downloads WHERE id = ?').get(id);
  // Keyed by appid so a new enqueue after an error/cancel adopts the partial file.
  const partPath = (appid) => path.join(tmpDir, `${safeFilename(appid)}.part`);
  // The file list a build install wrote into its folder.
  const recordPath = (appid) => path.join(dataDir, 'builds', `${safeFilename(appid)}.json`);

  const pendingOther = (appid, id) => !!db.prepare(`SELECT 1 FROM downloads WHERE appid = ? AND id != ? AND status IN ${PENDING}`).get(appid, id);

  // The .part is shared by every row of an appid: dropping row `id` may only delete it when no pending row
  // and no newer failed one (which a retry would continue from) owns it.
  function removePart(appid, id) {
    if (pendingOther(appid, id)) return;
    if (db.prepare("SELECT 1 FROM downloads WHERE appid = ? AND id > ? AND status = 'error'").get(appid, id)) return;
    rmQuiet(partPath(appid));
    // What a stopped extraction left behind stays noted. The note of one that was cut off cannot tell that from
    // files added since, so it goes and the next install keeps whatever is there.
    if (!readKeep(appid)?.ours) rmQuiet(keepPath(appid));
  }

  function setRow(id, fields) {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE downloads SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...fields, id });
  }

  function isIdle() {
    return running.size === 0 && !db.prepare("SELECT 1 FROM downloads WHERE status = 'queued' LIMIT 1").get();
  }

  function settleIdle() {
    if (!stopped && !isIdle()) return;
    for (const r of idleWaiters.splice(0)) r();
  }

  // One attempt. Throws DownloadError; `.transient` marks unreachable/5xx (worth retrying), the rest is final.
  async function fetchManifestOnce(appid, signal) {
    const res = await remote.request('/api.php?action=manifest&appid=' + encodeURIComponent(appid), { signal, timeout_ms: 5000 });
    if (!res) throw Object.assign(new DownloadError(502, 'Cannot reach server (0)'), { transient: true });
    if (!res.ok) {
      const paused = await refusalMessage(res);
      if (paused) throw new DownloadError(res.status, paused);
      res.body && (await res.body.cancel().catch(() => {}));
      if (res.status === 404) throw new DownloadError(404, 'Depot not found on server');
      throw Object.assign(new DownloadError(502, `Cannot reach server (${res.status})`), { transient: res.status >= 500 });
    }
    let body;
    try {
      body = await res.json();
    } catch {
      throw new DownloadError(502, 'Invalid depot manifest from server');
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body) || !body.success) throw new DownloadError(502, 'Invalid depot manifest from server');
    if (!body.appid) throw new DownloadError(404, 'Depot not found on server');
    if (body.appid !== String(appid)) throw new DownloadError(502, 'Server sent the manifest of another appid');
    return body;
  }

  const installedGame = (appid) => db.prepare('SELECT name, install_path, install_date, build_id FROM games WHERE appid = ?').get(appid);

  // The folder a game is installed in: whatever the default is now, updates and repairs go there.
  function installedPath(appid) {
    const p = phpString(installedGame(appid)?.install_path ?? '');
    return path.isAbsolute(p) ? p : null;
  }

  // Where the game was last installed.
  function previousRoot(appid) {
    const noted = settingGet(db, rootKey(appid), '')
      || db.prepare("SELECT install_root FROM downloads WHERE appid = ? AND status = 'complete' AND install_root IS NOT NULL ORDER BY id DESC LIMIT 1").get(appid)?.install_root;
    if (noted) return noted;
    try {
      return phpString(JSON.parse(fs.readFileSync(recordPath(appid), 'utf8')).root) || null;
    } catch {
      return null;
    }
  }

  const sameFolder = (a, b) => canonical(a).toLowerCase() === canonical(b).toLowerCase();

  function insertRow(appid, name, totalBytes, manifest, { kind = null, installRoot = null } = {}) {
    if (db.prepare(`SELECT id FROM downloads WHERE appid = ? AND status IN ${PENDING}`).get(appid)) {
      throw new DownloadError(409, 'Already queued or downloading');
    }
    return Number(
      db
        .prepare('INSERT INTO downloads (appid, game_name, total_bytes, downloaded_bytes, status, started_at, manifest_json, kind, install_root) VALUES (?,?,?,0,?,?,?,?,?)')
        .run(appid, name, totalBytes, 'queued', Math.floor(now() / 1000), JSON.stringify(manifest), kind, installRoot).lastInsertRowid
    );
  }

  // What installing `manifest` into `location` takes. A build is written straight there; an archive needs room for
  // itself (what is not downloaded yet) in tmpDir and twice its size for the extracted files.
  async function spaceFor(location, appid, manifest) {
    const free = await freeBytes(location).catch(() => null);
    if (isBuild(manifest)) {
      const need = phpInt(manifest.install_size);
      return { free, need, ok: free !== null && free >= need };
    }
    const size = phpInt(manifest.size);
    const remaining = Math.max(0, size - fileSize(partPath(appid)));
    const shared = driveOf(location) === driveOf(tmpDir);
    const need = size > 0 ? size * 2 + (shared ? remaining : 0) : 0;
    const tmpFull = !shared && size > 0 && (await freeBytes(tmpDir).catch(() => 0)) < remaining;
    return { free, need, ok: free !== null && free >= need && !tmpFull };
  }

  async function locations() {
    const main = defaultLocation(db);
    return Promise.all(listLocations(db).map(async (p) => ({ path: p, default: p === main, free: await freeBytes(p).catch(() => null) })));
  }

  async function installOptions(appid) {
    appid = String(appid);
    if (!isAppId(appid)) throw new DownloadError(400, 'Invalid appid');
    const m = await fetchManifestOnce(appid);
    const before = previousRoot(appid);
    const options = await Promise.all((await locations()).map(async (l) => {
      const space = await spaceFor(l.path, appid, m);
      return { ...l, ...space, ok: space.ok && !isSystemPath(l.path), previous: !!before && sameFolder(path.dirname(before), l.path) };
    }));
    return { installed: installedPath(appid), locations: options };
  }

  // location: one of the configured folders, for a game that is not installed yet.
  async function enqueue(appid, { location } = {}) {
    appid = String(appid);
    if (!isAppId(appid)) throw new DownloadError(400, 'Invalid appid');
    const m = await fetchManifestOnce(appid);
    let installRoot = installedPath(appid);
    if (!installRoot && location !== undefined) {
      if (!listLocations(db).includes(location)) throw new DownloadError(400, 'Unknown install location');
      if (isSystemPath(location)) throw new DownloadError(400, `Download path not allowed: ${location}`);
      const space = await spaceFor(location, appid, m);
      if (!space.ok) throw new DownloadError(409, shortage(space.need, space.free ?? 0));
      // The folder used before holds what an uninstall left, even if the game has been renamed since.
      const before = previousRoot(appid);
      const reuse = !!before && sameFolder(path.dirname(before), location)
        && path.basename(before).endsWith('_' + safeFilename(appid)) && fs.existsSync(before);
      installRoot = reuse ? before : path.join(location, folderName(gameName(m, appid), appid));
    }
    const id = insertRow(appid, gameName(m, appid), phpInt(m.size), m, { installRoot });
    const prev = db.prepare('SELECT manifest_json FROM downloads WHERE appid = ? AND id < ? AND manifest_json IS NOT NULL ORDER BY id DESC LIMIT 1').get(appid, id);
    const prevSha = prev && parseManifest(prev.manifest_json) && parseManifest(prev.manifest_json).sha256;
    if (prevSha && m.sha256 && String(prevSha).toLowerCase() !== String(m.sha256).toLowerCase()) rmQuiet(partPath(appid));
    logInfo(`Download queued: appid=${appid} id=${id}`);
    schedule();
    return { id };
  }

  // Checks every file of the installed build and fetches what is missing or damaged, through the same queue.
  async function verify(appid) {
    appid = String(appid);
    if (!isAppId(appid)) throw new DownloadError(400, 'Invalid appid');
    const g = installedGame(appid);
    if (!g || !installedPath(appid)) throw new DownloadError(404, 'Game not installed');
    if (!g.build_id) throw new DownloadError(409, 'This game was installed from an archive: its files cannot be verified');
    const m = await fetchManifestOnce(appid);
    checkVerifiable(appid, m);
    const id = insertRow(appid, g.name, 0, m, { kind: 'verify', installRoot: installedPath(appid) });
    logInfo(`Verify queued: appid=${appid} id=${id}`);
    schedule();
    return { id };
  }

  // The server keeps the chunks of its current build only.
  function checkVerifiable(appid, manifest) {
    if (manifest.build !== installedGame(appid)?.build_id) throw new DownloadError(409, 'A newer version is available: update the game first');
  }

  // One game at a time; the parallel work is the chunk fetching inside it.
  function schedule() {
    if (stopped || running.size) return;
    const row = db.prepare("SELECT id FROM downloads WHERE status = 'queued' ORDER BY id ASC LIMIT 1").get();
    if (row) start(row.id);
  }

  function start(id) {
    const job = { ctrl: new AbortController(), intent: null };
    running.set(id, job);
    setRow(id, { status: 'downloading', error_msg: null });
    job.done = execute(id, job).finally(() => {
      running.delete(id);
      schedule();
      settleIdle();
    });
  }

  // -- Save files: an install never overwrites one that is there. ------------------------------------
  const saveOptions = { ...saves, dataDir };

  const refuseWhileRunning = (appid) => {
    if (isRunning(appid)) throw new Error('Close the game, then retry');
  };

  const keepPath = (appid) => path.join(tmpDir, safeFilename(appid) + '.keep.json');
  const readKeep = (appid) => {
    try {
      return JSON.parse(fs.readFileSync(keepPath(appid), 'utf8'));
    } catch {
      return null;
    }
  };
  const stamp = (file) => {
    const s = fs.statSync(file, { throwIfNoEntry: false });
    return s ? `${s.size}:${s.mtimeMs}` : '';
  };

  // An archive is extracted around the saves that exist. What a failed or cut-off attempt wrote into the save
  // folders is the archive's, not the player's: it is noted, so that the next attempt writes it again.
  async function keepForExtract(appid, installRoot, patterns) {
    const files = () => saveFiles(installRoot, patterns, saveOptions);
    const lower = (list) => new Set(list.map((f) => f.toLowerCase()));
    let note = readKeep(appid);
    if (note?.root !== installRoot) note = null;
    // A cut-off attempt noted what it was keeping; a stopped one what it left behind, which counts as the
    // archive's only while nobody has changed it.
    const kept = note?.keep && lower(note.keep);
    const ours = (f) => (kept ? !kept.has(f.toLowerCase()) : note?.ours?.[f.toLowerCase()] === stamp(f));
    const keep = (await files()).filter((f) => !ours(f));
    const write = (what) => {
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(keepPath(appid), JSON.stringify({ root: installRoot, ...what }));
    };
    write({ keep });
    return {
      keep,
      // The files below the install folder, as the archive names them.
      exclude: keep.filter((f) => isSameOrInside(f, installRoot)).map((f) => path.relative(installRoot, f).split(path.sep).join('/')),
      async failed() {
        const theirs = lower(keep);
        const left = (await files()).filter((f) => !theirs.has(f.toLowerCase()));
        write({ ours: Object.fromEntries(left.map((f) => [f.toLowerCase(), stamp(f)])) });
      },
      done: () => rmQuiet(keepPath(appid)),
    };
  }

  // With auto resume on (the default) a lost connection is waited out: the download goes on when the server is back.
  const keepTrying = () => settingGet(db, 'auto_resume', '1') === '1';
  // With auto resume on the retries go on for good, so there is no maximum to show.
  const retryMax = () => (keepTrying() ? null : BACKOFF_MS.length);
  const retryText = (n) => (keepTrying() ? `attempt ${n}` : `${n}/${BACKOFF_MS.length}`);

  async function execute(id, job) {
    const appid = String(getRow(id).appid);
    try {
      await run(id, job);
    } catch (e) {
      if (job.ctrl.signal.aborted || job.intent) {
        if (job.intent === 'pause') {
          setRow(id, { status: 'paused' });
          logInfo(`[dl#${id}] paused`);
        } else if (job.intent === 'cancel') {
          removePart(appid, id);
          setRow(id, { status: 'canceled', finished_at: Math.floor(now() / 1000) });
          logInfo(`[dl#${id}] canceled`);
        }
        return;
      }
      logError(`[dl#${id}] ${e.message}`);
      try {
        setRow(id, { status: 'error', error_msg: e.message, finished_at: Math.floor(now() / 1000) });
        if (/^Not enough disk space/.test(e.message)) {
          notify('download_failed', { name: getRow(id).game_name, appid, error: e.message }, Math.floor(now() / 1000));
        }
      } catch {}
    }
  }

  async function freeBytes(p) {
    let cur = path.resolve(p);
    for (;;) {
      try {
        const s = await statfs(cur);
        return Number(s.bavail) * Number(s.bsize);
      } catch (e) {
        const parent = path.dirname(cur);
        if (parent === cur) throw e;
        cur = parent;
      }
    }
  }

  async function checkSpace(downloadPath, part, size) {
    if (!(size > 0)) return;
    const remaining = Math.max(0, size - fileSize(part));
    if (driveOf(downloadPath) === driveOf(tmpDir)) {
      const need = size * 2 + remaining;
      const free = await freeBytes(downloadPath);
      if (free < need) throw new Error(shortage(need, free));
      return;
    }
    const dlFree = await freeBytes(downloadPath);
    if (dlFree < size * 2) throw new Error(shortage(size * 2, dlFree));
    const tmpFree = await freeBytes(tmpDir);
    if (tmpFree < remaining) throw new Error(shortage(remaining, tmpFree));
  }

  // The unpacker answers its own "disk full, retry?" and goes on, so the free space is watched while it runs.
  async function watchSpace(root, job, fn) {
    const full = new AbortController();
    const low = async () => (await freeBytes(root).catch(() => Infinity)) < LOW_SPACE;
    const timer = setInterval(async () => {
      if (await low()) full.abort();
    }, 500);
    try {
      await fn(AbortSignal.any([job.ctrl.signal, full.signal]));
    } catch (e) {
      if (!job.ctrl.signal.aborted && (full.signal.aborted || await low())) throw diskError({ code: 'ENOSPC' });
      throw diskError(e);
    } finally {
      clearInterval(timer);
    }
  }

  function progressWriter(id) {
    let lastBytes = 0;
    let lastT = 0;
    return (bytes, force) => {
      const t = now();
      if (!force && bytes - lastBytes < PROGRESS_BYTES && t - lastT < PROGRESS_MS) return;
      lastBytes = bytes;
      lastT = t;
      setRow(id, { downloaded_bytes: bytes });
    };
  }

  async function downloadOnce(id, job, appid, size, state) {
    const part = partPath(appid);
    const report = progressWriter(id);
    let partSize = fileSize(part);
    if (size > 0 && partSize > size) {
      rmQuiet(part);
      partSize = 0;
    }
    if (size > 0 && partSize === size) {
      job.retry = 0;
      report(partSize, true);
      return;
    }
    const headers = partSize > 0 ? { Range: `bytes=${partSize}-` } : {};
    const res = await remote.request('/api.php?action=download&appid=' + encodeURIComponent(appid), {
      headers,
      signal: job.ctrl.signal,
      timeout_ms: 30000,
    });
    if (!res) throw new Error('cannot reach server');
    const drop = () => res.body && res.body.cancel().catch(() => {});

    const restartFromZero = (why) => {
      drop();
      if (state.restarted) throw fatal(`Download failed: ${why}`);
      state.restarted = true;
      rmQuiet(part);
      return downloadOnce(id, job, appid, size, state);
    };

    if (res.status === 416) return restartFromZero('HTTP 416');
    const paused = await refusalMessage(res);
    if (paused) throw fatal(paused);
    if (res.status >= 500) {
      drop();
      throw new Error(`HTTP ${res.status}`);
    }
    if (res.status !== 200 && res.status !== 206) {
      drop();
      throw fatal(`Download failed: HTTP ${res.status}`);
    }
    let append = false;
    if (res.status === 206) {
      const cr = res.headers.get('content-range');
      if (cr && !new RegExp(`^bytes ${partSize}-`).test(cr)) return restartFromZero('unexpected Content-Range');
      append = partSize > 0;
    }
    const base = append ? partSize : 0;
    let received = 0;
    const out = fs.createWriteStream(part, { flags: append ? 'a' : 'w' });
    // pipeline() also destroys the file stream with a network error, so only real disk errors count as fatal.
    out.on('error', (e) => {
      if (DISK_ERRORS.has(e.code)) e.fsError = true;
    });
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        received += chunk.length;
        state.progressed = true;
        job.retry = 0;
        try {
          report(base + received);
        } catch {}
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), counter, out, { signal: job.ctrl.signal });
    report(base + received, true);
    if (size > 0 && fileSize(part) < size) throw new Error('connection closed early');
  }

  async function downloadPhase(id, job, appid, size) {
    const state = { restarted: false, progressed: false };
    let failures = 0;
    for (;;) {
      try {
        await downloadOnce(id, job, appid, size, state);
        return;
      } catch (e) {
        if (job.ctrl.signal.aborted) throw e;
        if (e.fatal || e.fsError) throw e;
        if (state.progressed) failures = 0;
        state.progressed = false;
        if (failures >= BACKOFF_MS.length && !keepTrying()) throw new Error(`Download failed: ${e.message}`);
        logWarn(`[dl#${id}] transient failure (${e.message}); retry ${retryText(failures + 1)}`);
        job.retry = failures + 1;
        await sleep(BACKOFF_MS[Math.min(failures++, BACKOFF_MS.length - 1)], job.ctrl.signal);
      }
    }
  }

  // Stored manifest first when the server is unreachable; refreshed (and stale parts dropped) when reachable.
  async function acquireManifest(id, job, row) {
    const signal = job.ctrl.signal;
    if (!isAppId(row.appid)) throw new Error('Invalid appid');
    const parsed = row.manifest_json ? parseManifest(row.manifest_json) : null;
    const stored = parsed && parsed.appid === row.appid ? parsed : null;
    // runBuild sets the totals of a build once it knows what is left, so a resumed one keeps them until then.
    const persist = (m) => setRow(id, isBuild(m) ? { manifest_json: JSON.stringify(m) } : { manifest_json: JSON.stringify(m), total_bytes: phpInt(m.size) });
    if (stored) {
      let fresh;
      try {
        fresh = await fetchManifestOnce(row.appid, signal);
      } catch (e) {
        if (signal.aborted || !e.transient) throw e;
        logWarn(`[dl#${id}] server unreachable; using stored manifest`);
        return stored;
      }
      const sha = (m) => (m.sha256 ? String(m.sha256).toLowerCase() : '');
      if (sha(fresh) !== sha(stored)) rmQuiet(partPath(String(row.appid)));
      persist(fresh);
      // The bytes counted so far belong to an archive that no longer exists.
      if (isBuild(fresh) && !isBuild(stored)) setRow(id, { downloaded_bytes: 0 });
      return fresh;
    }
    for (let failures = 0; ; failures++) {
      try {
        const m = await fetchManifestOnce(row.appid, signal);
        job.retry = 0;
        persist(m);
        return m;
      } catch (e) {
        if (signal.aborted || !e.transient || (failures >= BACKOFF_MS.length && !keepTrying())) throw e;
        job.retry = failures + 1;
        await sleep(BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)], signal);
      }
    }
  }

  // An archive overwrites files without saying which, so a later build update must compare them on disk.
  function forgetChunks(appid, installRoot) {
    let installed = null;
    try {
      installed = readInstalled(recordPath(appid), installRoot);
    } catch {}
    if (installed) writeInstalled(recordPath(appid), installRoot, { ...installed, files: installed.files.map((f) => ({ path: f.path, size: f.size, chunks: null })) });
  }

  // Without the record nothing can be removed, which matters for a game that was installed from a build.
  function installedList(id, appid, installRoot) {
    try {
      return readInstalled(recordPath(appid), installRoot);
    } catch (e) {
      const fromBuild = !!db.prepare('SELECT build_id FROM games WHERE appid = ?').get(appid)?.build_id;
      (fromBuild ? logError : logWarn)(`[dl#${id}] ${e.message}; files this build removes stay on disk`);
      return null;
    }
  }

  // Saved files, identity, install steps, then the game is registered. A row stopped in here runs every step
  // again from the first one: steps must be safe to re-run.
  async function finishInstall(id, job, row, manifest, installRoot, { build = null, bytes, part = null, patterns, existing }) {
    const appid = String(row.appid);
    const before = installedGame(appid);
    // A library entry that was never installed (Black Market "Add to library") is as new as no entry.
    const isNew = !before || (!before.install_path && before.install_date === null);
    const release = await holdSaves(appid, installRoot, patterns, existing, saveOptions);
    try {
      applySavedFiles(db, appid, installRoot, manifest, `[dl#${id}]`);
      const steps = manifest.install_steps ?? [];
      job.phase = steps.length ? { name: 'installing', pct: 100 } : part ? { name: 'extracting', pct: 100 } : null;
      await installStepsFn(steps, installRoot, (line) => logInfo(`[dl#${id}] ${line}`), { signal: job.ctrl.signal });
      if (job.ctrl.signal.aborted) throw abortError();
    } finally {
      await release();
    }

    const exePath = resolveExe(installRoot, manifest);
    const ts = Math.floor(now() / 1000);
    db.prepare(
      `INSERT INTO games (appid, name, install_path, exe_path, install_date, server_appid, version, manifest_json, update_available, build_id, incomplete)
       VALUES (@a, @n, @ip, @ep, @d, @a, @v, @m, 0, @b, 0)
       ON CONFLICT(appid) DO UPDATE SET
           name         = excluded.name,
           install_path = excluded.install_path,
           exe_path     = excluded.exe_path,
           install_date = excluded.install_date,
           server_appid = excluded.server_appid,
           version      = excluded.version,
           manifest_json = excluded.manifest_json,
           update_available = 0,
           build_id     = excluded.build_id,
           incomplete   = 0`
    ).run({ a: appid, n: row.game_name, ip: installRoot, ep: exePath, d: ts, v: manifest.version === undefined ? null : phpString(manifest.version), m: JSON.stringify(manifest), b: build });
    await cacheGame({ db, services: { remote } }, appid);

    notify('download_complete', { name: row.game_name, appid, path: installRoot }, ts);
    if (settingGet(db, 'shortcut_' + appid, '') === '1') {
      settingSet(db, 'shortcut_' + appid, '');
      onInstalled(appid);
    }
    // The player is asked what to do with saves a new install found; no answer keeps them.
    if (isNew && existing.length) {
      // The backup it can offer, or '1' when there is none to restore.
      settingSet(db, askKey(appid), (await olderBackup(appid, saveOptions).catch(() => null)) ?? '1');
      notify('saves_found', { name: row.game_name, appid }, ts);
    } else if (isNew) {
      settingSet(db, askKey(appid), '');
    }

    setRow(id, { status: 'complete', finished_at: ts, downloaded_bytes: Math.max(bytes, 0) });
    // Only now: a quit before this point re-extracts from it.
    if (part) rmQuiet(part);
    logInfo(`[dl#${id}] complete: ${row.game_name} -> ${installRoot}`);
  }

  function notify(type, data, ts) {
    const id = Number(db.prepare('INSERT INTO notifications (type, data_json, timestamp, is_read) VALUES (?,?,?,0)').run(type, JSON.stringify(data), ts).lastInsertRowid);
    emitPush(push, 'notification', { id, type, data, timestamp: ts });
  }

  // Files a verify must not count or fetch again although they differ from the build: FUME wrote over them.
  function replacedByFume(appid, manifest) {
    const overrides = new Set((Array.isArray(manifest.file_overrides) ? manifest.file_overrides : [])
      .map((o) => phpString(o?.path).replace(/\\/g, '/').toLowerCase()));
    const generated = path.join(dataDir, 'games', safeFilename(appid), 'steam_settings');
    const nemir = phpString(manifest.nemir_settings_path).replace(/^[\\/]+|[\\/]+$/g, '').replace(/\\/g, '/').toLowerCase();
    return (rel, target) => {
      const key = rel.toLowerCase();
      if (overrides.has(key)) return true;
      // The Epic emulator's settings, with this player's IDs written in at launch.
      if (nemir && key.endsWith('nemirtingasepicemu.json') && (nemir === '.' || key.startsWith(nemir + '/'))) return isJson(target);
      const own = /(?:^|\/)steam_settings\/(.+)$/i.exec(rel);
      return !!own && sameBytes(path.join(generated, own[1]), target);
    };
  }

  // No install steps: the game is installed, only its files are put back.
  async function finishVerify(id, row, manifest, installRoot, { bytes, repaired, patterns, existing }) {
    const appid = String(row.appid);
    // A running game keeps its files and saves as they are; the next launch writes the saved settings anyway.
    // Otherwise Play stays out until the held saves are back.
    if (!isRunning(appid)) {
      const was = db.prepare('SELECT incomplete FROM games WHERE appid = ?').get(appid)?.incomplete ?? 0;
      markIncomplete(appid, installRoot);
      try {
        const release = await holdSaves(appid, installRoot, patterns, existing, saveOptions);
        try {
          applySavedFiles(db, appid, installRoot, manifest, `[dl#${id}]`);
        } finally {
          await release();
        }
      } finally {
        db.prepare('UPDATE games SET incomplete = ? WHERE appid = ?').run(was, appid);
      }
    }
    const ts = Math.floor(now() / 1000);
    db.prepare('UPDATE games SET incomplete = 0, manifest_json = ? WHERE appid = ?').run(JSON.stringify(manifest), appid);
    refreshExe(db, appid, installRoot, manifest);
    notify('verify_complete', { name: row.game_name, appid, repaired }, ts);
    setRow(id, { status: 'complete', finished_at: ts, downloaded_bytes: Math.max(bytes, 0), repaired });
    logInfo(`[dl#${id}] verified: ${row.game_name}, ${repaired} file(s) repaired`);
  }

  async function run(id, job) {
    const row = getRow(id);
    const appid = String(row.appid);
    await recoverSaves(appid, saveOptions);
    // The installed folder, else the one this row started in or was given, else the default location.
    const installed = installedPath(appid);
    const base = installed ?? (row.install_root ? path.dirname(row.install_root) : defaultLocation(db));
    if (isSystemPath(base)) throw new Error(`Download path not allowed: ${base}`);
    const manifest = await acquireManifest(id, job, row);
    const installRoot = installed ?? (row.install_root || path.join(base, folderName(row.game_name, appid)));
    setRow(id, { install_root: installRoot });
    if (row.kind === 'verify') checkVerifiable(appid, manifest);
    if (isBuild(manifest)) return runBuild(id, job, row, manifest, installRoot);
    const size = phpInt(manifest.size);
    const part = partPath(appid);

    fs.mkdirSync(tmpDir, { recursive: true });
    setRow(id, { rar_temp_path: part, total_bytes: size });
    await checkSpace(installRoot, part, size);
    logInfo(`[dl#${id}] downloading appid=${appid} name=${row.game_name}`);

    const expected = manifest.sha256 ? String(manifest.sha256).toLowerCase() : '';
    for (let attempt = 0; ; attempt++) {
      await downloadPhase(id, job, appid, size);
      if (!expected) {
        logWarn(`[dl#${id}] manifest has no sha256; skipping verification`);
        break;
      }
      setRow(id, { status: 'verifying' });
      job.phase = { name: 'verifying', pct: 0 };
      const whole = Math.max(1, fileSize(part));
      let hashed = 0;
      const actual = await sha256File(part, job.ctrl.signal, (n) => {
        hashed += n;
        job.phase.pct = Math.min(100, Math.floor((hashed / whole) * 100));
      });
      job.phase = null;
      if (actual === expected) break;
      rmQuiet(part);
      setRow(id, { downloaded_bytes: 0 });
      if (attempt >= 1) throw new Error('Checksum mismatch');
      logWarn(`[dl#${id}] checksum mismatch; restarting download once`);
      setRow(id, { status: 'downloading' });
    }

    refuseWhileRunning(appid);
    const patterns = await savePatterns(appid, manifest);
    // The row stays 'extracting' with the .part on disk, so resumePending re-extracts.
    setRow(id, { status: 'extracting' });
    await backupBeforeInstall(appid, installRoot, patterns, saveOptions);
    // Checked again: the backup took time. Once marked, Play is refused.
    refuseWhileRunning(appid);
    markIncomplete(appid, installRoot);
    const kept = await keepForExtract(appid, installRoot, patterns);
    adoptOldIds(db, appid, manifest);
    forgetChunks(appid, installRoot);
    fs.mkdirSync(installRoot, { recursive: true });
    job.phase = { name: 'extracting', pct: 0 };
    try {
      await watchSpace(installRoot, job, (signal) => extractFn(unrarPath, part, installRoot, (pct) => { job.phase.pct = pct; }, { signal, exclude: kept.exclude }));
      await finishInstall(id, job, row, manifest, installRoot, { bytes: size, part, patterns, existing: kept.keep });
    } catch (e) {
      await kept.failed().catch((err) => logWarn(`[dl#${id}] ${err.message}`));
      throw e;
    }
    kept.done();
  }

  // Retries what `fn` marks transient (unreachable, 5xx, a broken connection) with the backoff schedule.
  async function withRetries(id, job, signal, fn) {
    for (let failures = 0; ; ) {
      try {
        const out = await fn();
        job.retry = 0;
        return out;
      } catch (e) {
        if (signal.aborted || !e.transient) throw e;
        if (failures >= BACKOFF_MS.length && !keepTrying()) throw new Error(`Download failed: ${e.message}`);
        logWarn(`[dl#${id}] transient failure (${e.message}); retry ${retryText(failures + 1)}`);
        job.retry = failures + 1;
        await sleep(BACKOFF_MS[Math.min(failures++, BACKOFF_MS.length - 1)], signal);
      }
    }
  }

  // At most `limit` + 1 bytes of the body: more than `limit` is the caller's to refuse.
  async function readBuildResponse(res, limit, onData) {
    if (!res) throw transient('cannot reach server');
    if (res.status !== 200) {
      const paused = await refusalMessage(res);
      if (paused) throw fatal(paused);
      res.body && (await res.body.cancel().catch(() => {}));
      if (res.status === 404) throw buildChanged();
      if (res.status >= 500) throw transient(`HTTP ${res.status}`);
      throw fatal(`Download failed: HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const parts = [];
    let size = 0;
    try {
      while (size <= limit) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        size += value.length;
        onData();
      }
    } catch (e) {
      throw transient(e.message);
    } finally {
      reader.cancel().catch(() => {});
    }
    return Buffer.concat(parts);
  }

  // A server that stops sending for `stallMs` is treated like a dropped connection.
  async function fetchBuildPart(url, limit, signal) {
    const stall = new AbortController();
    let timer;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stall.abort(), stallMs);
    };
    arm();
    try {
      const res = await remote.request(url, { signal: AbortSignal.any([signal, stall.signal]), timeout_ms: 30000 });
      return await readBuildResponse(res, limit, arm);
    } catch (e) {
      if (stall.signal.aborted && !signal.aborted) throw transient('the server stopped sending');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  function fetchList(id, job, appid, build) {
    const { signal } = job.ctrl;
    return withRetries(id, job, signal, async () =>
      parseList(await fetchBuildPart('/api.php?action=filelist&appid=' + encodeURIComponent(appid), MAX_LIST_BYTES, signal), build));
  }

  function fetchChunk(id, job, appid, chunk, signal) {
    return withRetries(id, job, signal, () =>
      fetchBuildPart(`/api.php?action=chunk&appid=${encodeURIComponent(appid)}&hash=${chunk.hash}`, chunk.stored, signal));
  }

  // Every save path known for the game: files in any of them are never overwritten or deleted.
  async function savePatterns(appid, manifest) {
    const listed = Array.isArray(manifest.save_paths) ? manifest.save_paths.filter((p) => typeof p === 'string') : [];
    return rememberSavePaths(db, appid, [...listed, ...(await backupPaths(appid, saveOptions))]);
  }

  // Only the folder the game is installed in: an update into a new folder leaves the old copy launchable.
  function markIncomplete(appid, installRoot) {
    const g = db.prepare('SELECT install_path FROM games WHERE appid = ?').get(appid);
    const same = (a, b) => canonical(a).toLowerCase() === canonical(b).toLowerCase();
    if (g && typeof g.install_path === 'string' && g.install_path !== '' && same(g.install_path, installRoot)) {
      db.prepare('UPDATE games SET incomplete = 1 WHERE appid = ?').run(appid);
    }
  }

  // Writes straight into the game folder: no .part, no extraction. A chunk the server no longer has means the build
  // changed, so the new list is fetched and whatever already matches it is kept. The byte counters cover the whole
  // job: a resumed or restarted download adds to what earlier attempts transferred.
  async function runBuild(id, job, row, manifest, installRoot) {
    const appid = String(row.appid);
    const verifying = row.kind === 'verify';
    let repaired = phpInt(row.repaired);
    const { signal } = job.ctrl;
    const record = recordPath(appid);
    let adopted = false;
    let done = phpInt(getRow(id).downloaded_bytes) || 0;
    logInfo(`[dl#${id}] downloading build appid=${appid} name=${row.game_name}`);
    for (let restarts = 0; ; restarts++) {
      try {
        const list = await fetchList(id, job, appid, manifest.build);
        const installed = installedList(id, appid, installRoot);
        job.phase = { name: verifying ? 'verifying' : 'checking', pct: 0 };
        const patterns = await savePatterns(appid, manifest);
        const isSave = installSaveMatcher(patterns);
        const plan = await planBuild({
          list, installed, root: installRoot, signal, isSave, onProgress: (pct) => { job.phase.pct = pct; },
          verify: verifying, replaced: verifying ? replacedByFume(appid, manifest) : null,
        });
        job.phase = null;
        const base = done;
        setRow(id, { total_bytes: base + plan.bytes, downloaded_bytes: base });
        if (plan.writeBytes > 0) {
          const free = await freeBytes(installRoot);
          if (free < plan.writeBytes) throw new Error(shortage(plan.writeBytes, free));
        }
        if (!verifying) {
          refuseWhileRunning(appid);
          await backupBeforeInstall(appid, installRoot, patterns, saveOptions);
        }
        const existing = await saveFiles(installRoot, patterns, saveOptions);
        if (!adopted) adoptOldIds(db, appid, manifest);
        adopted = true;
        if (!verifying || plan.touched.length) {
          // No await between the check and the mark that makes Play refuse.
          refuseWhileRunning(appid);
          markIncomplete(appid, installRoot);
        }
        const pending = pendingList(installed, list, plan, installRoot);
        writeInstalled(record, installRoot, pending);
        fs.mkdirSync(installRoot, { recursive: true });
        const report = progressWriter(id);
        const written = [];
        let saved = now();
        // A record that cannot be written only costs a longer check on resume: the pending one is still true.
        const save = () => {
          saved = now();
          try {
            writeInstalled(record, installRoot, checkpoint(pending, list, written));
          } catch (err) {
            logWarn(`[dl#${id}] could not record the files already written: ${err.message}`);
          }
        };
        try {
          await applyBuild({
            list, plan, root: installRoot, signal, parallel,
            fetchChunk: (chunk, s) => fetchChunk(id, job, appid, chunk, s),
            onBytes: (n) => {
              done += n;
              report(done);
            },
            onFileDone: (rel) => {
              written.push(rel);
              if (verifying) setRow(id, { repaired: ++repaired });
              if (now() - saved >= CHECKPOINT_MS) save();
            },
          });
        } catch (e) {
          try {
            report(done, true);
          } catch {}
          if (written.length) save();
          throw e;
        }
        report(done, true);
        writeInstalled(record, installRoot, list);
        if (verifying) return await finishVerify(id, row, manifest, installRoot, { bytes: done, repaired, patterns, existing });
        if (manifest.install_steps?.length) setRow(id, { status: 'extracting' });
        return await finishInstall(id, job, row, manifest, installRoot, { build: manifest.build, bytes: done, patterns, existing });
      } catch (e) {
        job.phase = null;
        if (signal.aborted || !e.buildChanged) throw diskError(e);
        if (restarts >= MAX_BUILD_RESTARTS) throw new Error('The game changed on the server too often; retry later');
        logWarn(`[dl#${id}] the build changed on the server; fetching the new file list`);
        manifest = await acquireManifest(id, job, getRow(id));
        if (verifying) checkVerifiable(appid, manifest);
        if (!isBuild(manifest)) throw new Error('The game changed on the server; retry');
      }
    }
  }

  // pause/resume/cancel/retry return false when the row is not in a state they apply to.
  function pause(id) {
    const job = running.get(id);
    if (job) {
      job.intent = 'pause';
      job.ctrl.abort();
      return true;
    }
    const row = getRow(id);
    if (!row || row.status !== 'queued') return false;
    setRow(id, { status: 'paused' });
    return true;
  }

  function requeue(row) {
    if (pendingOther(row.appid, row.id)) throw new DownloadError(409, 'Already queued or downloading');
    setRow(row.id, { status: 'queued', error_msg: null, finished_at: null });
    schedule();
    return true;
  }

  function resume(id) {
    const row = getRow(id);
    if (!row || running.has(id) || row.status !== 'paused') return false;
    return requeue(row);
  }

  function retry(id) {
    const row = getRow(id);
    if (!row || running.has(id) || row.status !== 'error') return false;
    return requeue(row);
  }

  function cancel(id) {
    const job = running.get(id);
    if (job) {
      job.intent = 'cancel';
      job.ctrl.abort();
      return true;
    }
    const row = getRow(id);
    if (!row || ['complete', 'canceled'].includes(row.status)) return false;
    removePart(String(row.appid), id);
    setRow(id, { status: 'canceled', finished_at: Math.floor(now() / 1000) });
    settleIdle();
    return true;
  }

  // Cancels whatever is pending for the game and waits until nothing writes into its folder any more.
  async function cancelApp(appid) {
    const ids = db.prepare(`SELECT id FROM downloads WHERE appid = ? AND status IN ${PENDING}`).all(appid).map((r) => r.id);
    const jobs = ids.map((id) => running.get(id)?.done);
    ids.forEach(cancel);
    await Promise.all(jobs);
  }

  // Deletes finished rows, and the partial files nothing else refers to.
  function clearHistory() {
    const gone = db.prepare("SELECT DISTINCT appid FROM downloads WHERE status IN ('complete','error','canceled')").all();
    // The history is part of what is known about earlier installs.
    for (const { appid } of gone) {
      rememberSavePaths(db, appid);
      const root = previousRoot(String(appid));
      if (root) settingSet(db, rootKey(appid), root);
    }
    db.prepare("DELETE FROM downloads WHERE status IN ('complete','error','canceled')").run();
    for (const { appid } of gone) {
      if (!db.prepare('SELECT 1 FROM downloads WHERE appid = ?').get(appid)) rmQuiet(partPath(String(appid)));
    }
  }

  // Which retry a running job is waiting on, or null once data flows again.
  function retryState(id) {
    const attempt = running.get(id)?.retry;
    return attempt ? { attempt, max: retryMax() } : null;
  }

  // What follows the download, with its own 0-100: the byte counters stay full during it.
  function phaseState(id) {
    const phase = running.get(id)?.phase;
    return phase ? { ...phase } : null;
  }

  // How far the download in progress is, 0..1; -1 when there is none.
  function progress() {
    for (const [id, job] of running) {
      const r = getRow(id);
      if (!['downloading', 'verifying', 'extracting'].includes(r?.status)) continue;
      const done = job.phase ? job.phase.pct / 100 : (r.downloaded_bytes ?? 0) / Math.max(1, r.total_bytes ?? 0);
      return Math.min(1, Math.max(0, done));
    }
    return -1;
  }

  async function resumePending() {
    await recoverAllSaves(saveOptions);
    const rows = db.prepare("SELECT id, appid, status, manifest_json FROM downloads WHERE status IN ('queued','downloading','verifying','extracting') ORDER BY id").all();
    for (const r of rows) {
      if (running.has(r.id)) continue;
      const build = isBuild(parseManifest(r.manifest_json ?? '') ?? {});
      if (r.status === 'extracting' && !build && !fs.existsSync(partPath(String(r.appid)))) {
        setRow(r.id, { status: 'error', error_msg: 'Interrupted', finished_at: Math.floor(now() / 1000) });
        continue;
      }
      setRow(r.id, { status: 'queued' });
    }
    schedule();
  }

  function onIdle() {
    if (stopped || isIdle()) return Promise.resolve();
    return new Promise((r) => idleWaiters.push(r));
  }

  // Aborts synchronously. The returned promise resolves once the aborted jobs have unwound (.part streams closed).
  function stop() {
    stopped = true;
    const jobs = [...running.values()];
    for (const job of jobs) {
      job.intent = 'stop';
      job.ctrl.abort();
    }
    settleIdle();
    return Promise.allSettled(jobs.map((job) => job.done)).then(() => {});
  }

  return { enqueue, verify, locations, installOptions, pause, resume, retry, cancel, cancelApp, clearHistory, retryState, phaseState, progress, active: () => !!db.prepare("SELECT 1 FROM downloads WHERE status IN ('queued','downloading','verifying','extracting') LIMIT 1").get(), resumePending, onIdle, stop };
}

module.exports = { createDownloader, DownloadError, findFirstExe, adoptOldIds, applySavedFiles, refreshExe };
