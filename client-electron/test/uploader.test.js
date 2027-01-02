'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('original-fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-upl-'));

const { openDb, settingSet } = require('../core/db');
const { createRemote } = require('../net/remote');
const { createServerAccount } = require('../core/serveraccount');
const { createUploader, listProblem } = require('../game/uploader');
const { unpackChunk, CHUNK_SIZE } = require('../game/chunks');
const { removeTree } = require('../core/saferemove');
const { startRealServer } = require('./helpers/realserver');
const { asarBytes } = require('./helpers/asar');
const { waitFor, sleep } = require('./helpers/udp');

const TOOLS = path.join(__dirname, '..', 'tools');
const UNRAR = path.join(TOOLS, 'UnRAR.exe');
const SEVEN = path.join(TOOLS, '7za.exe');
const RAR = path.join(TOOLS, 'Rar.exe');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-upl-files-'));
const TMP = path.join(ROOT, 'tmp');
const CHANGED = 'The file changed while it was uploading';

let counter = 0;
const fresh = (name) => path.join(ROOT, `${++counter}`, name);

// tree: relative path -> contents; a path ending in '/' is an empty folder.
function folder(tree, name = 'My Game (1999)') {
  const dir = fresh(name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, data] of Object.entries(tree)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(rel.endsWith('/') ? full : path.dirname(full), { recursive: true });
    if (!rel.endsWith('/')) fs.writeFileSync(full, data);
  }
  return dir;
}

