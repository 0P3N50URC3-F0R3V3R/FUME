'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-dl-data-'));

const { openDb, settingSet } = require('../core/db');
const { createRemote } = require('../net/remote');
const { createDownloader } = require('../game/downloader');
const { createLauncher } = require('../game/launcher');
const { FIXTURE_GBE } = require('../scripts/lib/gbe-cases');
const { startDlServer, sha256 } = require('./helpers/dl-server');
const { fakePush, waitFor } = require('./helpers/fake-server');
const { mk, fakeRemote } = require('./helpers/harness');

class StubWs {
  on() {}
  terminate() {}
}

const bytes = (n, seed = 1) => Buffer.alloc(n).map((_, i) => (i * 31 + seed) & 0xff);
const instant = async () => {};
const json = (o, status = 200) => new Response(JSON.stringify(o), { status });
const roomy = async () => ({ bavail: 1e12, bsize: 1 });

async function mkEnv(t, depots, { settings = {}, extractFn, installStepsFn, statfs = roomy, sleep = instant, stallMs, now } = {}) {
  const srv = await startDlServer(depots);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-dl-'));
  const tmpDir = path.join(root, 'tmp');
  const dlRoot = path.join(root, 'games');
  const db = openDb(':memory:');
  settingSet(db, 'server_url', srv.url);
  settingSet(db, 'download_path', dlRoot);
  settingSet(db, 'auto_resume', '0');
  for (const [k, v] of Object.entries(settings)) settingSet(db, k, v);
  const push = fakePush();
  const remote = createRemote({ db, push, WebSocketImpl: StubWs, intervals: { reconnect: 3.6e6, handshake: 500, store: 3.6e6, news: 3.6e6 } });
  const extracted = [];
  const defaultExtract = async (unrar, archive, dest, onPct, opts) => {
    extracted.push({ unrar, archive, dest, sha: sha256(fs.readFileSync(archive)), archiveExists: fs.existsSync(archive), signal: !!(opts && opts.signal) });
    fs.mkdirSync(path.join(dest, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dest, 'a.exe'), 'a');
    fs.writeFileSync(path.join(dest, 'setup.exe'), 's');
    fs.writeFileSync(path.join(dest, 'bin', 'real.exe'), 'r');
    onPct(100);
  };
  const made = [];
  const make = () => {
    const d = createDownloader({ db, remote, push, tmpDir, dataDir: path.join(root, 'data'), unrarPath: 'UNRAR', extractFn: extractFn || defaultExtract, installStepsFn, statfs, sleep, stallMs, now, parallel: 4 });
    made.push(d);
    return d;
  };
  const dl = make();
  t.after(async () => {
    await Promise.all(made.map((d) => d.stop()));
    remote.stop();
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const row = (id) => db.prepare('SELECT * FROM downloads WHERE id = ?').get(id);
  return { srv, root, tmpDir, dlRoot, db, push, remote, dl, make, extracted, row, part: (appid) => path.join(tmpDir, `${appid}.part`) };
}

test('while extracting, the percent of the extractor is the progress', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let seen = false;
  const extractFn = async (u, a, d, onPct) => { onPct(37); seen = true; await gate; };
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(5000) } }, { extractFn });
  const { id } = await e.dl.enqueue('g1');
  assert.ok(await waitFor(() => seen));
  assert.deepEqual(e.dl.phaseState(id), { name: 'extracting', pct: 37 });
  release();
  await e.dl.onIdle();
  assert.equal(e.dl.phaseState(id), null);
});

test('the taskbar progress is that of the running download only, one game after the other', async (t) => {
  const gates = [];
  const extractFn = (u, a, d, onPct) => new Promise((r) => { onPct(37 + gates.length); gates.push(r); });
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(5000) }, g2: { name: 'H', file: bytes(5000) } }, { extractFn });
  assert.equal(e.dl.progress(), -1);
  await e.dl.enqueue('g1');
  await e.dl.enqueue('g2');
  assert.ok(await waitFor(() => gates.length === 1));
  assert.equal(e.dl.progress(), 0.37);
  gates[0]();
  assert.ok(await waitFor(() => gates.length === 2));
  assert.equal(e.dl.progress(), 0.38);
  gates[1]();
  await e.dl.onIdle();
  assert.equal(e.dl.progress(), -1);
});

test('happy path: download, verify, extract, register game with manifest exe, notify, remove .part', async (t) => {
  const file = bytes(200_000);
  const e = await mkEnv(t, {
    g1: {
      name: 'Game One',
      version: '1.2.3',
      file,
      manifest: { launch_commands: [{ exe_path: '', exe_name: 'a.exe' }, { primary: true, exe_path: '/bin/', exe_name: 'real.exe' }] },
    },
  });
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  const r = e.row(id);
  assert.equal(r.status, 'complete', r.error_msg);
  assert.equal(r.total_bytes, file.length);
  assert.equal(r.downloaded_bytes, file.length);
  assert.ok(r.finished_at);
  assert.equal(e.extracted.length, 1);
  assert.equal(e.extracted[0].sha, sha256(file));
  assert.equal(e.extracted[0].unrar, 'UNRAR');
  const install = path.join(e.dlRoot, 'Game_One_g1');
  assert.equal(e.extracted[0].dest, install);
  assert.equal(fs.existsSync(e.part('g1')), false);
  const g = e.db.prepare('SELECT * FROM games WHERE appid = ?').get('g1');
  assert.equal(g.name, 'Game One');
  assert.equal(g.install_path, install);
  assert.equal(g.exe_path, path.join(install, 'bin', 'real.exe'));
  assert.equal(g.version, '1.2.3');
  assert.equal(g.server_appid, 'g1');
  assert.equal(g.update_available, 0);
  const stored = JSON.parse(g.manifest_json);
  assert.equal(stored.version, '1.2.3');
  assert.equal(stored.appid, 'g1');
  assert.ok(Array.isArray(stored.launch_commands));
  assert.ok(g.install_date > 0);
  const n = e.db.prepare("SELECT * FROM notifications WHERE type = 'download_complete'").all();
  assert.equal(n.length, 1);
  assert.deepEqual(JSON.parse(n[0].data_json), { name: 'Game One', appid: 'g1', path: install });
  const ev = e.push.events.find((x) => x.type === 'notification');
  assert.equal(ev.data.type, 'download_complete');
  assert.equal(ev.data.id, n[0].id);
  assert.equal(e.srv.downloads()[0].range, undefined);
});

test('exe falls back to first non-installer exe when launch_commands are missing or absent on disk', async (t) => {
  const e = await mkEnv(t, {
    g1: { name: 'G', file: bytes(1000) },
    g2: { name: 'H', file: bytes(1000), manifest: { launch_commands: [{ primary: true, exe_path: '', exe_name: 'ghost.exe' }] } },
  });
  const a = await e.dl.enqueue('g1');
  const b = await e.dl.enqueue('g2');
  await e.dl.onIdle();
  assert.equal(e.row(a.id).status, 'complete');
  assert.equal(e.row(b.id).status, 'complete');
  for (const [appid, name] of [['g1', 'G'], ['g2', 'H']]) {
    const g = e.db.prepare('SELECT * FROM games WHERE appid = ?').get(appid);
    assert.equal(g.exe_path, path.join(e.dlRoot, `${name}_${appid}`, 'a.exe'));
  }
});

test('resume after a dropped connection sends Range and the result is byte-identical', async (t) => {
  const file = bytes(300_000, 5);
  const e = await mkEnv(t, { g1: { name: 'G', file, dropAfter: 100_000 } });
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  const dls = e.srv.downloads();
  assert.equal(dls.length, 2);
  assert.equal(dls[0].range, undefined);
  const m = /^bytes=(\d+)-$/.exec(dls[1].range);
  assert.ok(m, `range header: ${dls[1].range}`);
  assert.ok(Number(m[1]) > 0 && Number(m[1]) <= 100_000);
  assert.equal(e.extracted[0].sha, sha256(file));
});

test('server answering 200 to a Range request restarts the file from zero', async (t) => {
  const file = bytes(120_000, 9);
  const e = await mkEnv(t, { g1: { name: 'G', file, ignoreRange: true, dropAfter: 40_000 } });
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.ok(e.srv.downloads()[1].range);
  assert.equal(e.extracted[0].sha, sha256(file));
});

test('416 with a complete .part skips straight to verify; stale oversized .part restarts', async (t) => {
  const file = bytes(50_000, 3);
  const e = await mkEnv(t, { g1: { name: 'G', file }, g2: { name: 'H', file } });
  const a = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(a.id).status, 'complete');

  await e.dl.stop();
  const dl2 = e.make();
  fs.mkdirSync(e.tmpDir, { recursive: true });
  const id = Number(e.db.prepare("INSERT INTO downloads (appid, game_name, total_bytes, status) VALUES ('g2','H',50000,'queued')").run().lastInsertRowid);
  fs.writeFileSync(e.part('g2'), file);
  const before = e.srv.downloadHits;
  await dl2.resumePending();
  await dl2.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.equal(e.srv.downloadHits, before);

  const id2 = Number(e.db.prepare("INSERT INTO downloads (appid, game_name, total_bytes, status) VALUES ('g2','H',50000,'queued')").run().lastInsertRowid);
  fs.writeFileSync(e.part('g2'), Buffer.concat([file, file]));
  await dl2.resumePending();
  await dl2.onIdle();
  assert.equal(e.row(id2).status, 'complete', e.row(id2).error_msg);
  assert.equal(e.srv.downloadHits, before + 1);
  assert.equal(e.srv.downloads().at(-1).range, undefined);
  await dl2.stop();
});

test('checksum mismatch: part deleted, whole download retried once, then error', async (t) => {
  const file = bytes(60_000, 2);
  const e = await mkEnv(t, {
    ok: { name: 'Ok', file, badFirst: true },
    bad: { name: 'Bad', file, manifest: { sha256: 'a'.repeat(64) } },
  });
  const a = await e.dl.enqueue('ok');
  await e.dl.onIdle();
  assert.equal(e.row(a.id).status, 'complete', e.row(a.id).error_msg);
  assert.equal(e.srv.downloadHits, 2);
  assert.equal(e.srv.downloads()[1].range, undefined);

  const b = await e.dl.enqueue('bad');
  await e.dl.onIdle();
  assert.equal(e.row(b.id).status, 'error');
  assert.equal(e.row(b.id).error_msg, 'Checksum mismatch');
  assert.equal(e.srv.downloadHits, 4);
  assert.equal(fs.existsSync(e.part('bad')), false);
  assert.equal(e.extracted.length, 1);
  assert.equal(e.db.prepare("SELECT COUNT(*) c FROM games WHERE appid='bad'").get().c, 0);
});

test('sha256 comparison is case-insensitive; missing sha256 skips verification', async (t) => {
  const file = bytes(10_000, 4);
  const e = await mkEnv(t, {
    up: { name: 'Up', file, manifest: { sha256: sha256(file).toUpperCase() } },
    none: { name: 'None', file, manifest: { sha256: null } },
  });
  const a = await e.dl.enqueue('up');
  const b = await e.dl.enqueue('none');
  await e.dl.onIdle();
  assert.equal(e.row(a.id).status, 'complete', e.row(a.id).error_msg);
  assert.equal(e.row(b.id).status, 'complete', e.row(b.id).error_msg);
});

test('free-space shortage errors before any download request', async (t) => {
  const file = bytes(10_000);
  const e = await mkEnv(t, { g1: { name: 'G', file } }, { statfs: async () => ({ bavail: 15_000, bsize: 1 }) });
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  const r = e.row(id);
  assert.equal(r.status, 'error');
  assert.match(r.error_msg, /^Not enough disk space: need \d+ bytes, free 15000$/);
  assert.equal(e.srv.downloadHits, 0);
  assert.equal(e.extracted.length, 0);
});

