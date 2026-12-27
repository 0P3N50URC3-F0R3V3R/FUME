'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('original-fs');
const os = require('node:os');
const path = require('node:path');

const { CHUNK_SIZE, MAX_LIST_BYTES } = require('../game/chunks');
const { RECORD_BYTES, planBuild, applyBuild, pendingList, checkpoint, readInstalled, writeInstalled, parseList } = require('../game/fetchbuild');
const { installSaveMatcher } = require('../game/saves');
const { removeTree } = require('../core/saferemove');
const { publish, sha256 } = require('./helpers/dl-server');
const { asarBytes } = require('./helpers/asar');

const bytes = (n, seed = 1) => Buffer.alloc(n).map((_, i) => (i * 31 + seed) & 0xff);
const BIG = bytes(CHUNK_SIZE + 5, 3);

function tmp(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-fetchbuild-'));
  t.after(() => removeTree(base));
  return base;
}

async function source(tree, dirs = []) {
  const d = { tree, dirs };
  await publish(d);
  return d;
}

// A fetcher over one build's chunks that records what was asked for.
function fetcher(d, { fail = () => false } = {}) {
  const asked = [];
  const fetchChunk = async (chunk) => {
    asked.push(chunk.hash);
    if (fail(chunk, asked.length)) throw Object.assign(new Error('network down'), { code: 'ECONNRESET' });
    return d.store.get(chunk.hash).data;
  };
  return { fetchChunk, asked };
}

// Every file under root, relative with '/', with its content.
function tree(root) {
  const out = {};
  const walk = (dir, prefix) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      if (fs.lstatSync(full).isDirectory()) walk(full, `${prefix}${name}/`);
      else out[prefix + name] = fs.readFileSync(full).toString('base64');
    }
  };
  walk(root, '');
  return out;
}
const encoded = (t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Buffer.from(v).toString('base64')]));

async function install(d, root, installed = null, opts = {}) {
  const plan = await planBuild({ list: d.list, installed, root });
  const { fetchChunk, asked } = fetcher(d, opts);
  let counted = 0;
  await applyBuild({ list: d.list, plan, root, fetchChunk, onBytes: (n) => { counted += n; } });
  return { plan, asked, counted };
}

const V1 = {
  'Game/a.exe': 'exe one',
  'Game/data/big.bin': BIG,
  'Game/empty.dat': '',
  'Game/config.ini': 'volume=5',
  'resources/app.asar': asarBytes(),
  'old.txt': 'goes away',
};

test('fresh install writes the tree; bytes count what is stored on the server', async (t) => {
  const root = path.join(tmp(t), 'Game_1');
  const d = await source(V1, ['Saves/Empty']);
  const { plan, asked, counted } = await install(d, root);
  assert.deepEqual(tree(root), encoded(V1));
  assert.equal(fs.statSync(path.join(root, 'Saves', 'Empty')).isDirectory(), true);
  assert.equal(plan.bytes, d.stored);
  assert.equal(counted, d.stored);
  assert.equal(plan.writeBytes, Object.values(V1).reduce((s, v) => s + Buffer.from(v).length, 0));
  assert.equal(asked.length, 6);
  assert.deepEqual(plan.remove, []);
});

test('planning reports its progress', async (t) => {
  const root = tmp(t);
  const d = await source(V1);
  await install(d, root);
  const seen = [];
  await planBuild({ list: d.list, installed: null, root, onProgress: (pct) => seen.push(pct) });
  assert.ok(seen.length > 1);
  assert.equal(seen.at(-1), 100);
  assert.ok(seen.every((p, i) => p >= 0 && p <= 100 && (i === 0 || p >= seen[i - 1])));
});

