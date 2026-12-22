'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('original-fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const { CHUNK_SIZE, MAX_FILES, MAX_LIST_BYTES, listFolder, packChunk, unpackChunk, chunkLength, checkList } = require('../game/chunks');
const { removeTree } = require('../core/saferemove');

const MiB = 1024 * 1024;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const HASH = 'a'.repeat(64);

function tmp(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-chunks-'));
  t.after(() => removeTree(base));
  return base;
}

test('constants', () => {
  assert.equal(CHUNK_SIZE, 8388608);
  assert.equal(MAX_FILES, 200000);
  assert.equal(MAX_LIST_BYTES, 64 * MiB);
});

test('packChunk compresses what shrinks and round-trips', async () => {
  const buf = Buffer.alloc(MiB);
  const packed = await packChunk(buf);
  assert.equal(packed.zstd, 1);
  assert.equal(packed.hash, sha(buf));
  assert.ok(packed.data.length < buf.length);
  assert.ok((await unpackChunk(packed.data, packed.zstd, packed.hash)).equals(buf));
});

test('packChunk stores raw what does not shrink', async () => {
  const buf = crypto.randomBytes(MiB);
  const packed = await packChunk(buf);
  assert.equal(packed.zstd, 0);
  assert.equal(packed.hash, sha(buf));
  assert.ok(packed.data.equals(buf));
  assert.ok((await unpackChunk(packed.data, packed.zstd, packed.hash)).equals(buf));
});

test('unpackChunk rejects a flipped byte and a wrong hash', async () => {
  for (const buf of [Buffer.alloc(MiB), crypto.randomBytes(MiB)]) {
    const packed = await packChunk(buf);
    const flipped = Buffer.from(packed.data);
    flipped[flipped.length >> 1] ^= 1;
    await assert.rejects(unpackChunk(flipped, packed.zstd, packed.hash));
    await assert.rejects(unpackChunk(packed.data, packed.zstd, HASH), /hash/);
  }
});

test('unpackChunk rejects anything larger than a chunk', async () => {
  const buf = Buffer.alloc(CHUNK_SIZE + 1);
  await assert.rejects(unpackChunk(zlib.zstdCompressSync(buf), 1, sha(buf)), { code: 'ERR_BUFFER_TOO_LARGE' });
  await assert.rejects(unpackChunk(buf, 0, sha(buf)), /larger/);
  const full = Buffer.alloc(CHUNK_SIZE);
  assert.equal((await unpackChunk(zlib.zstdCompressSync(full), 1, sha(full))).length, CHUNK_SIZE);
});

test('chunkLength', () => {
  assert.equal(chunkLength(10, 0), 10);
  assert.equal(chunkLength(CHUNK_SIZE, 0), CHUNK_SIZE);
  assert.equal(chunkLength(CHUNK_SIZE + 5, 0), CHUNK_SIZE);
  assert.equal(chunkLength(CHUNK_SIZE + 5, 1), 5);
});

test('listFolder lists sorted files and empty folders', async (t) => {
  const root = tmp(t);
  fs.mkdirSync(path.join(root, 'Game', 'data'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Empty', 'Folder'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Game', 'data', 'z.bin'), '12345');
  fs.writeFileSync(path.join(root, 'Game', 'a.exe'), '');
  fs.writeFileSync(path.join(root, 'b.txt'), 'x');
  const { files, dirs } = await listFolder(root);
  assert.deepEqual(files.map((f) => [f.path, f.size]), [['Game/a.exe', 0], ['Game/data/z.bin', 5], ['b.txt', 1]]);
  assert.equal(files[2].mtimeMs, fs.statSync(path.join(root, 'b.txt')).mtimeMs);
  assert.deepEqual(dirs, ['Empty/Folder']);
});

test('listFolder throws on a junction', async (t) => {
  const base = tmp(t);
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.mkdirSync(outside);
  const link = path.join(root, 'sub', 'j');
  fs.symlinkSync(outside, link, 'junction');
  await assert.rejects(() => listFolder(root), /link.*sub\/j/);
});

test('listFolder throws on an unsafe name', async (t) => {
  const root = tmp(t);
  const bad = `\\\\?\\${path.join(root, 'bad')}.`;
  fs.writeFileSync(bad, 'x');
  try {
    await assert.rejects(() => listFolder(root), /forbidden segment.*bad\./);
  } finally {
    fs.unlinkSync(bad);
  }
});

// Electron's own fs would show an .asar file as a folder.
test('listFolder lists an .asar archive as one file', async (t) => {
  const root = tmp(t);
  const json = Buffer.from(JSON.stringify({ files: { 'in.txt': { size: 1, offset: '0' } } }));
  const padded = Math.ceil(json.length / 4) * 4;
  const head = Buffer.alloc(16 + padded);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(padded + 8, 4);
  head.writeUInt32LE(padded + 4, 8);
  head.writeUInt32LE(json.length, 12);
  json.copy(head, 16);
  const asar = path.join(root, 'app.asar');
  fs.writeFileSync(asar, Buffer.concat([head, Buffer.from('y')]));
  try {
    assert.deepEqual((await listFolder(root)).files.map((f) => [f.path, f.size]), [['app.asar', head.length + 1]]);
  } finally {
    fs.unlinkSync(asar);
  }
});