test('free space on a shared drive: needs 2x size plus the remaining bytes', async (t) => {
  const file = bytes(10_000);
  const low = await mkEnv(t, { g1: { name: 'G', file } }, { statfs: async () => ({ bavail: 29_999, bsize: 1 }) });
  const a = await low.dl.enqueue('g1');
  await low.dl.onIdle();
  assert.equal(low.row(a.id).error_msg, 'Not enough disk space: need 30000 bytes, free 29999');
  const ok = await mkEnv(t, { g1: { name: 'G', file } }, { statfs: async () => ({ bavail: 30_000, bsize: 1 }) });
  const b = await ok.dl.enqueue('g1');
  await ok.dl.onIdle();
  assert.equal(ok.row(b.id).status, 'complete', ok.row(b.id).error_msg);
});

test('forbidden download_path: error before the download endpoint is touched', async (t) => {
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(1000) } }, { settings: { download_path: process.env.SystemRoot || 'C:\\Windows' } });
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  const r = e.row(id);
  assert.equal(r.status, 'error');
  assert.equal(r.error_msg, `Download path not allowed: ${process.env.SystemRoot || 'C:\\Windows'}`);
  assert.equal(e.srv.downloadHits, 0);
  assert.equal(e.srv.manifestHits, 1);
});

test('path edited to a system dir after enqueue is still refused when the download starts', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(100_000), gate }, g2: { name: 'H', file: bytes(1000) } });
  const a = await e.dl.enqueue('g1');
  const b = await e.dl.enqueue('g2');
  assert.equal(e.row(b.id).status, 'queued');
  settingSet(e.db, 'download_path', 'C:\\');
  release();
  await e.dl.onIdle();
  assert.equal(e.row(a.id).status, 'complete', e.row(a.id).error_msg);
  assert.equal(e.row(b.id).status, 'error');
  assert.match(e.row(b.id).error_msg, /^Download path not allowed/);
  assert.equal(e.srv.downloadHits, 1);
});

test('network errors: gives up after 9 consecutive failures with the 1..30 s backoff schedule, keeping the .part', async (t) => {
  const sleeps = [];
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(100_000), dropAfter: 10_000, refuseAfterDrop: Infinity } }, { sleep: async (ms) => { sleeps.push(ms); } });
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'error');
  assert.match(e.row(id).error_msg, /^Download failed:/);
  assert.deepEqual(sleeps, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.equal(e.srv.downloadHits, 9);
  assert.ok(fs.statSync(e.part('g1')).size > 0, 'part kept on network failure');
});

test('a ~10 s outage mid-download resumes at the same Range offset and completes byte-identically', async (t) => {
  const sleeps = [];
  const file = bytes(300_000, 11);
  const e = await mkEnv(t, { g1: { name: 'G', file, dropAfter: 100_000, refuseAfterDrop: 6 } }, { sleep: async (ms) => { sleeps.push(ms); } });
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  const dls = e.srv.downloads();
  assert.equal(dls.length, 8);
  assert.equal(dls[0].range, undefined);
  assert.match(dls[1].range, /^bytes=\d+-$/);
  for (const r of dls.slice(2)) assert.equal(r.range, dls[1].range);
  assert.deepEqual(sleeps, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  assert.equal(e.extracted[0].sha, sha256(file));
});

test('retry budget refills after progress: 12 drops each followed by progress still complete', async (t) => {
  const sleeps = [];
  const file = bytes(200_000, 12);
  const e = await mkEnv(t, { g1: { name: 'G', file, dropPlan: Array(12).fill(8000) } }, { sleep: async (ms) => { sleeps.push(ms); } });
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.equal(sleeps.length, 12);
  assert.ok(sleeps.every((ms) => ms === 1000));
  assert.equal(e.extracted[0].sha, sha256(file));
});

test('HTTP 404 from the download endpoint is fatal (no retry) and keeps the .part', async (t) => {
  const sleeps = [];
  const e = await mkEnv(t, {}, { sleep: async (ms) => { sleeps.push(ms); } });
  const remote = {
    request: (p, o) => (p.includes('action=manifest') ? Promise.resolve(json({ success: true, appid: 'g3', name: 'X', size: 10, sha256: null })) : e.remote.request(p, o)),
  };
  const dl = createDownloader({ db: e.db, remote, push: e.push, tmpDir: e.tmpDir, unrarPath: 'U', extractFn: async () => {}, sleep: async (ms) => { sleeps.push(ms); }, statfs: roomy });
  fs.mkdirSync(e.tmpDir, { recursive: true });
  fs.writeFileSync(e.part('g3'), 'abc');
  const r = await dl.enqueue('g3');
  await dl.onIdle();
  assert.equal(e.row(r.id).error_msg, 'Download failed: HTTP 404');
  assert.equal(e.srv.downloads().length, 1);
  assert.deepEqual(sleeps, []);
  assert.equal(fs.existsSync(e.part('g3')), true);
  await dl.stop();
});

test('a fresh manifest with the same file replaces the stored one and keeps the .part', async (t) => {
  const file = bytes(20_000, 21);
  const steps = [{ exe: 'setup.exe', args: '/new' }];
  const launch = [{ primary: true, exe_name: 'new.exe' }];
  let e;
  const seen = [];
  const extractFn = async () => {
    seen.push({ part: fs.existsSync(e.part('g1')), stored: JSON.parse(e.db.prepare('SELECT manifest_json m FROM downloads').get().m) });
    throw new Error('stop here');
  };
  e = await mkEnv(t, { g1: { name: 'G', file, manifest: { install_steps: steps, launch_commands: launch } } }, { extractFn });
  const stale = { success: true, appid: 'g1', name: 'G', version: '1.0', size: file.length, sha256: sha256(file), install_steps: [], launch_commands: [] };
  fs.mkdirSync(e.tmpDir, { recursive: true });
  fs.writeFileSync(e.part('g1'), file);
  e.db.prepare("INSERT INTO downloads (appid, game_name, total_bytes, status, manifest_json) VALUES ('g1','G',?, 'extracting', ?)").run(file.length, JSON.stringify(stale));
  await e.dl.resumePending();
  await e.dl.onIdle();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].part, true);
  assert.deepEqual(seen[0].stored.install_steps, steps);
  assert.deepEqual(seen[0].stored.launch_commands, launch);
  assert.equal(e.srv.downloads().length, 0, 'the complete .part was reused');
});

test('stored manifest + complete .part: server unreachable at startup still verifies, extracts and registers', async (t) => {
  const file = bytes(30_000, 13);
  const e = await mkEnv(t, { g1: { name: 'G', file } });
  const manifest = { success: true, appid: 'g1', name: 'G', version: '3.0', size: file.length, sha256: sha256(file), launch_commands: [] };
  fs.mkdirSync(e.tmpDir, { recursive: true });
  fs.writeFileSync(e.part('g1'), file);
  const id = Number(e.db.prepare("INSERT INTO downloads (appid, game_name, total_bytes, status, manifest_json) VALUES ('g1','G',?, 'extracting', ?)").run(file.length, JSON.stringify(manifest)).lastInsertRowid);
  const sleeps = [];
  const offline = { request: async () => null, get: async () => null, getBuffer: async () => null, url: () => 'http://down.invalid' };
  const extractFn = async (u, a, d) => {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'x.exe'), 'x');
  };
  const dl = createDownloader({ db: e.db, remote: offline, push: e.push, tmpDir: e.tmpDir, unrarPath: 'U', extractFn, sleep: async (ms) => { sleeps.push(ms); }, statfs: roomy });
  await dl.resumePending();
  await dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.equal(e.db.prepare("SELECT version FROM games WHERE appid='g1'").get().version, '3.0');
  assert.equal(fs.existsSync(e.part('g1')), false);
  assert.deepEqual(sleeps, []);
  await dl.stop();
});

test('no stored manifest and unreachable server: transient retries, then error and the .part is kept', async (t) => {
  const e = await mkEnv(t, {});
  const sleeps = [];
  const offline = { request: async () => null };
  const dl = createDownloader({ db: e.db, remote: offline, push: e.push, tmpDir: e.tmpDir, unrarPath: 'U', extractFn: async () => {}, sleep: async (ms) => { sleeps.push(ms); }, statfs: roomy });
  fs.mkdirSync(e.tmpDir, { recursive: true });
  fs.writeFileSync(e.part('g1'), 'partial');
  const id = Number(e.db.prepare("INSERT INTO downloads (appid, game_name, status) VALUES ('g1','G','downloading')").run().lastInsertRowid);
  await dl.resumePending();
  await dl.onIdle();
  assert.equal(e.row(id).status, 'error');
  assert.equal(e.row(id).error_msg, 'Cannot reach server (0)');
  assert.deepEqual(sleeps, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.equal(fs.readFileSync(e.part('g1'), 'utf8'), 'partial');
  await dl.stop();
});

test('with auto resume the unreachable server is waited out: the wait stays at 30 s and the download goes on when it is back', async (t) => {
  const file = bytes(20_000, 15);
  const e = await mkEnv(t, { g1: { name: 'G', file } }, { settings: { auto_resume: '1' } });
  const sleeps = [];
  let down = 12;
  const real = createRemote({ db: e.db, push: e.push, WebSocketImpl: StubWs, intervals: { reconnect: 3.6e6, handshake: 500, store: 3.6e6, news: 3.6e6 } });
  const flaky = { ...real, request: async (...a) => (down-- > 0 ? null : real.request(...a)) };
  const dl = createDownloader({ db: e.db, remote: flaky, push: e.push, tmpDir: e.tmpDir, unrarPath: 'U', extractFn: async () => {}, sleep: async (ms) => { sleeps.push(ms); }, statfs: roomy });
  fs.mkdirSync(e.tmpDir, { recursive: true });
  const id = Number(e.db.prepare("INSERT INTO downloads (appid, game_name, status) VALUES ('g1','G','queued')").run().lastInsertRowid);
  await dl.resumePending();
  await dl.onIdle();
  assert.notEqual(e.row(id).status, 'error');
  assert.ok(sleeps.length >= 12);
  assert.ok(sleeps.slice(8).every((ms) => ms === 30000));
  await dl.stop();
});

test('server 404 manifest is fatal in run (no retry); changed sha256 drops the stale .part', async (t) => {
  const e = await mkEnv(t, {});
  const sleeps = [];
  fs.mkdirSync(e.tmpDir, { recursive: true });
  const gone = { request: async () => new Response('{}', { status: 404 }) };
  const dl = createDownloader({ db: e.db, remote: gone, push: e.push, tmpDir: e.tmpDir, unrarPath: 'U', extractFn: async () => {}, sleep: async (ms) => { sleeps.push(ms); }, statfs: roomy });
  fs.writeFileSync(e.part('g1'), 'partial');
  const id = Number(e.db.prepare("INSERT INTO downloads (appid, game_name, status) VALUES ('g1','G','queued')").run().lastInsertRowid);
  await dl.resumePending();
  await dl.onIdle();
  assert.equal(e.row(id).status, 'error');
  assert.equal(e.row(id).error_msg, 'Depot not found on server');
  assert.deepEqual(sleeps, []);
  assert.equal(fs.existsSync(e.part('g1')), true);
  await dl.stop();

  const file = bytes(20_000, 14);
  const e2 = await mkEnv(t, { g1: { name: 'G', file } });
  fs.mkdirSync(e2.tmpDir, { recursive: true });
  fs.writeFileSync(e2.part('g1'), Buffer.alloc(5000, 1));
  const old = { success: true, appid: 'g1', name: 'G', size: file.length, sha256: 'b'.repeat(64) };
  const id2 = Number(e2.db.prepare("INSERT INTO downloads (appid, game_name, status, manifest_json) VALUES ('g1','G','queued',?)").run(JSON.stringify(old)).lastInsertRowid);
  await e2.dl.resumePending();
  await e2.dl.onIdle();
  assert.equal(e2.row(id2).status, 'complete', e2.row(id2).error_msg);
  assert.equal(e2.srv.downloads()[0].range, undefined);
  assert.equal(JSON.parse(e2.row(id2).manifest_json).sha256, sha256(file));
});

test('re-enqueue after an error adopts the existing .part and resumes by Range', async (t) => {
  const file = bytes(100_000, 15);
  const e = await mkEnv(t, { g1: { name: 'G', file, dropAfter: 20_000, refuseAfterDrop: Infinity } }, { sleep: instant });
  const a = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(a.id).status, 'error');
  const have = fs.statSync(e.part('g1')).size;
  assert.ok(have > 0);
  e.srv.depots.g1.refuse = 0;
  e.srv.depots.g1.refuseAfterDrop = 0;
  const b = await e.dl.enqueue('g1');
  assert.notEqual(a.id, b.id);
  await e.dl.onIdle();
  assert.equal(e.row(b.id).status, 'complete', e.row(b.id).error_msg);
  assert.equal(e.srv.downloads().at(-1).range, `bytes=${have}-`);
  assert.equal(e.extracted[0].sha, sha256(file));
});

