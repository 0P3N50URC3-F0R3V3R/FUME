'use strict';

// Updater of the Node programs. client-electron/core/updater.js and server-node/src/updater.js are the same
// file (client-electron/test/updater-parity.test.js compares them); the contract is docs/updates.md.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const REPO = '0P3N50URC3-F0R3V3R/FUME';
const DEFAULT_API = 'https://api.github.com';
const LIST_MAX = 4 * 1024 * 1024;
const SUMS_MAX = 256 * 1024;
const IDLE_MS = 30000;
const CHECK_IDLE_MS = 10000;
const MAX_CANDIDATES = 5;
// How long the check of an earlier start stands: GitHub allows only 60 requests an hour per address.
const CHECK_EVERY_MS = 4 * 60 * 60_000;
const MODES = ['auto', 'ask', 'ignore', 'off'];

const PRODUCTS = {
  'client-electron': { main: 'FUME.exe', wait: 'FUME.exe' },
  'server-node': { main: 'server.js', wait: 'node.exe' },
};

class UpdateError extends Error {}

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

function parseVersion(text) {
  const m = SEMVER.exec(String(text).replace(/^v/, ''));
  return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] } : null;
}

function compareVersions(a, b) {
  const x = typeof a === 'string' ? parseVersion(a) : a;
  const y = typeof b === 'string' ? parseVersion(b) : b;
  if (!x || !y) throw new UpdateError('not a semver version');
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] < y.core[i] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return Math.sign(x.pre.length - y.pre.length);
}

const normalizeMode = (v) => (MODES.includes(v) ? v : 'ask');
const normalizePrerelease = (v) => v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true';

// Newest first: releases that are eligible and carry this product's zip and a SHA256SUMS.txt.
function candidates(releases, { product, current, includePrerelease }) {
  if (!PRODUCTS[product]) throw new UpdateError(`unknown product ${product}`);
  const cur = parseVersion(current);
  if (!cur) throw new UpdateError(`the running version ${current} is not a semver version`);
  const out = [];
  for (const release of Array.isArray(releases) ? releases : []) {
    if (!release || typeof release !== 'object' || release.draft === true) continue;
    if (release.prerelease === true && !includePrerelease) continue;
    const parsed = parseVersion(release.tag_name);
    if (!parsed || compareVersions(parsed, cur) <= 0) continue;
    const version = String(release.tag_name).replace(/^v/, '');
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const named = (name) => assets.find((a) => a && a.name === name && typeof a.browser_download_url === 'string');
    const zip = named(`fume-${product}-${version}.zip`);
    const sums = named('SHA256SUMS.txt');
    if (zip && sums) out.push({ release, version, parsed, zip, sums });
  }
  return out.sort((a, b) => compareVersions(b.parsed, a.parsed));
}

const pickRelease = (releases, options) => candidates(releases, options)[0] || null;

// Lines that are not "<64 hex>  <name>" are ignored.
function parseSums(text) {
  const sums = new Map();
  for (const line of String(text).split('\n')) {
    const m = /^([0-9a-fA-F]{64}) {2}(\S.*?)\r?$/.exec(line);
    if (m) sums.set(m[2], m[1].toLowerCase());
  }
  return sums;
}

function netError(e) {
  if (e instanceof UpdateError) return e;
  if (e && e.name === 'AbortError') return new UpdateError('the update server did not answer in time');
  return new UpdateError(`cannot reach the update server (${(e && e.cause && e.cause.code) || (e && e.message) || e})`);
}

// Resolves to { res, chunks, abort }. The idle timer restarts with every chunk.
async function get(url, { fetch = globalThis.fetch, version, accept = '*/*', idle = IDLE_MS }) {
  const ac = new AbortController();
  let timer;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => ac.abort(), idle); };
  arm();
  try {
    const res = await fetch(url, { headers: { Accept: accept, 'User-Agent': `FUME-updater/${version}` }, signal: ac.signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new UpdateError(res.status === 403 || res.status === 429 ? 'rate limited, try later' : `the update server answered HTTP ${res.status}`);
    }
    async function* chunks() {
      try {
        for await (const c of res.body) { arm(); yield Buffer.from(c.buffer, c.byteOffset, c.byteLength); }
      } catch (e) {
        throw netError(e);
      } finally {
        clearTimeout(timer);
      }
    }
    return { res, chunks: chunks(), abort: () => { clearTimeout(timer); ac.abort(); } };
  } catch (e) {
    clearTimeout(timer);
    throw netError(e);
  }
}

