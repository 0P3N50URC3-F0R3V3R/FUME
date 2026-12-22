'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const u = require('../core/updater');
const { fakeGithub, makeZip, sha256 } = require('./helpers/fake-github');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fume-upd-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Electron's own binary does not run without its DLLs.
const NODE = require('node:child_process').execFileSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' }).trim();
const CLIENT = { 'FUME.exe': 'NEW EXE', 'resources/app/main.js': 'new main' };

test('versions compare by semver 2.0', () => {
  const order = ['0.1.0-alpha', '0.1.0-alpha.1', '0.1.0-alpha.beta', '0.1.0-beta', '0.1.0-beta.2', '0.1.0-beta.11', '0.1.0-rc.1', '0.1.0', '0.1.1', '0.2.0', '1.0.0', '1.0.10', '2.0.0'];
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) assert.equal(u.compareVersions(order[i], order[j]), Math.sign(i - j), `${order[i]} vs ${order[j]}`);
  }
  assert.equal(u.compareVersions('v1.2.3+abc', '1.2.3+xyz'), 0);
  assert.equal(u.compareVersions('0.9.0', '0.10.0'), -1);
});

test('parseVersion rejects what is not semver', () => {
  for (const bad of ['1.0', '01.0.0', '1.0.0-', '1.0.0-01', 'latest', '', '1.0.0.0', 'vv1.0.0']) assert.equal(u.parseVersion(bad), null, bad);
  assert.deepEqual(u.parseVersion('v1.2.3-rc.1+b5'), { core: [1, 2, 3], pre: ['rc', '1'] });
});

const rel = (tag, extra = {}) => ({
  tag_name: tag, draft: false, prerelease: false,
  assets: [
    { name: `fume-client-electron-${tag.replace(/^v/, '')}.zip`, size: 5, browser_download_url: 'http://x/c' },
    { name: `fume-server-node-${tag.replace(/^v/, '')}.zip`, size: 5, browser_download_url: 'http://x/s' },
    { name: 'SHA256SUMS.txt', size: 5, browser_download_url: 'http://x/sums' },
  ],
  ...extra,
});

test('pickRelease: newest eligible release, filtered by pre-release, draft, version and product', () => {
  const list = [rel('v0.9.1'), rel('v0.10.0-rc.1', { prerelease: true }), rel('v0.9.5', { draft: true }), rel('v0.9.0'), rel('v0.8.0'), rel('nonsense'), rel('v0.9.2')];
  const pick = (o) => u.pickRelease(list, { product: 'client-electron', current: '0.9.0', ...o })?.version;
  assert.equal(pick({}), '0.9.2');
  assert.equal(pick({ includePrerelease: true }), '0.10.0-rc.1');
  assert.equal(pick({ current: '0.9.2' }), undefined);
  assert.equal(pick({ current: '0.10.0-rc.1', includePrerelease: true }), undefined);
  assert.equal(u.pickRelease(list, { product: 'server-node', current: '0.9.0' }).zip.name, 'fume-server-node-0.9.2.zip');
});

test('pickRelease: a release without the product zip or SHA256SUMS.txt is skipped', () => {
  const noZip = rel('v1.0.0', { assets: [{ name: 'fume-server-node-1.0.0.zip', browser_download_url: 'x' }, { name: 'SHA256SUMS.txt', browser_download_url: 'x' }] });
  const noSums = rel('v1.1.0', { assets: [{ name: 'fume-client-electron-1.1.0.zip', browser_download_url: 'x' }] });
  assert.equal(u.pickRelease([noZip, noSums, rel('v0.9.1')], { product: 'client-electron', current: '0.9.0' }).version, '0.9.1');
  assert.equal(u.pickRelease([noZip], { product: 'client-electron', current: '0.9.0' }), null);
});

test('parseSums keeps good lines only', () => {
  const good = 'a'.repeat(64);
  const sums = u.parseSums(`${good}  a.zip\r\n${'B'.repeat(64)}  b c.zip\n${'c'.repeat(63)}  short.zip\n${good} one-space.zip\nnot a line\n${good}  \n`);
  assert.deepEqual([...sums], [['a.zip', good], ['b c.zip', 'b'.repeat(64)]]);
});

