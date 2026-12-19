'use strict';

const { spawn } = require('node:child_process');
// Electron's fs shows an .asar file as a folder, and games ship them.
const fs = require('original-fs');
const path = require('node:path');
const { canonical, isSameOrInside } = require('../core/pathguard');

// Anything else UnRAR can report is a symlink, junction, hard link or file reference.
const PLAIN_TYPES = new Set(['File', 'Directory']);

function unsafeName(name) {
  if (name === '' || /^[\\/]/.test(name) || name.includes(':') || /[\x00-\x1f]/.test(name)) return true;
  // Windows drops trailing dots and spaces, so ".. " climbs too.
  return name.split(/[\\/]/).some((s) => s.startsWith('..') && /^[. ]+$/.test(s));
}

// listing: stdout of `unrar vt`. Throws unless every entry is a plain file or directory with a contained name.
// Every Name and Type line counts, so a name carrying line breaks cannot hide the real ones.
function checkListing(listing) {
  let names = 0;
  let types = 0;
  for (const line of listing.split('\n')) {
    const m = /^\s*(Name|Type): (.*?)\r?$/.exec(line);
    if (!m) continue;
    if (m[1] === 'Name') {
      names++;
      if (unsafeName(m[2])) throw new Error(`Archive refused: unsafe entry name "${m[2]}"`);
    } else {
      types++;
      if (!PLAIN_TYPES.has(m[2])) throw new Error(`Archive refused: it contains a link (${m[2]})`);
    }
  }
  if (names === 0 || names !== types) throw new Error('Archive refused: its listing could not be verified');
}

const toolName = (exe) => (/7za/i.test(path.basename(exe)) ? '7za' : 'unrar');

function listArchive(unrarPath, archive, { spawnFn, signal }) {
  // -scf: UTF-8 output. -c-: no archive comment in it. -p-: never prompt for a password.
  return capture(unrarPath, ['vt', '-cfg-', '-c-', '-p-', '-scf', archive], { spawnFn, signal });
}

// stdout of one run, as UTF-8.
function capture(exe, args, { spawnFn, signal }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(exe, args, { windowsHide: true });
    } catch (e) {
      return reject(e);
    }
    const out = [];
    const errors = [];
    child.stdout.on('data', (b) => out.push(b));
    child.stderr.on('data', (b) => errors.push(b));
    const onAbort = () => {
      try { child.kill(); } catch {}
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    child.on('error', reject);
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (signal && signal.aborted) return reject(abortError());
      if (code !== 0) return reject(new Error(`${toolName(exe)} failed (exit ${code}): ${Buffer.concat(errors).toString('utf8').trim().slice(-500)}`));
      resolve(Buffer.concat(out).toString('utf8'));
    });
  });
}

// Throws on any link/junction under root, or anything that resolves outside it. A missing root is fine.
function assertContainedTree(root) {
  if (!fs.existsSync(root)) return;
  const top = canonical(root);
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || !isSameOrInside(canonical(p), top)) throw new Error(`Install folder contains a link or escapes it: ${p}`);
      if (st.isDirectory()) stack.push(p);
    }
  }
}

// run(listFile | null) with the excluded entry paths written next to the archive.
async function withExcludes(archive, exclude, run) {
  if (!exclude.length) return run(null);
  const list = `${archive}.skip.lst`;
  fs.writeFileSync(list, exclude.map((p) => p.split('/').join(path.sep) + '\r\n').join(''));
  try {
    return await run(list);
  } finally {
    try { fs.rmSync(list, { force: true }); } catch {}
  }
}

async function extract(unrarPath, archive, destDir, onPercent, { spawnFn = spawn, signal, exclude = [] } = {}) {
  if (signal && signal.aborted) throw abortError();
  checkListing(await listArchive(unrarPath, archive, { spawnFn, signal }));
  // Checked first as well: extraction must not write through a link that is already there.
  assertContainedTree(destDir);
  await withExcludes(archive, exclude, (list) => {
    const skip = list ? ['-scfl', `-x@${list}`] : [];
    return unpack(unrarPath, ['x', '-y', '-o+', ...skip, archive, asFolder(destDir)], onPercent, { spawnFn, signal }).catch((e) => {
      // 10: everything in the archive was excluded.
      if (!(list && e.exitCode === 10)) throw e;
    });
  });
  assertContainedTree(destDir);
}