test('.part is kept for disk-space and path errors; deleted on cancel', async (t) => {
  const file = bytes(10_000, 16);
  const e = await mkEnv(t, { g1: { name: 'G', file } }, { statfs: async () => ({ bavail: 100, bsize: 1 }) });
  fs.mkdirSync(e.tmpDir, { recursive: true });
  fs.writeFileSync(e.part('g1'), file.subarray(0, 100));
  const a = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.match(e.row(a.id).error_msg, /^Not enough disk space/);
  assert.equal(fs.statSync(e.part('g1')).size, 100);
  settingSet(e.db, 'download_path', process.env.SystemRoot || 'C:\\Windows');
  const b = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.match(e.row(b.id).error_msg, /^Download path not allowed/);
  assert.equal(fs.statSync(e.part('g1')).size, 100);
  const pid = Number(e.db.prepare("INSERT INTO downloads (appid, game_name, status) VALUES ('g1','G','paused')").run().lastInsertRowid);
  e.dl.cancel(pid);
  assert.equal(e.row(pid).status, 'canceled');
  assert.equal(fs.existsSync(e.part('g1')), false);
});

test('extract failure -> error status with message, part removed, no game row', async (t) => {
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(5000) } }, { extractFn: async () => { throw new Error('unrar failed (exit 3): CRC failed'); } });
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'error');
  assert.equal(e.row(id).error_msg, 'unrar failed (exit 3): CRC failed');
  assert.equal(fs.existsSync(e.part('g1')), true, 'part kept on extraction failure');
  assert.equal(e.db.prepare('SELECT COUNT(*) c FROM games').get().c, 0);
});

test('pause keeps the .part, resume continues with Range; cancel deletes the .part', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const file = bytes(200_000, 6);
  const e = await mkEnv(t, { g1: { name: 'G', file, gate, chunk: 16 * 1024 }, g2: { name: 'H', file: bytes(100_000, 7), gate, chunk: 16 * 1024 } });
  const a = await e.dl.enqueue('g1');
  // The byte counter runs ahead of the disk, so wait for the file itself.
  assert.ok(await waitFor(() => e.row(a.id).downloaded_bytes > 0 && fs.existsSync(e.part('g1')) && fs.statSync(e.part('g1')).size > 0));
  e.dl.pause(a.id);
  assert.ok(await waitFor(() => e.row(a.id).status === 'paused'));
  const partSize = fs.statSync(e.part('g1')).size;
  assert.ok(partSize > 0 && partSize < file.length);
  release();
  e.dl.resume(a.id);
  await e.dl.onIdle();
  assert.equal(e.row(a.id).status, 'complete', e.row(a.id).error_msg);
  assert.equal(e.srv.downloads()[1].range, `bytes=${partSize}-`);
  assert.equal(e.extracted[0].sha, sha256(file));

  let release2;
  e.srv.depots.g2.gate = new Promise((r) => { release2 = r; });
  const b = await e.dl.enqueue('g2');
  assert.ok(await waitFor(() => e.row(b.id).downloaded_bytes > 0 && fs.existsSync(e.part('g2'))));
  e.dl.cancel(b.id);
  assert.ok(await waitFor(() => e.row(b.id).status === 'canceled'));
  assert.equal(fs.existsSync(e.part('g2')), false);
  release2();
  await e.dl.onIdle();
  assert.equal(e.db.prepare("SELECT COUNT(*) c FROM games WHERE appid='g2'").get().c, 0);
});

test('queued downloads can be paused, resumed and canceled before they start', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const e = await mkEnv(t, {
    a: { name: 'A', file: bytes(100_000), gate }, b: { name: 'B', file: bytes(1000) }, c: { name: 'C', file: bytes(1000) },
  });
  const a = await e.dl.enqueue('a');
  const b = await e.dl.enqueue('b');
  const c = await e.dl.enqueue('c');
  assert.equal(e.row(b.id).status, 'queued');
  e.dl.pause(b.id);
  e.dl.cancel(c.id);
  assert.equal(e.row(b.id).status, 'paused');
  assert.equal(e.row(c.id).status, 'canceled');
  release();
  await e.dl.onIdle();
  assert.equal(e.row(a.id).status, 'complete');
  assert.equal(e.row(b.id).status, 'paused');
  e.dl.resume(b.id);
  await e.dl.onIdle();
  assert.equal(e.row(b.id).status, 'complete');
  assert.equal(e.row(c.id).status, 'canceled');
});

for (const [stored, settings] of [['4 stored by an old database', { max_simultaneous_dl: '4' }], ['no setting', {}]]) test(`one game downloads at a time (${stored})`, async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const mkd = (n) => ({ name: n, file: bytes(100_000), gate });
  const e = await mkEnv(t, { a: mkd('A'), b: mkd('B'), c: mkd('C') }, { settings });
  const ids = [];
  for (const k of ['a', 'b', 'c']) ids.push((await e.dl.enqueue(k)).id);
  assert.ok(await waitFor(() => e.srv.active === 1));
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(ids.map((i) => e.row(i).status), ['downloading', 'queued', 'queued']);
  release();
  await e.dl.onIdle();
  assert.deepEqual(ids.map((i) => e.row(i).status), ['complete', 'complete', 'complete']);
  assert.equal(e.srv.maxActive, 1);
});

test('resumePending after "restart": downloading rows resume with Range; paused/error/complete untouched', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const file = bytes(200_000, 8);
  const e = await mkEnv(t, { g1: { name: 'G', file, gate } });
  const { id } = await e.dl.enqueue('g1');
  // Progress is counted before it reaches the disk, and the resume offset is what is on disk.
  assert.ok(await waitFor(() => e.row(id).downloaded_bytes > 0 && fs.existsSync(e.part('g1')) && fs.statSync(e.part('g1')).size > 0));
  await e.dl.stop(); // the .part is only final once the aborted job's write stream has closed
  assert.ok(await waitFor(() => e.srv.active === 0));
  assert.equal(e.row(id).status, 'downloading');
  const partSize = fs.statSync(e.part('g1')).size;
  release();

  const keep = ['paused', 'error', 'complete', 'canceled'].map((s) =>
    Number(e.db.prepare('INSERT INTO downloads (appid, game_name, status) VALUES (?,?,?)').run('x' + s, s, s).lastInsertRowid)
  );
  const dl2 = e.make();
  await dl2.resumePending();
  await dl2.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.equal(e.srv.downloads().at(-1).range, `bytes=${partSize}-`);
  assert.deepEqual(keep.map((k) => e.row(k).status), ['paused', 'error', 'complete', 'canceled']);
  await dl2.stop();
});

test('stop() aborts synchronously and resolves only after the running jobs have settled', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let signal;
  const extractFn = async (u, a, d, onPct, opts) => {
    signal = opts.signal;
    await gate;
  };
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(1000) } }, { extractFn });
  await e.dl.enqueue('g1');
  assert.ok(await waitFor(() => signal !== undefined));
  let settled = false;
  const stopping = e.dl.stop().then(() => { settled = true; });
  assert.equal(signal.aborted, true, 'abort is synchronous');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(settled, false, 'the job is still unwinding');
  release();
  await stopping;
  await e.dl.stop();
});

test('resumePending: extracting row with .part re-extracts; without .part is Interrupted', async (t) => {
  const file = bytes(20_000, 1);
  const e = await mkEnv(t, { g1: { name: 'G', file } });
  fs.mkdirSync(e.tmpDir, { recursive: true });
  const withPart = Number(e.db.prepare("INSERT INTO downloads (appid, game_name, total_bytes, status) VALUES ('g1','G',20000,'extracting')").run().lastInsertRowid);
  fs.writeFileSync(e.part('g1'), file);
  const noPart = Number(e.db.prepare("INSERT INTO downloads (appid, game_name, total_bytes, status) VALUES ('g2','G',20000,'extracting')").run().lastInsertRowid);
  await e.dl.resumePending();
  await e.dl.onIdle();
  assert.equal(e.row(withPart).status, 'complete', e.row(withPart).error_msg);
  assert.equal(e.srv.downloadHits, 0);
  assert.equal(e.row(noPart).status, 'error');
  assert.equal(e.row(noPart).error_msg, 'Interrupted');
});

test('progress rows are throttled by bytes/time (injected clock)', async (t) => {
  const file = bytes(64 * 1024 * 3, 2);
  const e = await mkEnv(t, { g1: { name: 'G', file, chunk: 16 * 1024 } });
  const writes = [];
  const clock = 0;
  const dl = createDownloader({
    db: e.db, remote: e.remote, push: e.push, tmpDir: e.tmpDir, unrarPath: 'U', extractFn: async () => {}, sleep: instant, statfs: roomy, now: () => clock,
  });
  const orig = e.db.prepare.bind(e.db);
  e.db.prepare = (sql) => {
    const st = orig(sql);
    if (/SET downloaded_bytes = @downloaded_bytes WHERE/.test(sql)) {
      const run = st.run.bind(st);
      st.run = (...a) => { writes.push(a[0].downloaded_bytes); return run(...a); };
    }
    return st;
  };
  const { id } = await dl.enqueue('g1');
  await dl.onIdle();
  assert.equal(e.row(id).status, 'complete');
  assert.deepEqual(writes, [file.length]);
  await dl.stop();
});

// ---- API layer ---------------------------------------------------------------------------

const MANIFEST = '/api.php?action=manifest&appid=g1';
const okManifest = { success: true, appid: 'g1', name: 'Game', size: 10, sha256: null, launch_commands: [] };

function mkApi(routes) {
  const request = (p) => {
    if (!(p in routes)) return new Promise(() => {});
    const v = routes[p];
    if (v === null) return Promise.resolve(null);
    if (typeof v === 'string') return Promise.resolve(new Response(v));
    if (v.__status) return Promise.resolve(new Response('{}', { status: v.__status }));
    return Promise.resolve(json(v));
  };
  const remote = { ...fakeRemote({ routes: {} }), request };
  const services = { remote };
  const t = mk({ services });
  const dl = createDownloader({ db: t.db, remote, push: fakePush(), tmpDir: path.join(os.tmpdir(), 'fume-api-dl'), unrarPath: 'U', extractFn: async () => {}, statfs: roomy });
  services.downloader = dl;
  return { ...t, dl };
}

test('api/download: method, auth, missing appid', async () => {
  const anon = mk({ session: false });
  assert.equal((await anon.call('POST', '/api/download.php', { appid: 'x' })).status, 401);
  const t = mkApi({});
  let res = await t.call('GET', '/api/download.php');
  assert.equal(res.status, 405);
  assert.deepEqual(await res.json(), { success: false, error: 'POST required' });
  res = await t.call('POST', '/api/download.php', { appid: '  ' });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { success: false, error: 'Missing appid' });
  t.dl.stop();
});

