'use strict';

// Save backup, restore, zip export/import and the protection of saves during an install. save_paths come from
// the server and restore overwrites files, so a pattern must stay below one of the token roots and away from broad or sensitive user folders. The
// same rules are applied to the pattern, to every wildcard match and to every archive entry.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { dataDir: defaultDataDir, logError, logWarn, safeFilename, phpString, isObject } = require('../core/functions');
const { canonical, isSameOrInside, isSystemPath } = require('../core/pathguard');
const { removeTree } = require('../core/saferemove');
const { settingGet, settingSet } = require('../core/db');
const archive = require('./archive');
const unrar = require('./unrar');
const { pushNotification } = require('../core/gbe_events');
const { createZipWriter, openZip } = require('./zip');

const MAX_FILES = 20000;
const MAX_BYTES = 2 * 1024 ** 3;
const MAX_META_BYTES = 1024 * 1024;
const META = 'fume-saves.json';
const BACKUP_NAME = /^(\d{8}-\d{6})(?:-(\d+))?(-prerestore)?\.zip$/;

// Keep in step with server-node/src/manifest.js and www/assets/js/admin.js.
const SAVE_TOKENS = ['{install}', '%USERPROFILE%', '%APPDATA%', '%LOCALAPPDATA%', '%DOCUMENTS%', '%SAVEDGAMES%'];
const TOKENS = /^(\{install\}|%USERPROFILE%|%APPDATA%|%LOCALAPPDATA%|%DOCUMENTS%|%SAVEDGAMES%)(.*)$/is;
const TOOLS = path.join(__dirname, '..', 'tools', 'UnRAR.exe');
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³]) *(\..*)?$/i;
const USER_FOLDERS = [
  'AppData', 'AppData/Roaming', 'AppData/Local', 'AppData/LocalLow', 'Documents', 'Documents/My Games', 'Desktop', 'Downloads',
  'Pictures', 'Music', 'Videos', 'Saved Games',
];
// "OneDrive", "OneDrive - <org>" and any folder the OneDrive variables name: a whole cloud drive.
const CLOUD_FOLDER = /^onedrive( - .+)?$/i;
const CLOUD_ENV = ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer'];
const CLOUD_SUBFOLDERS = ['', 'Documents', 'Documents/My Games', 'Desktop', 'Pictures'];
const PROTECTED_IN_APPDATA = ['Microsoft', 'Programs', 'Startup'];
const PROTECTED_IN_DOCUMENTS = ['PowerShell', 'WindowsPowerShell'];

const fail = (message, status) => Object.assign(new Error(message), status ? { status } : {});
const refuse = (why, pattern) => fail(`Disallowed save path (${why}): ${String(pattern)}`);

const hasWildcard = (s) => /[*?]/.test(s);
const isBare = (s) => hasWildcard(s) && /^[*?.]+$/.test(s);

// A single path component that Windows will store under exactly this name.
function validName(s) {
  // eslint-disable-next-line no-control-regex
  return s !== '' && s !== '.' && s !== '..' && !/[\\/:*?"<>|\x00-\x1f]/.test(s) && !/[. ]$/.test(s) && !RESERVED.test(s);
}

// Case-insensitive glob over one segment. Not a RegExp: a server pattern could make that backtrack for minutes.
function matches(patternSegment, name) {
  const p = patternSegment.toLowerCase();
  const n = name.toLowerCase();
  let i = 0;
  let j = 0;
  let star = -1;
  let resume = 0;
  while (j < n.length) {
    if (p[i] === '*') {
      star = i++;
      resume = j;
    } else if (i < p.length && (p[i] === '?' || p[i] === n[j])) {
      i++;
      j++;
    } else if (star >= 0) {
      i = star + 1;
      j = ++resume;
    } else return false;
  }
  while (p[i] === '*') i++;
  return i === p.length;
}

function envDir(env, name, pattern) {
  const v = env[name];
  if (typeof v !== 'string' || !path.isAbsolute(v) || path.parse(path.resolve(v)).root === path.resolve(v)) {
    throw refuse(name + ' is not usable', pattern);
  }
  return path.resolve(v);
}

const forms = (p) => [path.resolve(p).toLowerCase(), canonical(p).toLowerCase()];
const cloudFolders = (dir) => CLOUD_SUBFOLDERS.map((s) => path.join(dir, s));

// The broad folders that apply to a location, given in both its forms.
function broadFor(guard, locationForms) {
  const cloud = [];
  for (const home of guard.homes) {
    for (const location of locationForms) {
      const first = path.relative(home, location).split(path.sep)[0];
      if (CLOUD_FOLDER.test(first)) cloud.push(...cloudFolders(path.join(home, first)).flatMap(forms));
    }
  }
  return cloud.length ? [...guard.broad, ...cloud] : guard.broad;
}

const usableDir = (v) => typeof v === 'string' && path.isAbsolute(v) && path.parse(path.resolve(v)).root !== path.resolve(v) && !isSystemPath(v);

// folders: the real Windows known folders, which may be redirected (OneDrive, another drive).
function profileGuard(env, folders, pattern) {
  const home = envDir(env, 'USERPROFILE', pattern);
  const roaming = envDir(env, 'APPDATA', pattern);
  const local = envDir(env, 'LOCALAPPDATA', pattern);
  const localLow = path.join(path.dirname(local), 'LocalLow');
  const homes = forms(home);
  const broad = [...USER_FOLDERS.map((f) => path.join(home, f)), roaming, local, localLow];
  const documents = folders?.documents ?? path.join(home, 'Documents');
  const savedGames = folders?.savedGames ?? path.join(home, 'Saved Games');
  if (usableDir(documents)) broad.push(documents, path.join(documents, 'My Games'));
  if (usableDir(savedGames)) broad.push(savedGames);
  for (const name of CLOUD_ENV) {
    const dir = env[name];
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) continue;
    if (forms(dir).some((d) => homes.some((h) => d !== h && isSameOrInside(d, h)))) broad.push(...cloudFolders(dir));
  }
  const appData = ['AppData', 'AppData/Roaming', 'AppData/Local', 'AppData/LocalLow'].map((f) => path.join(home, f));
  const guarded = [...appData, roaming, local, localLow].flatMap((d) => PROTECTED_IN_APPDATA.map((n) => path.join(d, n)));
  if (usableDir(documents)) guarded.push(...PROTECTED_IN_DOCUMENTS.map((n) => path.join(documents, n)));
  return {
    roots: {
      '%userprofile%': home, '%appdata%': roaming, '%localappdata%': local,
      '%documents%': usableDir(documents) ? path.resolve(documents) : null,
      '%savedgames%': usableDir(savedGames) ? path.resolve(savedGames) : null,
    },
    homes,
    broad: broad.flatMap(forms),
    guarded: guarded.flatMap(forms),
  };
}

