'use strict';

const crypto = require('node:crypto');
// Electron's fs shows an .asar file as a folder, and games ship them.
const fs = require('original-fs');
const path = require('node:path');
const { logInfo, logWarn } = require('../core/functions');
const { emitPush } = require('../core/push');
const { removeTree } = require('../core/saferemove');
const { extract, listEntries } = require('./archive');
const { CHUNK_SIZE, MAX_FILES, MAX_LIST_BYTES, listFolder, packChunk, chunkLength, checkList } = require('./chunks');
const { fetchRules, sourceProblem, fileProblem } = require('./uploadrules');
const { compile, cleanRules } = require('./ignorerules');

const ARCHIVE = /^\.(rar|zip|7z)$/i;
const REQUEST_TIMEOUT_MS = 10 * 60_000;
// The server's limits (server-node/src/builds.js).
const MAX_DEPTH = 64;
const MAX_HASHES = 5000;
const BATCH_BYTES = 32 * CHUNK_SIZE;
const WIDEST_CHUNK = ['0'.repeat(64), CHUNK_SIZE, 1];
const CHANGED = 'The file changed while it was uploading';
const BAD_ANSWER = 'Bad answer from the server';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const totalSize = (files) => files.reduce((sum, f) => sum + f.size, 0);
const gib = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

const buildList = (files, dirs, chunk) => ({
  v: 1,
  chunk_size: CHUNK_SIZE,
  dirs,
  files: files.map((f) => ({ path: f.path, size: f.size, chunks: Array.from({ length: Math.ceil(f.size / CHUNK_SIZE) }, (_, i) => chunk(f, i)) })),
});

// Why the server would refuse this game, found before anything is sent.
function listProblem(files, dirs) {
  if (files.length > MAX_FILES) return `The game has more than ${MAX_FILES} files`;
  if (dirs.length > MAX_FILES) return `The game has more than ${MAX_FILES} folders`;
  for (const rel of [...files.map((f) => f.path), ...dirs]) {
    if (rel.split('/').length > MAX_DEPTH) return `path is too deep: ${rel}`;
    if (/[<>"|?*\u0080-\u009f]/.test(rel)) return `path has a forbidden character: ${rel}`;
  }
  const bytes = Buffer.byteLength(JSON.stringify(buildList(files, dirs, () => WIDEST_CHUNK)));
  return bytes > MAX_LIST_BYTES ? `The file list of this game is larger than ${MAX_LIST_BYTES / 1024 ** 2} MiB` : null;
}

async function inventory(root, emptyError, rules, signal, ignore) {
  const found = await listFolder(root, { signal, ignore });
  if (!found.files.length) throw new Error(found.ignored ? 'Everything in this folder is ignored' : emptyError);
  const problem = listProblem(found.files, found.dirs) ?? fileProblem(found.files, rules);
  if (problem) throw new Error(problem);
  return found;
}

// [size on the server, zstd flag]
function storedChunk(value) {
  const [size, zstd] = Array.isArray(value) && value.length === 2 ? value : [];
  if (!Number.isInteger(size) || size <= 0 || size > CHUNK_SIZE || (zstd !== 0 && zstd !== 1)) throw new Error(BAD_ANSWER);
  return value;
}

function assertUnchanged(stat, file) {
  if (stat.size !== file.size || stat.mtimeMs !== file.mtimeMs) throw new Error(CHANGED);
}

const gone = (e) => {
  throw e.code === 'ENOENT' ? new Error(CHANGED) : e;
};

async function readChunk(root, file, index) {
  const handle = await fs.promises.open(path.join(root, file.path), 'r').catch(gone);
  try {
    const buf = Buffer.alloc(chunkLength(file.size, index));
    let done = 0;
    while (done < buf.length) {
      const { bytesRead } = await handle.read(buf, done, buf.length - done, index * CHUNK_SIZE + done);
      if (!bytesRead) throw new Error(CHANGED);
      done += bytesRead;
    }
    assertUnchanged(await handle.stat(), file);
    return buf;
  } finally {
    await handle.close();
  }
}

function discard(dir) {
  try {
    removeTree(dir);
  } catch (e) {
    logWarn(`upload: could not delete ${dir}: ${e.message}`);
  }
}

const FINISHED = ['done', 'checked', 'error', 'cancelled'];

const sleep = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(done, ms);
  function done() {
    clearTimeout(timer);
    signal.removeEventListener('abort', done);
    resolve();
  }
  signal.addEventListener('abort', done);
});