const file = (p, size = 10, chunks = [[HASH, 19, 1]]) => ({ path: p, size, chunks });
const list = (files, extra) => ({ v: 1, chunk_size: CHUNK_SIZE, dirs: [], files, ...extra });
const rejects = (value, reason) => assert.throws(() => checkList(value), (e) => e.message.startsWith('Bad file list: ') && reason.test(e.message));

test('checkList accepts a valid list', () => {
  const value = list([
    file('Game/a.exe'),
    file('Game/empty', 0, []),
    file('Game/big', CHUNK_SIZE + 1, [[HASH, CHUNK_SIZE, 0], [HASH, 1, 0]]),
  ], { dirs: ['Empty/Folder', 'Game'] });
  assert.equal(checkList(value), value);
});

test('checkList takes another chunk size', () => {
  const value = list([file('a', 5, [[HASH, 4, 0], [HASH, 1, 0]])], { chunk_size: 4 });
  assert.equal(checkList(value, 4), value);
  rejects(value, /chunk_size/);
});

test('checkList rejects unsafe paths', () => {
  for (const p of ['../a', 'C:/a', 'a./b', 'CON', '/a', 'a//b', 'a\\b', '', 5, null]) {
    rejects(list([file(p)]), /path/);
    rejects(list([], { dirs: [p] }), /path/);
  }
});

test('checkList rejects clashing paths', () => {
  rejects(list([file('Game/a'), file('game/A')]), /duplicate/);
  rejects(list([file('a'), file('a/b')]), /both a file and a folder/);
  rejects(list([file('a/b'), file('A')]), /both a file and a folder/);
  rejects(list([file('a')], { dirs: ['A'] }), /both a file and a folder/);
  rejects(list([file('a')], { dirs: ['a/b'] }), /both a file and a folder/);
});

test('checkList rejects bad chunks', () => {
  rejects(list([file('a', 10, [])]), /chunk count/);
  rejects(list([file('a', 0)]), /chunk count/);
  rejects(list([file('a', CHUNK_SIZE + 1)]), /chunk count/);
  for (const size of [-1, 1.5, '10', null, 2 ** 53]) rejects(list([file('a', size)]), /size/);
  for (const chunks of [null, 'x', { length: 1 }]) rejects(list([file('a', 10, chunks)]), /chunks/);
  for (const chunk of [null, 'abc', [HASH, 19], [HASH, 19, 1, 0]]) rejects(list([file('a', 10, [chunk])]), /chunk/);
  for (const hash of ['a'.repeat(63), 'g'.repeat(64), 'A'.repeat(64), [HASH], 5]) rejects(list([file('a', 10, [[hash, 19, 1]])]), /hash/);
  for (const stored of [CHUNK_SIZE + 1, 0, -1, 1.5, '19']) rejects(list([file('a', 10, [[HASH, stored, 1]])]), /stored size/);
  for (const flag of [2, true, '1', null]) rejects(list([file('a', 10, [[HASH, 19, flag]])]), /zstd/);
});

test('checkList rejects a bad shape', () => {
  for (const value of [null, 'x', []]) rejects(value, /object/);
  rejects(list([], { v: 2 }), /version/);
  rejects(list([], { v: '1' }), /version/);
  rejects(list([], { chunk_size: 4194304 }), /chunk_size/);
  rejects(list([], { chunk_size: '8388608' }), /chunk_size/);
  rejects(list(null), /files/);
  rejects(list([], { dirs: null }), /dirs/);
  rejects(list([null]), /file/);
});

test('checkList rejects too many files', () => {
  const files = Array.from({ length: MAX_FILES + 1 }, (_, i) => file(`f${i}`, 0, []));
  rejects(list(files), /too many files/);
});

test('checkList rejects too many dirs', () => {
  const dirs = Array.from({ length: MAX_FILES + 1 }, (_, i) => `d${i}`);
  rejects(list([], { dirs }), /too many dirs/);
});

test('checkList rejects paths deeper than 64 segments', () => {
  const deep = (n) => Array.from({ length: n }, () => 'd').join('/');
  assert.doesNotThrow(() => checkList(list([file(deep(64))])));
  rejects(list([file(deep(65))]), /too deep/);
  rejects(list([], { dirs: [deep(65)] }), /too deep/);
});

test('checkList rejects names Windows cannot hold', () => {
  for (const c of ['<', '>', '"', '|', '?', '*']) {
    rejects(list([file(`a${c}b`)]), /forbidden character/);
    rejects(list([], { dirs: [`a/${c}`] }), /forbidden character/);
  }
});