// Why the concrete location root/segments may not be used for this pattern, or null.
function locationProblem(root, guard, segments, patternSegments) {
  const target = path.join(root, ...segments);
  const base = canonical(root);
  const real = canonical(target);
  if (real === base || !isSameOrInside(real, base)) return 'outside its root';
  if (!guard) return null;
  const mine = forms(target);
  // Also refuses any ancestor of a broad folder.
  if (broadFor(guard, mine).some((b) => mine.some((m) => isSameOrInside(b, m)))) return 'too broad';
  if (guard.guarded.some((g) => mine.some((m) => isSameOrInside(m, g)))) return 'protected folder';
  for (let i = 0; i < patternSegments.length; i++) {
    if (!hasWildcard(patternSegments[i])) continue;
    const parent = forms(path.join(root, ...segments.slice(0, i)));
    const broad = broadFor(guard, parent);
    if (parent.some((p) => broad.includes(p))) return 'wildcard directly under a user folder';
  }
  return null;
}

// -> { root, segments, guard } for a pattern that passes every static rule; throws otherwise.
function resolvePattern(pattern, { installPath, env = process.env, folders } = {}) {
  const m = typeof pattern === 'string' ? TOKENS.exec(pattern) : null;
  if (!m) throw refuse('must start with a known token', pattern);
  const token = m[1].toLowerCase();
  let rest = m[2];
  if (rest !== '' && !/^[\\/]/.test(rest)) throw refuse('no separator after the token', pattern);
  rest = rest.slice(1).replace(/[\\/]$/, '');
  const segments = rest === '' ? [] : rest.split(/[\\/]/);
  if (segments.length === 0) throw refuse('names the whole root', pattern);
  for (const s of segments) {
    if (/[%{}]/.test(s) || s.includes('**') || !validName(s.replace(/[*?]/g, 'x')) || /[. ]$/.test(s)) throw refuse('bad segment', pattern);
  }

  let root;
  let guard = null;
  if (token === '{install}') {
    if (typeof installPath !== 'string' || installPath === '' || isSystemPath(installPath)) throw refuse('unusable install folder', pattern);
    root = path.resolve(installPath);
    if (segments.every(isBare)) throw refuse('names the whole install folder', pattern);
  } else {
    guard = profileGuard(env, folders, pattern);
    root = guard.roots[token];
    if (!root) throw refuse('this Windows folder is not usable', pattern);
    if (isBare(segments[0])) throw refuse('bare wildcard below a profile folder', pattern);
  }
  const problem = locationProblem(root, guard, segments, segments);
  if (problem) throw refuse(problem, pattern);
  return { root, segments, guard };
}

// Why each unusable pattern of an installed game is being ignored.
function savePathWarnings(db, appid, { env = process.env, folders } = {}) {
  const info = gameInfo(db, appid);
  if (!info) return [];
  return info.savePaths.flatMap((pattern) => {
    try {
      resolvePattern(pattern, { installPath: info.installPath, env, folders });
      return [];
    } catch (e) {
      return [e.message];
    }
  });
}

