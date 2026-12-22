'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('original-fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-e2e-data-'));

const { openDb, settingSet } = require('../core/db');
const { createRemote } = require('../net/remote');
const { createServerAccount } = require('../core/serveraccount');
const { createUploader } = require('../game/uploader');
const { createDownloader } = require('../game/downloader');
const { CHUNK_SIZE } = require('../game/chunks');
const { removeTree } = require('../core/saferemove');
const { startRealServer } = require('./helpers/realserver');
const { asarBytes } = require('./helpers/asar');
const { waitFor } = require('./helpers/udp');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-e2e-'));
const SOURCE = path.join(ROOT, 'source');
const GAMES = path.join(ROOT, 'games');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function write(rel, data) {
  const full = path.join(SOURCE, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
}

// relative path -> hash of the contents; folders end in '/'
function tree(root, rel = '', out = {}) {
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const name = rel + entry.name;
    if (entry.isDirectory()) {
      out[`${name}/`] = null;
      tree(root, `${name}/`, out);
    } else out[name] = sha256(fs.readFileSync(path.join(root, name)));
  }
  return out;
}

let server, db, remote, account, uploader, downloader;
const events = [];
const puts = [];
const gets = [];

test.before(async () => {
  server = await startRealServer();
  db = openDb(':memory:');
  settingSet(db, 'session_user_id', 1);
  settingSet(db, 'server_url', server.url);
  settingSet(db, 'download_path', GAMES);
  remote = createRemote({ db, push: null });
  account = createServerAccount({ db, remote });
  assert.deepEqual(await account.register('owner', 'ownerpass'), { ok: true });
  uploader = createUploader({
    account: {
      status: () => account.status(),
      call: (url, opts) => {
        if (opts.method === 'PUT') puts.push(/chunks\/([0-9a-f]{64})/.exec(url)[1]);
        return account.call(url, opts);
      },
    },
    push: { emit: (type, data) => events.push({ type, ...data }) },
    unrarPath: 'unused',
    tmpDir: path.join(ROOT, 'upload-tmp'),
  });
  downloader = createDownloader({
    db,
    remote: {
      ...remote,
      request: (url, opts) => {
        const hash = /action=chunk.*&hash=([0-9a-f]{64})/.exec(url)?.[1];
        if (hash) gets.push(hash);
        return remote.request(url, opts);
      },
    },
    push: null,
    tmpDir: path.join(ROOT, 'download-tmp'),
    dataDir: path.join(ROOT, 'client-data'),
    unrarPath: 'unused',
  });
});

test.after(async () => {
  await downloader.stop();
  await uploader.stop();
  remote.stop();
  await server.stop();
  removeTree(ROOT);
  removeTree(process.env.FUME_DATA_DIR);
});

async function upload() {
  events.length = 0;
  puts.length = 0;
  assert.deepEqual(await uploader.start('e2e', SOURCE), { ok: true });
  const end = await waitFor(() => events.find((e) => ['done', 'error', 'cancelled'].includes(e.status)), 60000);
  assert.equal(end.status, 'done', end.error);
}

async function install() {
  gets.length = 0;
  const { id } = await downloader.enqueue('e2e');
  await downloader.onIdle();
  const row = db.prepare('SELECT * FROM downloads WHERE id = ?').get(id);
  assert.equal(row.status, 'complete', row.error_msg);
  return { row, game: db.prepare("SELECT * FROM games WHERE appid = 'e2e'").get() };
}

test('a folder goes up as a build, installs identically, and an update moves only the changed chunks', async () => {
  const big = Buffer.concat([crypto.randomBytes(CHUNK_SIZE), Buffer.alloc(CHUNK_SIZE), crypto.randomBytes(1000)]);
  write('bin/game.exe', 'MZ first');
  write('data/big.bin', big);
  write('data/empty.dat', '');
  write('data/old.pak', crypto.randomBytes(500));
  write('resources/app.asar', asarBytes());
  fs.mkdirSync(path.join(SOURCE, 'saves', 'slot one'), { recursive: true });
  await account.call('/admin/api/depots', { method: 'POST', json: { appid: 'e2e', name: 'End To End', is_active: 0 } });
  await upload();
  const first = new Set(puts);
  assert.equal(first.size, 6);
  const published = await account.call('/admin/api/depots/e2e', { method: 'PUT', json: { is_active: 1 } });
  assert.equal(published.data.success, true);

  const one = await install();
  const installRoot = one.game.install_path;
  assert.equal(path.dirname(installRoot), GAMES);
  assert.deepEqual(tree(installRoot), tree(SOURCE));
  assert.deepEqual([...gets].sort(), [...first].sort());
  assert.match(one.game.build_id, /^[0-9a-f]{64}$/);
  assert.equal(one.game.incomplete, 0);

  const changedChunk = crypto.randomBytes(CHUNK_SIZE);
  changedChunk.copy(big, CHUNK_SIZE);
  write('data/big.bin', big);
  write('data/new.pak', 'brand new');
  fs.rmSync(path.join(SOURCE, 'data', 'old.pak'));
  await upload();
  const changed = [sha256(changedChunk), sha256(Buffer.from('brand new'))].sort();
  assert.deepEqual([...puts].sort(), changed);

  const two = await install();
  assert.deepEqual([...gets].sort(), changed);
  assert.deepEqual(tree(installRoot), tree(SOURCE));
  assert.notEqual(two.game.build_id, one.game.build_id);
  assert.ok(two.row.total_bytes <= CHUNK_SIZE + 100, `${two.row.total_bytes} bytes for one changed chunk`);
});