test('api/download: manifest error mapping', async () => {
  const cases = [
    [null, 502, 'Cannot reach server (0)'],
    ['garbage', 502, 'Invalid depot manifest from server'],
    [{ success: false }, 502, 'Invalid depot manifest from server'],
    [{ success: true }, 404, 'Depot not found on server'],
    [{ __status: 404 }, 404, 'Depot not found on server'],
    [{ __status: 503 }, 502, 'Cannot reach server (503)'],
    [{ __status: 403 }, 502, 'Cannot reach server (403)'],
  ];
  for (const [manifest, status, error] of cases) {
    const t = mkApi({ [MANIFEST]: manifest });
    const res = await t.call('POST', '/api/download.php', { appid: 'g1' });
    assert.equal(res.status, status, error);
    assert.deepEqual(await res.json(), { success: false, error });
    t.dl.stop();
  }
});

test('api/download: success returns download_id, duplicate is 409', async () => {
  const t = mkApi({ [MANIFEST]: okManifest });
  let res = await t.call('POST', '/api/download.php', { appid: 'g1' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.equal(typeof body.download_id, 'number');
  const row = t.db.prepare('SELECT * FROM downloads WHERE id = ?').get(body.download_id);
  assert.equal(row.game_name, 'Game');
  assert.equal(row.total_bytes, 10);
  assert.ok(['queued', 'downloading'].includes(row.status));
  res = await t.call('POST', '/api/download.php', { appid: 'g1' });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { success: false, error: 'Already queued or downloading' });
  t.db.prepare("UPDATE downloads SET status = 'paused'").run();
  assert.equal((await t.call('POST', '/api/download.php', { appid: 'g1' })).status, 409);
  t.db.prepare("UPDATE downloads SET status = 'error'").run();
  assert.equal((await t.call('POST', '/api/download.php', { appid: 'g1' })).status, 200);
  t.dl.stop();
});

test('api/download_progress: verifying/paused rows are shown with UI-known status labels', async () => {
  const t = mk();
  const ins = t.db.prepare('INSERT INTO downloads (appid, game_name, status, total_bytes, downloaded_bytes) VALUES (?,?,?,100,50)');
  for (const s of ['queued', 'downloading', 'verifying', 'extracting', 'paused', 'canceled', 'complete']) ins.run('a-' + s, s, s);
  const body = await (await t.call('GET', '/api/download_progress.php')).json();
  const got = Object.fromEntries(body.downloads.filter((d) => d.appid.startsWith('a-')).map((d) => [d.appid, d.status]));
  assert.deepEqual(got, {
    'a-queued': 'queued',
    'a-downloading': 'downloading',
    'a-verifying': 'extracting',
    'a-extracting': 'extracting',
    'a-paused': 'paused',
  });
});

const STEPS = [{ exe: 'setup.exe', args: '/q' }];

test('install steps run after extraction and before the game is registered; .part goes only after success', async (t) => {
  let e;
  const seen = [];
  const installStepsFn = async (steps, dir, onLog, opts) => {
    seen.push({
      steps, dir,
      extracted: fs.existsSync(path.join(dir, 'a.exe')),
      part: fs.existsSync(e.part('g1')),
      games: e.db.prepare('SELECT COUNT(*) c FROM games').get().c,
      status: e.db.prepare('SELECT status FROM downloads').get().status,
      signal: opts.signal instanceof AbortSignal,
      log: typeof onLog,
    });
    fs.writeFileSync(path.join(dir, 'made-by-step.exe'), 'm');
  };
  e = await mkEnv(t, { g1: { name: 'G', file: bytes(1000), manifest: { install_steps: STEPS, launch_commands: [{ exe_path: '', exe_name: 'made-by-step.exe' }] } } }, { installStepsFn });
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  const install = path.join(e.dlRoot, 'G_g1');
  assert.deepEqual(seen, [{ steps: STEPS, dir: install, extracted: true, part: true, games: 0, status: 'extracting', signal: true, log: 'function' }]);
  assert.equal(fs.existsSync(e.part('g1')), false);
  assert.equal(e.db.prepare('SELECT exe_path FROM games').get().exe_path, path.join(install, 'made-by-step.exe'));
});

test('failed install step: row error with the step message, .part kept, installed game marked incomplete, no notification', async (t) => {
  const installStepsFn = async () => {
    throw new Error('Install step failed: setup.exe (exit 1603)');
  };
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(1000), manifest: { install_steps: STEPS, version: '2' } }, g2: { name: 'H', file: bytes(1000), manifest: { install_steps: STEPS } } }, { installStepsFn });
  const old = path.join(e.root, 'old');
  e.db.prepare("INSERT INTO games (appid, name, install_path, exe_path, version, update_available) VALUES ('g1','Old',?,?,'1',1)").run(old, path.join(old, 'a.exe'));
  const before = { ...e.db.prepare("SELECT * FROM games WHERE appid='g1'").get(), incomplete: 1 };
  const a = await e.dl.enqueue('g1');
  const b = await e.dl.enqueue('g2');
  await e.dl.onIdle();
  for (const { id } of [a, b]) {
    assert.equal(e.row(id).status, 'error');
    assert.equal(e.row(id).error_msg, 'Install step failed: setup.exe (exit 1603)');
  }
  assert.equal(fs.existsSync(e.part('g1')), true);
  assert.deepEqual(e.db.prepare("SELECT * FROM games WHERE appid='g1'").get(), before);
  assert.equal(e.db.prepare('SELECT COUNT(*) c FROM games').get().c, 1);
  assert.equal(e.db.prepare('SELECT COUNT(*) c FROM notifications').get().c, 0);
});

test('default step runner: an optional failing step still completes; a rejected required one errors', async (t) => {
  const e = await mkEnv(t, {
    g1: { name: 'G', file: bytes(1000), manifest: { install_steps: [{ exe: '../evil.exe', optional: true }] } },
    g2: { name: 'H', file: bytes(1000), manifest: { install_steps: [{ exe: 'missing.exe' }] } },
  });
  const a = await e.dl.enqueue('g1');
  const b = await e.dl.enqueue('g2');
  await e.dl.onIdle();
  assert.equal(e.row(a.id).status, 'complete', e.row(a.id).error_msg);
  assert.equal(e.row(b.id).status, 'error');
  assert.match(e.row(b.id).error_msg, /^Install step failed: missing\.exe/);
  assert.deepEqual(e.db.prepare('SELECT appid FROM games').all(), [{ appid: 'g1' }]);
});

test('pause, cancel and stop abort running install steps; resume re-runs them', async (t) => {
  const signals = [];
  let hang = true;
  const installStepsFn = (steps, dir, onLog, { signal }) => {
    signals.push(signal);
    if (!hang) return Promise.resolve();
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))));
  };
  const depot = { name: 'G', file: bytes(1000), manifest: { install_steps: STEPS } };
  const e = await mkEnv(t, { g1: depot, g2: depot, g3: depot }, { installStepsFn });
  const a = await e.dl.enqueue('g1');
  assert.ok(await waitFor(() => signals.length === 1));
  e.dl.pause(a.id);
  assert.ok(await waitFor(() => e.row(a.id).status === 'paused'));
  assert.equal(fs.existsSync(e.part('g1')), true);

  const b = await e.dl.enqueue('g2');
  assert.ok(await waitFor(() => signals.length === 2));
  e.dl.cancel(b.id);
  assert.ok(await waitFor(() => e.row(b.id).status === 'canceled'));
  assert.equal(fs.existsSync(e.part('g2')), false);

  const c = await e.dl.enqueue('g3');
  assert.ok(await waitFor(() => signals.length === 3));
  await e.dl.stop();
  assert.ok(signals.every((s) => s.aborted));
  assert.equal(e.row(c.id).status, 'extracting');
  assert.equal(e.db.prepare('SELECT COUNT(*) c FROM games').get().c, 0);

  hang = false;
  const dl2 = e.make();
  await dl2.resumePending();
  dl2.resume(a.id);
  await dl2.onIdle();
  assert.equal(e.row(a.id).status, 'complete', e.row(a.id).error_msg);
  assert.equal(e.row(c.id).status, 'complete', e.row(c.id).error_msg);
  assert.equal(e.extracted.length, 5);
  assert.equal(signals.length, 5);
});

test('a step runner that ignores the abort still does not register the game', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let started = false;
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(1000), manifest: { install_steps: STEPS } } }, { installStepsFn: async () => { started = true; await gate; } });
  const { id } = await e.dl.enqueue('g1');
  assert.ok(await waitFor(() => started));
  e.dl.pause(id);
  release();
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'paused');
  assert.equal(fs.existsSync(e.part('g1')), true);
  assert.equal(e.db.prepare('SELECT COUNT(*) c FROM games').get().c, 0);
});

const NEMIR_REL = path.join('bin', 'nepice_settings', 'NemirtingasEpicEmu.json');
const nemirIds = (epic, product) => JSON.stringify({ EOSEmu: { User: { UserName: 'x', EpicId: epic, ProductUserId: product } } });

test('install: overrides are on disk before the first install step; ids survive uninstall + reinstall', async (t) => {
  let e;
  const seen = [];
  const installStepsFn = async (steps, dir) => {
    seen.push({
      saved: fs.readFileSync(path.join(dir, 'bin', 'x.cfg'), 'utf8'),
      ids: e.db.prepare('SELECT epic_id, epic_product_id FROM game_identity WHERE appid = ?').get('g1'),
    });
  };
  const manifest = {
    install_steps: STEPS,
    nemir_settings_path: 'bin',
    file_overrides: [{ path: 'bin\\x.cfg', content: 'saved' }, { path: '..\\escape.cfg', content: 'x' }],
  };
  const extractFn = async (unrar, archive, dest) => {
    fs.mkdirSync(path.join(dest, 'bin', 'nepice_settings'), { recursive: true });
    fs.writeFileSync(path.join(dest, 'a.exe'), 'a');
    fs.writeFileSync(path.join(dest, NEMIR_REL), nemirIds('', ''));
  };
  e = await mkEnv(t, { g1: { name: 'G', file: bytes(1000), manifest } }, { extractFn, installStepsFn });
  const first = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(first.id).status, 'complete', e.row(first.id).error_msg);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].saved, 'saved');
  assert.match(seen[0].ids.epic_id, /^[0-9a-f]{32}$/);
  assert.equal(fs.existsSync(path.join(e.dlRoot, 'escape.cfg')), false);

  e.db.prepare("DELETE FROM games WHERE appid = 'g1'").run();
  const again = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(again.id).status, 'complete', e.row(again.id).error_msg);
  assert.deepEqual(seen[1].ids, seen[0].ids);
});

test('install over a game from before per-game ids adopts the ids already on disk', async (t) => {
  const A = 'a'.repeat(32);
  const B = 'b'.repeat(32);
  const extractFn = async (unrar, archive, dest) => {
    fs.mkdirSync(path.join(dest, 'bin', 'nepice_settings'), { recursive: true });
    fs.writeFileSync(path.join(dest, 'a.exe'), 'a');
    fs.writeFileSync(path.join(dest, NEMIR_REL), nemirIds('c'.repeat(32), 'd'.repeat(32)));
  };
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(1000), manifest: { nemir_settings_path: 'bin' } } }, { extractFn });
  const install = path.join(e.dlRoot, 'G_g1');
  fs.mkdirSync(path.join(install, 'bin', 'nepice_settings'), { recursive: true });
  fs.writeFileSync(path.join(install, NEMIR_REL), nemirIds(A, B));
  e.db.prepare("INSERT INTO games (appid, name, install_path, exe_path, version) VALUES ('g1', 'G', ?, ?, '1')").run(install, path.join(install, 'a.exe'));
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.deepEqual(e.db.prepare("SELECT epic_id, epic_product_id FROM game_identity WHERE appid = 'g1'").get(), { epic_id: A, epic_product_id: B });
});