// rel ('/'-separated, inside the install folder) -> whether an {install} pattern names it or a folder above it. Lenient
// on purpose: a pattern too broad to back up still keeps an update from deleting what it names.
function installSaveMatcher(patterns) {
  const parsed = (Array.isArray(patterns) ? patterns : []).flatMap((pattern) => {
    const m = typeof pattern === 'string' ? TOKENS.exec(pattern) : null;
    if (!m || m[1].toLowerCase() !== '{install}' || !/^[\\/]/.test(m[2])) return [];
    const segments = m[2].split(/[\\/]/).filter((s) => s !== '');
    return segments.length ? [segments] : [];
  });
  return (rel) => {
    const parts = rel.split('/');
    return parsed.some((segments) => parts.length >= segments.length && segments.every((s, i) => matches(s, parts[i])));
  };
}

function expandSavePath(pattern, options) {
  const r = resolvePattern(pattern, options);
  return path.join(r.root, ...r.segments);
}

// ---- backup folder -----------------------------------------------------------------------------------

function backupDir(appid, dataDir) {
  let name = safeFilename(appid);
  if (/^\.*$/.test(name)) name = name.replace(/\./g, '_') || '_';
  return path.join(dataDir, 'saves', name);
}

// Newest first, ordered by the timestamp in the name.
function parsedBackups(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
    throw e;
  }
  return names
    .map((name) => {
      const m = BACKUP_NAME.exec(name);
      return m && { name, stamp: m[1], seq: m[2] ? Number(m[2]) : 1, pre: !!m[3] };
    })
    .filter(Boolean)
    .sort((a, b) => b.stamp.localeCompare(a.stamp) || b.seq - a.seq || a.name.localeCompare(b.name));
}

function listBackups(appid, { dataDir = defaultDataDir() } = {}) {
  const dir = backupDir(appid, dataDir);
  return parsedBackups(dir).map(({ name }) => {
    const st = fs.statSync(path.join(dir, name));
    return { name, size: st.size, mtime: Math.floor(st.mtimeMs / 1000) };
  });
}

function nextName(dir, ms, pre) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  // One past the highest existing suffix, so a pruned lower number is never reused out of order.
  const taken = parsedBackups(dir).filter((b) => b.stamp === stamp && b.pre === pre).map((b) => b.seq);
  const seq = taken.length ? Math.max(...taken) + 1 : 1;
  return stamp + (seq > 1 ? '-' + seq : '') + (pre ? '-prerestore' : '') + '.zip';
}

const locks = new Map();

function withLock(key, fn) {
  const run = (locks.get(key) || Promise.resolve()).then(fn);
  const settled = run.catch(() => {});
  locks.set(key, settled);
  settled.then(() => {
    if (locks.get(key) === settled) locks.delete(key);
  });
  return run;
}

function gameInfo(db, appid) {
  const game = db.prepare('SELECT * FROM games WHERE appid = ?').get(String(appid));
  if (!game) return null;
  let manifest = null;
  try {
    manifest = JSON.parse(game.manifest_json);
  } catch {}
  const list = isObject(manifest) && Array.isArray(manifest.save_paths) ? manifest.save_paths : [];
  return { game, installPath: phpString(game.install_path ?? ''), savePaths: list };
}

const lstatOrNull = async (p) => {
  try {
    return await fsp.lstat(p);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
};

const entriesOrNone = async (dir) => {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
    throw e;
  }
};

// ---- backup ------------------------------------------------------------------------------------------

// -> { files: [{ entry, file }], roots: [{ index, pattern }] }. Links are never followed.
async function collect(info, where, { maxFiles, maxBytes }) {
  const files = [];
  const roots = [];
  const taken = new Set(); // save paths may overlap: every file is stored once
  let bytes = 0;

  for (let index = 0; index < info.savePaths.length; index++) {
    const pattern = info.savePaths[index];
    let resolved;
    try {
      resolved = resolvePattern(pattern, { installPath: info.installPath, ...where });
    } catch (e) {
      logWarn('saves: ' + e.message);
      continue;
    }
    const { root, segments, guard } = resolved;
    const before = files.length;

    const add = (relative, st, baseReal) => {
      const file = path.join(root, ...relative);
      if (!isSameOrInside(canonical(file), baseReal)) return;
      if (taken.has(file.toLowerCase())) return;
      taken.add(file.toLowerCase());
      if (files.length + 1 > maxFiles) throw fail('Backup has too many files');
      bytes += st.size;
      if (bytes > maxBytes) throw fail('Backup is too large');
      files.push({ entry: `p${index}/${relative.join('/')}`, file });
    };
    const walk = async (relative, baseReal) => {
      for (const e of await entriesOrNone(path.join(root, ...relative))) {
        if (e.isSymbolicLink()) continue;
        const child = [...relative, e.name];
        if (!validName(e.name)) logWarn('saves: skipping unsupported file name: ' + path.join(root, ...child));
        else if (e.isDirectory()) await walk(child, baseReal);
        else if (e.isFile()) {
          const st = await lstatOrNull(path.join(root, ...child));
          if (st && st.isFile()) add(child, st, baseReal);
        }
      }
    };

    let found = [[]];
    for (const segment of segments) {
      const next = [];
      for (const relative of found) {
        const dir = path.join(root, ...relative);
        if (hasWildcard(segment)) {
          for (const e of await entriesOrNone(dir)) {
            if (!e.isSymbolicLink() && validName(e.name) && matches(segment, e.name)) next.push([...relative, e.name]);
          }
        } else {
          const st = await lstatOrNull(path.join(dir, segment));
          if (st && !st.isSymbolicLink()) next.push([...relative, segment]);
        }
      }
      found = next;
    }

    for (const relative of found) {
      const base = path.join(root, ...relative);
      const problem = locationProblem(root, guard, relative, segments);
      if (problem) {
        logWarn(`saves: skipping ${base} (${problem})`);
        continue;
      }
      const st = await lstatOrNull(base);
      if (st && st.isDirectory()) await walk(relative, canonical(base));
      else if (st && st.isFile()) add(relative, st, canonical(base));
    }
    if (files.length > before) roots.push({ index, pattern });
  }
  return { files, roots };
}