test('checkForUpdate: finds the release, sends the headers, reports size, notes and sha', async () => {
  const gh = await fakeGithub();
  try {
    gh.add({ tag: 'v0.9.1', products: { 'client-electron': CLIENT, 'server-node': { 'server.js': 'x' } }, body: 'what is new' });
    const r = await u.checkForUpdate({ product: 'client-electron', current: '0.9.0', api: gh.api, now: () => 1766140000000 });
    assert.equal(r.error, null);
    assert.equal(r.current, '0.9.0');
    assert.equal(r.checkedAt, 1766140000);
    const zip = makeZip(CLIENT);
    assert.deepEqual(r.available, {
      version: '0.9.1', prerelease: false, notes: 'what is new', size: zip.length,
      assetUrl: `${gh.url}/dl/v0.9.1/fume-client-electron-0.9.1.zip`, sha256: sha256(zip),
    });
    assert.equal(gh.hits[0].url, '/repos/0P3N50URC3-F0R3V3R/FUME/releases?per_page=30');
    assert.equal(gh.hits[0].headers['user-agent'], 'FUME-updater/0.9.0');
    assert.equal(gh.hits[0].headers.accept, 'application/vnd.github+json');
  } finally { await gh.close(); }
});

test('checkForUpdate: nothing newer gives available null, no error', async () => {
  const gh = await fakeGithub();
  try {
    gh.add({ tag: 'v0.9.0', products: { 'client-electron': CLIENT } });
    const r = await u.checkForUpdate({ product: 'client-electron', current: '0.9.0', api: gh.api });
    assert.deepEqual([r.available, r.error], [null, null]);
  } finally { await gh.close(); }
});

test('checkForUpdate: a release whose sums have no good line for the zip is skipped for the next one', async () => {
  const gh = await fakeGithub();
  try {
    gh.add({ tag: 'v0.9.1', products: { 'client-electron': CLIENT } });
    gh.add({ tag: 'v0.9.2', products: { 'client-electron': CLIENT }, sums: 'bad' });
    gh.add({ tag: 'v0.9.3', products: { 'client-electron': CLIENT }, sums: 'none' });
    const r = await u.checkForUpdate({ product: 'client-electron', current: '0.9.0', api: gh.api });
    assert.equal(r.available.version, '0.9.1');
  } finally { await gh.close(); }
});

test('checkForUpdate: pre-releases only when asked', async () => {
  const gh = await fakeGithub();
  try {
    gh.add({ tag: 'v0.9.1', products: { 'client-electron': CLIENT } });
    gh.add({ tag: 'v0.9.2-rc.1', prerelease: true, products: { 'client-electron': CLIENT } });
    assert.equal((await u.checkForUpdate({ product: 'client-electron', current: '0.9.0', api: gh.api })).available.version, '0.9.1');
    const r = await u.checkForUpdate({ product: 'client-electron', current: '0.9.0', includePrerelease: true, api: gh.api });
    assert.deepEqual([r.available.version, r.available.prerelease], ['0.9.2-rc.1', true]);
  } finally { await gh.close(); }
});

test('checkForUpdate: HTTP 403 and 429 say rate limited and are not retried', async () => {
  const gh = await fakeGithub();
  try {
    for (const status of [403, 429]) {
      gh.hits.length = 0;
      gh.listStatus = status;
      const r = await u.checkForUpdate({ product: 'client-electron', current: '0.9.0', api: gh.api });
      assert.equal(r.error, 'rate limited, try later');
      assert.equal(r.available, null);
      assert.equal(gh.hits.length, 1);
    }
    gh.listStatus = 500;
    assert.match((await u.checkForUpdate({ product: 'client-electron', current: '0.9.0', api: gh.api })).error, /HTTP 500/);
  } finally { await gh.close(); }
});

test('checkForUpdate: bad JSON, an oversized list and an unreachable server are errors, not throws', async () => {
  const gh = await fakeGithub();
  try {
    gh.listBody = 'not json';
    assert.match((await u.checkForUpdate({ product: 'client-electron', current: '0.9.0', api: gh.api })).error, /invalid data/);
    gh.listBody = JSON.stringify([{ body: 'x'.repeat(5 * 1024 * 1024) }]);
    assert.match((await u.checkForUpdate({ product: 'client-electron', current: '0.9.0', api: gh.api })).error, /too large/);
  } finally { await gh.close(); }
  assert.match((await u.checkForUpdate({ product: 'client-electron', current: '0.9.0', api: gh.api })).error, /cannot reach/);
});

test('checkForUpdate: a server that never answers times out', async () => {
  const http = require('node:http');
  const server = http.createServer(() => {});
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const realFetch = globalThis.fetch;
  try {
    const fetch = (url, o) => realFetch(url, { ...o, signal: AbortSignal.any([o.signal, AbortSignal.timeout(300)]) });
    const r = await u.checkForUpdate({ product: 'client-electron', current: '0.9.0', api: `http://127.0.0.1:${server.address().port}`, fetch });
    assert.ok(r.error);
  } finally { server.closeAllConnections(); server.close(); }
});