test('an interrupted install continues without asking for the chunks already written', async (t) => {
  const root = tmp(t);
  const d = await source(V1);
  const plan = await planBuild({ list: d.list, installed: null, root });
  const record = pendingList(null, d.list, plan, root);
  assert.ok(record.files.every((f) => f.chunks === null));
  const first = fetcher(d, { fail: (_, n) => n > 3 });
  await assert.rejects(applyBuild({ list: d.list, plan, root, fetchChunk: first.fetchChunk, parallel: 1 }), /network down/);
  const written = first.asked.slice(0, 3);

  const again = await planBuild({ list: d.list, installed: record, root });
  assert.equal(again.chunks.length, 6 - 3);
  assert.ok(again.chunks.every((c) => !written.includes(c.hash)));
  const second = fetcher(d);
  await applyBuild({ list: d.list, plan: again, root, fetchChunk: second.fetchChunk });
  assert.deepEqual(tree(root), encoded(V1));
});

test('update: only changed chunks are fetched, removed files go, local files and edits stay', async (t) => {
  const root = tmp(t);
  const v1 = await source(V1);
  await install(v1, root);
  fs.writeFileSync(path.join(root, 'save.dat'), 'player save');
  fs.writeFileSync(path.join(root, 'Game', 'config.ini'), 'volume=9');
  fs.unlinkSync(path.join(root, 'Game', 'a.exe'));

  const bigger = Buffer.concat([BIG.subarray(0, CHUNK_SIZE), Buffer.from('changed tail')]);
  const { 'old.txt': _, ...rest } = V1;
  const v2 = await source({ ...rest, 'Game/data/big.bin': bigger, 'Game/new.txt': 'new' });
  const { plan, asked } = await install(v2, root, v1.list);
  const hashOf = (rel, i) => v2.list.files.find((f) => f.path === rel).chunks[i][0];
  assert.deepEqual(asked.sort(), [hashOf('Game/a.exe', 0), hashOf('Game/data/big.bin', 1), hashOf('Game/new.txt', 0)].sort());
  assert.deepEqual(plan.remove, ['old.txt']);
  assert.equal(fs.existsSync(path.join(root, 'old.txt')), false);
  assert.equal(fs.readFileSync(path.join(root, 'save.dat'), 'utf8'), 'player save');
  assert.equal(fs.readFileSync(path.join(root, 'Game', 'config.ini'), 'utf8'), 'volume=9');
  assert.equal(fs.readFileSync(path.join(root, 'Game', 'a.exe'), 'utf8'), 'exe one');
  assert.ok(fs.readFileSync(path.join(root, 'Game', 'data', 'big.bin')).equals(bigger));
});

test('a file that shrinks is cut to its size; one that only changed case is kept', async (t) => {
  const root = tmp(t);
  const v1 = await source({ 'Game/Readme.txt': 'hello', 'big.bin': BIG });
  await install(v1, root);
  const v2 = await source({ 'game/readme.txt': 'hello', 'big.bin': BIG.subarray(0, CHUNK_SIZE) });
  const { plan, asked } = await install(v2, root, v1.list);
  assert.deepEqual(asked, []);
  assert.deepEqual(plan.remove, []);
  assert.equal(fs.readFileSync(path.join(root, 'Game', 'Readme.txt'), 'utf8'), 'hello');
  assert.equal(fs.statSync(path.join(root, 'big.bin')).size, CHUNK_SIZE);
});

test('v1, then an interrupted v2, then v3 that matches v1 in one chunk: the result is v3', async (t) => {
  const root = tmp(t);
  const v1 = await source({ 'f.bin': 'B', 'x.bin': 'G1', 'keep.txt': 'k' });
  await install(v1, root);
  const v2 = await source({ 'f.bin': 'C', 'x.bin': 'G2', 'n.bin': 'only in v2', 'keep.txt': 'k' });
  const plan2 = await planBuild({ list: v2.list, installed: v1.list, root });
  const record = pendingList(v1.list, v2.list, plan2, root);
  const g2 = v2.list.files.find((f) => f.path === 'x.bin').chunks[0][0];
  const partial = fetcher(v2, { fail: (c) => c.hash === g2 });
  await assert.rejects(applyBuild({ list: v2.list, plan: plan2, root, fetchChunk: partial.fetchChunk, parallel: 1 }));
  assert.equal(fs.readFileSync(path.join(root, 'f.bin'), 'utf8'), 'C');
  assert.equal(fs.existsSync(path.join(root, 'n.bin')), true);

  const V3 = { 'f.bin': 'B', 'x.bin': 'G3', 'keep.txt': 'k' };
  const v3 = await source(V3);
  await install(v3, root, record);
  assert.deepEqual(tree(root), encoded(V3));
});