async function signature(file) {
  const zip = await openZip(file);
  try {
    const meta = zip.entries.find((e) => e.name === META);
    const roots = JSON.parse((await zip.read(meta)).toString('utf8')).roots;
    const list = zip.entries.filter((e) => e !== meta).map((e) => `${e.name}|${e.crc}|${e.size}`).sort();
    return JSON.stringify([roots, list]);
  } finally {
    await zip.close();
  }
}

async function sameContent(a, b) {
  try {
    return (await signature(a)) === (await signature(b));
  } catch {
    return false;
  }
}

const whereOf = ({ env, folders }) => ({ env, folders });
const metaOf = (appid, now, roots) => Buffer.from(JSON.stringify({ appid: String(appid), createdAt: Math.floor(now() / 1000), roots }));

async function createBackup(info, appid, { dataDir, env, folders, now, limits }, pre) {
  if (!info || info.savePaths.length === 0) return null;
  const { files, roots } = await collect(info, { env, folders }, limits);
  if (files.length === 0) return null;

  const dir = backupDir(appid, dataDir);
  await fsp.mkdir(dir, { recursive: true });
  for (const stale of await fsp.readdir(dir)) {
    if (stale.endsWith('.tmp')) await fsp.rm(path.join(dir, stale), { force: true });
  }
  const tmp = path.join(dir, crypto.randomBytes(8).toString('hex') + '.tmp');
  const zip = await createZipWriter(tmp);
  try {
    await zip.add(META, metaOf(appid, now, roots), new Date(now()));
    let bytes = 0;
    let added = 0;
    for (const f of files) {
      let data;
      let mtime;
      try {
        mtime = (await fsp.stat(f.file)).mtime;
        data = await fsp.readFile(f.file);
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      bytes += data.length;
      if (bytes > limits.maxBytes) throw fail('Backup is too large');
      await zip.add(f.entry, data, mtime);
      added++;
    }
    await zip.finish();
    if (added === 0) return null;
    if (!pre) {
      const newest = parsedBackups(dir).find((b) => !b.pre);
      if (newest && (await sameContent(tmp, path.join(dir, newest.name)))) return null;
    }
    const name = nextName(dir, now(), pre);
    await fsp.rename(tmp, path.join(dir, name));
    return name;
  } finally {
    await zip.abort();
    await fsp.rm(tmp, { force: true });
  }
}

// Marks a safety backup that may be the only copy of the player's files; it is never pruned.
const pinPath = (dir, name) => path.join(dir, name + '.keep');

// Removes all but `keep` of the matching backups; `current` always survives. A safety backup is only
// removable once a regular backup newer than it exists, so a retried restore cannot discard it.
async function prune(dir, pre, keep, current) {
  const all = parsedBackups(dir);
  let others = all.filter((b) => b.pre === pre && b.name !== current);
  if (pre) {
    const regular = all.find((b) => !b.pre);
    others = others.filter((b) => regular && b.stamp < regular.stamp && !fs.existsSync(pinPath(dir, b.name)));
  }
  for (const b of others.slice(Math.max(0, keep - 1))) {
    try {
      await fsp.rm(path.join(dir, b.name), { force: true });
    } catch (e) {
      logWarn(`saves: could not remove old backup ${b.name}: ${e.message}`);
    }
  }
}

function withDefaults({ dataDir = defaultDataDir(), env = process.env, folders, now = Date.now, keep = 5, limits = {}, unrarPath = TOOLS } = {}) {
  return { dataDir, env, folders, now, keep, unrarPath, limits: { maxFiles: MAX_FILES, maxBytes: MAX_BYTES, ...limits } };
}

async function backupSaves(db, appid, options) {
  const o = withDefaults(options);
  const dir = backupDir(appid, o.dataDir);
  return withLock(dir, async () => {
    try {
      const name = await createBackup(gameInfo(db, appid), appid, o, false);
      if (name) await prune(dir, false, o.keep, name);
      return name;
    } catch (e) {
      logError(`saves: backup of ${appid} failed: ${e.message}`);
      throw e;
    }
  });
}

// ---- restore -----------------------------------------------------------------------------------------

// Validates every entry name and root of an open archive. -> [{ entry, root, segments, base, target }]
async function planRestore(zip, appid, info, where, { maxFiles, maxBytes }) {
  const metas = zip.entries.filter((e) => e.name === META);
  if (metas.length !== 1 || metas[0].size > MAX_META_BYTES) throw fail('Invalid zip: missing or oversized ' + META);
  const entries = zip.entries.filter((e) => e !== metas[0]);
  if (entries.length > maxFiles) throw fail('Backup has too many files');
  if (entries.reduce((n, e) => n + e.size, 0) > maxBytes) throw fail('Backup is too large');

  const meta = JSON.parse((await zip.read(metas[0])).toString('utf8'));
  if (!isObject(meta) || meta.appid !== String(appid) || !Array.isArray(meta.roots)) throw fail('Backup does not belong to this game');
  const roots = new Map();
  for (const r of meta.roots) {
    if (!isObject(r) || !Number.isInteger(r.index) || roots.has(r.index)) throw fail('Invalid zip: bad root list');
    if (!info.savePaths.includes(r.pattern)) throw fail('Backup uses a save path the game no longer lists: ' + r.pattern);
    roots.set(r.index, resolvePattern(r.pattern, { installPath: info.installPath, ...where }));
  }

  const plan = [];
  const targets = new Map();
  for (const entry of entries) {
    const bad = () => fail('Invalid zip: refused entry name ' + JSON.stringify(entry.name));
    const m = /^p(0|[1-9]\d{0,5})\/(.+)$/s.exec(entry.name);
    const r = m && roots.get(Number(m[1]));
    if (!r) throw bad();
    const segments = m[2].split('/');
    const depth = r.segments.length;
    if (!segments.every(validName) || segments.length < depth || !r.segments.every((p, i) => matches(p, segments[i]))) throw bad();
    const problem = locationProblem(r.root, r.guard, segments.slice(0, depth), r.segments);
    if (problem) throw fail(`Invalid zip: ${entry.name} is ${problem}`);
    const target = path.join(r.root, ...segments);
    const key = target.toLowerCase();
    const twin = targets.get(key);
    if (twin) {
      // Backups made with overlapping save paths hold such a file once per path.
      if (twin.index !== m[1] && twin.crc === entry.crc && twin.size === entry.size) continue;
      throw fail('Invalid zip: duplicate entry ' + entry.name);
    }
    targets.set(key, { index: m[1], crc: entry.crc, size: entry.size });
    plan.push({ entry, root: r.root, segments, base: path.join(r.root, ...segments.slice(0, depth)), target });
  }
  for (const key of targets.keys()) {
    for (let dir = path.dirname(key); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (targets.has(dir)) throw fail('Invalid zip: an entry is both a file and a folder: ' + dir);
    }
  }
  return plan;
}

async function checkTarget({ root, segments, base, target }) {
  let current = root;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    const st = await lstatOrNull(current);
    if (!st) break;
    if (st.isSymbolicLink()) throw fail('Refusing to restore through a link: ' + current);
    if (i < segments.length - 1 ? !st.isDirectory() : !st.isFile()) throw fail('A file and a folder collide at ' + current);
  }
  const real = canonical(base);
  const rootReal = canonical(root);
  if (real === rootReal || !isSameOrInside(real, rootReal) || !isSameOrInside(canonical(target), real)) {
    throw fail('Refusing to restore outside the save folder: ' + target);
  }
}