async function getText(url, max, options) {
  const { res, chunks, abort } = await get(url, options);
  if (Number(res.headers.get('content-length')) > max) { abort(); throw new UpdateError('the update server answer is too large'); }
  const parts = [];
  let size = 0;
  for await (const c of chunks) {
    size += c.length;
    if (size > max) { abort(); throw new UpdateError('the update server answer is too large'); }
    parts.push(c);
  }
  return Buffer.concat(parts).toString('utf8');
}

// Never throws: the outcome is in `error`.
async function checkForUpdate({ product, current, includePrerelease = false, api = DEFAULT_API, fetch, now = () => Date.now() }) {
  const result = { current, available: null, checkedAt: Math.floor(now() / 1000), error: null };
  const options = { fetch, version: current, idle: CHECK_IDLE_MS };
  try {
    let releases;
    try {
      releases = JSON.parse(await getText(`${api}/repos/${REPO}/releases?per_page=30`, LIST_MAX, { ...options, accept: 'application/vnd.github+json' }));
    } catch (e) {
      throw e instanceof UpdateError ? e : new UpdateError('the update server sent invalid data');
    }
    for (const c of candidates(releases, { product, current, includePrerelease }).slice(0, MAX_CANDIDATES)) {
      const sha256 = parseSums(await getText(c.sums.browser_download_url, SUMS_MAX, options)).get(c.zip.name);
      if (!sha256) continue;
      result.available = {
        version: c.version,
        prerelease: c.release.prerelease === true,
        notes: typeof c.release.body === 'string' ? c.release.body : '',
        size: Number.isSafeInteger(c.zip.size) ? c.zip.size : 0,
        assetUrl: c.zip.browser_download_url,
        sha256,
      };
      break;
    }
  } catch (e) {
    result.error = e.message;
  }
  return result;
}

// onProgress({ bytes, total, pct }); resolves to { sha256, bytes }. A failed download leaves no file.
async function download(available, dest, onProgress = () => {}, { fetch, version } = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const { res, chunks, abort } = await get(available.assetUrl, { fetch, version, accept: 'application/octet-stream' });
  const total = available.size || Number(res.headers.get('content-length')) || 0;
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  let shown = -1;
  async function* tap() {
    for await (const c of chunks) {
      bytes += c.length;
      if (available.size && bytes > available.size) throw new UpdateError('the download is larger than announced');
      hash.update(c);
      const pct = total ? Math.min(100, Math.floor((bytes / total) * 100)) : 0;
      if (pct !== shown) { shown = pct; onProgress({ bytes, total, pct }); }
      yield c;
    }
  }
  try {
    await pipeline(Readable.from(tap(), { objectMode: false }), fs.createWriteStream(dest));
    if (available.size && bytes !== available.size) throw new UpdateError('the download is incomplete');
  } catch (e) {
    abort();
    fs.rmSync(dest, { force: true });
    throw e instanceof UpdateError ? e : new UpdateError(`cannot save the download (${e.code || e.message})`);
  }
  return { sha256: hash.digest('hex'), bytes };
}

function verify(actual, expected) {
  if (String(actual).toLowerCase() !== String(expected).toLowerCase()) throw new UpdateError('the download does not match its SHA-256 checksum');
}

const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');

function tar(args) {
  return new Promise((resolve, reject) => {
    execFile(TAR, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new UpdateError(`tar failed: ${String(stderr || err.message).trim().split('\n')[0]}`));
      else resolve(stdout);
    });
  });
}

const unsafeEntry = (name) => /^[\\/]/.test(name) || name.includes(':') || name.includes('\0') || name.split(/[\\/]/).includes('..');