test('update without a Nemir folder stores no ids, so a later launch keeps the ones in the file', async (t) => {
  const A = 'a'.repeat(32);
  const B = 'b'.repeat(32);
  const extractFn = async (unrar, archive, dest) => fs.writeFileSync(path.join(dest, 'a.exe'), 'a');
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(1000), manifest: { nemir_settings_path: '' } } }, { extractFn });
  const install = path.join(e.dlRoot, 'G_g1');
  fs.mkdirSync(path.join(install, 'bin', 'nepice_settings'), { recursive: true });
  fs.writeFileSync(path.join(install, NEMIR_REL), nemirIds(A, B));
  e.db.prepare("INSERT INTO games (appid, name, install_path, exe_path, version) VALUES ('g1', 'G', ?, ?, '1')").run(install, path.join(install, 'a.exe'));
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.equal(e.db.prepare("SELECT 1 FROM game_identity WHERE appid = 'g1'").get(), undefined);

  const manifest = JSON.parse(e.db.prepare("SELECT manifest_json m FROM games WHERE appid = 'g1'").get().m);
  e.db.prepare("UPDATE games SET manifest_json = ? WHERE appid = 'g1'").run(JSON.stringify({ ...manifest, nemir_settings_path: 'bin' }));
  const spawnFn = () => {
    const child = Object.assign(new EventEmitter(), { pid: 5000, exitCode: null, unref() {} });
    setImmediate(() => child.emit('spawn'));
    return child;
  };
  const l = createLauncher({ db: e.db, push: e.push, beacon: { setRunningGame() {} }, spawnFn, dataDir: path.join(e.root, 'data'), gbeDir: FIXTURE_GBE, findPids: async () => [] });
  await l.launch('g1', { user: { id: 1, username: 'neo', steam_id: '76561198000000001' } });
  l.stop();
  const user = JSON.parse(fs.readFileSync(path.join(install, NEMIR_REL), 'utf8')).EOSEmu.User;
  assert.deepEqual([user.EpicId, user.ProductUserId], [A, B]);
});

test("a Nemir file that only the admin's saved edits provide gets generated ids, not the typed ones", async (t) => {
  const typed = 'e'.repeat(32);
  const manifest = { nemir_settings_path: 'bin', file_overrides: [{ path: 'bin/nepice_settings/NemirtingasEpicEmu.json', content: nemirIds(typed, typed) }] };
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(1000), manifest } });
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  const ids = e.db.prepare("SELECT epic_id, epic_product_id FROM game_identity WHERE appid = 'g1'").get();
  assert.match(ids.epic_id, /^[0-9a-f]{32}$/);
  assert.notEqual(ids.epic_id, typed);
});

// Electron's own fs shows an .asar file as a folder: the exe inside one is not the game's.
test('findFirstExe does not look inside an .asar archive', (t) => {
  const originalFs = require('original-fs');
  const { asarBytes } = require('./helpers/asar');
  const { findFirstExe } = require('../game/downloader');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-asar-exe-'));
  t.after(() => require('../core/saferemove').removeTree(root));
  originalFs.mkdirSync(path.join(root, 'a'));
  originalFs.mkdirSync(path.join(root, 'resources'));
  originalFs.writeFileSync(path.join(root, 'a', 'z.exe'), 'z');
  originalFs.writeFileSync(path.join(root, 'resources', 'app.asar'), asarBytes('in.exe'));
  assert.equal(findFirstExe(root), path.join(root, 'a', 'z.exe'));
});

// ---- chunked builds ----------------------------------------------------------------------

const originalFs = require('original-fs');
const { CHUNK_SIZE } = require('../game/chunks');
const { readInstalled } = require('../game/fetchbuild');

const TREE = { 'Game.exe': 'game', 'cfg.ini': 'x=1', 'data/a.bin': bytes(5000, 1), 'data/b.bin': bytes(6000, 2), 'data/c.bin': bytes(7000, 3), 'data/d.bin': bytes(8000, 4) };

function readTree(root) {
  const out = {};
  const walk = (dir, prefix) => {
    for (const name of originalFs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      if (originalFs.lstatSync(full).isDirectory()) walk(full, `${prefix}${name}/`);
      else out[prefix + name] = originalFs.readFileSync(full).toString('base64');
    }
  };
  walk(root, '');
  return out;
}
const encoded = (tree) => Object.fromEntries(Object.entries(tree).map(([k, v]) => [k, Buffer.from(v).toString('base64')]));
const hashOf = (d, rel) => d.list.files.find((f) => f.path === rel).chunks[0][0];
const game = (e, appid) => e.db.prepare('SELECT * FROM games WHERE appid = ?').get(appid);
const record = (e, appid, root) => readInstalled(path.join(e.root, 'data', 'builds', `${appid}.json`), root);

// Stubs original-fs open for writing (the planner only reads) for files named `name`.
function failWrites(t, name, code, times = Infinity) {
  const promises = originalFs.promises;
  const open = promises.open;
  promises.open = async (p, flags, ...rest) => {
    if (flags !== 'r' && path.basename(String(p)) === name && times-- > 0) throw Object.assign(new Error(`${code}: stubbed`), { code });
    return open.call(promises, p, flags, ...rest);
  };
  const restore = () => { promises.open = open; };
  t.after(restore);
  return restore;
}

test('build: a fresh install writes the files in place and records the build and its list', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE, dirs: ['Saves'] } });
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  const r = e.row(id);
  assert.equal(r.status, 'complete', r.error_msg);
  const d = e.srv.depots.b1;
  assert.equal(r.total_bytes, d.stored);
  assert.equal(r.downloaded_bytes, d.stored);
  assert.equal(e.srv.downloadHits, 0);
  assert.equal(e.extracted.length, 0);
  assert.equal(originalFs.existsSync(e.part('b1')), false);
  const install = path.join(e.dlRoot, 'B_b1');
  assert.deepEqual(readTree(install), encoded(TREE));
  assert.equal(originalFs.statSync(path.join(install, 'Saves')).isDirectory(), true);
  const g = game(e, 'b1');
  assert.equal(g.build_id, d.build);
  assert.equal(g.incomplete, 0);
  assert.equal(g.exe_path, path.join(install, 'Game.exe'));
  assert.equal(JSON.parse(g.manifest_json).build, d.build);
  assert.deepEqual(record(e, 'b1', install), d.list);
  assert.equal(e.srv.chunks().length, 6);
});

test('build: pause, then resume, does not ask again for the chunks already written', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let n = 0;
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE, onChunk: async () => { if (++n > 2) await gate; } } });
  const { id } = await e.dl.enqueue('b1');
  assert.ok(await waitFor(() => e.srv.chunks().length === 6));
  e.dl.pause(id);
  assert.ok(await waitFor(() => e.row(id).status === 'paused'));
  const written = e.srv.chunks().slice(0, 2);
  release();
  e.dl.resume(id);
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  const again = e.srv.chunks().slice(6);
  assert.equal(again.length, 4);
  assert.ok(again.every((h) => !written.includes(h)));
  assert.deepEqual(readTree(path.join(e.dlRoot, 'B_b1')), encoded(TREE));
});

test('build: an update fetches what changed, deletes removed files, keeps player files and edits, restores deleted files', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE } });
  await e.dl.enqueue('b1');
  await e.dl.onIdle();
  const install = path.join(e.dlRoot, 'B_b1');
  originalFs.writeFileSync(path.join(install, 'save.dat'), 'player save');
  originalFs.writeFileSync(path.join(install, 'cfg.ini'), 'x=2');
  originalFs.unlinkSync(path.join(install, 'Game.exe'));

  const d = e.srv.depots.b1;
  const { 'data/c.bin': _, ...rest } = TREE;
  d.tree = { ...rest, 'data/a.bin': bytes(5000, 9) };
  await e.srv.publish('b1');
  const before = e.srv.chunks().length;
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.deepEqual(e.srv.chunks().slice(before).sort(), [hashOf(d, 'Game.exe'), hashOf(d, 'data/a.bin')].sort());
  assert.equal(originalFs.existsSync(path.join(install, 'data', 'c.bin')), false);
  assert.equal(originalFs.readFileSync(path.join(install, 'save.dat'), 'utf8'), 'player save');
  assert.equal(originalFs.readFileSync(path.join(install, 'cfg.ini'), 'utf8'), 'x=2');
  assert.equal(originalFs.readFileSync(path.join(install, 'Game.exe'), 'utf8'), 'game');
  assert.ok(originalFs.readFileSync(path.join(install, 'data', 'a.bin')).equals(bytes(5000, 9)));
  assert.equal(game(e, 'b1').build_id, d.build);
  assert.equal(e.row(id).total_bytes, e.row(id).downloaded_bytes);
});

test('build: v1, an interrupted v2, then v3 that equals v1 in one chunk ends exactly at v3', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: { 'f.bin': 'B', 'x.bin': 'X1', 'keep.txt': 'k' } } });
  await e.dl.enqueue('b1');
  await e.dl.onIdle();
  const install = path.join(e.dlRoot, 'B_b1');
  const d = e.srv.depots.b1;

  let release;
  const gate = new Promise((r) => { release = r; });
  d.tree = { 'f.bin': 'C', 'n.bin': 'only in v2', 'x.bin': 'X2', 'keep.txt': 'k' };
  await e.srv.publish('b1');
  const x2 = hashOf(d, 'x.bin');
  d.onChunk = async (hash) => { if (hash === x2) await gate; };
  const { id } = await e.dl.enqueue('b1');
  const read = (rel) => originalFs.existsSync(path.join(install, rel)) && originalFs.readFileSync(path.join(install, rel), 'utf8');
  assert.ok(await waitFor(() => read('f.bin') === 'C' && read('n.bin') === 'only in v2'));
  e.dl.pause(id);
  assert.ok(await waitFor(() => e.row(id).status === 'paused'));
  assert.equal(game(e, 'b1').incomplete, 1);

  const V3 = { 'f.bin': 'B', 'x.bin': 'X3', 'keep.txt': 'k' };
  d.tree = V3;
  d.onChunk = null;
  await e.srv.publish('b1');
  release();
  e.dl.resume(id);
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.deepEqual(readTree(install), encoded(V3));
  assert.equal(game(e, 'b1').incomplete, 0);
});

test('build: a game installed from an archive downloads only the differences on its first build', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE, version: '1.0' } });
  const install = path.join(e.dlRoot, 'B_b1');
  for (const [rel, data] of Object.entries(TREE)) {
    originalFs.mkdirSync(path.dirname(path.join(install, rel)), { recursive: true });
    originalFs.writeFileSync(path.join(install, rel), rel === 'data/b.bin' ? 'old' : data);
  }
  originalFs.writeFileSync(path.join(install, 'old.dll'), 'from the archive');
  e.db.prepare("INSERT INTO games (appid, name, install_path, exe_path, version) VALUES ('b1', 'B', ?, ?, '1.0')").run(install, path.join(install, 'Game.exe'));
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.deepEqual(e.srv.chunks(), [hashOf(e.srv.depots.b1, 'data/b.bin')]);
  assert.equal(originalFs.readFileSync(path.join(install, 'old.dll'), 'utf8'), 'from the archive');
  assert.deepEqual(readTree(install), encoded({ ...TREE, 'old.dll': 'from the archive' }));
});

test('build: a corrupted chunk is fetched again; corrupted twice is a Checksum mismatch', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: { 'a.bin': bytes(3000) }, corrupt: 1 }, b2: { name: 'C', tree: { 'a.bin': bytes(3000) }, corrupt: 2 } });
  const a = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(a.id).status, 'complete', e.row(a.id).error_msg);
  assert.equal(e.srv.chunks().length, 2);
  const b = await e.dl.enqueue('b2');
  await e.dl.onIdle();
  assert.equal(e.row(b.id).status, 'error');
  assert.equal(e.row(b.id).error_msg, 'Checksum mismatch');
  assert.equal(originalFs.existsSync(path.join(e.dlRoot, 'C_b2', 'a.bin')), false);
});