async function writeFileAtomic(target, data) {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.fume-tmp`;
  try {
    await fsp.writeFile(tmp, data, { flag: 'wx' });
    await fsp.rename(tmp, target);
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}

// Puts back, from the safety backup, the targets a failed restore already overwrote. Targets it does not
// hold did not exist before and are left alone. -> descriptions of the steps that failed
async function rollback(safetyFile, written, info, where) {
  let zip;
  try {
    zip = await openZip(safetyFile);
    const meta = zip.entries.find((e) => e.name === META);
    const roots = new Map();
    for (const r of JSON.parse((await zip.read(meta)).toString('utf8')).roots) {
      roots.set(r.index, resolvePattern(r.pattern, { installPath: info.installPath, ...where }).root);
    }
    const saved = new Map();
    for (const entry of zip.entries) {
      const m = /^p(\d+)\/(.+)$/s.exec(entry.name);
      if (m) saved.set(path.join(roots.get(Number(m[1])), ...m[2].split('/')).toLowerCase(), entry);
    }
    const failures = [];
    for (const item of [...written].reverse()) {
      const entry = saved.get(item.target.toLowerCase());
      if (!entry) continue;
      try {
        await checkTarget(item);
        await writeFileAtomic(item.target, await zip.read(entry));
      } catch (e) {
        failures.push(`${item.target}: ${e.message}`);
      }
    }
    return failures;
  } catch (e) {
    return [e.message];
  } finally {
    if (zip) await zip.close();
  }
}

// Writes the planned files; on any failure the ones already written are rolled back.
async function applyPlan(zip, plan, { dir, safety, info, where }) {
  // Pinned before the first write, so even a killed process leaves the safety backup protected.
  const pin = safety && pinPath(dir, safety);
  if (pin) await fsp.writeFile(pin, '');
  const unpin = async () => {
    if (pin) await fsp.rm(pin, { force: true }).catch((e) => logWarn('saves: ' + e.message));
  };
  const written = [];
  try {
    for (const item of plan) {
      await checkTarget(item);
      await writeFileAtomic(item.target, await zip.read(item.entry));
      written.push(item);
    }
  } catch (e) {
    const failures = safety && written.length ? await rollback(path.join(dir, safety), written, info, where) : [];
    if (failures.length) {
      throw fail(`${e.message}. Rollback failed (${failures.join('; ')}); the files from before this restore are in ${safety}`);
    }
    await unpin();
    throw e;
  }
  await unpin();
}

const askKey = (appid) => 'saves_ask_' + appid;

// ---- what is known about earlier installs ------------------------------------------------------------

// The cached manifest follows the server, so every save path a game has had here is recorded: one the admin drops
// may still hold the player's files.
const pathsKey = (appid) => 'save_paths_' + appid;
const rootKey = (appid) => 'install_root_' + appid;

function listIn(json, key) {
  try {
    const v = JSON.parse(json);
    const list = key ? v?.[key] : v;
    return Array.isArray(list) ? list.filter((p) => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

const recordedPaths = (db, appid) => listIn(settingGet(db, pathsKey(appid), '[]'));

// Adds what the cached manifest, the download history and `more` name to the record. -> the whole record
function rememberSavePaths(db, appid, more = []) {
  const rows = db.prepare('SELECT manifest_json FROM games WHERE appid = ? UNION ALL SELECT manifest_json FROM downloads WHERE appid = ?')
    .all(String(appid), String(appid));
  const all = [...new Set([...recordedPaths(db, appid), ...rows.flatMap((r) => listIn(r.manifest_json, 'save_paths')), ...more])];
  if (all.length) settingSet(db, pathsKey(appid), JSON.stringify(all));
  return all;
}

// The save paths the backups on disk were made from.
async function backupPaths(appid, options) {
  const dir = backupDir(appid, withDefaults(options).dataDir);
  const found = [];
  for (const { name } of parsedBackups(dir)) {
    let zip;
    try {
      zip = await openZip(path.join(dir, name));
      const meta = zip.entries.find((e) => e.name === META && e.size <= MAX_META_BYTES);
      if (meta) found.push(...JSON.parse((await zip.read(meta)).toString('utf8')).roots.map((r) => r.pattern).filter((p) => typeof p === 'string'));
    } catch (e) {
      logWarn(`saves: cannot read backup ${name}: ${e.message}`);
    } finally {
      await zip?.close();
    }
  }
  return found;
}

// Before a game's row goes: what a later install needs to protect and find the saves left behind.
function forgetInstall(db, appid) {
  rememberSavePaths(db, appid);
  const root = phpString(db.prepare('SELECT install_path FROM games WHERE appid = ?').get(appid)?.install_path ?? '');
  if (root) settingSet(db, rootKey(appid), root);
  settingSet(db, askKey(appid), '');
}

// Nothing is written before every entry was checked and read, and the current files are in a safety backup.
async function applyArchive(zip, appid, info, o, dir) {
  const where = whereOf(o);
  const plan = await planRestore(zip, appid, info, where, o.limits);
  for (const item of plan) {
    await checkTarget(item);
    await zip.read(item.entry);
  }
  const safety = await createBackup(info, appid, o, true);
  await applyPlan(zip, plan, { dir, safety, info, where });
  return { files: plan.length, safety };
}

// Shared by restore and import. open(info, dir) -> {entries, read, close} of the archive to apply.
async function restoreFrom(db, appid, o, label, open) {
  const dir = backupDir(appid, o.dataDir);
  return withLock(dir, async () => {
    const info = gameInfo(db, appid);
    if (!info) throw fail('Game not installed', 404);
    // A backup made before the admin dropped a save path stays restorable, and the safety backup covers it.
    info.savePaths = [...new Set([...info.savePaths, ...recordedPaths(db, appid)])];
    try {
      await recover(appid, o);
      const zip = await open(info, dir);
      let done;
      try {
        done = await applyArchive(zip, appid, info, o, dir);
      } finally {
        await zip.close();
      }
      // Only after success: the archive just restored may itself be the previous safety backup.
      if (done.safety) await prune(dir, true, 1, done.safety);
      settingSet(db, askKey(appid), '');
      return { files: done.files };
    } catch (e) {
      logError(`saves: ${label} for ${appid} failed: ${e.message}`);
      throw e;
    }
  });
}

async function restoreSaves(db, appid, zipName, options) {
  const o = withDefaults(options);
  if (typeof zipName !== 'string' || !BACKUP_NAME.test(zipName)) throw fail('Bad backup name', 400);
  return restoreFrom(db, appid, o, 'restore of ' + zipName, (_info, dir) => {
    if (!parsedBackups(dir).some((b) => b.name === zipName)) throw fail('Backup not found', 404);
    return openZip(path.join(dir, zipName), { maxEntries: o.limits.maxFiles + 1, maxBytes: o.limits.maxBytes + MAX_META_BYTES });
  });
}

// ---- zip export and import ---------------------------------------------------------------------------

const sevenZip = (o) => path.join(path.dirname(o.unrarPath), '7za.exe');

async function workDir(dataDir) {
  const tmp = path.join(dataDir, 'tmp');
  await fsp.mkdir(tmp, { recursive: true });
  return fsp.mkdtemp(path.join(tmp, 'saves-'));
}

// The game's name as Windows takes it in a file name; accented letters stay.
function exportName(db, appid) {
  // eslint-disable-next-line no-control-regex
  const name = phpString(gameInfo(db, appid)?.game.name ?? '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 100);
  return `${name || 'game'}_${safeFilename(appid)}.zip`;
}

// Writes the current save files to `dest` in the backup format. -> {files}
async function exportSaves(db, appid, dest, options) {
  const o = withDefaults(options);
  return withLock(backupDir(appid, o.dataDir), async () => {
    const info = gameInfo(db, appid);
    if (!info) throw fail('Game not installed', 404);
    const { files, roots } = await collect(info, whereOf(o), o.limits);
    if (!files.length) throw fail('There are no save files to export', 404);
    const stage = await workDir(o.dataDir);
    const part = `${dest}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fsp.writeFile(path.join(stage, META), metaOf(appid, o.now, roots));
      for (const f of files) {
        const to = path.join(stage, ...f.entry.split('/'));
        await fsp.mkdir(path.dirname(to), { recursive: true });
        await copyKeepingTime(f.file, to);
      }
      const names = [META, ...new Set(files.map((f) => f.entry.split('/')[0]))];
      const spawnFn = (exe, args, opts) => spawn(exe, args, { ...opts, cwd: stage });
      await unrar.capture(sevenZip(o), ['a', '-tzip', '-mcu=on', '-y', part, ...names], { spawnFn });
      await fsp.rename(part, dest);
      return { files: files.length };
    } finally {
      await fsp.rm(part, { force: true });
      await removeTree(stage);
    }
  });
}