// Lists the archive first, extracts into a fresh folder and refuses links.
async function stage(zip, dir, product) {
  const bad = (await tar(['-tf', zip])).split(/\r?\n/).find(unsafeEntry);
  if (bad !== undefined) throw new UpdateError(`the update contains an unsafe path: ${JSON.stringify(bad.slice(0, 80))}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  try {
    await tar(['-xf', zip, '-C', dir]);
    if (fs.readdirSync(dir, { recursive: true, withFileTypes: true }).some((e) => e.isSymbolicLink())) throw new UpdateError('the update contains a link');
    const { main } = PRODUCTS[product];
    if (!fs.existsSync(path.join(dir, main))) throw new UpdateError(`the update does not contain ${main}`);
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

// One argument of the running instance as it may appear on the relaunch line.
const relaunchArg = (a) => /^[A-Za-z0-9_.:=-]+$/.test(a);

function relaunchLine(product, args = []) {
  if (product === 'client-electron') return 'start "" "%APP%\\FUME.exe"';
  return ['start "FUME Server" "%APP%\\start.bat"', ...args.filter(relaunchArg)].join(' ');
}

// Waits for the program to exit, copies the staged files over the app folder (never data\, config.json or
// databases), relaunches, removes update\<version> and logs the outcome. No parenthesized blocks: the app
// folder may contain parentheses.
function writeApplyScript({ product, appDir, version, relaunch = relaunchLine(product) }) {
  const dir = path.resolve(appDir);
  if (/["\r\n]/.test(dir)) throw new UpdateError('the application folder name is not usable');
  const esc = (s) => s.replaceAll('%', '%%');
  const lines = [
    '@echo off',
    'setlocal',
    `set "APP=${esc(dir)}"`,
    `set "WORK=%APP%\\update\\${version}"`,
    'set "LOG=%APP%\\update\\update.log"',
    `set "EXE=%APP%\\${PRODUCTS[product].wait}"`,
    'set "WAITSEC=60"',
    'powershell -NoProfile -NonInteractive -Command "$end = (Get-Date).AddSeconds([int]$env:WAITSEC); do { try { [IO.File]::Open($env:EXE, \'Open\', \'ReadWrite\', \'None\').Close(); exit 0 } catch [IO.FileNotFoundException] { exit 0 } catch { Start-Sleep -Milliseconds 500 } } while ((Get-Date) -lt $end); exit 1"',
    'if not errorlevel 1 goto copy',
    ':giveup',
    `set "OUTCOME=update ${version} not applied: the program was still running after 60 seconds"`,
    'goto relaunch',
    ':copy',
    'robocopy "%WORK%\\staged" "%APP%" /E /R:3 /W:2 /NFL /NDL /NJH /NJS /NP /XD "%APP%\\data" "%APP%\\update" "%WORK%\\staged\\data" "%WORK%\\staged\\update" /XF "%APP%\\config.json" "%WORK%\\staged\\config.json" *.db *.db-wal *.db-shm >nul',
    'set "RC=%ERRORLEVEL%"',
    'if %RC% geq 8 goto failed',
    `set "OUTCOME=updated to ${version} (robocopy exit code %RC%)"`,
    'goto relaunch',
    ':failed',
    `set "OUTCOME=update ${version} failed: robocopy exit code %RC%"`,
    ':relaunch',
    relaunch,
    'rmdir /s /q "%WORK%"',
    '>>"%LOG%" echo %date% %time% %OUTCOME%',
    'exit /b 0',
    '',
  ];
  const file = path.join(dir, 'update', 'apply.cmd');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\r\n'));
  return file;
}

// The application must exit by itself after this: the script waits for it.
function applyAndExit({ product, appDir, version, relaunch, exit, spawnFn }) {
  const file = writeApplyScript({ product, appDir, version, relaunch });
  const child = (spawnFn ?? spawn)(process.env.ComSpec || 'cmd.exe', ['/d', '/c', file], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  exit();
}

// null when this process may replace its own folder, otherwise why not.
function notInstallable({ product, appDir, execPath, packaged = true }) {
  const spec = PRODUCTS[product];
  const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  if (!packaged || !same(execPath, path.join(appDir, spec.wait)) || !fs.existsSync(path.join(appDir, spec.main))) {
    return 'Updates install only into the packaged FUME folder, not into a development checkout';
  }
  return null;
}

function createUpdater({
  product, version, appDir, execPath = process.execPath, packaged = true, settings, api = process.env.FUME_UPDATE_API || DEFAULT_API,
  fetch, exit, log = () => {}, onProgress = () => {}, relaunch, relaunchArgs = () => [], now, spawnFn,
}) {
  let last = { current: version, available: null, checkedAt: null, error: null };
  let progress = null;
  let checking = null;

  const setProgress = (state, pct = 0, error = null) => {
    progress = { state, pct, error };
    onProgress(progress);
  };

  const cacheFile = path.join(appDir, 'update', 'last-check.json');

  function remember(r) {
    if (r.error || notInstallable({ product, appDir, execPath, packaged })) return;
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify({ ...r, prerelease: settings().prerelease }));
    } catch (e) {
      log('warn', `Update check not remembered: ${e.message}`);
    }
  }

  function recall() {
    try {
      const { prerelease, ...r } = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      const age = (now ?? Date.now)() - r.checkedAt * 1000;
      return r.current === version && prerelease === settings().prerelease && age >= 0 && age < CHECK_EVERY_MS ? r : null;
    } catch {
      return null;
    }
  }

  function check() {
    checking ??= checkForUpdate({ product, current: version, includePrerelease: settings().prerelease, api, fetch, now })
      .then((r) => {
        last = r;
        remember(r);
        if (r.error) log('warn', `Update check failed: ${r.error}`);
        return r;
      })
      .finally(() => { checking = null; });
    return checking;
  }

  function install() {
    const refuse = (message) => {
      log('warn', `Update not installed: ${message}`);
      throw new UpdateError(message);
    };
    if (progress && progress.state !== 'error') refuse('an update is already being installed');
    const why = notInstallable({ product, appDir, execPath, packaged });
    if (why) refuse(why);
    if (!last.available) refuse('there is no update to install; check first');
    return run(last.available);
  }

  async function run(a) {
    const dir = path.join(appDir, 'update', a.version);
    const zip = path.join(dir, 'package.zip');
    setProgress('downloading');
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      const { sha256 } = await download(a, zip, (p) => setProgress('downloading', p.pct), { fetch, version });
      setProgress('verifying', 100);
      verify(sha256, a.sha256);
      setProgress('staging', 100);
      await stage(zip, path.join(dir, 'staged'), product);
      fs.rmSync(zip, { force: true });
      setProgress('applying', 100);
      log('info', `Installing update ${a.version}`);
      applyAndExit({ product, appDir, version: a.version, relaunch: relaunch ?? relaunchLine(product, relaunchArgs()), exit, spawnFn });
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      setProgress('error', 0, e.message);
      log('warn', `Update ${a.version} failed: ${e.message}`);
      throw e;
    }
  }

  // Once per run. Resolves true when an install was started and the program is exiting.
  let started = null;
  const startup = (options) => (started ??= startupRun(options));

  async function startupRun({ ask } = {}) {
    const { mode } = settings();
    if (mode === 'off') return false;
    const r = recall() ?? await check();
    last = r;
    if (!r.available) return false;
    log('info', `Update ${r.available.version} is available (updates: ${mode})`);
    if (mode === 'auto') {
      try {
        await install();
        return true;
      } catch {
        return false;
      }
    }
    if (mode === 'ask' && ask) await ask(r.available);
    return false;
  }

  const status = () => ({
    ...last, mode: settings().mode, prerelease: settings().prerelease, install: progress, installable: notInstallable({ product, appDir, execPath, packaged }),
  });

  return { check, install, startup, status };
}

module.exports = {
  MODES, PRODUCTS, UpdateError, parseVersion, compareVersions, normalizeMode, normalizePrerelease, pickRelease, candidates, parseSums,
  checkForUpdate, download, verify, stage, relaunchLine, writeApplyScript, applyAndExit, notInstallable, createUpdater,
};