test('build: a hostile file list is refused and nothing is written', async (t) => {
  const rawList = Buffer.from(JSON.stringify({ v: 1, chunk_size: CHUNK_SIZE, dirs: [], files: [{ path: '../x', size: 1, chunks: [['a'.repeat(64), 1, 0]] }] }));
  const e = await mkEnv(t, { b1: { name: 'B', tree: {}, rawList } });
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'error');
  assert.match(e.row(id).error_msg, /^Bad file list: /);
  assert.equal(e.srv.chunks().length, 0);
  assert.equal(originalFs.existsSync(path.join(e.dlRoot, 'x')), false);
  assert.equal(originalFs.existsSync(path.join(e.dlRoot, 'B_b1')), false);
});

test('build: a chunk gone because the build changed: the new list is fetched and the download completes', async (t) => {
  let changing = null;
  const NEW = { ...TREE, 'data/a.bin': bytes(5000, 7) };
  const e = await mkEnv(t, {
    b1: {
      name: 'B',
      tree: TREE,
      onChunk: () => {
        changing ??= (e.srv.depots.b1.tree = NEW, e.srv.publish('b1'));
        return changing;
      },
    },
  });
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.equal(e.srv.lists(), 2);
  assert.deepEqual(readTree(path.join(e.dlRoot, 'B_b1')), encoded(NEW));
  assert.equal(game(e, 'b1').build_id, e.srv.depots.b1.build);
});

test('build: a build that keeps changing gives up after three new lists', async (t) => {
  let version = 0;
  const e = await mkEnv(t, {
    b1: {
      name: 'B',
      tree: { 'v.txt': 'v0' },
      onChunk: async () => {
        e.srv.depots.b1.tree = { 'v.txt': `v${++version}` };
        await e.srv.publish('b1');
      },
    },
  });
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'error');
  assert.match(e.row(id).error_msg, /changed on the server/);
  assert.equal(e.srv.lists(), 4);
});

test('build: a file the game holds open stops the update; the game stays incomplete until a retry completes', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE } });
  await e.dl.enqueue('b1');
  await e.dl.onIdle();
  const d = e.srv.depots.b1;
  d.tree = { ...TREE, 'Game.exe': 'game v2' };
  await e.srv.publish('b1');
  const restore = failWrites(t, 'Game.exe', 'EBUSY');
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'error');
  assert.equal(e.row(id).error_msg, 'Close the game, then retry');
  assert.equal(game(e, 'b1').incomplete, 1);
  restore();
  e.dl.retry(id);
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.equal(game(e, 'b1').incomplete, 0);
  assert.equal(originalFs.readFileSync(path.join(e.dlRoot, 'B_b1', 'Game.exe'), 'utf8'), 'game v2');
});

test('build: a removed file the game holds open stops the update with the same message', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE } });
  await e.dl.enqueue('b1');
  await e.dl.onIdle();
  const { 'Game.exe': _, ...rest } = TREE;
  e.srv.depots.b1.tree = rest;
  await e.srv.publish('b1');
  const unlink = originalFs.unlinkSync;
  originalFs.unlinkSync = (p) => {
    if (path.basename(String(p)) === 'Game.exe') throw Object.assign(new Error('EPERM: stubbed'), { code: 'EPERM', syscall: 'unlink' });
    return unlink(p);
  };
  t.after(() => { originalFs.unlinkSync = unlink; });
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).error_msg, 'Close the game, then retry');
  originalFs.unlinkSync = unlink;
  e.dl.retry(id);
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.equal(originalFs.existsSync(path.join(e.dlRoot, 'B_b1', 'Game.exe')), false);
});

test('build: a full disk stops the download with a disk space error; a retry completes', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE } });
  failWrites(t, 'c.bin', 'ENOSPC', 1);
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'error');
  assert.match(e.row(id).error_msg, /disk space/);
  e.dl.retry(id);
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.deepEqual(readTree(path.join(e.dlRoot, 'B_b1')), encoded(TREE));
});

test('build: the free space needed is the size of what will be written', async (t) => {
  const size = Object.values(TREE).reduce((s, v) => s + Buffer.from(v).length, 0);
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE } }, { statfs: async () => ({ bavail: size - 1, bsize: 1 }) });
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).error_msg, `Not enough disk space: need ${size} bytes, free ${size - 1}`);
  assert.equal(e.srv.chunks().length, 0);
  const ok = await mkEnv(t, { b1: { name: 'B', tree: TREE } }, { statfs: async () => ({ bavail: size, bsize: 1 }) });
  const b = await ok.dl.enqueue('b1');
  await ok.dl.onIdle();
  assert.equal(ok.row(b.id).status, 'complete', ok.row(b.id).error_msg);
});

test('build: cancel keeps the files already written', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let n = 0;
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE, onChunk: async () => { if (++n > 2) await gate; } } });
  const { id } = await e.dl.enqueue('b1');
  assert.ok(await waitFor(() => e.srv.chunks().length === 6));
  e.dl.cancel(id);
  assert.ok(await waitFor(() => e.row(id).status === 'canceled'));
  release();
  await e.dl.onIdle();
  const kept = Object.keys(readTree(path.join(e.dlRoot, 'B_b1')));
  assert.equal(kept.length, 2);
  assert.equal(game(e, 'b1'), undefined);
});

test('build: checking the files on disk is a phase with its own percent', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE } });
  await e.dl.enqueue('b1');
  await e.dl.onIdle();
  const phases = [];
  const dl = e.make();
  const id = Number(e.db.prepare("INSERT INTO downloads (appid, game_name, status) VALUES ('b1','B','queued')").run().lastInsertRowid);
  const spy = setInterval(() => { const p = dl.phaseState(id); if (p) phases.push(p.name); }, 0);
  await dl.resumePending();
  await dl.onIdle();
  clearInterval(spy);
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.equal(e.row(id).total_bytes, 0);
  assert.ok(phases.every((p) => p === 'checking' || p === 'installing'), phases.join());
});

test('resumePending: a build row stopped while installing is queued again, not Interrupted', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE } });
  const manifest = { success: true, appid: 'b1', name: 'B', size: 1, build: e.srv.depots.b1.build };
  const id = Number(e.db.prepare("INSERT INTO downloads (appid, game_name, status, manifest_json) VALUES ('b1','B','extracting',?)").run(JSON.stringify(manifest)).lastInsertRowid);
  await e.dl.resumePending();
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
});

test('an archive install over a build install keeps the file list but forgets its chunks', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE } });
  await e.dl.enqueue('b1');
  await e.dl.onIdle();
  const d = e.srv.depots.b1;
  delete d.tree;
  d.file = bytes(2000);
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  const install = path.join(e.dlRoot, 'B_b1');
  const list = record(e, 'b1', install);
  assert.deepEqual(list.files.map((f) => [f.path, f.chunks]), Object.keys(TREE).sort().map((p) => [p, null]));
  assert.equal(game(e, 'b1').build_id, null);
});

test('api/download_progress marks build downloads', async () => {
  const t = mk();
  const ins = t.db.prepare("INSERT INTO downloads (appid, game_name, status, manifest_json) VALUES (?, 'G', 'downloading', ?)");
  ins.run('p-build', JSON.stringify({ build: 'a'.repeat(64) }));
  ins.run('p-archive', JSON.stringify({ build: null, sha256: 'b'.repeat(64) }));
  ins.run('p-bad', '{');
  const body = await (await t.call('GET', '/api/download_progress.php')).json();
  const got = Object.fromEntries(body.downloads.filter((d) => d.appid.startsWith('p-')).map((d) => [d.appid, d.build]));
  assert.deepEqual(got, { 'p-build': true, 'p-archive': undefined, 'p-bad': undefined });
});

test('build: a folder that becomes a file, with a removal that fails until the game is closed', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: { 'a/b.txt': 'b', x: 'x' } } });
  await e.dl.enqueue('b1');
  await e.dl.onIdle();
  const V2 = { a: 'now a file', 'x/y.txt': 'now a folder' };
  e.srv.depots.b1.tree = V2;
  await e.srv.publish('b1');
  const unlink = originalFs.unlinkSync;
  originalFs.unlinkSync = (p) => {
    if (path.basename(String(p)) === 'b.txt') throw Object.assign(new Error('EPERM: stubbed'), { code: 'EPERM', syscall: 'unlink' });
    return unlink(p);
  };
  t.after(() => { originalFs.unlinkSync = unlink; });
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).error_msg, 'Close the game, then retry');
  originalFs.unlinkSync = unlink;
  e.dl.retry(id);
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.deepEqual(readTree(path.join(e.dlRoot, 'B_b1')), encoded(V2));
  assert.equal(game(e, 'b1').incomplete, 0);
});

test('build: a file/folder swap, an interrupted update and a third build end exactly at the third build', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: { 'a/b.txt': 'b', x: 'x', k: 'k' } } });
  await e.dl.enqueue('b1');
  await e.dl.onIdle();
  const install = path.join(e.dlRoot, 'B_b1');
  const d = e.srv.depots.b1;
  let release;
  const gate = new Promise((r) => { release = r; });
  d.tree = { a: 'A2', 'x/y.txt': 'Y2', k: 'k', 'z.bin': 'Z2' };
  await e.srv.publish('b1');
  const z2 = hashOf(d, 'z.bin');
  d.onChunk = async (hash) => { if (hash === z2) await gate; };
  const { id } = await e.dl.enqueue('b1');
  const read = (rel) => originalFs.existsSync(path.join(install, rel)) && originalFs.statSync(path.join(install, rel)).isFile() && originalFs.readFileSync(path.join(install, rel), 'utf8');
  assert.ok(await waitFor(() => read('a') === 'A2' && read('x/y.txt') === 'Y2'));
  e.dl.pause(id);
  assert.ok(await waitFor(() => e.row(id).status === 'paused'));

  const V3 = { 'a/c.txt': 'C3', x: 'x', k: 'k' };
  d.tree = V3;
  d.onChunk = null;
  await e.srv.publish('b1');
  release();
  e.dl.resume(id);
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.deepEqual(readTree(install), encoded(V3));
});

test('build: an unreadable installed list is logged as an error and the update still completes', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE } });
  await e.dl.enqueue('b1');
  await e.dl.onIdle();
  originalFs.writeFileSync(path.join(e.root, 'data', 'builds', 'b1.json'), '{');
  e.srv.depots.b1.tree = { ...TREE, 'cfg.ini': 'x=3' };
  await e.srv.publish('b1');
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  const log = originalFs.readFileSync(path.join(process.env.FUME_DATA_DIR, 'fume.log'), 'utf8');
  assert.match(log, /ERROR: \[dl#\d+\] installed file list .*b1\.json cannot be used: .*files this build removes stay on disk/);
});

// Pauses (or stops, as when the app quits) a fresh install of TREE once two chunks are written.
async function pausedAfterTwo(t, how = 'pause') {
  let release;
  const gate = new Promise((r) => { release = r; });
  let n = 0;
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE, onChunk: async () => { if (++n > 2) await gate; } } });
  const { id } = await e.dl.enqueue('b1');
  assert.ok(await waitFor(() => e.srv.chunks().length === 6));
  if (how === 'stop') await e.dl.stop();
  else {
    e.dl.pause(id);
    assert.ok(await waitFor(() => e.row(id).status === 'paused'));
  }
  release();
  return { e, id, written: e.srv.chunks().slice(0, 2) };
}