// A zip from anywhere: its listing is checked, and every entry mapped to a save path, before it is unpacked.
async function openForeignZip(file, appid, info, o, stage) {
  if (archive.archiveKind(file) !== 'zip') throw fail('This is not a zip file');
  if ((await fsp.stat(file)).size > o.limits.maxBytes + 64 * 1024 * 1024) throw fail('Backup is too large');
  const listed = await archive.listEntries(o.unrarPath, file);
  const entries = listed.filter((e) => !e.dir).map((e) => ({ name: e.path, size: e.size, crc: e.crc }));
  if (listed.length > 2 * o.limits.maxFiles || entries.length > o.limits.maxFiles + 1) throw fail('Backup has too many files');
  let total = 0;
  for (const e of entries) {
    if (!Number.isSafeInteger(e.size) || e.size < 0) throw fail('Invalid zip: bad entry size');
    total += e.size;
  }
  if (total > o.limits.maxBytes + MAX_META_BYTES) throw fail('Backup is too large');
  const meta = entries.filter((e) => e.name === META);
  if (meta.length !== 1 || meta[0].size > MAX_META_BYTES) throw fail('Invalid zip: missing or oversized ' + META);

  await archive.extractFiles(o.unrarPath, file, [META], stage);
  const read = async (e) => {
    const data = await fsp.readFile(path.join(stage, ...e.name.split('/')));
    if (data.length !== e.size) throw fail('Invalid zip: entry size mismatch');
    return data;
  };
  const zip = { entries, read, close: async () => {} };
  await planRestore(zip, appid, info, whereOf(o), o.limits);
  await archive.extract(o.unrarPath, file, stage);
  return zip;
}