test('a folder installed from an archive: only the differences are fetched, nothing is removed', async (t) => {
  const root = tmp(t);
  fs.mkdirSync(path.join(root, 'Game', 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Game', 'a.exe'), 'exe one');
  fs.writeFileSync(path.join(root, 'Game', 'data', 'big.bin'), Buffer.concat([BIG.subarray(0, CHUNK_SIZE), Buffer.from('xxxxx')]));
  fs.writeFileSync(path.join(root, 'from-archive.dll'), 'not in any list');
  const d = await source({ 'Game/a.exe': 'exe one', 'Game/data/big.bin': BIG, 'Game/c.txt': 'c' });
  const { plan, asked } = await install(d, root, null);
  const big = d.list.files.find((f) => f.path === 'Game/data/big.bin');
  const c = d.list.files.find((f) => f.path === 'Game/c.txt');
  assert.deepEqual(asked.sort(), [big.chunks[1][0], c.chunks[0][0]].sort());
  assert.deepEqual(plan.remove, []);
  assert.equal(fs.readFileSync(path.join(root, 'from-archive.dll'), 'utf8'), 'not in any list');
});

test('a corrupted chunk is fetched again once, then the install fails with Checksum mismatch', async (t) => {
  const root = tmp(t);
  const d = await source({ 'a.bin': 'hello world' });
  const plan = await planBuild({ list: d.list, installed: null, root });
  const damaged = (data) => {
    const copy = Buffer.from(data);
    copy[0] ^= 0xff;
    return copy;
  };
  let calls = 0;
  const onceBad = async (c) => (++calls === 1 ? damaged(d.store.get(c.hash).data) : d.store.get(c.hash).data);
  await applyBuild({ list: d.list, plan, root, fetchChunk: onceBad });
  assert.equal(calls, 2);
  assert.equal(fs.readFileSync(path.join(root, 'a.bin'), 'utf8'), 'hello world');

  const root2 = tmp(t);
  calls = 0;
  const alwaysBad = async (c) => { calls++; return damaged(d.store.get(c.hash).data); };
  await assert.rejects(applyBuild({ list: d.list, plan, root: root2, fetchChunk: alwaysBad }), { message: 'Checksum mismatch' });
  assert.equal(calls, 2);
  assert.equal(fs.existsSync(path.join(root2, 'a.bin')), false);
});

test('a chunk shorter than its place in the file is refused', async (t) => {
  const root = tmp(t);
  const d = await source({ 'a.bin': 'hello' });
  const list = structuredClone(d.list);
  list.files[0].size = 6;
  const plan = await planBuild({ list, installed: null, root });
  await assert.rejects(applyBuild({ list, plan, root, fetchChunk: async (c) => d.store.get(c.hash).data }), { message: 'Checksum mismatch' });
  assert.equal(fs.existsSync(path.join(root, 'a.bin')), false);
});

test('removing never deletes a folder, never goes through a junction, and prunes only emptied folders', async (t) => {
  const base = tmp(t);
  const root = path.join(base, 'game');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'x.txt'), 'outside');
  const v1 = await source({ 'a/b/gone.txt': 'g', 'a/keep.txt': 'k', 'link/x.txt': 'x', 'was-file': 'f', 'deep/er/z.txt': 'z' });
  await install(v1, root);
  removeTree(path.join(root, 'link'));
  fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
  fs.unlinkSync(path.join(root, 'was-file'));
  fs.mkdirSync(path.join(root, 'was-file'));
  fs.writeFileSync(path.join(root, 'was-file', 'mine.txt'), 'player');

  const v2 = await source({ 'a/keep.txt': 'k' });
  await install(v2, root, v1.list);
  assert.equal(fs.existsSync(path.join(root, 'a', 'b')), false);
  assert.equal(fs.existsSync(path.join(root, 'deep')), false);
  assert.equal(fs.readFileSync(path.join(root, 'a', 'keep.txt'), 'utf8'), 'k');
  assert.equal(fs.readFileSync(path.join(outside, 'x.txt'), 'utf8'), 'outside');
  assert.equal(fs.readFileSync(path.join(root, 'was-file', 'mine.txt'), 'utf8'), 'player');
  assert.equal(fs.existsSync(root), true);
});

