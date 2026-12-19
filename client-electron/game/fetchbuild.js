'use strict';

const crypto = require('node:crypto');
// Electron's fs shows an .asar file as a folder, and games ship them.
const fs = require('original-fs');
const path = require('node:path');
const { logWarn } = require('../core/functions');
const { CHUNK_SIZE, MAX_LIST_BYTES, unpackChunk, chunkLength, checkList } = require('./chunks');
const { resolveContained } = require('./overrides');

const WRITE = fs.constants.O_RDWR | fs.constants.O_CREAT;
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const key = (rel) => rel.toLowerCase();
// The path checks are synchronous and this runs in the main process: the window freezes unless long loops yield.
const yieldEvery = (i, n = 32) => (i % n === n - 1 ? new Promise((resolve) => setImmediate(resolve)) : undefined);

// The bytes as action=filelist served them; `build` is the manifest's id of them.
function parseList(buf, build) {
  if (buf.length > MAX_LIST_BYTES) throw new Error('Bad file list: too large');
  if (sha256(buf) !== build) throw Object.assign(new Error('The game changed on the server'), { buildChanged: true });
  let value;
  try {
    value = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Error('Bad file list: not JSON');
  }
  return checkList(value);
}

// The record joins the lists of several builds, so a path may be a file in one and a folder in another: each entry is
// checked on its own, by the same rules as a list from the server. An entry with `chunks: null` is a file an
// unfinished download was writing: its bytes are only known on disk. `writes` are the files the downloads meant to
// write there (newest last), and `created` says nothing was there before, so the gaps between chunks are FUME's too.
const RECORD_BYTES = 4 * MAX_LIST_BYTES + 1024 * 1024;
const MAX_WRITES = 3;

function checkRecord(list) {
  const empty = { v: list?.v, chunk_size: list?.chunk_size, dirs: [], files: [] };
  checkList(empty);
  if (!Array.isArray(list.dirs) || !Array.isArray(list.files)) throw new Error('Bad file list: not a list');
  for (const dir of list.dirs) checkList({ ...empty, dirs: [dir] });
  for (const f of list.files) {
    const plain = f && typeof f === 'object' && f.chunks === null ? { path: f.path, size: 0, chunks: [] } : f;
    checkList({ ...empty, files: [plain] });
    if (f.chunks !== null) continue;
    const bad = (why) => new Error(`Bad file list: ${why}: ${f.path}`);
    if (!Number.isSafeInteger(f.size) || f.size < 0) throw bad('bad size');
    if (f.created !== undefined && f.created !== true) throw bad('bad created');
    if (f.writes === undefined) continue;
    if (!Array.isArray(f.writes) || f.writes.length > MAX_WRITES) throw bad('bad writes');
    for (const w of f.writes) {
      if (!w || typeof w !== 'object' || !Array.isArray(w.hashes)) throw bad('bad writes');
      checkList({ ...empty, files: [{ path: f.path, size: w.size, chunks: w.hashes.map((h) => [h, 1, 0]) }] });
    }
  }
  return list;
}

// The list installed into `root`; null when there is none for that folder. Throws when the record cannot be used.
function readInstalled(file, root) {
  let text;
  try {
    const stat = fs.statSync(file);
    if (stat.size > RECORD_BYTES) throw new Error('too large');
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`installed file list ${file} cannot be read: ${e.message}`);
  }
  let record;
  try {
    record = JSON.parse(text);
    if (!record || typeof record !== 'object') throw new Error('not an object');
    if (record.root !== root) return null;
    return checkRecord(record.list);
  } catch (e) {
    throw new Error(`installed file list ${file} cannot be used: ${e.message}`);
  }
}

function writeInstalled(file, root, list) {
  const data = JSON.stringify({ root, list });
  if (Buffer.byteLength(data) > RECORD_BYTES) throw new Error('The list of installed files is too large');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(temp, data);
  fs.renameSync(temp, file);
}

// Whether something is at `rel` under root. Only decides which old entries are still worth remembering.
function present(root, rel) {
  try {
    return !!fs.lstatSync(path.join(root, ...rel.split('/')), { throwIfNoEntry: false });
  } catch {
    return true;
  }
}

// The entry of a file about to be written: what this download writes is added to what was installed there or what
// earlier downloads meant to write.
function writing(old, file, fresh) {
  const shape = (f) => ({ size: f.size, hashes: f.chunks.map((c) => c[0]) });
  const before = old?.chunks ? [shape(old)] : old?.writes ?? [];
  const writes = [...before, shape(file)].slice(-MAX_WRITES);
  const created = (old?.chunks === null && old.created) || fresh;
  return { path: file.path, size: file.size, chunks: null, writes, ...(created ? { created: true } : {}) };
}

