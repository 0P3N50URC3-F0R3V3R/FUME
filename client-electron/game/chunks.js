'use strict';

const crypto = require('node:crypto');
// Electron's fs shows an .asar file as a folder, and games ship them.
const fs = require('original-fs');
const path = require('node:path');
const { promisify } = require('node:util');
const zlib = require('node:zlib');
const { unsafeRelative } = require('./overrides');

const CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_FILES = 200000;
const MAX_LIST_BYTES = 64 * 1024 * 1024;
const MAX_DEPTH = 64;
const HASH = /^[0-9a-f]{64}$/;

const compress = promisify(zlib.zstdCompress);
const decompress = promisify(zlib.zstdDecompress);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// Asynchronous so a folder with very many files never blocks the window; onProgress gets the files seen so far.
async function listFolder(root, { signal, onProgress = () => {}, ignore } = {}) {
  const files = [];
  const dirs = [];
  let told = 0;
  let ignored = 0;
  const walk = async (dir, prefix) => {
    signal?.throwIfAborted();
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    // Left out before any check, so an ignored link or bad name cannot fail the folder. A link may be to a folder.
    const names = entries.filter((e) => !ignore?.(prefix + e.name, e.isDirectory() || e.isSymbolicLink())).map((e) => e.name);
    ignored += entries.length - names.length;
    if (!names.length && prefix) dirs.push(prefix.slice(0, -1));
    for (let at = 0; at < names.length; at += 64) {
      signal?.throwIfAborted();
      const batch = names.slice(at, at + 64);
      const stats = await Promise.all(batch.map((name) => {
        const reason = unsafeRelative(prefix + name);
        if (reason) throw new Error(`${reason}: ${prefix + name}`);
        return fs.promises.lstat(path.join(dir, name));
      }));
      for (const [i, stat] of stats.entries()) {
        const rel = prefix + batch[i];
        if (stat.isSymbolicLink()) throw new Error(`folder contains a link: ${rel}`);
        if (stat.isDirectory()) await walk(path.join(dir, batch[i]), `${rel}/`);
        else files.push({ path: rel, size: stat.size, mtimeMs: stat.mtimeMs });
      }
      if (files.length - told >= 500) onProgress((told = files.length));
    }
  };
  await walk(root, '');
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  dirs.sort();
  return { files, dirs, ignored };
}

async function packChunk(buf) {
  const hash = sha256(buf);
  const packed = await compress(buf);
  return packed.length < buf.length ? { hash, data: packed, zstd: 1 } : { hash, data: buf, zstd: 0 };
}

async function unpackChunk(data, zstd, hash) {
  const buf = zstd ? await decompress(data, { maxOutputLength: CHUNK_SIZE }) : data;
  if (buf.length > CHUNK_SIZE) throw new Error('chunk is larger than the chunk size');
  if (sha256(buf) !== hash) throw new Error('chunk hash mismatch');
  return buf;
}

const chunkLength = (size, index) => Math.min(CHUNK_SIZE, size - index * CHUNK_SIZE);

function checkList(value, chunkSize = CHUNK_SIZE) {
  const need = (ok, reason) => {
    if (!ok) throw new Error(`Bad file list: ${reason}`);
  };
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

  need(isObject(value), 'not an object');
  need(value.v === 1, 'unknown version');
  need(value.chunk_size === chunkSize, 'wrong chunk_size');
  need(Array.isArray(value.dirs), 'dirs is not an array');
  need(Array.isArray(value.files), 'files is not an array');
  need(value.dirs.length <= MAX_FILES, 'too many dirs');
  need(value.files.length <= MAX_FILES, 'too many files');

  // A tree of lower-cased names, null marking a file: building every parent prefix would be quadratic in the depth.
  const tree = new Map();
  const add = (rel, isFile) => {
    const reason = unsafeRelative(rel);
    need(!reason, reason);
    need(!rel.includes('\\'), 'path has a backslash');
    need(!/[<>"|?*]/.test(rel), `path has a forbidden character: ${rel}`);
    const parts = rel.toLowerCase().split('/');
    need(parts.length <= MAX_DEPTH, `path is too deep: ${rel}`);
    const name = parts.pop();
    let node = tree;
    for (const part of parts) {
      if (!node.has(part)) node.set(part, new Map());
      node = node.get(part);
      need(node, `path is both a file and a folder: ${rel}`);
    }
    const found = node.get(name);
    if (isFile) {
      need(found !== null, `duplicate path: ${rel}`);
      need(found === undefined, `path is both a file and a folder: ${rel}`);
      node.set(name, null);
    } else {
      need(found !== null, `path is both a file and a folder: ${rel}`);
      if (!found) node.set(name, new Map());
    }
  };

  for (const dir of value.dirs) add(dir, false);
  for (const file of value.files) {
    need(isObject(file), 'file is not an object');
    const { path: rel, size, chunks } = file;
    add(rel, true);
    need(Number.isSafeInteger(size) && size >= 0, `bad size: ${rel}`);
    need(Array.isArray(chunks), `chunks is not an array: ${rel}`);
    need(chunks.length === Math.ceil(size / chunkSize), `wrong chunk count: ${rel}`);
    for (const chunk of chunks) {
      need(Array.isArray(chunk) && chunk.length === 3, `bad chunk: ${rel}`);
      const [hash, stored, zstd] = chunk;
      need(typeof hash === 'string' && HASH.test(hash), `bad chunk hash: ${rel}`);
      need(Number.isInteger(stored) && stored > 0 && stored <= chunkSize, `bad chunk stored size: ${rel}`);
      need(zstd === 0 || zstd === 1, `bad chunk zstd flag: ${rel}`);
    }
  }
  return value;
}

module.exports = { CHUNK_SIZE, MAX_FILES, MAX_LIST_BYTES, listFolder, packChunk, unpackChunk, chunkLength, checkList };