// Names of the files opened for reading until the returned function is called.
function spyReads(t) {
  const reads = [];
  const promises = originalFs.promises;
  const open = promises.open;
  promises.open = (p, flags, ...rest) => {
    if (flags === 'r') reads.push(path.basename(String(p)));
    return open.call(promises, p, flags, ...rest);
  };
  const restore = () => { promises.open = open; };
  t.after(restore);
  return () => {
    restore();
    return reads;
  };
}

test('build: after the app quits mid-download, the restarted download does not read the files already written', async (t) => {
  const { e, id } = await pausedAfterTwo(t, 'stop');
  const dl = e.make();
  const reads = spyReads(t);
  await dl.resumePending();
  await dl.onIdle();
  assert.deepEqual(reads(), []);
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.deepEqual(readTree(path.join(e.dlRoot, 'B_b1')), encoded(TREE));
});

test('build: after an error, a retry does not read the files already written', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE } });
  failWrites(t, 'd.bin', 'ENOSPC', 1);
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'error');
  const install = path.join(e.dlRoot, 'B_b1');
  const done = record(e, 'b1', install).files.filter((f) => f.chunks !== null).map((f) => f.path);
  assert.ok(done.length >= 2, done.join());
  const reads = spyReads(t);
  e.dl.retry(id);
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.ok(reads().every((name) => !done.some((rel) => path.basename(rel) === name)));
  assert.deepEqual(readTree(install), encoded(TREE));
});

test('build: a checkpoint that cannot be written does not stop the download', async (t) => {
  let clock = 1e12;
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE } }, { now: () => (clock += 10000) });
  const rename = originalFs.renameSync;
  let records = 0;
  originalFs.renameSync = (from, to) => {
    if (path.basename(path.dirname(String(to))) === 'builds' && ++records === 2) throw Object.assign(new Error('EBUSY: stubbed'), { code: 'EBUSY' });
    return rename(from, to);
  };
  t.after(() => { originalFs.renameSync = rename; });
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  originalFs.renameSync = rename;
  assert.ok(records > 2);
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.deepEqual(record(e, 'b1', path.join(e.dlRoot, 'B_b1')), e.srv.depots.b1.list);
});

test('build: a paused update keeps the size of what it transfers, not of the whole game', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE } });
  await e.dl.enqueue('b1');
  await e.dl.onIdle();
  const d = e.srv.depots.b1;
  d.tree = { ...TREE, 'data/a.bin': bytes(5000, 8), 'data/b.bin': bytes(6000, 8) };
  await e.srv.publish('b1');
  const delta = ['data/a.bin', 'data/b.bin'].reduce((s, rel) => s + d.list.files.find((f) => f.path === rel).chunks[0][1], 0);
  assert.ok(delta < d.stored);
  let release;
  const gate = new Promise((r) => { release = r; });
  let n = 0;
  d.onChunk = async () => { if (++n > 1) await gate; };
  const before = e.srv.chunks().length;
  const { id } = await e.dl.enqueue('b1');
  assert.ok(await waitFor(() => e.srv.chunks().length === before + 2));
  e.dl.pause(id);
  assert.ok(await waitFor(() => e.row(id).status === 'paused'));
  release();
  d.onChunk = null;
  assert.equal(e.row(id).total_bytes, delta);
  const seen = [];
  const spy = setInterval(() => seen.push(e.row(id).total_bytes), 0);
  e.dl.resume(id);
  await e.dl.onIdle();
  clearInterval(spy);
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.deepEqual([e.row(id).total_bytes, e.row(id).downloaded_bytes], [delta, delta]);
  assert.ok(seen.every((total) => total === delta), JSON.stringify(seen));
});

test('build: a pause records the files already written, and resuming does not read them again', async (t) => {
  const { e, id, written } = await pausedAfterTwo(t);
  const install = path.join(e.dlRoot, 'B_b1');
  const d = e.srv.depots.b1;
  const done = record(e, 'b1', install).files.filter((f) => f.chunks !== null);
  assert.deepEqual(done.map((f) => f.chunks[0][0]).sort(), [...written].sort());
  assert.deepEqual(done, d.list.files.filter((f) => written.includes(f.chunks[0][0])));

  const reads = spyReads(t);
  e.dl.resume(id);
  await e.dl.onIdle();
  assert.deepEqual(reads(), []);
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.deepEqual(readTree(install), encoded(TREE));
});

test('build: after a pause the size and the bar continue from what was already transferred', async (t) => {
  const { e, id, written } = await pausedAfterTwo(t);
  const d = e.srv.depots.b1;
  const storedOf = (hashes) => hashes.reduce((s, h) => s + d.store.get(h).data.length, 0);
  assert.equal(e.row(id).downloaded_bytes, storedOf(written));
  const seen = [];
  const spy = setInterval(() => { const r = e.row(id); seen.push([r.total_bytes, r.downloaded_bytes]); }, 0);
  e.dl.resume(id);
  await e.dl.onIdle();
  clearInterval(spy);
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.equal(e.row(id).total_bytes, d.stored);
  assert.equal(e.row(id).downloaded_bytes, d.stored);
  assert.ok(seen.every(([total, done]) => total === d.stored && done >= storedOf(written)), JSON.stringify(seen));
});

test('build: an update of a renamed game stays in its folder and is marked until it finishes', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE } });
  await e.dl.enqueue('b1');
  await e.dl.onIdle();
  const d = e.srv.depots.b1;
  d.name = 'B renamed';
  d.tree = { ...TREE, 'cfg.ini': 'x=2' };
  await e.srv.publish('b1');
  let release;
  const gate = new Promise((r) => { release = r; });
  d.onChunk = () => gate;
  const { id } = await e.dl.enqueue('b1');
  assert.ok(await waitFor(() => e.srv.chunks().length > 6));
  e.dl.cancel(id);
  assert.ok(await waitFor(() => e.row(id).status === 'canceled'));
  release();
  assert.equal(game(e, 'b1').incomplete, 1);
  assert.equal(game(e, 'b1').install_path, path.join(e.dlRoot, 'B_b1'));
  assert.equal(originalFs.existsSync(path.join(e.dlRoot, 'B_renamed_b1')), false);
});

test('build: an update keeps dropped files the player changed and files in save paths', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: { ...TREE, 'save.dat': 's0', 'Saves/slot0.sav': 'x' } } });
  await e.dl.enqueue('b1');
  await e.dl.onIdle();
  const install = path.join(e.dlRoot, 'B_b1');
  originalFs.writeFileSync(path.join(install, 'save.dat'), 's1');
  const d = e.srv.depots.b1;
  const { 'data/c.bin': _, ...rest } = TREE;
  d.tree = rest;
  d.manifest = { save_paths: ['{install}\\Saves'] };
  await e.srv.publish('b1');
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.deepEqual(readTree(install), encoded({ ...rest, 'save.dat': 's1', 'Saves/slot0.sav': 'x' }));
  const log = originalFs.readFileSync(path.join(process.env.FUME_DATA_DIR, 'fume.log'), 'utf8');
  assert.match(log, /keeping save\.dat: it changed since FUME wrote it/);
  assert.match(log, /keeping Saves\/slot0\.sav: it is in a save folder/);
});

test('build: a kept file where the update needs a folder stops it with its name, before anything changes', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: { ...TREE, mods: 'm' } } });
  await e.dl.enqueue('b1');
  await e.dl.onIdle();
  const install = path.join(e.dlRoot, 'B_b1');
  originalFs.writeFileSync(path.join(install, 'mods'), 'the player edited it');
  const { 'data/c.bin': _, ...rest } = TREE;
  e.srv.depots.b1.tree = { ...rest, 'mods/new.txt': 'n' };
  await e.srv.publish('b1');
  const before = e.srv.chunks().length;
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'error');
  assert.ok(e.row(id).error_msg.includes(path.join(install, 'mods')), e.row(id).error_msg);
  assert.equal(game(e, 'b1').incomplete, 0);
  assert.equal(e.srv.chunks().length, before);
  assert.ok(originalFs.existsSync(path.join(install, 'data', 'c.bin')));
});

test('build: a chunk whose body stalls is fetched again', async (t) => {
  const sleeps = [];
  const e = await mkEnv(t, { b1: { name: 'B', tree: { 'a.bin': bytes(300_000) }, stallBody: 1 } }, { stallMs: 200, sleep: async (ms) => { sleeps.push(ms); } });
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.equal(e.srv.chunks().length, 2);
  assert.deepEqual(sleeps, [1000]);
});

// ---- install locations -------------------------------------------------------------------

const { addLocation, setDefaultLocation } = require('../core/locations');

const finish = async (e, queued) => {
  const { id } = await queued;
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  return id;
};

function moveDefault(e) {
  const other = path.join(e.root, 'other');
  addLocation(e.db, other);
  setDefaultLocation(e.db, other);
  return other;
}

test('a chosen location gets the install; it must be one of the configured ones and have room', async (t) => {
  let free = 1e12;
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE } }, { statfs: async () => ({ bavail: free, bsize: 1 }) });
  const other = path.join(e.root, 'other');
  await assert.rejects(e.dl.enqueue('b1', { location: other }), { status: 400, message: 'Unknown install location' });
  addLocation(e.db, other);
  free = 100;
  await assert.rejects(e.dl.enqueue('b1', { location: other }), { status: 409, message: /^Not enough disk space/ });
  assert.equal(e.db.prepare('SELECT COUNT(*) c FROM downloads').get().c, 0);
  free = 1e12;
  await finish(e, e.dl.enqueue('b1', { location: other }));
  assert.equal(game(e, 'b1').install_path, path.join(other, 'B_b1'));
  assert.equal(originalFs.existsSync(path.join(e.dlRoot, 'B_b1')), false);
});

test('a queued download keeps the chosen location when the default changes', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(100_000), gate }, b1: { name: 'B', tree: TREE } });
  const a = await e.dl.enqueue('g1');
  const b = await e.dl.enqueue('b1', { location: e.dlRoot });
  moveDefault(e);
  release();
  await e.dl.onIdle();
  assert.equal(e.row(a.id).status, 'complete', e.row(a.id).error_msg);
  assert.equal(game(e, 'b1').install_path, path.join(e.dlRoot, 'B_b1'), e.row(b.id).error_msg);
});

test('a download paused before it finished resumes in the folder it started in', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let n = 0;
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE, onChunk: async () => { if (++n > 2) await gate; } } });
  const { id } = await e.dl.enqueue('b1');
  assert.ok(await waitFor(() => e.srv.chunks().length === 6));
  e.dl.pause(id);
  assert.ok(await waitFor(() => e.row(id).status === 'paused'));
  moveDefault(e);
  release();
  e.dl.resume(id);
  await e.dl.onIdle();
  assert.equal(game(e, 'b1').install_path, path.join(e.dlRoot, 'B_b1'), e.row(id).error_msg);
});

for (const kind of ['build', 'archive']) {
  test(`${kind}: an update goes to the folder the game is installed in, after the default changed and the game was renamed`, async (t) => {
    const e = await mkEnv(t, { g1: kind === 'build' ? { name: 'B', tree: TREE } : { name: 'B', file: bytes(1000) } });
    await finish(e, e.dl.enqueue('g1'));
    const install = path.join(e.dlRoot, 'B_g1');
    const other = moveDefault(e);
    const d = e.srv.depots.g1;
    d.name = 'Renamed';
    d.version = '2.0';
    if (kind === 'build') {
      d.tree = { ...TREE, 'cfg.ini': 'x=2' };
      await e.srv.publish('g1');
    }
    await finish(e, e.dl.enqueue('g1', { location: other }));
    assert.equal(game(e, 'g1').install_path, install);
    assert.equal(game(e, 'g1').version, '2.0');
    assert.equal(originalFs.existsSync(other), false);
    if (kind === 'build') assert.equal(originalFs.readFileSync(path.join(install, 'cfg.ini'), 'utf8'), 'x=2');
  });
}