// What to record before the first write: every file the download may change loses its chunks, files new in this
// list are added, and old entries stay while something is at their path, so a removal that fails is tried again.
// Kept files leave the record: they are the player's from now on.
function pendingList(installed, list, plan, root) {
  const touched = new Set(plan.touched.map(key));
  const fresh = new Set((plan.fresh ?? []).map(key));
  const kept = new Set((plan.kept ?? []).map(key));
  const wanted = new Map(list.files.map((f) => [key(f.path), f]));
  const files = (installed?.files ?? [])
    .filter((f) => wanted.has(key(f.path)) || (!kept.has(key(f.path)) && present(root, f.path)))
    .map((f) => (touched.has(key(f.path)) ? writing(f, wanted.get(key(f.path)), fresh.has(key(f.path))) : f));
  const known = new Set(files.map((f) => key(f.path)));
  for (const f of list.files) if (!known.has(key(f.path))) files.push(writing(null, f, fresh.has(key(f.path))));
  return { ...list, dirs: installed?.dirs ?? [], files };
}

// The pending record once the files in `done` are completely written: they get their entries from the list.
function checkpoint(pending, list, done) {
  const finished = new Set([...done].map(key));
  const entries = new Map(list.files.map((f) => [key(f.path), f]));
  return { ...pending, files: pending.files.map((f) => (finished.has(key(f.path)) ? entries.get(key(f.path)) ?? f : f)) };
}

const sameEntry = (a, b) => a.path === b.path && a.size === b.size && Array.isArray(a.chunks) && a.chunks.length === b.chunks.length && a.chunks.every((c, i) => c[0] === b.chunks[i][0]);

async function readAt(handle, offset, length) {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buf, done, length - done, offset + done);
    if (!bytesRead) break;
    done += bytesRead;
  }
  return buf.subarray(0, done);
}

let zeros = null;
const allZero = (buf) => (zeros ??= Buffer.alloc(CHUNK_SIZE)).subarray(0, buf.length).equals(buf);

// Whether the plain file at `target` (`size` bytes) holds nothing but what FUME wrote for `entry`: the installed
// file byte for byte, or one of the files a download meant to write; for a file that download created, also any
// part of it not written yet.
async function onlyWritten(target, size, entry, signal) {
  const shapes = entry.chunks ? [{ size: entry.size, hashes: entry.chunks.map((c) => c[0]) }] : entry.writes ?? [];
  const gaps = entry.chunks === null && entry.created === true;
  const candidates = shapes.filter((s) => (gaps ? size <= s.size : size === s.size));
  if (!candidates.length) return false;
  const handle = await fs.promises.open(target, 'r');
  try {
    for (let index = 0; index * CHUNK_SIZE < size; index++) {
      signal?.throwIfAborted();
      const buf = await readAt(handle, index * CHUNK_SIZE, Math.min(CHUNK_SIZE, size - index * CHUNK_SIZE));
      const hash = sha256(buf);
      const fits = (s) => index < s.hashes.length && chunkLength(s.size, index) === buf.length && s.hashes[index] === hash;
      if (!candidates.some(fits) && !(gaps && allZero(buf))) return false;
    }
    return true;
  } finally {
    await handle.close();
  }
}

// Why a file the new list drops stays, null to delete it, undefined when nothing is there to delete.
async function keepReason(root, entry, isSave, signal) {
  let found;
  try {
    found = resolveContained(root, entry.path);
  } catch (e) {
    return e.message;
  }
  if (!found.stat || !found.stat.isFile()) return undefined;
  if (isSave?.(entry.path)) return 'it is in a save folder of the game';
  if (entry.chunks === null && !entry.writes) return 'FUME does not know what it holds';
  return (await onlyWritten(found.target, found.stat.size, entry, signal)) ? null : 'it changed since FUME wrote it';
}

// The first kept file that stands where the list needs a folder, or inside a folder the list needs as a file.
function inTheWayOfList(list, kept) {
  const files = new Set(list.files.map((f) => key(f.path)));
  const paths = [...list.files.map((f) => key(f.path)), ...list.dirs.map(key)];
  const dirs = new Set(list.dirs.map(key));
  return kept.find(({ rel }) => {
    const k = key(rel);
    const parts = k.split('/');
    for (let i = 1; i < parts.length; i++) if (files.has(parts.slice(0, i).join('/'))) return true;
    return dirs.has(k) || paths.some((p) => p.startsWith(`${k}/`));
  });
}