// Builds a game's chunks and file list on this PC and sends them from the main process, so changing pages does
// not interrupt it. The server keeps every chunk it has received, so starting again continues where it stopped.
function createUploader({ account, push = null, unrarPath, tmpDir, parallel = 3, attempts = 8, retryMs = 2000, statfs = fs.promises.statfs }) {
  const jobs = new Map();
  const waiting = [];
  let stopped = false;

  let leftovers = [];
  try {
    leftovers = fs.readdirSync(tmpDir).filter((name) => name.startsWith('build-'));
  } catch {}
  for (const name of leftovers) discard(path.join(tmpDir, name));

  function report(job, patch) {
    Object.assign(job.state, patch);
    emitPush(push, 'upload', { ...job.state });
  }

  // One request with retries. Network failures, 429 and 5xx are worth retrying; a missing drive and other refusals are final.
  async function attempt(job, url, options, { signal = job.ctrl.signal, allow } = {}) {
    let error = 'Server is not reachable';
    for (let i = 0; i < attempts; i++) {
      signal.throwIfAborted();
      const r = await account.call(url, { timeout: REQUEST_TIMEOUT_MS, ...options, signal });
      signal.throwIfAborted();
      if (r && ((r.status === 200 && r.data.success) || r.status === allow)) return r.data;
      if (r) error = r.data.error || `Server error ${r.status}`;
      if (r && ((r.status < 500 && r.status !== 429) || r.data.unavailable)) {
        if (r.status === 401) error = 'Sign in to the server again, then upload the same folder or archive to continue';
        throw new Error(error);
      }
      if (i + 1 < attempts) {
        report(job, { status: 'retrying' });
        await sleep(Math.min(retryMs * 2 ** i, 30_000), signal);
      }
    }
    throw new Error(error);
  }

  async function unpackArchive(job, archive) {
    const { signal } = job.ctrl;
    report(job, { status: 'unpacking' });
    const entries = await listEntries(unrarPath, archive, { signal });
    const total = totalSize(entries.filter((e) => !e.dir));
    report(job, { total });
    fs.mkdirSync(tmpDir, { recursive: true });
    const disk = await statfs(tmpDir);
    const free = Number(disk.bavail) * Number(disk.bsize);
    if (free < total) throw new Error(`Not enough disk space to unpack: ${gib(total)} needed, ${gib(free)} free on ${path.parse(tmpDir).root}`);
    job.work = fs.mkdtempSync(path.join(tmpDir, 'build-'));
    await extract(unrarPath, archive, job.work, (pct) => report(job, { sent: Math.floor((total * pct) / 100) }), { signal });
  }

  async function send(job, root, { files, dirs }) {
    const base = `/admin/api/depots/${job.state.appid}`;
    const binary = { 'Content-Type': 'application/octet-stream' };
    const stored = new Map();
    const where = new Map();
    const counted = new Set();
    let sent = 0;
    let packedBytes = 0;
    report(job, { status: 'uploading', sent, total: totalSize(files) });

    // `parallel` chunks at a time; the first failure stops the others.
    async function putChunks(chunks, onStored) {
      const queue = [...chunks];
      const halt = new AbortController();
      const signal = AbortSignal.any([job.ctrl.signal, halt.signal]);
      let failure = null;
      await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, async () => {
        try {
          while (queue.length && !failure) {
            const { file, index, hash } = queue.shift();
            const packed = await packChunk(await readChunk(root, file, index));
            if (packed.hash !== hash) throw new Error(CHANGED);
            const reply = await attempt(job, `${base}/chunks/${hash}?zstd=${packed.zstd}`, { method: 'PUT', headers: binary, body: packed.data }, { signal });
            stored.set(hash, storedChunk(reply.stored));
            onStored(hash);
          }
        } catch (e) {
          failure ??= e;
          halt.abort();
        }
      }));
      if (failure) throw failure;
    }

    async function flush(batch) {
      const bytes = new Map();
      const unknown = new Map();
      for (const chunk of batch) {
        bytes.set(chunk.hash, (bytes.get(chunk.hash) || 0) + chunk.length);
        if (!stored.has(chunk.hash)) unknown.set(chunk.hash, chunk);
      }
      if (unknown.size && job.mode !== 'fresh') {
        const reply = await attempt(job, `${base}/chunks/missing`, { method: 'POST', json: { hashes: [...unknown.keys()] } });
        if (!reply.have || typeof reply.have !== 'object') throw new Error(BAD_ANSWER);
        for (const hash of unknown.keys()) {
          if (reply.have[hash] === undefined) continue;
          stored.set(hash, storedChunk(reply.have[hash]));
          unknown.delete(hash);
        }
      }
      if (job.mode === 'check') {
        for (const hash of bytes.keys()) {
          sent += bytes.get(hash);
          const seen = counted.has(hash);
          counted.add(hash);
          report(job, { chunks: counted.size, missing: (job.state.missing || 0) + (!seen && unknown.has(hash) ? 1 : 0), sent });
        }
        return;
      }
      const count = (hash) => {
        sent += bytes.get(hash);
        if (!counted.has(hash)) packedBytes += stored.get(hash)[0];
        counted.add(hash);
        report(job, { status: 'uploading', sent, stored: packedBytes });
      };
      for (const hash of bytes.keys()) if (!unknown.has(hash)) count(hash);
      await putChunks(unknown.values(), count);
    }

    let batch = [];
    let batchBytes = 0;
    for (const file of files) {
      file.hashes = [];
      for (let index = 0; index * CHUNK_SIZE < file.size; index++) {
        job.ctrl.signal.throwIfAborted();
        const buf = await readChunk(root, file, index);
        const chunk = { file, index, hash: sha256(buf), length: buf.length };
        file.hashes.push(chunk.hash);
        where.set(chunk.hash, chunk);
        batch.push(chunk);
        batchBytes += buf.length;
        if (batch.length < MAX_HASHES && batchBytes < BATCH_BYTES) continue;
        await flush(batch);
        batch = [];
        batchBytes = 0;
      }
    }
    await flush(batch);
    if (job.mode === 'check') return;

    for (let round = 0; ; round++) {
      for (const file of files) assertUnchanged(await fs.promises.stat(path.join(root, file.path)).catch(gone), file);
      const list = checkList(buildList(files, dirs, (f, i) => [f.hashes[i], ...stored.get(f.hashes[i])]));
      report(job, { status: 'finishing' });
      const reply = await attempt(job, `${base}/build`, { method: 'POST', headers: binary, body: Buffer.from(JSON.stringify(list)) },
        { allow: round === 0 ? 409 : undefined });
      if (reply.success) return;
      const lost = (Array.isArray(reply.missing) ? reply.missing : []).filter((hash) => where.has(hash));
      if (!lost.length) throw new Error(reply.error || 'Chunks are missing');
      report(job, { status: 'uploading' });
      await putChunks(lost.map((hash) => where.get(hash)), () => {});
    }
  }

  // found: the folder's inventory, or null for an archive that has to be unpacked first.
  async function run(job, source, found) {
    try {
      if (found) await send(job, source, found);
      else {
        await unpackArchive(job, source);
        await send(job, job.work, await inventory(job.work, 'The archive has no files', job.rules, job.ctrl.signal));
      }
    } finally {
      if (job.work) discard(job.work);
    }
    if (job.mode === 'check') {
      report(job, { status: 'checked', sent: job.state.total });
      logInfo(`upload ${job.state.appid}: check, ${job.state.missing} of ${job.state.chunks} chunks missing on the server`);
      return;
    }
    report(job, { status: 'done', sent: job.state.total });
    logInfo(`upload ${job.state.appid}: ${job.state.filename} done`);
    if (job.publish) await publishGame(job);
  }

  async function publishGame(job) {
    try {
      await attempt(job, `/admin/api/depots/${job.state.appid}`, { method: 'PUT', json: { is_active: 1 } });
      report(job, { published: true });
      logInfo(`upload ${job.state.appid}: published`);
    } catch (e) {
      if (job.ctrl.signal.aborted) return;
      logWarn(`upload ${job.state.appid}: publishing failed: ${e.message}`);
      report(job, { publishError: e.message });
    }
  }

  function launch(job) {
    job.running = true;
    report(job, { status: job.found ? 'uploading' : 'unpacking' });
    job.finished = run(job, job.source, job.found)
      .catch((e) => {
        if (job.ctrl.signal.aborted) return report(job, { status: 'cancelled' });
        logWarn(`upload ${job.state.appid}: ${e.message}`);
        report(job, { status: 'error', error: e.message });
      })
      .finally(() => {
        job.running = false;
        next();
      });
  }

  function next() {
    if (stopped || [...jobs.values()].some((j) => j.running)) return;
    const job = waiting.shift();
    if (job) launch(job);
  }

  // mode: 'resume' sends what the server lacks; 'fresh' sends every chunk again; 'check' only counts what the server lacks.
  async function start(appid, source, { mode = 'resume', publish = false, ignore } = {}) {
    const refuse = (error) => ({ ok: false, error });
    const who = account.status();
    if (!who.signedIn || who.role !== 'admin') return refuse('Admin rights required');
    if (!/^[A-Za-z0-9_-]+$/.test(appid) || typeof source !== 'string') return refuse('Unknown game');
    if (!['resume', 'fresh', 'check'].includes(mode)) mode = 'resume';
    const busy = () => {
      const known = jobs.get(appid);
      if (known && (known.running || waiting.includes(known))) return refuse(known.running ? 'This game is already uploading' : 'This game is already in the queue');
      return null;
    };
    const taken = busy();
    if (taken) return taken;
    const ignored = cleanRules(ignore);
    if (!ignored) return refuse('Bad ignore list');
    let stat;
    try {
      stat = fs.statSync(source);
    } catch {
      return refuse('The folder or file cannot be read');
    }
    let rules;
    try {
      rules = await fetchRules(account);
    } catch (e) {
      return refuse(e.message);
    }
    const barred = sourceProblem(source, rules);
    if (barred) return refuse(barred);
    let found = null;
    if (stat.isDirectory()) {
      try {
        found = await inventory(source, 'The folder is empty', rules, undefined, compile(ignored));
      } catch (e) {
        return refuse(e.message);
      }
    } else if (!stat.isFile()) return refuse('The folder or file cannot be read');
    else if (!ARCHIVE.test(path.extname(source))) return refuse('Pick a folder or a .rar, .zip or .7z file');
    else if (stat.size === 0) return refuse('The file is empty');

    // Another start of the same game may have got in while the rules and the folder were read.
    const raced = busy();
    if (raced) return raced;

    const queued = [...jobs.values()].some((j) => j.running);
    const state = {
      appid,
      filename: path.basename(path.resolve(source)),
      sent: 0,
      total: found ? totalSize(found.files) : 0,
      stored: 0,
      status: 'queued',
      error: null,
      ...(publish && mode !== 'check' ? { publish: true } : {}),
      ...(mode === 'check' ? { check: true } : {}),
    };
    const job = { ctrl: new AbortController(), running: false, work: null, state, mode, source, found, rules, publish: !!state.publish, finished: Promise.resolve() };
    jobs.delete(appid);
    jobs.set(appid, job);
    if (queued) {
      waiting.push(job);
      report(job, {});
    } else launch(job);
    return { ok: true };
  }

  return {
    start,
    cancel(appid) {
      const job = jobs.get(appid);
      if (!job) return;
      const at = waiting.indexOf(job);
      if (at >= 0) {
        waiting.splice(at, 1);
        job.ctrl.abort();
        report(job, { status: 'cancelled' });
      } else job.ctrl.abort();
    },
    list: () => [...jobs.values()].map((j) => ({ ...j.state })),
    // Uploads that quitting would stop. A check sends nothing.
    active: () => [...jobs.values()].filter((j) => j.mode !== 'check' && !j.ctrl.signal.aborted && (j.running || waiting.includes(j))).length,
    // publishedOnly: the job reports `published` as its last step, a moment before it stops counting as running.
    clearDone(publishedOnly = false) {
      for (const [appid, job] of jobs) if (publishedOnly ? job.state.published : FINISHED.includes(job.state.status) && !job.running) jobs.delete(appid);
    },
    stop() {
      stopped = true;
      waiting.length = 0;
      for (const job of jobs.values()) job.ctrl.abort();
      return Promise.all([...jobs.values()].map((j) => j.finished));
    },
  };
}

module.exports = { createUploader, listProblem, ARCHIVE };