test('install options: every location with its free space and what the game needs there', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE }, g1: { name: 'G', file: bytes(10_000) } }, {
    statfs: async (p) => ({ bavail: p.includes('small') ? 100 : 1e9, bsize: 1 }),
  });
  const small = path.join(e.root, 'small');
  originalFs.mkdirSync(small);
  addLocation(e.db, small);
  const size = Object.values(TREE).reduce((s, v) => s + Buffer.from(v).length, 0);
  const o = await e.dl.installOptions('b1');
  assert.equal(o.installed, null);
  assert.deepEqual(o.locations.map((l) => [l.path, l.default, l.need, l.free, l.ok]), [
    [e.dlRoot, true, size, 1e9, true],
    [small, false, size, 100, false],
  ]);
  assert.equal((await e.dl.installOptions('g1')).locations[0].need, 30_000);
  await finish(e, e.dl.enqueue('b1'));
  assert.equal((await e.dl.installOptions('b1')).installed, path.join(e.dlRoot, 'B_b1'));
});

// ---- verify files ------------------------------------------------------------------------

async function installedBuild(t, depot, opts) {
  const e = await mkEnv(t, { b1: { name: 'B', tree: TREE, ...depot } }, opts);
  await finish(e, e.dl.enqueue('b1'));
  const install = path.join(e.dlRoot, 'B_b1');
  const at = (rel) => path.join(install, rel);
  const read = (rel) => originalFs.readFileSync(at(rel), 'utf8');
  return { e, install, at, read };
}

test('verify repairs missing, damaged and longer files, keeps player files and saves, and runs no install steps', async (t) => {
  const steps = [];
  const { e, at, install } = await installedBuild(t, { manifest: { save_paths: ['{install}\\cfg.ini'], install_steps: [{ exe: 'setup.exe' }] } }, { installStepsFn: async (s) => { steps.push(s); } });
  originalFs.unlinkSync(at('Game.exe'));
  originalFs.writeFileSync(at('data/a.bin'), bytes(5000, 99));
  originalFs.appendFileSync(at('data/b.bin'), 'junk');
  originalFs.writeFileSync(at('cfg.ini'), 'player');
  originalFs.writeFileSync(at('mine.txt'), 'mine');
  e.db.prepare("UPDATE games SET exe_path = '', playtime_minutes = 7, install_date = 5").run();
  const before = e.srv.chunks().length;
  const ran = steps.length;
  const id = await finish(e, e.dl.verify('b1'));
  const r = e.row(id);
  assert.equal(r.kind, 'verify');
  assert.equal(r.repaired, 3);
  assert.deepEqual(readTree(install), encoded({ ...TREE, 'cfg.ini': 'player', 'mine.txt': 'mine' }));
  assert.equal(e.srv.chunks().length, before + 2, 'the longer file is only cut');
  assert.equal(steps.length, ran);
  const g = game(e, 'b1');
  assert.deepEqual([g.exe_path, g.incomplete, g.playtime_minutes, g.install_date], [at('Game.exe'), 0, 7, 5]);
  const n = e.db.prepare("SELECT data_json FROM notifications WHERE type = 'verify_complete'").get();
  assert.deepEqual(JSON.parse(n.data_json), { name: 'B', appid: 'b1', repaired: 3 });
  assert.equal(e.row(await finish(e, e.dl.verify('b1'))).repaired, 0);
});

test('verify restores a missing save file and re-applies the saved settings files without counting them', async (t) => {
  const { e, at, read } = await installedBuild(t, { manifest: { save_paths: ['{install}\\data'], file_overrides: [{ path: 'cfg.ini', content: 'x=server' }] } });
  assert.equal(read('cfg.ini'), 'x=server');
  originalFs.writeFileSync(at('cfg.ini'), 'x=changed');
  originalFs.unlinkSync(at('data/c.bin'));
  const id = await finish(e, e.dl.verify('b1'));
  assert.equal(e.row(id).repaired, 1);
  assert.equal(read('cfg.ini'), 'x=server');
  assert.ok(originalFs.readFileSync(at('data/c.bin')).equals(bytes(7000, 3)));
});

test('verify leaves the emulator dll and settings FUME put into the game', async (t) => {
  const tree = { 'steam_api64.dll': 'original dll', 'steam_settings/language.txt': 'german', 'Game.exe': 'game' };
  const { e, at, read } = await installedBuild(t, { tree });
  originalFs.writeFileSync(at('steam_api64.dll.original'), 'original dll');
  originalFs.writeFileSync(at('steam_api64.dll'), 'goldberg');
  const generated = path.join(e.root, 'data', 'games', 'b1', 'steam_settings');
  originalFs.mkdirSync(generated, { recursive: true });
  originalFs.writeFileSync(path.join(generated, 'language.txt'), 'english');
  originalFs.writeFileSync(at('steam_settings/language.txt'), 'english');
  const id = await finish(e, e.dl.verify('b1'));
  assert.equal(e.row(id).repaired, 0);
  assert.equal(read('steam_api64.dll'), 'goldberg');
  assert.equal(read('steam_settings/language.txt'), 'english');
});

test('a verify cancelled while repairing leaves the game to be repaired again', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { e, at, read } = await installedBuild(t, {});
  originalFs.unlinkSync(at('Game.exe'));
  e.srv.depots.b1.onChunk = () => gate;
  const { id } = await e.dl.verify('b1');
  assert.ok(await waitFor(() => e.srv.chunks().length === 7));
  assert.equal(game(e, 'b1').incomplete, 1);
  e.dl.cancel(id);
  assert.ok(await waitFor(() => e.row(id).status === 'canceled'));
  release();
  e.srv.depots.b1.onChunk = null;
  await finish(e, e.dl.verify('b1'));
  assert.equal(read('Game.exe'), 'game');
  assert.equal(game(e, 'b1').incomplete, 0);
});

test('verify is refused for an archive install, a newer build on the server, and a game not installed', async (t) => {
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(1000) }, b1: { name: 'B', tree: TREE } });
  await assert.rejects(e.dl.verify('b1'), { status: 404 });
  await finish(e, e.dl.enqueue('g1'));
  await assert.rejects(e.dl.verify('g1'), { status: 409, message: /archive/ });
  await finish(e, e.dl.enqueue('b1'));
  e.srv.depots.b1.tree = { ...TREE, 'cfg.ini': 'x=2' };
  await e.srv.publish('b1');
  await assert.rejects(e.dl.verify('b1'), { status: 409, message: /update the game first/ });
});

test('a drive that fills up while extracting stops the extraction and tells the player', async (t) => {
  let free = 1e12;
  let stopped = false;
  // Like an unpacker that would go on for ever on a full drive: it only ends when it is stopped.
  const extractFn = (u, a, d, onPct, { signal }) => new Promise((resolve, reject) => {
    free = 1024;
    signal.addEventListener('abort', () => {
      stopped = true;
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    });
  });
  const e = await mkEnv(t, { g1: { name: 'G', file: bytes(5000) } }, { extractFn, statfs: async () => ({ bavail: free, bsize: 1 }) });
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.ok(stopped);
  assert.equal(e.row(id).status, 'error');
  assert.equal(e.row(id).error_msg, 'Not enough disk space on the game drive');
  const note = e.db.prepare("SELECT data_json FROM notifications WHERE type = 'download_failed'").get();
  assert.equal(JSON.parse(note.data_json).name, 'G');
  assert.ok(fs.existsSync(e.part('g1')));
});

for (const [name, depot, only] of [
  ['manifest', { b1: { name: 'B', tree: { 'a.bin': 'A' } } }, ['manifest']],
  ['file list', { b1: { name: 'B', tree: { 'a.bin': 'A' } } }, ['filelist']],
  ['chunk', { b1: { name: 'B', tree: { 'a.bin': 'A' } } }, ['chunk']],
  ['archive', { b1: { name: 'B', file: bytes(5000) } }, ['download']],
]) {
  test(`maintenance on the ${name}: fails at once with the server's message, and retry completes`, async (t) => {
    const e = await mkEnv(t, depot);
    e.srv.maintenance = { message: 'Back at 8', only };
    const enqueue = e.dl.enqueue('b1');
    if (only[0] === 'manifest') {
      await assert.rejects(enqueue, /Back at 8/);
      assert.equal(e.srv.requests.filter((r) => r.action === 'manifest').length, 1);
      return;
    }
    const { id } = await enqueue;
    await e.dl.onIdle();
    assert.equal(e.row(id).status, 'error');
    assert.match(e.row(id).error_msg, /Back at 8/);
    assert.equal(e.srv.requests.filter((r) => r.action === only[0]).length, 1);
    e.srv.maintenance = null;
    e.dl.retry(id);
    await e.dl.onIdle();
    assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  });
}

for (const [name, depot, only] of [
  ['file list', { b1: { name: 'B', tree: { 'a.bin': 'A' } } }, 'filelist'],
  ['chunk', { b1: { name: 'B', tree: { 'a.bin': 'A' } } }, 'chunk'],
]) {
  test(`a missing drive on the ${name}: fails at once with the server's message, and retry completes`, async (t) => {
    const e = await mkEnv(t, depot);
    e.srv.maintenance = { unavailable: true, only: [only] };
    const { id } = await e.dl.enqueue('b1');
    await e.dl.onIdle();
    assert.equal(e.row(id).status, 'error');
    assert.match(e.row(id).error_msg, /Game storage is unavailable/);
    assert.equal(e.srv.requests.filter((r) => r.action === only).length, 1);
    e.srv.maintenance = null;
    e.dl.retry(id);
    await e.dl.onIdle();
    assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  });
}

test('a drive that goes missing halfway: the partial file is kept and retry continues it', async (t) => {
  const file = bytes(300_000);
  let e;
  const sleep = async () => { e.srv.maintenance = { unavailable: true, only: ['download'] }; };
  e = await mkEnv(t, { g1: { name: 'G', file, dropAfter: 100_000 } }, { sleep });
  const { id } = await e.dl.enqueue('g1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'error');
  assert.match(e.row(id).error_msg, /Game storage is unavailable/);
  assert.equal(e.srv.downloads().length, 2);
  const kept = fs.statSync(e.part('g1')).size;
  assert.ok(kept > 0 && kept < file.length);
  e.srv.maintenance = null;
  e.dl.retry(id);
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'complete', e.row(id).error_msg);
  assert.equal(e.srv.downloads().at(-1).range, `bytes=${kept}-`);
  assert.equal(e.extracted[0].sha, sha256(file));
});

test('a plain 503 is still retried', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', file: bytes(5000) } });
  e.srv.maintenance = { only: ['download'] };
  const { id } = await e.dl.enqueue('b1');
  await e.dl.onIdle();
  assert.equal(e.row(id).status, 'error');
  assert.ok(e.srv.downloads().length > 1);
});

test('a server that wants a sign-in: fails at once and says so', async (t) => {
  const e = await mkEnv(t, { b1: { name: 'B', file: bytes(5000) } });
  e.srv.signIn = true;
  await assert.rejects(e.dl.enqueue('b1'), /Sign in required/);
  assert.equal(e.srv.requests.filter((r) => r.action === 'manifest').length, 1);
});

test('active() is true only for downloads that quitting would stop', async (t) => {
  const e = await mkEnv(t, {});
  const d = createDownloader({ db: e.db, remote: {}, push: e.push, tmpDir: e.tmpDir, unrarPath: 'U' });
  e.db.prepare("INSERT INTO downloads (appid, game_name, status) VALUES ('1', 'g', 'paused')").run();
  for (const [status, expected] of [['paused', false], ['error', false], ['complete', false], ['queued', true], ['downloading', true], ['verifying', true], ['extracting', true]]) {
    e.db.prepare('UPDATE downloads SET status = ?').run(status);
    assert.equal(d.active(), expected, status);
  }
});