const mixed = () => ({
  'bin/small.txt': 'hello hello hello hello',
  'data/big.bin': Buffer.concat([Buffer.alloc(CHUNK_SIZE), crypto.randomBytes(CHUNK_SIZE), crypto.randomBytes(4 * 1024 * 1024)]),
  'data/empty.dat': '',
  'resources/app.asar': asarBytes(),
  'saves/slot one/': null,
});
const small = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}.bin`, crypto.randomBytes(100)]));

let server, remote, account;
test.before(async () => {
  server = await startRealServer();
  const db = openDb(':memory:');
  settingSet(db, 'session_user_id', 1);
  settingSet(db, 'server_url', server.url);
  remote = createRemote({ db, push: null });
  account = createServerAccount({ db, remote });
  assert.deepEqual(await account.register('owner', 'ownerpass'), { ok: true });
});
test.after(async () => {
  remote.stop();
  await server.stop();
  removeTree(ROOT);
});

async function newGame() {
  const appid = `g${++counter}`;
  await account.call('/admin/api/depots', { method: 'POST', json: { appid, name: appid } });
  return appid;
}
const depotDir = (appid) => path.join(server.dataDir, 'depots', appid);
const builds = (appid) => (fs.existsSync(depotDir(appid)) ? fs.readdirSync(depotDir(appid)) : [])
  .flatMap((name) => /^build\.([0-9a-f]{64})\.json$/.exec(name)?.[1] ?? []);

async function assertStored(appid, source) {
  const [build, ...older] = builds(appid);
  assert.deepEqual(older, []);
  const bytes = fs.readFileSync(path.join(depotDir(appid), `build.${build}.json`));
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), build);
  const list = JSON.parse(bytes);
  for (const file of list.files) {
    const parts = [];
    for (const [hash, stored, zstd] of file.chunks) {
      const data = fs.readFileSync(path.join(depotDir(appid), 'chunks', hash.slice(0, 2), `${hash}.${zstd ? 'z' : 'r'}`));
      assert.equal(data.length, stored);
      parts.push(await unpackChunk(data, zstd, hash));
    }
    assert.ok(Buffer.concat(parts).equals(fs.readFileSync(path.join(source, file.path))), file.path);
  }
  return list;
}

// Wraps the account so a test can count requests and interfere with them.
function spy(hook = () => undefined) {
  const s = { puts: [], queries: [], builds: 0 };
  s.account = {
    status: () => account.status(),
    call: async (p, opts) => {
      let kind = null;
      if (opts.method === 'PUT') { kind = 'put'; s.puts.push(/chunks\/([0-9a-f]{64})/.exec(p)[1]); }
      else if (p.endsWith('/chunks/missing')) { kind = 'missing'; s.queries.push(opts.json.hashes.length); }
      else if (p.endsWith('/build')) { kind = 'build'; s.builds++; }
      const forced = await hook(kind, s, p, opts);
      return forced !== undefined ? forced : account.call(p, opts);
    },
  };
  return s;
}

function uploader(a = account, extra = {}) {
  const events = [];
  const u = createUploader({
    account: a, push: { emit: (type, data) => events.push({ type, ...data }) },
    unrarPath: UNRAR, tmpDir: TMP, retryMs: 5, ...extra,
  });
  const done = (appid) => waitFor(() => events.find((e) => e.appid === appid && ['done', 'error', 'cancelled', 'checked'].includes(e.status)), 120000);
  return { u, events, done };
}

async function upload(source, { appid, a, extra } = {}) {
  appid ??= await newGame();
  const run = uploader(a, extra);
  assert.deepEqual(await run.u.start(appid, source), { ok: true });
  return { ...run, appid, end: await run.done(appid) };
}

test('a folder is stored as a build that rebuilds byte-identical files', async () => {
  const source = folder(mixed());
  const total = 23 + 20 * 1024 * 1024 + asarBytes().length;
  const { appid, events, end } = await upload(source);
  assert.equal(end.status, 'done', end.error);
  const depot = (await account.call('/admin/api/depots', { method: 'GET' })).data.depots.find((g) => g.appid === appid);
  assert.deepEqual([depot.install_size, depot.file_size > 0 && depot.file_size < total], [total, true]);
  assert.deepEqual(end, { type: 'upload', appid, filename: 'My Game (1999)', sent: total, total, stored: depot.file_size, status: 'done', error: null });
  const list = await assertStored(appid, source);
  assert.deepEqual(list.files.map((f) => [f.path, f.chunks.length]), [
    ['bin/small.txt', 1], ['data/big.bin', 3], ['data/empty.dat', 0], ['resources/app.asar', 1],
  ]);
  assert.deepEqual(list.dirs, ['saves/slot one']);
  const sent = events.map((e) => e.sent);
  assert.deepEqual(sent, [...sent].sort((a, b) => a - b));
  assert.ok(events.some((e) => e.status === 'finishing'));
  // The upload must not leave the game's files open.
  removeTree(source);
});

test('the same content as zip, 7z and rar gives the build id of the folder and leaves no temp files', async (t) => {
  if (!fs.existsSync(SEVEN)) return t.skip('7za.exe is not in tools');
  const source = folder(mixed());
  const first = await upload(source);
  assert.equal(first.end.status, 'done', first.end.error);
  const [build] = builds(first.appid);
  assert.ok(build);
  const packs = [['zip', SEVEN, ['a', '-tzip']], ['7z', SEVEN, ['a', '-t7z']], ...(fs.existsSync(RAR) ? [['rar', RAR, ['a', '-r']]] : [])];
  for (const [ext, exe, args] of packs) {
    const file = fresh(`game.${ext}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    execFileSync(exe, [...args, file, '*'], { cwd: source, stdio: 'ignore' });
    const { appid, events, end } = await upload(file);
    assert.equal(end.status, 'done', end.error);
    assert.equal(end.filename, `game.${ext}`);
    assert.deepEqual(builds(appid), [build], ext);
    assert.ok(events.some((e) => e.status === 'unpacking' && e.total === end.total), ext);
    assert.deepEqual(fs.readdirSync(TMP), [], ext);
  }
});

test('an archive is refused when there is no room to unpack it', async (t) => {
  if (!fs.existsSync(SEVEN)) return t.skip('7za.exe is not in tools');
  const source = folder(small(3));
  const file = fresh('room.zip');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync(SEVEN, ['a', '-tzip', file, '*'], { cwd: source, stdio: 'ignore' });

  const full = await upload(file, { extra: { statfs: async () => ({ bavail: 1, bsize: 100 }) } });
  assert.equal(full.end.status, 'error');
  assert.match(full.end.error, /^Not enough disk space to unpack/);
  assert.deepEqual(fs.readdirSync(TMP), []);

});