const asFolder = (dir) => (dir.endsWith(path.sep) ? dir : dir + path.sep);

function parseListing(listing) {
  const entries = [];
  for (const line of listing.split('\n')) {
    const m = /^\s*(Name|Type|Size): (.*?)\r?$/.exec(line);
    if (!m) continue;
    const last = entries[entries.length - 1];
    if (m[1] === 'Name') entries.push({ path: m[2].replace(/\\/g, '/'), size: 0, dir: false });
    else if (!last) continue;
    else if (m[1] === 'Type') last.dir = m[2] === 'Directory';
    else last.size = Number(m[2]);
  }
  return entries;
}

async function listEntries(unrarPath, archive, { spawnFn = spawn, signal } = {}) {
  if (signal && signal.aborted) throw abortError();
  const listing = await listArchive(unrarPath, archive, { spawnFn, signal });
  checkListing(listing);
  return parseListing(listing);
}

// paths: entry paths as listEntries returned them, which is what makes the listing check cover them.
async function extractFiles(unrarPath, archive, paths, destDir, { spawnFn = spawn, signal } = {}) {
  if (signal && signal.aborted) throw abortError();
  // UnRAR reads list lines as masks, and an empty list as "everything".
  const mask = paths.find((p) => /[*?]/.test(p));
  if (mask !== undefined) throw new Error(`Archive refused: unsafe entry name "${mask}"`);
  if (!paths.length) return;
  const list = `${destDir}.lst`;
  fs.writeFileSync(list, paths.map((p) => p.split('/').join(path.sep) + '\r\n').join(''));
  try {
    assertContainedTree(destDir);
    // -scfl: the list file is UTF-8.
    const args = ['x', '-y', '-o+', '-cfg-', '-c-', '-p-', '-scfl', archive, `@${list}`, asFolder(destDir)];
    await unpack(unrarPath, args, null, { spawnFn, signal }).catch((e) => {
      // 10: not one listed name matched. The caller sees which files are missing.
      if (e.exitCode !== 10) throw e;
    });
    assertContainedTree(destDir);
  } finally {
    try { fs.rmSync(list, { force: true }); } catch {}
  }
}

// UnRAR draws "  45%" with backspaces; percent is the last number before a '%'.
function unpack(unrarPath, args, onPercent, { spawnFn, signal }) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    let child;
    try {
      child = spawnFn(unrarPath, args, { windowsHide: true });
    } catch (e) {
      return reject(e);
    }
    let tail = '';
    let lastPct = -1;
    const onData = (buf) => {
      const s = buf.toString('latin1');
      tail = (tail + s).slice(-2000);
      if (!onPercent) return;
      const re = /\b(\d{1,3})%/g;
      let m;
      let pct = -1;
      while ((m = re.exec(s))) pct = Math.min(100, Number(m[1]));
      if (pct >= 0 && pct !== lastPct) {
        lastPct = pct;
        onPercent(pct);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const onAbort = () => {
      try { child.kill(); } catch {}
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const done = (fn, v) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(v);
    };
    child.on('error', (e) => done(reject, e));
    child.on('close', (code) => {
      if (signal && signal.aborted) return done(reject, abortError());
      if (code === 0) {
        if (onPercent && lastPct !== 100) onPercent(100);
        return done(resolve);
      }
      const lines = tail.replace(/[\b\r]+/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean).slice(-5);
      done(reject, Object.assign(new Error(`${toolName(unrarPath)} failed (exit ${code}): ${lines.join('\n')}`), { exitCode: code }));
    });
  });
}

function abortError() {
  const e = new Error('Aborted');
  e.name = 'AbortError';
  return e;
}

module.exports = { withExcludes, extract, listEntries, extractFiles, checkListing, assertContainedTree, unsafeName, capture, unpack, abortError };