// The emulator dll FUME puts into a game at launch; the game's own is kept beside it.
async function isEmulatorDll(target, onDisk, file, signal) {
  if (onDisk < 0 || !/(^|\/)steam_api(64)?\.dll$/i.test(file.path)) return false;
  const original = fs.statSync(`${target}.original`, { throwIfNoEntry: false });
  return !!original?.isFile() && onlyWritten(`${target}.original`, original.size, file, signal);
}

// installed: the list installed before, or null. Files equal to their installed entry are not read. isSave(rel)
// names files in the game's save paths, which an update never deletes, and overwrites only while nobody changed them.
// verify: every file is read, a save file that exists is left alone, and `touched` names only the files that are
// wrong and nothing is removed; replaced(rel, target) names existing files FUME itself writes over.
async function planBuild({ list, installed, root, signal, onProgress, isSave, verify = false, replaced = null }) {
  const before = new Map((installed?.files ?? []).map((f) => [key(f.path), f]));
  const wanted = new Set(list.files.map((f) => key(f.path)));
  const total = list.files.reduce((sum, f) => sum + f.size, 0);
  const chunks = [];
  const touched = [];
  const fresh = [];
  let bytes = 0;
  let writeBytes = 0;
  let seen = 0;
  const progress = (n) => {
    seen += n;
    onProgress?.(total ? Math.floor((seen / total) * 100) : 100);
  };

  for (const [i, file] of list.files.entries()) {
    await yieldEvery(i);
    signal?.throwIfAborted();
    const old = before.get(key(file.path));
    const { target, stat } = resolveContained(root, file.path);
    const onDisk = stat && stat.isFile() ? stat.size : -1;
    if (!verify && old && onDisk >= 0 && sameEntry(old, file)) {
      progress(file.size);
      continue;
    }
    // An unfinished download's own file is not the player's, however far it got: the game could not start since.
    const unfinished = old?.chunks === null && !!old.writes;
    if (onDisk >= 0 && isSave?.(file.path) && !unfinished && (verify || !(old && (await onlyWritten(target, onDisk, old, signal))))) {
      logWarn(`build: keeping ${file.path}: it is in a save folder of the game`);
      progress(file.size);
      continue;
    }
    if (verify && onDisk >= 0 && (replaced?.(file.path, target) || (await isEmulatorDll(target, onDisk, file, signal)))) {
      progress(file.size);
      continue;
    }
    const wanting = chunks.length;
    let handle = null;
    try {
      for (let index = 0; index < file.chunks.length; index++) {
        signal?.throwIfAborted();
        const [hash, stored, zstd] = file.chunks[index];
        const length = chunkLength(file.size, index);
        const reaches = onDisk >= index * CHUNK_SIZE + length;
        let have = !verify && reaches && old?.chunks?.[index]?.[0] === hash;
        if (!have && reaches) {
          handle ??= await fs.promises.open(target, 'r');
          have = sha256(await readAt(handle, index * CHUNK_SIZE, length)) === hash;
        }
        if (!have) {
          chunks.push({ path: file.path, index, hash, stored, zstd });
          bytes += stored;
          // Only growth needs new space: the rest is written over the old file.
          writeBytes += Math.max(0, index * CHUNK_SIZE + length - Math.max(index * CHUNK_SIZE, onDisk));
        }
        progress(length);
      }
    } finally {
      await handle?.close();
    }
    if (verify && chunks.length === wanting && onDisk === file.size) continue;
    touched.push(file.path);
    if (onDisk < 0) fresh.push(file.path);
  }
  if (!list.files.length) onProgress?.(100);

  const remove = [];
  const kept = [];
  const dropped = verify ? [] : (installed?.files ?? []).filter((f) => !wanted.has(key(f.path)));
  for (const [i, entry] of dropped.entries()) {
    await yieldEvery(i);
    signal?.throwIfAborted();
    const why = await keepReason(root, entry, isSave, signal);
    if (why === null) remove.push(entry.path);
    else if (why !== undefined) {
      logWarn(`build: keeping ${entry.path}: ${why}`);
      kept.push({ rel: entry.path, why });
    }
  }
  const blocker = kept.length ? inTheWayOfList(list, kept) : null;
  if (blocker) {
    const full = path.join(root, ...blocker.rel.split('/'));
    throw new Error(`The new version needs the place of ${full}, which FUME keeps because ${blocker.why}: move or delete it, then retry`);
  }
  return { chunks, bytes, writeBytes, touched, fresh, remove, kept: kept.map((k) => k.rel) };
}

// A file above `rel`, or a folder at its place when `rel` is a file: what keeps it from being written.
function obstacle(root, rel, isFile) {
  let current = root;
  const parts = rel.split('/');
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return null;
    if (i < parts.length - 1 ? !stat.isDirectory() : isFile === stat.isDirectory()) return current;
  }
  return null;
}