test('cancelling while an archive unpacks removes the temp folder', async (t) => {
  if (!fs.existsSync(SEVEN)) return t.skip('7za.exe is not in tools');
  const source = folder({ 'big.bin': crypto.randomBytes(64 * 1024 * 1024) });
  const file = fresh('cancel.7z');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync(SEVEN, ['a', '-t7z', '-mx1', file, '*'], { cwd: source, stdio: 'ignore' });

  const appid = await newGame();
  const { u, events, done } = uploader();
  assert.deepEqual(await u.start(appid, file), { ok: true });
  // 7za reports no progress through a pipe until it is done, so the folder itself is watched.
  const unpacking = () => fs.existsSync(TMP) && fs.readdirSync(TMP).find((name) => fs.existsSync(path.join(TMP, name, 'big.bin')));
  const work = await waitFor(unpacking, 60000, 2);
  u.cancel(appid);
  assert.match(work, /^build-/);
  assert.equal((await done(appid)).status, 'cancelled');
  await u.stop();
  assert.ok(!events.some((e) => e.status === 'uploading'), 'cancelled while 7za was still unpacking');
  assert.deepEqual(fs.readdirSync(TMP), []);
});

test('active() counts the running and the waiting uploads, not checks', async () => {
  const held = [];
  const s = spy((kind) => (kind === 'put' ? new Promise((resolve) => held.push(resolve)) : undefined));
  const { u, done } = uploader(s.account);
  const [a, b] = [await newGame(), await newGame()];
  const source = folder(small(2));
  assert.equal(u.active(), 0);
  await u.start(a, source);
  await u.start(b, source, { mode: 'check' });
  assert.equal(u.active(), 1);
  assert.equal(u.list().find((j) => j.appid === b).check, true);
  u.cancel(b);
  await u.start(b, source);
  assert.equal(u.active(), 2);
  u.cancel(a);
  u.cancel(b);
  assert.equal(u.active(), 0);
  held.forEach((resolve) => resolve(null));
  await done(a);
});