async function importSaves(db, appid, file, options) {
  const o = withDefaults(options);
  const stage = await workDir(o.dataDir);
  try {
    return await restoreFrom(db, appid, o, 'import of ' + file, (info) => openForeignZip(file, appid, info, o, stage));
  } finally {
    await removeTree(stage);
  }
}

// ---- saves during an install -------------------------------------------------------------------------

// The save files that exist now, as absolute paths. No limits: nothing may be left unprotected.
async function saveFiles(installRoot, patterns, options) {
  const o = withDefaults(options);
  const { files } = await collect({ installPath: installRoot, savePaths: patterns }, whereOf(o), { maxFiles: Infinity, maxBytes: Infinity });
  return files.map((f) => f.file);
}

// A regular backup before an install touches the game. Best effort: the files themselves are not overwritten.
async function backupBeforeInstall(appid, installRoot, patterns, options) {
  const o = withDefaults(options);
  const dir = backupDir(appid, o.dataDir);
  return withLock(dir, async () => {
    try {
      const name = await createBackup({ installPath: installRoot, savePaths: patterns }, appid, o, false);
      if (name) await prune(dir, false, o.keep, name);
    } catch (e) {
      logWarn(`saves: backup of ${appid} before installing failed: ${e.message}`);
    }
  });
}

async function copyKeepingTime(from, to) {
  const { atime, mtime } = await fsp.stat(from);
  await fsp.copyFile(from, to);
  await fsp.chmod(to, 0o666);
  await fsp.utimes(to, atime, mtime);
}