async function naming(root, rel, isFile, write) {
  try {
    return await write();
  } catch (e) {
    if (!e.code) throw e;
    let at = null;
    try {
      at = obstacle(root, rel, isFile);
    } catch {}
    if (!at) throw e;
    throw new Error(`${at} is in the way of the game's ${rel}: move or delete it, then retry`);
  }
}

async function openForWrite(root, rel) {
  const { target, stat } = resolveContained(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (stat && !(stat.mode & 0o200)) fs.chmodSync(target, stat.mode | 0o200);
  return fs.promises.open(target, WRITE);
}

function writeAt(root, rel, offset, buf) {
  return naming(root, rel, true, async () => {
    const handle = await openForWrite(root, rel);
    try {
      let done = 0;
      while (done < buf.length) done += (await handle.write(buf, done, buf.length - done, offset + done)).bytesWritten;
    } finally {
      await handle.close();
    }
  });
}

function setSize(root, rel, size) {
  return naming(root, rel, true, async () => {
    const handle = await openForWrite(root, rel);
    try {
      if ((await handle.stat()).size !== size) await handle.truncate(size);
    } finally {
      await handle.close();
    }
  });
}

// Only a plain file the installed list named is deleted, then the folders that left empty, up to the game folder.
function removeFile(root, rel) {
  let target;
  try {
    ({ target } = resolveContained(root, rel));
  } catch (e) {
    logWarn(`build: not deleting ${rel}: ${e.message}`);
    return;
  }
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) return;
  try {
    fs.unlinkSync(target);
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    fs.chmodSync(target, 0o666);
    fs.unlinkSync(target);
  }
  for (let dir = path.dirname(target); dir.length > root.length; dir = path.dirname(dir)) {
    try {
      fs.rmdirSync(dir);
    } catch {
      return;
    }
  }
}

async function fetchVerified(chunk, size, fetchChunk, signal) {
  for (let attempt = 0; ; attempt++) {
    const data = await fetchChunk(chunk, signal);
    try {
      if (data.length !== chunk.stored) throw new Error('wrong size');
      const buf = await unpackChunk(data, chunk.zstd, chunk.hash);
      if (buf.length !== chunkLength(size, chunk.index)) throw new Error('wrong length');
      return buf;
    } catch {
      if (attempt >= 1) throw new Error('Checksum mismatch');
    }
  }
}

// Deletes the files the plan removes, writes the missing chunks in place, `parallel` at a time (the first failure
// stops the others), gives each changed file its size once its last chunk is written, then creates the folders.
// onFileDone(rel): every byte of that file is written and it has its size.
async function applyBuild({ list, plan, root, fetchChunk, signal, onBytes, onFileDone, parallel = 4 }) {
  root = path.resolve(root);
  for (const [i, rel] of plan.remove.entries()) {
    await yieldEvery(i);
    signal?.throwIfAborted();
    removeFile(root, rel);
  }
  const sizes = new Map(list.files.map((f) => [f.path, f.size]));
  const left = new Map(plan.touched.map((rel) => [rel, 0]));
  for (const chunk of plan.chunks) left.set(chunk.path, left.get(chunk.path) + 1);
  const finish = async (rel) => {
    await setSize(root, rel, sizes.get(rel));
    onFileDone?.(rel);
  };
  for (const [i, [rel, n]] of [...left].entries()) {
    if (n) continue;
    await yieldEvery(i);
    signal?.throwIfAborted();
    await finish(rel);
  }
  const queue = [...plan.chunks];
  const halt = new AbortController();
  const stop = signal ? AbortSignal.any([signal, halt.signal]) : halt.signal;
  let failure = null;
  await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, async () => {
    try {
      while (queue.length && !failure) {
        const chunk = queue.shift();
        const buf = await fetchVerified(chunk, sizes.get(chunk.path), fetchChunk, stop);
        stop.throwIfAborted();
        await writeAt(root, chunk.path, chunk.index * CHUNK_SIZE, buf);
        onBytes?.(chunk.stored);
        left.set(chunk.path, left.get(chunk.path) - 1);
        if (!left.get(chunk.path)) await finish(chunk.path);
      }
    } catch (e) {
      failure ??= e;
      halt.abort();
    }
  }));
  if (failure) throw failure;
  for (const dir of list.dirs) {
    const { target } = resolveContained(root, dir);
    await naming(root, dir, false, async () => fs.mkdirSync(target, { recursive: true }));
  }
}

module.exports = { RECORD_BYTES, parseList, readInstalled, writeInstalled, pendingList, checkpoint, planBuild, applyBuild };