test('leftovers of an interrupted build are removed when the uploader is created', () => {
  const left = path.join(TMP, 'build-abc123');
  fs.mkdirSync(path.join(left, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(left, 'resources', 'app.asar'), asarBytes());
  const outside = folder({ 'keep.txt': 'x' });
  fs.symlinkSync(outside, path.join(left, 'link'), 'junction');
  uploader();
  assert.deepEqual(fs.readdirSync(TMP), []);
  assert.equal(fs.existsSync(path.join(outside, 'keep.txt')), true);
});

test('a cancelled upload sends only the missing chunks the next time', async () => {
  const source = folder(small(5));
  const appid = await newGame();
  let first;
  const s1 = spy((kind, s) => { if (kind === 'put' && s.puts.length === 2) first.u.cancel(appid); });
  first = uploader(s1.account, { parallel: 1 });
  await first.u.start(appid, source);
  assert.equal((await first.done(appid)).status, 'cancelled');

  const s2 = spy();
  const { end } = await upload(source, { appid, a: s2.account });
  assert.equal(end.status, 'done', end.error);
  assert.equal(s2.puts.length, 4);
  assert.ok(!s2.puts.includes(s1.puts[0]));
  await assertStored(appid, source);
});

test('check counts what the server lacks without sending; start over sends every chunk again', async () => {
  const source = folder(small(5));
  const appid = await newGame();
  let first;
  const s1 = spy((kind, st) => { if (kind === 'put' && st.puts.length === 2) first.u.cancel(appid); });
  first = uploader(s1.account, { parallel: 1 });
  await first.u.start(appid, source);
  assert.equal((await first.done(appid)).status, 'cancelled');

  const sc = spy();
  const checker = uploader(sc.account, { parallel: 1 });
  await checker.u.start(appid, source, { mode: 'check' });
  const checked = await checker.done(appid);
  assert.equal(checked.status, 'checked', checked.error);
  assert.equal(sc.puts.length, 0);
  assert.equal(checked.chunks, 5);
  assert.equal(checked.missing, 4);

  const sf = spy();
  const full = uploader(sf.account, { parallel: 1 });
  await full.u.start(appid, source, { mode: 'fresh' });
  assert.equal((await full.done(appid)).status, 'done');
  assert.equal(sf.puts.length, 5);
  await assertStored(appid, source);
});

for (const [when, index] of [['before it is sent', 2], ['after it was sent', 0]]) {
  test(`a source file changed ${when} fails the upload and makes no build`, async () => {
    const source = folder(small(3));
    const s = spy((kind, { puts }) => { if (kind === 'put' && puts.length === 2) fs.writeFileSync(path.join(source, `f${index}.bin`), crypto.randomBytes(150)); });
    const { appid, end } = await upload(source, { a: s.account, extra: { parallel: 1 } });
    assert.deepEqual([end.status, end.error], ['error', CHANGED]);
    assert.deepEqual(builds(appid), []);
  });
}

test('thousands of files with awkward names upload, asking for at most 5000 hashes at once', async () => {
  const long = `${'n'.repeat(196)}.dat`;
  const source = folder({ ...small(2000), 'ünï (x)/ő.dat': 'ő', [long]: 'long' });
  for (let i = 0; i < 3500; i++) fs.writeFileSync(path.join(source, `same${i}.bin`), 'same');
  const s = spy();
  const { appid, end } = await upload(source, { a: s.account });
  assert.equal(end.status, 'done', end.error);
  assert.ok(s.queries.length > 1 && s.queries.every((n) => n <= 5000), String(s.queries));
  assert.equal(s.puts.length, 2003);
  assert.equal(new Set(s.puts).size, 2003);
  const list = await assertStored(appid, source);
  assert.equal(list.files.length, 5502);
  assert.ok(list.files.some((f) => f.path === 'ünï (x)/ő.dat') && list.files.some((f) => f.path === long));
});

test('chunks the server lost before the finish are sent again, once', async () => {
  const source = folder(small(3));
  const appid = await newGame();
  const drop = (hash) => fs.unlinkSync(path.join(depotDir(appid), 'chunks', hash.slice(0, 2), `${hash}.r`));
  const s = spy((kind, { puts, builds }) => { if (kind === 'build' && builds === 1) drop(puts[0]); });
  const { end } = await upload(source, { appid, a: s.account });
  assert.equal(end.status, 'done', end.error);
  assert.deepEqual([s.puts.length, s.puts[3], s.builds], [4, s.puts[0], 2]);
  await assertStored(appid, source);

  const other = await newGame();
  const again = spy((kind) => (kind === 'build' ? { status: 409, data: { error: 'Chunks are missing', missing: [s.puts[0]] } } : undefined));
  const second = await upload(source, { appid: other, a: again.account });
  assert.deepEqual([second.end.status, second.end.error, again.builds], ['error', 'Chunks are missing', 2]);
});

test('network failures and busy answers are retried', async () => {
  const source = folder(small(6));
  const s = spy((kind, { puts }) => {
    if (kind !== 'put') return undefined;
    return puts.length === 2 || puts.length === 3 ? null : puts.length === 5 ? { status: 503, data: {} } : undefined;
  });
  const { appid, events, end } = await upload(source, { a: s.account });
  assert.equal(end.status, 'done', end.error);
  assert.ok(events.some((e) => e.status === 'retrying'));
  await assertStored(appid, source);
});

test('gives up after repeated failures and reports a refusal at once', async () => {
  const source = folder(small(1));
  const dead = await upload(source, { a: spy((kind) => (kind === 'put' ? null : undefined)).account, extra: { attempts: 3 } });
  assert.deepEqual([dead.end.status, dead.end.error], ['error', 'Server is not reachable']);

  const s = spy();
  const none = await upload(source, { appid: 'nodepot', a: s.account });
  assert.deepEqual([none.end.status, none.end.error, s.queries.length], ['error', 'Depot not found', 1]);

  const expired = spy((kind) => (kind === 'put' ? { status: 401, data: {} } : undefined));
  const out = await upload(source, { a: expired.account });
  assert.equal(out.end.error, 'Sign in to the server again, then upload the same folder or archive to continue');
});

test('a game on a missing drive stops the upload on the first answer', async () => {
  const s = spy((kind) => (kind === 'missing' ? { status: 503, data: { success: false, unavailable: true, error: 'Game storage is unavailable' } } : undefined));
  const { end, events } = await upload(folder(small(1)), { a: s.account });
  assert.deepEqual([end.status, end.error, s.queries.length], ['error', 'Game storage is unavailable', 1]);
  assert.ok(!events.some((e) => e.status === 'retrying'));
});

test('a malformed answer about stored chunks is reported as such', async () => {
  const source = folder(small(1));
  const hashOf = (opts) => opts.json.hashes[0];
  const answers = [
    ['put', () => ({})],
    ['put', () => ({ stored: 5 })],
    ['put', () => ({ stored: [100] })],
    ['put', () => ({ stored: [100, 2] })],
    ['missing', () => ({})],
    ['missing', (opts) => ({ have: { [hashOf(opts)]: 5 } })],
    ['missing', (opts) => ({ have: { [hashOf(opts)]: [0, 0] } })],
  ];
  for (const [at, data] of answers) {
    const s = spy((kind, state, p, opts) => (kind === at ? { status: 200, data: { success: true, ...data(opts) } } : undefined));
    const { end } = await upload(source, { a: s.account });
    assert.deepEqual([end.status, end.error, s.builds], ['error', 'Bad answer from the server', 0], `${at} ${data}`);
  }
});

test('data damaged on the way is refused by the server and makes no build', async () => {
  const source = folder(small(1));
  const damaged = {
    status: () => account.status(),
    call: (p, opts) => {
      if (opts.method !== 'PUT') return account.call(p, opts);
      const body = Buffer.from(opts.body);
      body[10] ^= 1;
      return account.call(p, { ...opts, body });
    },
  };
  const { appid, end } = await upload(source, { a: damaged });
  assert.deepEqual([end.status, end.error], ['error', 'The chunk does not match its name']);
  assert.deepEqual(builds(appid), []);
});

test('refuses non-admins, wrong files, empty or linked folders and a second upload for the same game', async () => {
  const source = folder(small(2));
  const { u } = uploader(spy(() => sleep(200)).account);
  const player = { status: () => ({ signedIn: true, role: 'user' }) };
  assert.equal((await uploader(player).u.start('900', source)).error, 'Admin rights required');
  assert.equal((await u.start('../x', source)).error, 'Unknown game');
  assert.equal((await u.start('900', folder({ 'x.exe': 'x' }) + path.sep + 'x.exe')).error, 'Pick a folder or a .rar, .zip or .7z file');
  assert.equal((await u.start('900', path.join(ROOT, 'missing.rar'))).error, 'The folder or file cannot be read');
  assert.equal((await u.start('900', path.join(ROOT, 'missing folder'))).error, 'The folder or file cannot be read');
  assert.equal((await u.start('900', folder({ 'e.rar': '' }) + path.sep + 'e.rar')).error, 'The file is empty');
  assert.equal((await u.start('900', folder({ 'only/empty/': null }))).error, 'The folder is empty');
  const linked = folder(small(1));
  fs.symlinkSync(source, path.join(linked, 'inner'), 'junction');
  assert.equal((await u.start('900', linked)).error, 'folder contains a link: inner');
  fs.unlinkSync(path.join(linked, 'inner'));
  assert.deepEqual(u.list(), []);

  assert.equal((await u.start('900', source)).ok, true);
  assert.equal((await u.start('900', source)).error, 'This game is already uploading');
  assert.equal(u.list()[0].filename, 'My Game (1999)');
  await u.stop();
});

test('what the server would refuse is refused before anything is sent, naming the file', async () => {
  const file = (rel, size = 1) => ({ path: rel, size });
  const problem = (files, dirs = []) => listProblem(files, dirs);
  assert.equal(problem([file('a/b.txt')], ['c']), null);
  assert.equal(problem([file(`${'d/'.repeat(63)}f`)]), null);
  assert.equal(problem([file(`${'d/'.repeat(64)}f`)]), `path is too deep: ${'d/'.repeat(64)}f`);
  for (const ch of ['<', '>', '"', '|', '?', '*', '\u0080', '\u009f']) {
    assert.equal(problem([file(`a${ch}b`)]), `path has a forbidden character: a${ch}b`);
    assert.equal(problem([], [`d${ch}`]), `path has a forbidden character: d${ch}`);
  }
  const many = Array.from({ length: 200001 }, (_, i) => file(`f${i}`, 0));
  assert.equal(problem(many), 'The game has more than 200000 files');
  assert.equal(problem([file('a')], many.map((f) => f.path)), 'The game has more than 200000 folders');
  const wide = Array.from({ length: 2000 }, (_, i) => file(`${'x'.repeat(200)}${i}`, 500 * CHUNK_SIZE));
  assert.equal(problem(wide), 'The file list of this game is larger than 64 MiB');

  const source = folder({ 'bad\u0085name': 'x' });
  assert.equal((await uploader().u.start('900', source)).error, 'path has a forbidden character: bad\u0085name');
});

test('compressed bytes count each chunk once, also the ones the server already had', async () => {
  const same = Buffer.alloc(1000, 7);
  const source = folder({ 'a.bin': same, 'b.bin': same });
  const first = await upload(source);
  const again = await upload(source, { appid: first.appid });
  const depot = (await account.call('/admin/api/depots', { method: 'GET' })).data.depots.find((g) => g.appid === first.appid);
  assert.deepEqual([first.end.stored, again.end.stored], [depot.file_size, depot.file_size]);
});

test('a second upload waits for the first and a cancelled queued one never starts', async () => {
  const [a, b, c] = [await newGame(), await newGame(), await newGame()];
  const gate = Promise.withResolvers();
  const s = spy(async (kind) => { if (kind === 'put') await gate.promise; });
  const { u, events, done } = uploader(s.account, { parallel: 1 });
  assert.deepEqual(await u.start(a, folder(small(2))), { ok: true });
  assert.deepEqual(await u.start(b, folder(small(2))), { ok: true });
  assert.deepEqual(await u.start(c, folder(small(2))), { ok: true });
  assert.equal((await u.start(b, folder(small(2)))).error, 'This game is already in the queue');
  assert.deepEqual(u.list().map((j) => [j.appid, j.status === 'queued']), [[a, false], [b, true], [c, true]]);
  u.cancel(b);
  assert.equal(u.list()[1].status, 'cancelled');
  gate.resolve();
  assert.equal((await done(a)).status, 'done');
  assert.equal((await done(c)).status, 'done');
  assert.ok(!events.some((e) => e.appid === b && e.status === 'uploading'));
  assert.ok(events.findIndex((e) => e.appid === c && e.status === 'uploading') > events.findIndex((e) => e.appid === a && e.status === 'done'));
  u.clearDone();
  assert.deepEqual(u.list(), []);
});

test('publish: true makes the game visible once its upload is done', async () => {
  const appid = await newGame();
  const { u, events } = uploader();
  assert.deepEqual(await u.start(appid, folder(small(1)), { publish: true }), { ok: true });
  await waitFor(() => events.find((e) => e.appid === appid && e.published), 120000);
  const depot = (await account.call('/admin/api/depots', { method: 'GET' })).data.depots.find((g) => g.appid === appid);
  assert.ok(depot.is_active);

  const other = await newGame();
  await u.start(other, folder(small(1)));
  await waitFor(() => u.list().find((j) => j.appid === other && j.status === 'done'), 120000);
  u.clearDone(true);
  assert.deepEqual(u.list().map((j) => j.appid), [other]);
});

test('ignored files stay off the server, also the ones the global rules refuse', async () => {
  const source = folder({ 'game.exe': 'x', 'saves/slot1': 'mine', 'pagefile.sys': 'x', 'config.dll': 'own' });
  const appid = await newGame();
  const { u, done } = uploader();
  assert.deepEqual(await u.start(appid, source, { ignore: ['saves/', 'pagefile.sys', '/config.dll'] }), { ok: true });
  assert.equal((await done(appid)).status, 'done');
  const [build] = builds(appid);
  const list = JSON.parse(fs.readFileSync(path.join(depotDir(appid), `build.${build}.json`)));
  assert.deepEqual([list.files.map((f) => f.path), list.dirs], [['game.exe'], []]);
  assert.deepEqual(await u.start(await newGame(), source, { ignore: ['*'] }), { ok: false, error: 'Everything in this folder is ignored' });
  assert.deepEqual(await u.start(await newGame(), source, { ignore: 'saves' }), { ok: false, error: 'Bad ignore list' });
});
