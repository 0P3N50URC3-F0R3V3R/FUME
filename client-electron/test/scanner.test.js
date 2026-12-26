'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createScanner } = require('../game/scanner');
const { createMessageHandler } = require('../core/messages');
const { waitFor } = require('./helpers/udp');

const FILES = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-scanner-'));
const RAR = path.join(FILES, 'game.RAR');
fs.writeFileSync(RAR, 'x');
fs.writeFileSync(path.join(FILES, 'game.tar'), 'x');
test.after(() => fs.rmSync(FILES, { recursive: true, force: true }));

const account = (who = { signedIn: true, role: 'admin' }) => ({ status: () => who, call: async () => ({ status: 404 }) });

function make(scanFn, extra = {}) {
  const events = [];
  const scanner = createScanner({
    account: account(), push: { emit: (type, data) => events.push([type, data]) },
    unrarPath: 'U', tmpDir: path.join(FILES, 'tmp'), scanFn, ...extra,
  });
  return { scanner, events };
}

// Stays pending until the test settles it or the scan is aborted.
function pending() {
  const calls = [];
  const scanFn = (opts) => new Promise((resolve, reject) => {
    calls.push({ ...opts, resolve });
    opts.signal.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
  });
  return { calls, scanFn };
}

test('resolves with the scan and pushes its stages', async () => {
  let got;
  const { scanner, events } = make(async (opts) => {
    got = opts;
    opts.onProgress({ stage: 'listing' });
    opts.onProgress({ stage: 'reading' });
    return { name: 'game' };
  });
  assert.deepEqual(await scanner.start(RAR), { ok: true, scan: { name: 'game' } });
  assert.deepEqual([got.archive, got.unrarPath, got.tmpDir], [RAR, 'U', path.join(FILES, 'tmp')]);
  assert.deepEqual(events, [['scan', { stage: 'listing' }], ['scan', { stage: 'reading' }]]);
});

test('a folder is scanned as a folder, whatever its name', async () => {
  const folder = path.join(FILES, 'folder.rar');
  fs.mkdirSync(folder, { recursive: true });
  let got;
  const folderFn = async (opts) => { got = opts; opts.onProgress({ stage: 'listing' }); return { name: 'folder rar' }; };
  const { scanner, events } = make(async () => assert.fail('scanned as an archive'), { folderFn });
  assert.deepEqual(await scanner.start(folder), { ok: true, scan: { name: 'folder rar' } });
  assert.equal(got.folder, folder);
  assert.deepEqual(events, [['scan', { stage: 'listing' }]]);
});

test('a real folder is scanned by default', async () => {
  const folder = path.join(FILES, 'real');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'g.exe'), 'MZ');
  const r = await make(undefined).scanner.start(folder);
  assert.deepEqual([r.ok, r.scan.name, r.scan.exes[0].path], [true, 'real', 'g.exe']);
});

test('refuses non-admins, non-archives and unreadable files without scanning', async () => {
  let scans = 0;
  const scanFn = async () => { scans++; };
  for (const who of [{ signedIn: false }, { signedIn: true, role: 'user' }]) {
    assert.deepEqual(await make(scanFn, { account: account(who) }).scanner.start(RAR), { ok: false, error: 'Admin rights required' });
  }
  const { scanner } = make(scanFn);
  assert.deepEqual(await scanner.start(path.join(FILES, 'game.tar')), { ok: false, error: 'Pick a folder or a .rar, .zip or .7z file' });
  assert.deepEqual(await scanner.start(undefined), { ok: false, error: 'Pick a folder or a .rar, .zip or .7z file' });
  assert.deepEqual(await scanner.start(path.join(FILES, 'missing.rar')), { ok: false, error: 'The folder or file cannot be read' });
  assert.equal(scans, 0);
});

test('a second scan cancels the first', async () => {
  const p = pending();
  const { scanner, events } = make(p.scanFn);
  const first = scanner.start(RAR);
  await waitFor(() => p.calls.length === 1);
  const second = scanner.start(RAR);
  assert.deepEqual(await first, { ok: false, error: 'Cancelled' });
  await waitFor(() => p.calls.length === 2);
  assert.equal(p.calls[1].signal.aborted, false);
  p.calls[0].onProgress({ stage: 'reading' });
  assert.deepEqual(events, []);
  p.calls[1].resolve({ name: 'second' });
  assert.deepEqual(await second, { ok: true, scan: { name: 'second' } });
});

test('a refused request leaves the running scan alone', async () => {
  const p = pending();
  const { scanner } = make(p.scanFn);
  const first = scanner.start(RAR);
  await waitFor(() => p.calls.length === 1);
  await scanner.start('x.zip');
  assert.equal(p.calls[0].signal.aborted, false);
  p.calls[0].resolve(1);
  assert.deepEqual(await first, { ok: true, scan: 1 });
});

test('cancel and stop end the running scan, even one that still answers', async () => {
  for (const end of ['cancel', 'stop']) {
    const p = pending();
    const { scanner } = make(p.scanFn);
    const run = scanner.start(RAR);
    scanner[end]();
    assert.deepEqual(await run, { ok: false, error: 'Cancelled' });
  }
  const late = make(async () => { await null; return {}; }).scanner;
  const run = late.start(RAR);
  late.cancel();
  assert.deepEqual(await run, { ok: false, error: 'Cancelled' });
  late.cancel();
});

test('scan errors resolve as a refusal', async () => {
  const { scanner } = make(async () => { throw new Error('unrar failed (exit 3)'); });
  assert.deepEqual(await scanner.start(RAR), { ok: false, error: 'unrar failed (exit 3)' });
});

test('work folders left by an earlier run are removed', async () => {
  const tmpDir = path.join(FILES, 'swept');
  for (const name of ['scan-old', 'keep']) fs.mkdirSync(path.join(tmpDir, name, 'out'), { recursive: true });
  make(async () => ({}), { tmpDir });
  assert.ok(await waitFor(() => !fs.existsSync(path.join(tmpDir, 'scan-old'))));
  assert.ok(fs.existsSync(path.join(tmpDir, 'keep')));
});

test('scan_cancel cancels the scan', () => {
  let cancelled = 0;
  createMessageHandler({ services: { scanner: { cancel: () => cancelled++ } } })({ type: 'scan_cancel' });
  assert.equal(cancelled, 1);
});