async function fileHash(file) {
  const hash = crypto.createHash('sha256');
  try {
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
  return hash.digest('hex');
}

const heldDir = (appid, dataDir) => path.join(backupDir(appid, dataDir), 'held');

function heldIndex(appid, dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(heldDir(appid, dataDir), 'index.json'), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
}

// Puts the held copies back wherever the file differs now, then drops them.
async function putBack(appid, index, dataDir) {
  const dir = heldDir(appid, dataDir);
  for (const [i, file] of index.files.entries()) {
    const copy = path.join(dir, String(i));
    if ((await fileHash(file)) === (await fileHash(copy))) continue;
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.fume-tmp`;
    try {
      await copyKeepingTime(copy, tmp);
      await fsp.chmod(file, 0o666).catch(() => {});
      await fsp.rename(tmp, file);
    } finally {
      await fsp.rm(tmp, { force: true });
    }
  }
  await fsp.rm(path.join(dir, 'index.json'), { force: true });
  await removeTree(dir);
}

// An install that was cut off left held copies behind: back up what is there now, then put them back.
async function recover(appid, o) {
  const index = heldIndex(appid, o.dataDir);
  if (!index) return;
  logWarn(`saves: restoring the saves of ${appid} after an interrupted install`);
  await createBackup(index, appid, o, true);
  await putBack(appid, index, o.dataDir);
}

function recoverSaves(appid, options) {
  const o = withDefaults(options);
  return withLock(backupDir(appid, o.dataDir), () => recover(appid, o));
}

async function recoverAllSaves(options) {
  const o = withDefaults(options);
  for (const e of await entriesOrNone(path.join(o.dataDir, 'saves'))) {
    await recoverSaves(e.name, o).catch((err) => logError(`saves: recovery of ${e.name} failed: ${err.message}`));
  }
}

// Copies `files` aside while install steps and saved settings files run. -> release(), which puts them back.
async function holdSaves(appid, installRoot, patterns, files, options) {
  const o = withDefaults(options);
  const key = backupDir(appid, o.dataDir);
  await withLock(key, async () => {
    await recover(appid, o);
    if (!files.length) return;
    const dir = heldDir(appid, o.dataDir);
    await removeTree(dir);
    await fsp.mkdir(dir, { recursive: true });
    const held = [];
    for (const file of files) {
      const st = await lstatOrNull(file);
      if (!st || !st.isFile()) continue;
      await copyKeepingTime(file, path.join(dir, String(held.length)));
      held.push(file);
    }
    await writeFileAtomic(path.join(dir, 'index.json'), JSON.stringify({ installPath: installRoot, savePaths: patterns, files: held }));
  });
  return () => withLock(key, async () => {
    const index = heldIndex(appid, o.dataDir);
    if (index) await putBack(appid, index, o.dataDir);
  });
}

// The newest regular backup holding something else than the newest one, which an install has just made of the
// saves as they are. -> its name, or null.
async function olderBackup(appid, options) {
  const o = withDefaults(options);
  const dir = backupDir(appid, o.dataDir);
  return withLock(dir, async () => {
    const [current, ...older] = parsedBackups(dir).filter((b) => !b.pre);
    if (!current) return null;
    for (const b of older) {
      if (!(await sameContent(path.join(dir, current.name), path.join(dir, b.name)))) return b.name;
    }
    return null;
  });
}

// Why the save files of a game must not be written right now, or null.
function busyReason(db, appid, launcher) {
  if (launcher && launcher.isRunning(appid)) return 'Game is running';
  const pending = db.prepare("SELECT 1 FROM downloads WHERE appid = ? AND status IN ('queued','downloading','verifying','extracting','paused')").get(String(appid));
  return pending ? 'Finish or cancel the download of this game first' : null;
}

// ---- play session hook -------------------------------------------------------------------------------

// hooks.onGameExit for the launcher. Never throws.
function createExitHook({ db, push = null, dataDir, env, folders, now = Date.now, sync = null }) {
  return async function onGameExit(appid) {
    try {
      if (sync && sync.mode() !== 'local') return await sync.afterExit(appid);
      const file = await backupSaves(db, appid, { dataDir, env, folders, now });
      if (!file) return;
      const { game } = gameInfo(db, appid);
      pushNotification(db, push, 'save_backup', { name: game.name, appid: String(appid), file }, Math.floor(now() / 1000));
    } catch (e) {
      logError(`saves: backup after exit of ${appid} failed: ${e.message}`);
    }
  };
}

module.exports = {
  savePathWarnings, expandSavePath, installSaveMatcher, backupSaves, listBackups, restoreSaves, createExitHook, BACKUP_NAME, MAX_FILES, MAX_BYTES,
  SAVE_TOKENS, exportName, exportSaves, importSaves, saveFiles, backupBeforeInstall, holdSaves, recoverSaves, recoverAllSaves, busyReason, askKey, olderBackup,
  gameInfo, signature, prune, backupDir, rememberSavePaths, backupPaths, forgetInstall, rootKey,
};