test('a file reached through a junction is never written', async (t) => {
  const base = tmp(t);
  const root = path.join(base, 'game');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, 'sub'), 'junction');
  const d = await source({ 'sub/x.txt': 'x' });
  await assert.rejects(install(d, root), /link|leaves the install folder/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('an .asar archive in the game is read and replaced as a file', async (t) => {
  const root = tmp(t);
  const v1 = await source({ 'resources/app.asar': asarBytes() });
  await install(v1, root);
  const v2 = await source({ 'resources/app.asar': asarBytes('b.txt') });
  const { asked } = await install(v2, root, v1.list);
  assert.equal(asked.length, 1);
  assert.ok(fs.readFileSync(path.join(root, 'resources', 'app.asar')).equals(asarBytes('b.txt')));
  const again = await planBuild({ list: v2.list, installed: null, root });
  assert.equal(again.chunks.length, 0);
});

test('the installed list is kept per folder and checked when read', (t) => {
  const base = tmp(t);
  const file = path.join(base, 'builds', '1.json');
  const list = { v: 1, chunk_size: CHUNK_SIZE, dirs: [], files: [{ path: 'a', size: 1, chunks: [['a'.repeat(64), 1, 0]] }, { path: 'b', size: 3, chunks: null }] };
  writeInstalled(file, 'C:\\Games\\G_1', list);
  assert.deepEqual(readInstalled(file, 'C:\\Games\\G_1'), list);
  assert.equal(readInstalled(file, 'D:\\Games\\G_1'), null);
  assert.equal(readInstalled(path.join(base, 'none.json'), 'C:\\Games\\G_1'), null);
  for (const bad of ['../x', 'a/<b', Array(65).fill('d').join('/'), 'CON']) {
    fs.writeFileSync(file, JSON.stringify({ root: 'C:\\Games\\G_1', list: { ...list, files: [{ path: bad, size: 0, chunks: null }] } }));
    assert.throws(() => readInstalled(file, 'C:\\Games\\G_1'), /cannot be used: Bad file list/);
  }
  fs.writeFileSync(file, '{');
  assert.throws(() => readInstalled(file, 'C:\\Games\\G_1'), /cannot be used/);
});

test('the installed list may hold a path as a file and as a folder, from two builds', (t) => {
  const file = path.join(tmp(t), '1.json');
  const list = { v: 1, chunk_size: CHUNK_SIZE, dirs: [], files: [{ path: 'a/b.txt', size: 1, chunks: [['a'.repeat(64), 1, 0]] }, { path: 'a', size: 2, chunks: null }] };
  writeInstalled(file, 'C:\\G', list);
  assert.deepEqual(readInstalled(file, 'C:\\G'), list);
});

test('an installed list larger than its cap is refused before it is parsed', (t) => {
  const file = path.join(tmp(t), '1.json');
  fs.writeFileSync(file, '');
  fs.truncateSync(file, RECORD_BYTES + 1);
  assert.throws(() => readInstalled(file, 'C:\\G'), /too large/);
  assert.ok(RECORD_BYTES >= 2 * MAX_LIST_BYTES);
});

test('parseList checks the size, the build id and the list', () => {
  const list = { v: 1, chunk_size: CHUNK_SIZE, dirs: [], files: [] };
  const buf = Buffer.from(JSON.stringify(list));
  assert.deepEqual(parseList(buf, sha256(buf)), list);
  assert.throws(() => parseList(buf, 'b'.repeat(64)), (e) => e.buildChanged === true);
  const hostile = Buffer.from(JSON.stringify({ ...list, files: [{ path: '../x', size: 0, chunks: [] }] }));
  assert.throws(() => parseList(hostile, sha256(hostile)), /^Error: Bad file list/);
  const huge = Buffer.alloc(MAX_LIST_BYTES + 1, 0x20);
  assert.throws(() => parseList(huge, sha256(huge)), /too large/);
});

test('a folder that becomes a file and a file that becomes a folder', async (t) => {
  const root = tmp(t);
  const v1 = await source({ 'a/b.txt': 'b', x: 'x' });
  await install(v1, root);
  const V2 = { a: 'now a file', 'x/y.txt': 'now a folder' };
  const v2 = await source(V2);
  await install(v2, root, v1.list);
  assert.deepEqual(tree(root), encoded(V2));
});

const at = (root, rel) => path.join(root, ...rel.split('/'));
const read = (root, rel) => fs.readFileSync(at(root, rel), 'utf8');
const exists = (root, rel) => fs.existsSync(at(root, rel));

test('a dropped file is deleted only while it is what was installed; a changed one is kept', async (t) => {
  const root = tmp(t);
  const v1 = await source({ 'save.dat': 's0', 'options.ini': 'a=1', 'gone.txt': 'g', 'big.bin': BIG, 'k.txt': 'k' });
  await install(v1, root);
  fs.writeFileSync(at(root, 'save.dat'), 's1');
  fs.writeFileSync(at(root, 'options.ini'), 'a=1\r\nb=2');
  const changed = Buffer.from(BIG);
  changed[CHUNK_SIZE + 1] ^= 1;
  fs.writeFileSync(at(root, 'big.bin'), changed);

  const v2 = await source({ 'k.txt': 'k' });
  const { plan } = await install(v2, root, v1.list);
  assert.deepEqual(plan.remove, ['gone.txt']);
  assert.deepEqual(plan.kept.sort(), ['big.bin', 'options.ini', 'save.dat']);
  assert.equal(exists(root, 'gone.txt'), false);
  assert.equal(read(root, 'save.dat'), 's1');
  assert.equal(read(root, 'options.ini'), 'a=1\r\nb=2');
  assert.ok(fs.readFileSync(at(root, 'big.bin')).equals(changed));
});

test('a dropped file in a save path of the game is kept, even unchanged', async (t) => {
  const root = tmp(t);
  const v1 = await source({ 'Saves/slot0.sav': 'x', 'b.SAV': 'y', 'Saves2/c.txt': 'c', 'other.txt': 'o' });
  await install(v1, root);
  const v2 = await source({});
  const isSave = installSaveMatcher(['{install}\\saves', '{INSTALL}/*.sav', '%APPDATA%\\Game', '{install}', 42]);
  const plan = await planBuild({ list: v2.list, installed: v1.list, root, isSave });
  assert.deepEqual(plan.remove.sort(), ['Saves2/c.txt', 'other.txt']);
  assert.deepEqual(plan.kept.sort(), ['Saves/slot0.sav', 'b.SAV']);
  await applyBuild({ list: v2.list, plan, root, fetchChunk: null });
  assert.deepEqual(tree(root), encoded({ 'Saves/slot0.sav': 'x', 'b.SAV': 'y' }));
});

test('a dropped file whose content is not known is kept', async (t) => {
  const root = tmp(t);
  fs.writeFileSync(at(root, 'u.bin'), 'unknown');
  const installed = { v: 1, chunk_size: CHUNK_SIZE, dirs: [], files: [{ path: 'u.bin', size: 7, chunks: null }] };
  const v2 = await source({ 'k.txt': 'k' });
  const { plan } = await install(v2, root, installed);
  assert.deepEqual([plan.remove, plan.kept], [[], ['u.bin']]);
  assert.equal(read(root, 'u.bin'), 'unknown');
});

test('a kept file where the new build needs its place stops the update before anything changes, naming it', async (t) => {
  for (const [v1Tree, v2Tree, kept] of [
    [{ x: 'x', g: 'g' }, { 'X/y.txt': 'y' }, 'x'],
    [{ 'a/save.dat': 's', g: 'g' }, { A: 'now a file' }, 'a/save.dat'],
    [{ d: 'd', g: 'g' }, {}, 'd'],
  ]) {
    const root = tmp(t);
    const v1 = await source(v1Tree);
    await install(v1, root);
    fs.writeFileSync(at(root, kept), 'changed by the player');
    const v2 = await source(v2Tree, kept === 'd' ? ['D/Empty'] : []);
    await assert.rejects(planBuild({ list: v2.list, installed: v1.list, root }), (e) => {
      assert.ok(e.message.includes(at(root, kept)), e.message);
      assert.match(e.message, /move or delete it/);
      return true;
    });
    assert.equal(read(root, 'g'), 'g');
  }
});

test('a file in the way of the new build that no list knows is named when the write fails', async (t) => {
  const root = tmp(t);
  fs.writeFileSync(at(root, 'mods'), 'a file the player made');
  const d = await source({ 'mods/m.txt': 'm' });
  await assert.rejects(install(d, root), (e) => e.message.includes(at(root, 'mods')) && /move or delete it/.test(e.message));
  assert.equal(read(root, 'mods'), 'a file the player made');
});

// An interrupted download, its record checkpointed the way the downloader does it.
async function interrupted(d, root, installed, failAfter) {
  const plan = await planBuild({ list: d.list, installed, root });
  const pending = pendingList(installed, d.list, plan, root);
  const done = [];
  const { fetchChunk } = fetcher(d, { fail: (_, n) => n > failAfter });
  await assert.rejects(applyBuild({ list: d.list, plan, root, fetchChunk, parallel: 1, onFileDone: (rel) => done.push(rel) }), /network down/);
  return { plan, done, record: checkpoint(pending, d.list, done) };
}

test('a checkpoint gives completely written files their chunks; resuming reads only the others', async (t) => {
  const root = tmp(t);
  const d = await source({ 'a.txt': 'a', 'big.bin': BIG, 'e.dat': '' });
  const { done, record } = await interrupted(d, root, null, 2);
  assert.deepEqual(done.sort(), ['a.txt', 'e.dat']);
  const entry = (rel) => record.files.find((f) => f.path === rel);
  assert.deepEqual(entry('a.txt'), d.list.files.find((f) => f.path === 'a.txt'));
  assert.equal(entry('big.bin').chunks, null);
  assert.ok(exists(root, 'big.bin'));

  const opened = [];
  const open = fs.promises.open;
  fs.promises.open = (p, ...rest) => { opened.push(path.basename(String(p))); return open.call(fs.promises, p, ...rest); };
  t.after(() => { fs.promises.open = open; });
  const again = await planBuild({ list: d.list, installed: record, root });
  fs.promises.open = open;
  assert.deepEqual(opened, ['big.bin']);
  assert.equal(again.chunks.length, 1);
  await applyBuild({ list: d.list, plan: again, root, fetchChunk: fetcher(d).fetchChunk });
  assert.deepEqual(tree(root), encoded({ 'a.txt': 'a', 'big.bin': BIG, 'e.dat': '' }));
});

test('a file is checkpointed only once all its chunks are written and its size is set', async (t) => {
  const root = tmp(t);
  const v1 = await source({ 'big.bin': Buffer.concat([BIG, BIG]) });
  await install(v1, root);
  const v2 = await source({ 'big.bin': Buffer.concat([BIG.subarray(0, CHUNK_SIZE), Buffer.from('short')]) });
  const sizes = [];
  const plan = await planBuild({ list: v2.list, installed: v1.list, root });
  await applyBuild({ list: v2.list, plan, root, fetchChunk: fetcher(v2).fetchChunk, onFileDone: () => sizes.push(fs.statSync(at(root, 'big.bin')).size) });
  assert.deepEqual(sizes, [CHUNK_SIZE + 5]);
});

test('files a download wrote and the next build drops are removed, a new one even when only partly written', async (t) => {
  const root = tmp(t);
  const v1 = await source({ 'k.txt': 'k', 'old.bin': 'old' });
  await install(v1, root);
  const two = Buffer.concat([BIG.subarray(0, CHUNK_SIZE), bytes(CHUNK_SIZE, 7), Buffer.from('tail')]);
  const v2 = await source({ 'k.txt': 'k', 'old.bin': 'new', 'whole.txt': 'w', 'part.bin': two });
  const order = v2.list.files.map((f) => f.path);
  assert.deepEqual(order, ['k.txt', 'old.bin', 'part.bin', 'whole.txt']);
  // Writes old.bin, then the last chunk of part.bin, and stops: no checkpoint, as when the app is killed.
  const plan = await planBuild({ list: v2.list, installed: v1.list, root });
  const pending = pendingList(v1.list, v2.list, plan, root);
  const rank = (c) => (c.path === 'old.bin' ? 0 : c.path === 'part.bin' && c.index === 2 ? 1 : 2);
  plan.chunks.sort((a, b) => rank(a) - rank(b));
  const { fetchChunk } = fetcher(v2, { fail: (_, n) => n > 2 });
  await assert.rejects(applyBuild({ list: v2.list, plan, root, fetchChunk, parallel: 1 }));
  assert.equal(fs.statSync(at(root, 'part.bin')).size, two.length);

  const v3 = await source({ 'k.txt': 'k' });
  const { plan: plan3 } = await install(v3, root, pending);
  assert.deepEqual(plan3.remove.sort(), ['old.bin', 'part.bin']);
  assert.deepEqual(tree(root), encoded({ 'k.txt': 'k' }));
});

test('a file that was there before and is only partly rewritten when the next build drops it is kept', async (t) => {
  const root = tmp(t);
  const v1 = await source({ 'big.bin': Buffer.concat([BIG, BIG]) });
  await install(v1, root);
  const v2 = await source({ 'big.bin': Buffer.concat([bytes(CHUNK_SIZE, 5), BIG, BIG]) });
  const { record } = await interrupted(v2, root, v1.list, 1);
  assert.equal(record.files[0].chunks, null);
  const v3 = await source({});
  const { plan } = await install(v3, root, record);
  assert.deepEqual([plan.remove, plan.kept], [[], ['big.bin']]);
});

test('a file an interrupted update had not rewritten yet is still known as installed and removed when dropped', async (t) => {
  const root = tmp(t);
  const v1 = await source({ 'a.txt': 'a1', 'b.txt': 'b1' });
  await install(v1, root);
  const v2 = await source({ 'a.txt': 'a2', 'b.txt': 'b2' });
  const { record } = await interrupted(v2, root, v1.list, 1);
  assert.equal(read(root, 'b.txt'), 'b1');
  const v3 = await source({});
  const { plan } = await install(v3, root, record);
  assert.deepEqual([plan.remove.sort(), plan.kept], [['a.txt', 'b.txt'], []]);
  assert.deepEqual(tree(root), {});
});

test('kept files leave the record; files to remove stay in it until they are gone', async (t) => {
  const root = tmp(t);
  const v1 = await source({ 'save.dat': 's0', 'gone.txt': 'g' });
  await install(v1, root);
  fs.writeFileSync(at(root, 'save.dat'), 'player');
  const v2 = await source({ 'n.txt': 'n' });
  const plan = await planBuild({ list: v2.list, installed: v1.list, root });
  assert.deepEqual(pendingList(v1.list, v2.list, plan, root).files.map((f) => f.path).sort(), ['gone.txt', 'n.txt']);
});

test('the installed list refuses a bad record of what a download was writing', (t) => {
  const file = path.join(tmp(t), '1.json');
  const ok = { path: 'a', size: 3, chunks: null, writes: [{ size: 3, hashes: ['a'.repeat(64)] }], created: true };
  const list = (f) => ({ v: 1, chunk_size: CHUNK_SIZE, dirs: [], files: [f] });
  writeInstalled(file, 'C:\\G', list(ok));
  assert.deepEqual(readInstalled(file, 'C:\\G'), list(ok));
  for (const bad of [{ writes: {} }, { writes: [{ size: 3, hashes: ['x'] }] }, { writes: [{ size: 3, hashes: [] }] }, { writes: [{ size: -1, hashes: [] }] },
    { writes: Array(4).fill({ size: 0, hashes: [] }) }, { writes: [null] }, { created: 1 }]) {
    fs.writeFileSync(file, JSON.stringify({ root: 'C:\\G', list: list({ ...ok, ...bad }) }));
    assert.throws(() => readInstalled(file, 'C:\\G'), /cannot be used/, JSON.stringify(bad));
  }
});

// The main process runs this: a long walk over many files must leave room for the window and for Cancel.
test('planning and removing many files let other events run', async (t) => {
  const root = tmp(t);
  const files = Array.from({ length: 500 }, (_, i) => ({ path: `d/f${i}`, size: 0, chunks: [] }));
  const list = { v: 1, chunk_size: CHUNK_SIZE, dirs: [], files };
  const ctrl = new AbortController();
  setImmediate(() => ctrl.abort());
  await assert.rejects(planBuild({ list, installed: null, root, signal: ctrl.signal }), { name: 'AbortError' });

  let turns = 0;
  let running = true;
  const tick = () => { turns++; if (running) setImmediate(tick); };
  setImmediate(tick);
  const empty = { ...list, files: [] };
  await applyBuild({ list: empty, plan: { chunks: [], touched: [], remove: files.map((f) => f.path) }, root, fetchChunk: null });
  running = false;
  assert.ok(turns > 0, 'no turn while removing');
});

test('a file in a save path is updated only while nobody changed it', async (t) => {
  const root = tmp(t);
  const v1 = await source({ 'saves/a.cfg': 'a1', 'saves/b.cfg': 'b1' });
  await install(v1, root);
  fs.writeFileSync(at(root, 'saves/b.cfg'), 'player');
  const v2 = await source({ 'saves/a.cfg': 'a2', 'saves/b.cfg': 'b2' });
  const isSave = installSaveMatcher(['{install}\\saves']);
  const plan = await planBuild({ list: v2.list, installed: v1.list, root, isSave });
  await applyBuild({ list: v2.list, plan, root, fetchChunk: fetcher(v2).fetchChunk });
  assert.deepEqual(tree(root), encoded({ 'saves/a.cfg': 'a2', 'saves/b.cfg': 'player' }));
  // No record at all (an archive install): whatever is there is the player's.
  const fresh = await planBuild({ list: v1.list, installed: null, root, isSave });
  assert.deepEqual(fresh.touched, []);
});

test('eight chunks are fetched at a time', async (t) => {
  const d = await source(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + '.bin', 'file ' + i])));
  const root = tmp(t);
  const plan = await planBuild({ list: d.list, installed: null, root });
  let open = 0;
  let most = 0;
  const fetchChunk = async (c) => {
    most = Math.max(most, ++open);
    await new Promise((r) => setTimeout(r, 20));
    open--;
    return d.store.get(c.hash).data;
  };
  await applyBuild({ list: d.list, plan, root, fetchChunk });
  assert.equal(most, 8);
});
