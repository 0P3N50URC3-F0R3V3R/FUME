'use strict';

// Game archives are .rar (UnRAR.exe) or .zip / .7z (7za.exe, next to it).

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const unrar = require('./unrar');

const MAGIC = [['zip', '504b0304'], ['zip', '504b0506'], ['7z', '377abcaf271c']];

// By content: a downloaded archive is a .part file. Anything unrecognised is left to UnRAR to refuse.
function archiveKind(file) {
  let head = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(6);
      head = buf.subarray(0, fs.readSync(fd, buf, 0, 6, 0)).toString('hex');
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  return MAGIC.find(([, magic]) => head.startsWith(magic))?.[0] ?? 'rar';
}

const sevenZip = (unrarPath) => path.join(path.dirname(unrarPath), '7za.exe');
const common = (kind) => ['-p-', '-sccUTF-8', `-t${kind}`];

// listing: stdout of `7za l -slt`. Every property line counts wherever it stands, so nothing can hide one.
function parseSlt(listing) {
  const lines = listing.split('\n').map((l) => l.replace(/\r$/, ''));
  const start = lines.indexOf('----------');
  const entries = [];
  for (const line of start < 0 ? [] : lines.slice(start + 1)) {
    const m = /^(Path|Size|CRC|Folder|Attributes|Symbolic Link|Hard Link) = ?(.*)$/.exec(line);
    if (!m) continue;
    const [, key, value] = m;
    if (key === 'Path') {
      if (unrar.unsafeName(value)) throw new Error(`Archive refused: unsafe entry name "${value}"`);
      entries.push({ path: value.replace(/\\/g, '/'), size: 0, dir: false });
      continue;
    }
    // Attributes: Windows flags (L = reparse point), then a Unix mode (l... = symlink) when there is one.
    const [flags, ...modes] = value.split(' ');
    const link = key === 'Attributes'
      ? (/^[A-Za-z]*L/.test(flags) || modes.some((x) => /^l[r-][w-]/.test(x)))
      : /Link$/.test(key) && value !== '';
    if (link) throw new Error('Archive refused: it contains a link');
    const last = entries[entries.length - 1];
    if (!last) continue;
    if (key === 'Size') last.size = Number(value);
    else if (key === 'CRC') last.crc = value;
    else if ((key === 'Folder' && value === '+') || (key === 'Attributes' && flags.includes('D'))) last.dir = true;
  }
  if (!entries.length) throw new Error('Archive refused: its listing could not be verified');
  return entries;
}

async function listSevenZip(unrarPath, archive, kind, { spawnFn, signal }) {
  return parseSlt(await unrar.capture(sevenZip(unrarPath), ['l', '-slt', ...common(kind), archive], { spawnFn, signal }));
}

// options.exclude: entry paths ('/'-separated, from the archive root) that are not extracted.
async function extract(unrarPath, archive, destDir, onPercent, options = {}) {
  const kind = archiveKind(archive);
  if (kind === 'rar') return unrar.extract(unrarPath, archive, destDir, onPercent, options);
  const { spawnFn = spawn, signal, exclude = [] } = options;
  if (signal && signal.aborted) throw unrar.abortError();
  await listSevenZip(unrarPath, archive, kind, { spawnFn, signal });
  unrar.assertContainedTree(destDir);
  // 7za trims the lines of a list file: a name starting with a space goes on the command line instead.
  const trimmed = (p) => p !== p.trim();
  const alone = exclude.filter(trimmed).map((p) => `-x!${p.split('/').join(path.sep)}`);
  await unrar.withExcludes(archive, exclude.filter((p) => !trimmed(p)), (list) => {
    // -spd: names are names, not wildcards. -scsUTF-8: the list file's encoding.
    const skip = exclude.length ? ['-spd', ...alone, ...(list ? ['-scsUTF-8', `-x@${list}`] : [])] : [];
    return unrar.unpack(sevenZip(unrarPath), ['x', '-y', '-aoa', '-bsp1', ...skip, ...common(kind), `-o${destDir}`, archive], onPercent, { spawnFn, signal });
  });
  unrar.assertContainedTree(destDir);
}

async function listEntries(unrarPath, archive, options = {}) {
  const kind = archiveKind(archive);
  if (kind === 'rar') return unrar.listEntries(unrarPath, archive, options);
  const { spawnFn = spawn, signal } = options;
  if (signal && signal.aborted) throw unrar.abortError();
  return listSevenZip(unrarPath, archive, kind, { spawnFn, signal });
}

// paths: entry paths as listEntries returned them.
async function extractFiles(unrarPath, archive, paths, destDir, options = {}) {
  const kind = archiveKind(archive);
  if (kind === 'rar') return unrar.extractFiles(unrarPath, archive, paths, destDir, options);
  const { spawnFn = spawn, signal } = options;
  if (signal && signal.aborted) throw unrar.abortError();
  // An empty list would mean "everything".
  if (!paths.length) return;
  const list = `${destDir}.lst`;
  fs.writeFileSync(list, paths.map((p) => p.split('/').join(path.sep) + '\r\n').join(''));
  try {
    unrar.assertContainedTree(destDir);
    // -spd: names are names, not wildcards. -scsUTF-8: the list file's encoding.
    const args = ['x', '-y', '-aoa', '-spd', '-scsUTF-8', ...common(kind), `-o${destDir}`, archive, `@${list}`];
    await unrar.unpack(sevenZip(unrarPath), args, null, { spawnFn, signal });
    unrar.assertContainedTree(destDir);
  } finally {
    try { fs.rmSync(list, { force: true }); } catch {}
  }
}

module.exports = { extract, listEntries, extractFiles, archiveKind, parseSlt };