test('download streams to a file, reports progress and returns the sha-256', async () => {
  const gh = await fakeGithub();
  const dir = tmp();
  try {
    const data = Buffer.alloc(3 * 1024 * 1024, 7);
    gh.add({ tag: 'v0.9.1', products: { 'client-electron': {} }, zips: { 'client-electron': data } });
    const { available } = await u.checkForUpdate({ product: 'client-electron', current: '0.9.0', api: gh.api });
    const seen = [];
    const out = await u.download(available, path.join(dir, 'a', 'package.zip'), (p) => seen.push(p.pct), { version: '0.9.0' });
    assert.equal(out.sha256, sha256(data));
    assert.equal(out.bytes, data.length);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'a', 'package.zip')), data);
    assert.equal(seen.at(-1), 100);
    assert.ok(seen.every((p, i) => !i || p > seen[i - 1]));
    assert.throws(() => u.verify(out.sha256, 'f'.repeat(64)), /checksum/);
    u.verify(out.sha256, out.sha256.toUpperCase());
  } finally { await gh.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('download refuses more bytes than announced and leaves no file', async () => {
  const gh = await fakeGithub();
  const dir = tmp();
  try {
    gh.add({ tag: 'v0.9.1', products: { 'client-electron': {} }, zips: { 'client-electron': Buffer.alloc(1000) } });
    const { available } = await u.checkForUpdate({ product: 'client-electron', current: '0.9.0', api: gh.api });
    await assert.rejects(u.download({ ...available, size: 10 }, path.join(dir, 'p.zip')), /larger than announced/);
    assert.equal(fs.existsSync(path.join(dir, 'p.zip')), false);
  } finally { await gh.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('stage extracts a good archive and checks the main file', async () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'ok.zip'), makeZip({ 'FUME.exe': 'x', 'resources/app/a.js': 'a' }));
    await u.stage(path.join(dir, 'ok.zip'), path.join(dir, 'staged'), 'client-electron');
    assert.equal(fs.readFileSync(path.join(dir, 'staged', 'resources', 'app', 'a.js'), 'utf8'), 'a');
    fs.writeFileSync(path.join(dir, 'no.zip'), makeZip({ 'other.txt': 'x' }));
    await assert.rejects(u.stage(path.join(dir, 'no.zip'), path.join(dir, 'staged2'), 'client-electron'), /does not contain FUME.exe/);
    assert.equal(fs.existsSync(path.join(dir, 'staged2')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('stage rejects zip-slip entries and writes nothing outside the folder', async () => {
  const dir = tmp();
  try {
    for (const evil of ['../evil.txt', 'a/../../evil.txt', '/evil.txt', '\\evil.txt', 'C:/evil.txt', 'C:evil.txt', 'a/b/..\\..\\..\\evil.txt', 'x.txt:stream']) {
      fs.writeFileSync(path.join(dir, 'bad.zip'), makeZip({ 'FUME.exe': 'x', [evil]: 'EVIL' }));
      const staged = path.join(dir, 'in', 'staged');
      await assert.rejects(u.stage(path.join(dir, 'bad.zip'), staged, 'client-electron'), /unsafe path/, evil);
      assert.equal(fs.existsSync(path.join(dir, 'evil.txt')), false, evil);
      assert.equal(fs.existsSync(path.join(dir, 'in', 'evil.txt')), false, evil);
      assert.equal(fs.existsSync(staged), false, evil);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function appFolder(parent) {
  const app = path.join(parent, 'FUME app (test)');
  fs.mkdirSync(path.join(app, 'data'), { recursive: true });
  fs.mkdirSync(path.join(app, 'resources', 'app'), { recursive: true });
  fs.writeFileSync(path.join(app, 'FUME.exe'), 'OLD EXE');
  fs.writeFileSync(path.join(app, 'config.json'), '{"mine":true}');
  fs.writeFileSync(path.join(app, 'data', 'fume.db'), 'USER DATA');
  fs.writeFileSync(path.join(app, 'resources', 'app', 'main.js'), 'old main');
  fs.writeFileSync(path.join(app, 'resources', 'app', 'removed-in-new.js'), 'stays');
  return app;
}

const updater = (app, api, over = {}) => u.createUpdater({
  product: 'client-electron', version: '0.9.0', appDir: app, execPath: path.join(app, 'FUME.exe'), api,
  settings: () => ({ mode: 'ask', prerelease: false }), exit: () => {}, spawnFn: () => ({ unref() {} }), ...over,
});

test('install: a checksum mismatch applies nothing and deletes the temp files', async () => {
  const gh = await fakeGithub();
  const dir = tmp();
  try {
    const app = appFolder(dir);
    gh.add({ tag: 'v0.9.1', products: { 'client-electron': CLIENT }, sums: 'wrong' });
    const states = [];
    let exited = false;
    const up = updater(app, gh.api, { exit: () => { exited = true; }, onProgress: (p) => states.push(p.state) });
    assert.ok((await up.check()).available);
    await assert.rejects(up.install(), /SHA-256/);
    assert.equal(exited, false);
    assert.deepEqual(states.filter((s, i) => s !== states[i - 1]), ['downloading', 'verifying', 'error']);
    assert.equal(fs.existsSync(path.join(app, 'update', '0.9.1')), false);
    assert.equal(fs.existsSync(path.join(app, 'update', 'apply.cmd')), false);
    assert.equal(fs.readFileSync(path.join(app, 'FUME.exe'), 'utf8'), 'OLD EXE');
    assert.equal(up.status().install.state, 'error');
  } finally { await gh.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('install refuses without a check, outside a packaged folder, and twice at once', async () => {
  const gh = await fakeGithub();
  const dir = tmp();
  try {
    const app = appFolder(dir);
    gh.add({ tag: 'v0.9.1', products: { 'client-electron': CLIENT } });
    assert.throws(() => updater(app, gh.api).install(), /check first/);
    const dev = updater(app, gh.api, { execPath: 'C:\\somewhere\\electron.exe' });
    await dev.check();
    assert.throws(() => dev.install(), /development checkout/);
    assert.match(dev.status().installable, /development checkout/);
    assert.equal(dev.status().available.version, '0.9.1');
    const unpackaged = updater(app, gh.api, { packaged: false });
    await unpackaged.check();
    assert.throws(() => unpackaged.install(), /development checkout/);
    const up = updater(app, gh.api);
    await up.check();
    assert.equal(up.status().installable, null);
    const first = up.install();
    assert.throws(() => up.install(), /already being installed/);
    await first;
  } finally { await gh.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('startup: off asks nothing, ignore stays silent, ask asks, auto installs', async () => {
  const gh = await fakeGithub();
  const dir = tmp();
  try {
    const app = appFolder(dir);
    gh.add({ tag: 'v0.9.1', products: { 'client-electron': CLIENT } });
    const run = async (mode) => {
      gh.hits.length = 0;
      const asked = [];
      let exited = false;
      const up = updater(app, gh.api, { settings: () => ({ mode, prerelease: false }), exit: () => { exited = true; } });
      const started = await up.startup({ ask: (a) => asked.push(a.version) });
      return { asked, exited, started, hits: gh.hits.length };
    };
    assert.deepEqual(await run('off'), { asked: [], exited: false, started: false, hits: 0 });
    const ignore = await run('ignore');
    assert.deepEqual([ignore.asked, ignore.exited, ignore.started], [[], false, false]);
    assert.ok(ignore.hits > 0);
    assert.deepEqual((await run('ask')).asked, ['0.9.1']);
    const auto = await run('auto');
    assert.deepEqual([auto.asked, auto.exited, auto.started], [[], true, true]);
    assert.ok(fs.existsSync(path.join(app, 'update', 'apply.cmd')));
  } finally { await gh.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('startup: the check of an earlier start stands for four hours, a manual check does not wait', async () => {
  const gh = await fakeGithub();
  const dir = tmp();
  try {
    const app = appFolder(dir);
    gh.add({ tag: 'v0.9.1', products: { 'client-electron': CLIENT } });
    let time = 1766140000000;
    const start = async (over) => {
      gh.hits.length = 0;
      const asked = [];
      const up = updater(app, gh.api, { now: () => time, ...over });
      await up.startup({ ask: (a) => asked.push(a.version) });
      return { up, asked, asksServer: gh.hits.length > 0 };
    };
    assert.equal((await start()).asksServer, true);
    time += 3 * 3600_000;
    const again = await start();
    assert.deepEqual([again.asksServer, again.asked, again.up.status().available.version], [false, ['0.9.1'], '0.9.1']);
    await again.up.check();
    assert.ok(gh.hits.length > 0);
    time += 5 * 3600_000;
    assert.equal((await start()).asksServer, true);
    assert.equal((await start({ version: '0.9.1' })).asksServer, true, 'another version checks for itself');
  } finally { await gh.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('apply.cmd end to end: waits for the program, replaces files, keeps data and config, relaunches, logs', { timeout: 120000 }, async () => {
  const gh = await fakeGithub();
  const dir = tmp();
  try {
    const app = appFolder(dir);
    gh.add({
      tag: 'v0.9.1',
      products: { 'client-electron': { ...CLIENT, 'config.json': '{"from":"zip"}', 'data/fume.db': 'FROM ZIP', 'fume.db': 'FROM ZIP', 'update/x.txt': 'x' } },
    });
    fs.copyFileSync(NODE, path.join(app, 'FUME.exe'));
    const running = spawn(path.join(app, 'FUME.exe'), ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'ignore' });
    let ended = 0;
    running.on('exit', () => { ended = Date.now(); });
    await sleep(300);
    let exited = false;
    const up = updater(app, gh.api, {
      spawnFn: undefined, exit: () => { exited = true; },
      relaunch: 'echo relaunched>"%APP%\\marker.txt"',
    });
    await up.check();
    await up.install();
    assert.ok(exited);
    const log = path.join(app, 'update', 'update.log');
    for (let i = 0; i < 300 && !fs.existsSync(log); i++) await sleep(100);
    assert.ok(fs.existsSync(log), 'update.log written');
    assert.match(fs.readFileSync(log, 'utf8'), /updated to 0\.9\.1/);
    assert.ok(ended > 0 && fs.statSync(path.join(app, 'marker.txt')).mtimeMs >= ended - 100, 'waited for the program to exit');
    assert.equal(fs.readFileSync(path.join(app, 'FUME.exe'), 'utf8'), 'NEW EXE');
    assert.equal(fs.readFileSync(path.join(app, 'resources', 'app', 'main.js'), 'utf8'), 'new main');
    assert.equal(fs.readFileSync(path.join(app, 'resources', 'app', 'removed-in-new.js'), 'utf8'), 'stays');
    assert.equal(fs.readFileSync(path.join(app, 'config.json'), 'utf8'), '{"mine":true}');
    assert.equal(fs.readFileSync(path.join(app, 'data', 'fume.db'), 'utf8'), 'USER DATA');
    assert.equal(fs.existsSync(path.join(app, 'fume.db')), false);
    assert.equal(fs.existsSync(path.join(app, 'update', 'x.txt')), false);
    assert.equal(fs.existsSync(path.join(app, 'update', '0.9.1')), false);
    assert.match(fs.readFileSync(path.join(app, 'marker.txt'), 'utf8'), /relaunched/);
  } finally { await gh.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('apply.cmd leaves everything alone and relaunches when the program never exits', { timeout: 120000 }, async () => {
  const dir = tmp();
  try {
    const app = appFolder(dir);
    const staged = path.join(app, 'update', '0.9.1', 'staged');
    fs.mkdirSync(staged, { recursive: true });
    fs.writeFileSync(path.join(staged, 'FUME.exe'), 'NEW EXE');
    const file = u.writeApplyScript({ product: 'client-electron', appDir: app, version: '0.9.1', relaunch: 'echo relaunched>"%APP%\\marker.txt"' });
    const text = fs.readFileSync(file, 'utf8').replace('WAITSEC=60', 'WAITSEC=2');
    fs.writeFileSync(file, text);
    fs.copyFileSync(NODE, path.join(app, 'FUME.exe'));
    const running = spawn(path.join(app, 'FUME.exe'), ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    await sleep(300);
    await new Promise((r) => spawn(process.env.ComSpec, ['/d', '/c', file], { stdio: 'ignore' }).on('exit', r));
    running.kill();
    assert.match(fs.readFileSync(path.join(app, 'update', 'update.log'), 'utf8'), /not applied/);
    assert.ok(fs.existsSync(path.join(app, 'marker.txt')));
    assert.equal(fs.existsSync(path.join(app, 'data', 'fume.db')), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test('the apply script survives percent signs and spaces in the folder name', () => {
  const dir = tmp();
  try {
    const app = path.join(dir, '100% FUME (x86)');
    fs.mkdirSync(app);
    const text = fs.readFileSync(u.writeApplyScript({ product: 'server-node', appDir: app, version: '1.0.0-rc.1', relaunch: u.relaunchLine('server-node', ['7071', '--x&y', '8080']) }), 'utf8');
    assert.ok(text.includes('set "APP=' + app.replace('%', '%%') + '"'));
    assert.ok(text.includes('start "FUME Server" "%APP%\\start.bat" 7071 8080'));
    assert.ok(text.includes('set "EXE=%APP%\\node.exe"'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
