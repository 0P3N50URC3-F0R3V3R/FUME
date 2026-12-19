'use strict';

// Client-local save backup/restore. Everything lives in temp dirs and env is injected, so no real
// profile folder is ever read or written.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-saves-log-'));

const { openDb } = require('../core/db');
const { createZipWriter, openZip } = require('../game/zip');
const { removeTree } = require('../core/saferemove');
const { expandSavePath, backupSaves, listBackups, restoreSaves, createExitHook } = require('../game/saves');
const { watchSession } = require('../game/procmon');
const { fakePush } = require('./helpers/fake-server');
const { mk } = require('./helpers/harness');

const APPID = '3001';
const ZIP_NAME = /^\d{8}-\d{6}(-\d+)?\.zip$/;

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function tree(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => {
      const p = path.join(dir, e.name);
      return e.isDirectory() ? tree(p, base) : [path.relative(base, p).replace(/\\/g, '/') + '=' + fs.readFileSync(p, 'utf8')];
    })
    .sort();
}

function world(t, savePaths = ['%APPDATA%\\Studio\\Game', '{install}\\saves'], { seedDb: db } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-saves-'));
  const home = path.join(root, 'home');
  const env = { USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local') };
  fs.mkdirSync(env.APPDATA, { recursive: true });
  fs.mkdirSync(env.LOCALAPPDATA, { recursive: true });
  const install = path.join(root, 'games', 'G');
  fs.mkdirSync(install, { recursive: true });
  const dataDir = path.join(root, 'data');
  db = db || openDb(':memory:');
  db.prepare('INSERT INTO games (appid, name, install_path, manifest_json) VALUES (?, ?, ?, ?)').run(
    APPID, 'Save Game', install, JSON.stringify({ success: true, save_paths: savePaths })
  );
  let clock = new Date(2026, 0, 2, 3, 4, 5).getTime();
  const opts = { dataDir, env, now: () => clock };
  t.after(() => removeTree(root));
  const appData = path.join(env.APPDATA, 'Studio', 'Game');
  return {
    root, home, env, install, dataDir, db, opts, appData,
    dir: path.join(dataDir, 'saves', APPID),
    tick: (ms = 1000) => { clock += ms; },
    setPaths: (p) => db.prepare('UPDATE games SET manifest_json = ? WHERE appid = ?').run(JSON.stringify({ save_paths: p }), APPID),
    seed: () => {
      write(path.join(appData, 'slot1.sav'), 'one');
      write(path.join(appData, 'deep', 'er', 'slot2.sav'), 'two'.repeat(1000));
      write(path.join(install, 'saves', 'cfg.ini'), '');
      write(path.join(install, 'game.exe'), 'not a save');
    },
    backup: (extra) => backupSaves(db, APPID, { ...opts, ...extra }),
    restore: (name, extra) => restoreSaves(db, APPID, name, { ...opts, ...extra }),
    list: () => listBackups(APPID, { dataDir }),
  };
}

async function entriesOf(file) {
  const z = await openZip(file);
  const out = {};
  try {
    for (const e of z.entries) out[e.name] = (await z.read(e)).toString('utf8');
  } finally {
    await z.close();
  }
  return out;
}

async function craft(w, name, entries, { appid = APPID, roots = [{ index: 0, pattern: '%APPDATA%\\Studio\\Game' }] } = {}) {
  fs.mkdirSync(w.dir, { recursive: true });
  const file = path.join(w.dir, name);
  fs.rmSync(file, { force: true });
  const z = await createZipWriter(file);
  await z.add('fume-saves.json', Buffer.from(JSON.stringify({ appid, createdAt: 0, roots })));
  for (const [n, c] of entries) await z.add(n, Buffer.from(c));
  await z.finish();
  return file;
}

// ---- expandSavePath --------------------------------------------------------------------------------

test('expandSavePath expands every token, case-insensitively', (t) => {
  const w = world(t);
  const x = (p) => expandSavePath(p, { installPath: w.install, env: w.env });
  assert.equal(x('{install}\\saves'), path.join(w.install, 'saves'));
  assert.equal(x('{INSTALL}/data/saves/'), path.join(w.install, 'data', 'saves'));
  assert.equal(x('%userprofile%\\Documents\\My Games\\Foo'), path.join(w.home, 'Documents', 'My Games', 'Foo'));
  assert.equal(x('%APPDATA%\\Foo\\*.sav'), path.join(w.env.APPDATA, 'Foo', '*.sav'));
  assert.equal(x('%LocalAppData%\\Foo\\slot?\\data'), path.join(w.env.LOCALAPPDATA, 'Foo', 'slot?', 'data'));
  assert.equal(x('%USERPROFILE%\\AppData\\LocalLow\\Studio\\Game'), path.join(w.home, 'AppData', 'LocalLow', 'Studio', 'Game'));
  assert.equal(x('%USERPROFILE%\\Saved Games\\Foo'), path.join(w.home, 'Saved Games', 'Foo'));
  assert.equal(x('%USERPROFILE%\\OneDrive - Contoso\\Documents\\My Games\\Foo'), path.join(w.home, 'OneDrive - Contoso', 'Documents', 'My Games', 'Foo'));
  assert.equal(x('%USERPROFILE%\\OneDriveBackupTool'), path.join(w.home, 'OneDriveBackupTool'));
});

test('OneDrive folders named by the environment are broad when below the profile', (t) => {
  const w = world(t);
  for (const name of ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer']) {
    const env = { ...w.env, [name]: path.join(w.home, 'Cloud', 'Sync') };
    const x = (p) => expandSavePath(p, { installPath: w.install, env });
    for (const tail of ['Cloud', 'Cloud\\Sync', 'Cloud\\Sync\\Documents', 'Cloud\\Sync\\Documents\\My Games', 'Cloud\\Sync\\Desktop',
      'Cloud\\Sync\\Pictures', 'Cloud\\Sync\\*', 'Cloud\\Sync\\Documents\\*']) {
      assert.throws(() => x('%USERPROFILE%\\' + tail), /save path/i, name + ' ' + tail);
    }
    assert.equal(x('%USERPROFILE%\\Cloud\\Sync\\Documents\\Foo'), path.join(w.home, 'Cloud', 'Sync', 'Documents', 'Foo'));
  }
  // Outside the profile, or the profile itself, the variable changes nothing.
  for (const dir of [w.home, path.join(w.root, 'elsewhere')]) {
    const env = { ...w.env, OneDrive: dir };
    assert.ok(expandSavePath('%USERPROFILE%\\Studio', { installPath: w.install, env }));
  }
});

const REFUSED = [
  '', 'saves', '.\\saves', '\\saves', 'C:\\Users\\x\\saves', 'C:saves', '\\\\server\\share\\x', '\\\\?\\C:\\x', '\\\\.\\PhysicalDrive0',
  '//server/share', '%TEMP%\\x', '%PROGRAMDATA%\\x', '%APPDATA', '$APPDATA\\x', '{documents}\\x', ' %APPDATA%\\Foo', 'x\\%APPDATA%\\Foo',
  '%APPDATA%Foo', '{install}saves', '{install}', '{install}\\', '%APPDATA%', '%APPDATA%\\', '%USERPROFILE%', '%LOCALAPPDATA%\\.',
  '%APPDATA%\\..\\x', '%APPDATA%\\Foo\\..', '{install}\\..\\other', '{install}\\a\\..\\..\\b', '%APPDATA%\\Foo\\.\\x',
  '%APPDATA%\\Foo\\%USERNAME%', '%APPDATA%\\%APPDATA%\\x', '{install}\\{install}', '{install}\\{x}', '%APPDATA%\\a}b',
  '%APPDATA%\\C:\\x', '{install}\\C:', '%APPDATA%\\Foo\\f:stream', '%APPDATA%\\\\server\\share', '{install}\\\\x', '%APPDATA%\\Foo\\\\x',
  '%APPDATA%\\Foo.', '%APPDATA%\\Foo \\x', '%USERPROFILE%\\Documents.\\x', '%APPDATA%\\Foo\\...', '%APPDATA%\\a|b', '%APPDATA%\\a\u0000b',
  '%APPDATA%\\CON', '{install}\\saves\\nul.txt', '%APPDATA%\\Foo\\**', '%APPDATA%\\Foo\\a**b',
  '%APPDATA%\\*', '%APPDATA%\\*\\saves', '%USERPROFILE%\\*.*\\x', '%LOCALAPPDATA%\\??\\x', '{install}\\*', '{install}\\*.*', '{install}\\*\\*',
  '%USERPROFILE%\\AppData', '%USERPROFILE%\\AppData\\Roaming', '%USERPROFILE%\\AppData\\Local', '%USERPROFILE%\\AppData\\LocalLow',
  '%USERPROFILE%\\Documents', '%USERPROFILE%\\desktop', '%USERPROFILE%\\Downloads', '%USERPROFILE%\\Pictures', '%USERPROFILE%\\Music',
  '%USERPROFILE%\\Videos', '%USERPROFILE%\\Saved Games', '%USERPROFILE%\\OneDrive', '%USERPROFILE%\\Documents\\My Games\\',
  '%USERPROFILE%\\Documents\\*', '%USERPROFILE%\\Documents\\*.sav', '%USERPROFILE%\\Documents\\Game*\\saves',
  '%USERPROFILE%\\Documents\\My Games\\*', '%USERPROFILE%\\AppData\\Local\\Foo*', '%USERPROFILE%\\AppData\\*\\x', '%APPDATA%\\Foo*',
  '%APPDATA%\\Microsoft\\Windows', '%APPDATA%\\microsoft', '%LOCALAPPDATA%\\Microsoft\\Edge', '%LOCALAPPDATA%\\Programs\\App',
  '%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup', '%USERPROFILE%\\AppData\\Roaming\\Microsoft\\x',
  '%USERPROFILE%\\OneDrive - Contoso', '%USERPROFILE%\\onedrive - Contoso Ltd\\', '%USERPROFILE%\\OneDrive - Contoso\\Documents',
  '%USERPROFILE%\\OneDrive - Contoso\\Documents\\My Games', '%USERPROFILE%\\OneDrive - Contoso\\Desktop', '%USERPROFILE%\\OneDrive - Contoso\\Pictures',
  '%USERPROFILE%\\OneDrive - Contoso\\*', '%USERPROFILE%\\OneDrive - Contoso\\Documents\\*.docx', '%USERPROFILE%\\OneDrive - Contoso\\Documents\\Game*',
  '%USERPROFILE%\\OneDrive - Contoso\\Documents\\My Games\\*', '%USERPROFILE%\\OneDrive\\*',
  '%USERPROFILE%\\AppData\\LocalLow\\Microsoft\\x', '%USERPROFILE%\\AppData\\Local\\Programs\\x', '%USERPROFILE%\\AppData\\Microsoft\\x',
];

test('expandSavePath refuses every disallowed pattern', (t) => {
  const w = world(t);
  for (const p of REFUSED) {
    assert.throws(() => expandSavePath(p, { installPath: w.install, env: w.env }), /save path/i, JSON.stringify(p));
  }
  for (const p of [null, undefined, 5, {}]) assert.throws(() => expandSavePath(p, { installPath: w.install, env: w.env }), /save path/i);
  assert.throws(() => expandSavePath('{install}\\saves', { installPath: '', env: w.env }), /save path/i);
  assert.throws(() => expandSavePath('{install}\\saves', { installPath: 'relative\\dir', env: w.env }), /save path/i);
  assert.throws(() => expandSavePath('{install}\\saves', { installPath: 'C:\\', env: w.env }), /save path/i);
  assert.throws(() => expandSavePath('%APPDATA%\\x', { installPath: w.install, env: {} }), /save path/i);
});

test('wildcard matches that land on broad or forbidden folders are skipped', async (t) => {
  const w = world(t, [
    '%USERPROFILE%\\Doc*', '%USERPROFILE%\\Doc*\\*', '%USERPROFILE%\\App*\\Roaming\\Microsoft', '%USERPROFILE%\\App*\\Roam*',
    '%USERPROFILE%\\AppData\\*', '%USERPROFILE%\\One*', '%USERPROFILE%\\One*\\*', '%USERPROFILE%\\One*\\Doc*',
    '%USERPROFILE%\\One*\\Documents\\*',
  ]);
  write(path.join(w.home, 'OneDrive - Contoso', 'Desktop', 'notes.txt'), 'secret');
  write(path.join(w.home, 'OneDrive - Contoso', 'Documents', 'contract.docx'), 'secret');
  write(path.join(w.home, 'Documents', 'private.txt'), 'secret');
  write(path.join(w.home, 'Documents', 'Sub', 'private2.txt'), 'secret');
  write(path.join(w.env.APPDATA, 'Microsoft', 'cred'), 'secret');
  assert.equal(await w.backup(), null);
  assert.deepEqual(w.list(), []);
});

test('a wildcard-heavy server pattern cannot stall matching', async (t) => {
  const w = world(t, ['{install}\\s\\*a*a*a*a*a*b']);
  write(path.join(w.install, 's', 'a'.repeat(150)), 'x');
  const started = Date.now();
  assert.equal(await w.backup(), null);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

// ---- backup ----------------------------------------------------------------------------------------

test('backup writes the expected entries under p<index>/ relative to the token root', async (t) => {
  const w = world(t);
  w.seed();
  const name = await w.backup();
  assert.equal(name, '20260102-030405.zip');
  const got = await entriesOf(path.join(w.dir, name));
  const meta = JSON.parse(got['fume-saves.json']);
  assert.equal(meta.appid, APPID);
  assert.deepEqual(meta.roots, [{ index: 0, pattern: '%APPDATA%\\Studio\\Game' }, { index: 1, pattern: '{install}\\saves' }]);
  delete got['fume-saves.json'];
  assert.deepEqual(got, {
    'p0/Studio/Game/slot1.sav': 'one',
    'p0/Studio/Game/deep/er/slot2.sav': 'two'.repeat(1000),
    'p1/saves/cfg.ini': '',
  });
  const [b] = w.list();
  assert.equal(b.name, name);
  assert.equal(b.size, fs.statSync(path.join(w.dir, name)).size);
  assert.equal(typeof b.mtime, 'number');
});

test('backup handles wildcard and single-file patterns; an invalid pattern is skipped, not fatal', async (t) => {
  const w = world(t, ['C:\\Windows', '%LOCALAPPDATA%\\Studio\\slot?\\*.sav', '{install}\\profile.dat']);
  write(path.join(w.env.LOCALAPPDATA, 'Studio', 'slot1', 'a.sav'), 'a');
  write(path.join(w.env.LOCALAPPDATA, 'Studio', 'slot2', 'b.SAV'), 'b');
  write(path.join(w.env.LOCALAPPDATA, 'Studio', 'slot2', 'b.txt'), 'no');
  write(path.join(w.env.LOCALAPPDATA, 'Studio', 'slot10', 'c.sav'), 'no');
  write(path.join(w.install, 'profile.dat'), 'p');
  const got = await entriesOf(path.join(w.dir, await w.backup()));
  delete got['fume-saves.json'];
  assert.deepEqual(got, { 'p1/Studio/slot1/a.sav': 'a', 'p1/Studio/slot2/b.SAV': 'b', 'p2/profile.dat': 'p' });
});

test('backup returns null without save_paths, with nothing matching, or for an unknown game', async (t) => {
  const w = world(t, []);
  assert.equal(await w.backup(), null);
  w.setPaths(['%APPDATA%\\Studio\\Nothing']);
  assert.equal(await w.backup(), null);
  w.db.prepare('UPDATE games SET manifest_json = NULL').run();
  assert.equal(await w.backup(), null);
  assert.equal(await backupSaves(w.db, 'nope', w.opts), null);
  assert.ok(!fs.existsSync(w.dir) || fs.readdirSync(w.dir).length === 0);
});

test('seven backups leave the newest five; same-second names get a suffix', async (t) => {
  const w = world(t);
  w.seed();
  const names = [];
  for (let i = 0; i < 7; i++) {
    write(path.join(w.appData, 'slot1.sav'), 'v' + i);
    names.push(await w.backup());
    if (i % 2) w.tick();
  }
  assert.deepEqual(names.slice(0, 3), ['20260102-030405.zip', '20260102-030405-2.zip', '20260102-030406.zip']);
  assert.deepEqual(w.list().map((b) => b.name), names.slice(2).reverse());
  assert.equal(fs.readdirSync(w.dir).length, 5);
});

test('pruning never removes the backup just made, even if the clock went backwards', async (t) => {
  const w = world(t);
  w.seed();
  for (let i = 0; i < 2; i++) { write(path.join(w.appData, 'slot1.sav'), 'v' + i); await w.backup({ keep: 2 }); w.tick(); }
  w.tick(-3600_000);
  write(path.join(w.appData, 'slot1.sav'), 'old-clock');
  const name = await w.backup({ keep: 2 });
  assert.equal(w.list().length, 2);
  assert.ok(w.list().some((b) => b.name === name));
});

test('an unchanged save set does not create a duplicate; a changed one does', async (t) => {
  const w = world(t);
  w.seed();
  assert.match(await w.backup(), ZIP_NAME);
  w.tick(5000);
  assert.equal(await w.backup(), null);
  assert.deepEqual(fs.readdirSync(w.dir), ['20260102-030405.zip']);
  write(path.join(w.appData, 'slot1.sav'), 'One');
  assert.equal(await w.backup(), '20260102-030410.zip');
  w.tick();
  fs.rmSync(path.join(w.appData, 'slot1.sav'));
  assert.match(await w.backup(), ZIP_NAME);
  w.tick();
  w.setPaths(['%APPDATA%\\Studio\\Gam?\\..', '%APPDATA%\\Studio\\Game', '{install}\\saves']);
  assert.match(await w.backup(), ZIP_NAME, 'changed pattern list is a new backup');
});

test('limits abort the backup with a logged error and leave no file behind', async (t) => {
  const w = world(t);
  w.seed();
  await assert.rejects(w.backup({ limits: { maxFiles: 2 } }), /too many files/i);
  await assert.rejects(w.backup({ limits: { maxBytes: 100 } }), /too large/i);
  assert.ok(!fs.existsSync(w.dir) || fs.readdirSync(w.dir).length === 0);
  assert.match(fs.readFileSync(path.join(process.env.FUME_DATA_DIR, 'fume.log'), 'utf8'), /ERROR: saves:.*too (many|large)/i);
  const { MAX_FILES, MAX_BYTES } = require('../game/saves');
  assert.deepEqual([MAX_FILES, MAX_BYTES], [20000, 2 * 1024 ** 3]);
});

test('junctions are skipped on backup, including a junctioned save root and a wildcard match', async (t) => {
  const w = world(t);
  w.seed();
  const outside = path.join(w.root, 'outside');
  write(path.join(outside, 'secret.txt'), 'secret');
  fs.symlinkSync(outside, path.join(w.appData, 'link'), 'junction');
  const got = await entriesOf(path.join(w.dir, await w.backup()));
  assert.ok(!Object.keys(got).some((n) => n.includes('secret')));
  assert.equal(Object.keys(got).length, 4);

  w.tick();
  fs.symlinkSync(outside, path.join(w.env.APPDATA, 'Studio', 'Linked'), 'junction');
  for (const p of ['%APPDATA%\\Studio\\Linked', '%APPDATA%\\Studio\\Lin*', '%APPDATA%\\Studio\\Linked\\secret.txt']) {
    w.setPaths([p]);
    assert.equal(await w.backup(), null, p);
  }
});

// ---- restore ---------------------------------------------------------------------------------------

test('restore recreates deleted files, overwrites changed ones and never deletes', async (t) => {
  const w = world(t);
  w.seed();
  const before = tree(w.appData);
  const name = await w.backup();
  w.tick();
  fs.rmSync(path.join(w.appData, 'deep'), { recursive: true });
  fs.rmSync(path.join(w.install, 'saves'), { recursive: true });
  write(path.join(w.appData, 'slot1.sav'), 'changed');
  write(path.join(w.appData, 'new.sav'), 'keep me');
  assert.deepEqual(await w.restore(name), { files: 3 });
  assert.deepEqual(tree(w.appData), [...before, 'new.sav=keep me'].sort());
  assert.equal(fs.readFileSync(path.join(w.install, 'saves', 'cfg.ini'), 'utf8'), '');
  assert.ok(!tree(w.appData).some((f) => f.includes('.fume-tmp')));
});

test('restore takes a prerestore safety backup; older ones are pruned once a newer regular backup exists', async (t) => {
  const w = world(t);
  w.seed();
  const name = await w.backup();
  w.tick();
  write(path.join(w.appData, 'slot1.sav'), 'current');
  await w.restore(name);
  const pre = () => w.list().filter((b) => b.name.includes('prerestore')).map((b) => b.name);
  assert.deepEqual(pre(), ['20260102-030406-prerestore.zip']);
  assert.equal((await entriesOf(path.join(w.dir, pre()[0])))['p0/Studio/Game/slot1.sav'], 'current');

  // Undo: restoring the safety backup itself works and replaces it with a newer one.
  w.tick();
  await w.restore(pre()[0]);
  assert.equal(fs.readFileSync(path.join(w.appData, 'slot1.sav'), 'utf8'), 'current');
  assert.deepEqual(pre(), ['20260102-030407-prerestore.zip', '20260102-030406-prerestore.zip']);

  for (let i = 0; i < 7; i++) { w.tick(); write(path.join(w.appData, 'slot1.sav'), 'n' + i); await w.backup(); }
  assert.equal(w.list().length, 7);
  assert.equal(pre().length, 2, 'regular backups never prune or count safety backups');
  w.tick();
  const newest = w.list().find((b) => !b.name.includes('prerestore')).name;
  write(path.join(w.appData, 'slot1.sav'), 'latest');
  await w.restore(newest);
  assert.equal(pre().length, 1);
  assert.equal((await entriesOf(path.join(w.dir, pre()[0])))['p0/Studio/Game/slot1.sav'], 'latest');
});

// a.sav and b.sav are backed up as *-old, then changed to *-current.
async function twoFiles(t) {
  const w = world(t, ['%APPDATA%\\Studio\\Game']);
  const a = path.join(w.appData, 'a.sav');
  const b = path.join(w.appData, 'b.sav');
  write(a, 'A-old');
  write(b, 'B-old');
  const name = await w.backup();
  w.tick();
  write(a, 'A-current');
  write(b, 'B-current');
  t.after(() => { try { fs.chmodSync(b, 0o666); } catch {} });
  const read = () => [fs.readFileSync(a, 'utf8'), fs.readFileSync(b, 'utf8')];
  const safeties = () => w.list().map((x) => x.name).filter((n) => n.includes('prerestore'));
  const hasOriginals = async (file) => {
    const got = await entriesOf(file);
    return got['p0/Studio/Game/a.sav'] === 'A-current' && got['p0/Studio/Game/b.sav'] === 'B-current';
  };
  const holdingOriginals = async () => {
    const out = [];
    for (const n of safeties()) if (await hasOriginals(path.join(w.dir, n))) out.push(n);
    return out;
  };
  return { w, a, b, name, read, safeties, hasOriginals, holdingOriginals };
}

test('a restore that fails part-way is rolled back, and a retry keeps the originals', async (t) => {
  const { w, b, name, read, holdingOriginals } = await twoFiles(t);
  fs.chmodSync(b, 0o444);
  await assert.rejects(w.restore(name), /EPERM|EACCES/);
  assert.deepEqual(read(), ['A-current', 'B-current']);
  assert.ok(!tree(w.appData).some((f) => f.includes('.fume-tmp')));

  fs.chmodSync(b, 0o666);
  w.tick();
  assert.deepEqual(await w.restore(name), { files: 2 });
  assert.deepEqual(read(), ['A-old', 'B-old']);
  assert.ok((await holdingOriginals()).length >= 1);
  assert.ok(!fs.readdirSync(w.dir).some((n) => n.endsWith('.keep')), 'a clean rollback leaves nothing pinned');
});

test('rollback leaves a target that did not exist before and deletes nothing', async (t) => {
  const { w, a, b, name } = await twoFiles(t);
  fs.rmSync(a);
  fs.chmodSync(b, 0o444);
  await assert.rejects(w.restore(name), /EPERM|EACCES/);
  assert.equal(fs.readFileSync(a, 'utf8'), 'A-old');
  assert.equal(fs.readFileSync(b, 'utf8'), 'B-current');
});

test('a failed rollback names the safety backup and protects it from every later prune', async (t) => {
  const { w, a, b, name, read, safeties, holdingOriginals } = await twoFiles(t);
  const fsp = require('node:fs/promises');
  const rename = fsp.rename;
  let writesToA = 0;
  const mocked = t.mock.method(fsp, 'rename', async (from, to) => {
    if (to === b || (to === a && ++writesToA > 1)) throw Object.assign(new Error('EPERM: simulated'), { code: 'EPERM' });
    return rename(from, to);
  });
  let error;
  await assert.rejects(w.restore(name), (e) => { error = e; return true; });
  mocked.mock.restore();
  const [safety] = safeties();
  assert.match(error.message, /EPERM: simulated/);
  assert.match(error.message, /rollback/i);
  assert.ok(error.message.includes(safety), error.message);
  assert.deepEqual(read(), ['A-old', 'B-current']);
  assert.deepEqual(await holdingOriginals(), [safety]);

  // Newer regular backups lift the age protection, so only the pin can keep this one.
  w.tick();
  assert.match(await w.backup(), ZIP_NAME);
  for (let i = 0; i < 2; i++) {
    w.tick();
    await w.restore(name);
    w.tick();
    write(a, 'play ' + i);
    await w.backup();
  }
  w.tick();
  await w.restore(name);
  assert.ok(safeties().includes(safety), safeties().join());
  assert.equal(safeties().length, 2, safeties().join());
});

test('a safety backup left by an interrupted restore survives the retry', async (t) => {
  const { w, a, name, safeties, hasOriginals } = await twoFiles(t);
  const fsp = require('node:fs/promises');
  // The app dies after the first file: nothing after that point runs, including any rollback.
  const rename = fsp.rename;
  let died;
  let release;
  const dead = new Promise((resolve) => { died = resolve; });
  const mocked = t.mock.method(fsp, 'rename', async (from, to) => {
    if (to.endsWith('b.sav')) {
      return new Promise((_, reject) => {
        release = () => reject(new Error('end of test'));
        died();
      });
    }
    return rename(from, to);
  });
  const interrupted = w.restore(name).catch(() => {});
  await dead;
  mocked.mock.restore();
  const [first] = safeties();
  assert.equal(fs.readFileSync(a, 'utf8'), 'A-old');

  // The hung restore still holds this folder's lock, so the next app run uses a copy of the data dir.
  const dataDir = path.join(w.root, 'next-run');
  fs.cpSync(w.dataDir, dataDir, { recursive: true });
  w.tick();
  write(path.join(w.appData, 'c.sav'), 'played after the crash');
  await w.backup({ dataDir });
  w.tick();
  await w.restore(name, { dataDir });
  assert.ok(await hasOriginals(path.join(dataDir, 'saves', APPID, first)));
  // Let the hung restore finish so it closes its archive before the temp dir is removed.
  release();
  await interrupted;
});

test('restore: a failing safety backup aborts before anything is written', async (t) => {
  const w = world(t);
  w.seed();
  const name = await w.backup();
  write(path.join(w.appData, 'slot1.sav'), 'current');
  write(path.join(w.appData, 'big.sav'), 'x'.repeat(20000));
  await assert.rejects(w.restore(name, { limits: { maxBytes: 10000 } }), /too large/i);
  assert.equal(fs.readFileSync(path.join(w.appData, 'slot1.sav'), 'utf8'), 'current');
});

test('restore validates the backup name and existence', async (t) => {
  const w = world(t);
  w.seed();
  await w.backup();
  for (const bad of ['..\\x.zip', '../20260102-030405.zip', '20260102-030405.zip.exe', 'x.zip', '20260102-030405', '', null, '20260102-030405.zip\n']) {
    await assert.rejects(w.restore(bad), (e) => e.status === 400, JSON.stringify(bad));
  }
  await assert.rejects(w.restore('20200101-000000.zip'), (e) => e.status === 404);
});

const BAD_ENTRIES = [
  'p0/../x', 'p0/Studio/Game/../../x', 'p0/Studio/Game/..\\x', '..\\x', '../x', '/abs/x', 'p0//Studio/Game/x', 'p0/Studio/Game//x',
  'p0\\Studio\\Game\\x', 'p0/C:/x', 'p0/Studio/Game/C:\\x', 'C:\\x', 'p0/Studio/Game/f:stream', 'p0/Studio/Game/x.', 'p0/Studio/Game/x ',
  'p0/Studio/Game./x', 'p0/Studio/Game/CON', 'p0/Studio/Game/con.txt', 'p0/Studio/Game/LPT1/x', 'p0/Studio/Game/aux .sav', 'p0/Studio/Game/./x',
  'p0/Studio/Game/', 'p0/Studio/Game/a*b', 'p0/Studio/Game/a?', 'p0/Studio/Game/a\u0001b', 'p0/Studio/Other/x', 'p0/Studio', 'p0/x',
  'p1/Studio/Game/x', 'q0/Studio/Game/x', 'Studio/Game/x', 'p0/Studio/Game/ok.sav/child',
];

test('zip-slip and otherwise hostile entry names refuse the whole archive with nothing written', async (t) => {
  const w = world(t, ['%APPDATA%\\Studio\\Game']);
  for (const bad of BAD_ENTRIES) {
    await craft(w, '20260101-000000.zip', [['p0/Studio/Game/ok.sav', 'ok'], [bad, 'evil']]);
    await assert.rejects(w.restore('20260101-000000.zip'), undefined, JSON.stringify(bad));
    assert.deepEqual(tree(w.home), [], JSON.stringify(bad));
    assert.deepEqual(fs.readdirSync(w.dir), ['20260101-000000.zip'], 'no safety backup either');
  }
  await craft(w, '20260101-000000.zip', [['p0/Studio/Game/ok.sav', 'a'], ['p0/studio/game/OK.sav', 'b']]);
  await assert.rejects(w.restore('20260101-000000.zip'), /duplicate/i);
  await craft(w, '20260101-000000.zip', [['p0/Studio/Game/ok.sav', 'ok']]);
  assert.deepEqual(await w.restore('20260101-000000.zip'), { files: 1 }, 'the harness itself restores a clean archive');
});

test('restore checks zip patterns against the current manifest, the appid and the path rules', async (t) => {
  const w = world(t, ['%APPDATA%\\Studio\\Game']);
  const cases = [
    [[['p0/Studio/Evil/x', 'e']], { roots: [{ index: 0, pattern: '%APPDATA%\\Studio\\Evil' }] }],
    [[['p0/Studio/Game/x', 'e']], { appid: '9999' }],
    [[['p0/Studio/Game/x', 'e']], { roots: [] }],
    [[['p0/Studio/Game/x', 'e']], { roots: 'nope' }],
    [[], { roots: [{ index: 0, pattern: '%APPDATA%\\Studio\\Game' }, { index: 1, pattern: '{install}\\gone' }] }],
  ];
  for (const [entries, meta] of cases) {
    await craft(w, '20260101-000000.zip', entries, meta);
    await assert.rejects(w.restore('20260101-000000.zip'), undefined, JSON.stringify(meta));
    assert.deepEqual(tree(w.home), []);
  }
  // A forbidden pattern stays forbidden even when the manifest lists it.
  for (const pattern of ['%APPDATA%\\Microsoft\\Windows', '%USERPROFILE%\\Documents', 'C:\\Temp']) {
    w.setPaths([pattern]);
    await craft(w, '20260101-000000.zip', [['p0/Microsoft/Windows/x', 'e']], { roots: [{ index: 0, pattern }] });
    await assert.rejects(w.restore('20260101-000000.zip'));
    assert.deepEqual(tree(w.home), []);
  }
  // A wildcard pattern cannot be steered into a broad or forbidden folder by the entry name.
  for (const [pattern, entry] of [
    ['%USERPROFILE%\\Doc*', 'p0/Documents/x'], ['%USERPROFILE%\\Doc*\\*', 'p0/Documents/x'],
    ['%USERPROFILE%\\App*\\Roaming\\Microsoft', 'p0/AppData/Roaming/Microsoft/x'],
    ['%USERPROFILE%\\One*', 'p0/OneDrive - Contoso/x'], ['%USERPROFILE%\\One*\\*', 'p0/OneDrive - Contoso/Documents/x'],
  ]) {
    w.setPaths([pattern]);
    await craft(w, '20260101-000000.zip', [[entry, 'e']], { roots: [{ index: 0, pattern }] });
    await assert.rejects(w.restore('20260101-000000.zip'));
    assert.deepEqual(tree(w.home), []);
  }
});

test('restore refuses to write through a junction', async (t) => {
  const w = world(t, ['%APPDATA%\\Studio\\Game']);
  w.seed();
  const name = await w.backup();
  const outside = path.join(w.root, 'outside');
  fs.mkdirSync(outside);
  fs.rmSync(path.join(w.appData, 'deep'), { recursive: true });
  fs.symlinkSync(outside, path.join(w.appData, 'deep'), 'junction');
  write(path.join(w.appData, 'slot1.sav'), 'current');
  await assert.rejects(w.restore(name), /link|outside/i);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.readFileSync(path.join(w.appData, 'slot1.sav'), 'utf8'), 'current');

  fs.rmdirSync(path.join(w.appData, 'deep'));
  fs.rmSync(w.appData, { recursive: true });
  fs.symlinkSync(outside, w.appData, 'junction');
  await assert.rejects(w.restore(name), /link|outside/i);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('restore refuses when a target is a directory or a parent is a file, before writing', async (t) => {
  const w = world(t, ['%APPDATA%\\Studio\\Game']);
  await craft(w, '20260101-000000.zip', [['p0/Studio/Game/a.sav', 'a'], ['p0/Studio/Game/dir', 'b']]);
  fs.mkdirSync(path.join(w.appData, 'dir'), { recursive: true });
  await assert.rejects(w.restore('20260101-000000.zip'));
  await craft(w, '20260101-000000.zip', [['p0/Studio/Game/a.sav', 'a'], ['p0/Studio/Game/f/x', 'b']]);
  write(path.join(w.appData, 'f'), 'file');
  await assert.rejects(w.restore('20260101-000000.zip'));
  assert.deepEqual(tree(w.appData), ['f=file']);
});

// Patches the central-directory and local-header fields of the named entry.
function patchEntry(file, name, fields) {
  const buf = fs.readFileSync(file);
  const OFF = { crc: [16, 14], size: [24, 22] };
  let hits = 0;
  for (let i = 0; i + 4 <= buf.length; i++) {
    const sig = buf.readUInt32LE(i);
    const central = sig === 0x02014b50;
    if (!central && sig !== 0x04034b50) continue;
    const nameAt = i + (central ? 46 : 30);
    if (buf.toString('utf8', nameAt, nameAt + Buffer.byteLength(name)) !== name) continue;
    for (const [k, v] of Object.entries(fields)) buf.writeUInt32LE(v >>> 0, i + OFF[k][central ? 0 : 1]);
    hits++;
  }
  assert.equal(hits, 2);
  fs.writeFileSync(file, buf);
}

test('CRC mismatch, lying sizes and limit overruns refuse the archive with nothing written', async (t) => {
  const w = world(t, ['%APPDATA%\\Studio\\Game']);
  const N = '20260101-000000.zip';
  const bomb = 'p0/Studio/Game/bomb';
  const make = () => craft(w, N, [['p0/Studio/Game/ok.sav', 'ok'], [bomb, 'a'.repeat(100000)]]);
  const refused = async (re, extra) => {
    await assert.rejects(w.restore(N, extra), re);
    assert.deepEqual(tree(w.home), []);
    assert.deepEqual(fs.readdirSync(w.dir), [N]);
  };
  patchEntry(await make(), bomb, { crc: 0x12345678 });
  await refused(/crc/i);
  patchEntry(await make(), bomb, { size: 10 });
  await refused(/size|larger|buffer/i);
  patchEntry(await make(), bomb, { size: 200000 });
  await refused(/size/i);
  patchEntry(await make(), bomb, { size: 0xfffffff0 });
  await refused(/too large|size|zip64/i);
  await make();
  await refused(/too large/i, { limits: { maxBytes: 50000 } });
  await refused(/too many/i, { limits: { maxFiles: 1 } });
  fs.writeFileSync(path.join(w.dir, N), 'this is not a zip');
  await refused(/zip/i);
  const whole = fs.readFileSync(await make());
  fs.writeFileSync(path.join(w.dir, N), whole.subarray(0, whole.length - 30));
  await refused(/zip/i);
});

// ---- interoperability ------------------------------------------------------------------------------

test('Windows Expand-Archive can open a backup, including non-ASCII names', { skip: process.platform !== 'win32' }, async (t) => {
  const w = world(t);
  w.seed();
  write(path.join(w.appData, 'séance ő.sav'), 'ékezet');
  const name = await w.backup();
  const out = path.join(w.root, 'extracted');
  execFileSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', '$ErrorActionPreference = \'Stop\'; Expand-Archive -LiteralPath $env:FUME_ZIP -DestinationPath $env:FUME_OUT'],
    { env: { ...process.env, FUME_ZIP: path.join(w.dir, name), FUME_OUT: out }, windowsHide: true, timeout: 60000 }
  );
  assert.equal(fs.readFileSync(path.join(out, 'p0', 'Studio', 'Game', 'séance ő.sav'), 'utf8'), 'ékezet');
  assert.equal(fs.readFileSync(path.join(out, 'p0', 'Studio', 'Game', 'deep', 'er', 'slot2.sav'), 'utf8'), 'two'.repeat(1000));
  assert.equal(fs.readFileSync(path.join(out, 'p1', 'saves', 'cfg.ini'), 'utf8'), '');
});

test('the reader verifies CRC and both store and deflate entries round-trip', async (t) => {
  const w = world(t);
  fs.mkdirSync(w.dir, { recursive: true });
  const file = path.join(w.dir, 'x.zip');
  const random = require('node:crypto').randomBytes(5000);
  const z = await createZipWriter(file);
  await z.add('stored', random);
  await z.add('deflated', Buffer.alloc(5000, 1));
  await z.finish();
  const r = await openZip(file);
  assert.deepEqual(r.entries.map((e) => [e.name, e.method]), [['stored', 0], ['deflated', 8]]);
  assert.ok((await r.read(r.entries[0])).equals(random));
  assert.equal(r.entries[1].crc, zlib.crc32(Buffer.alloc(5000, 1)));
  await r.close();
});

// ---- exit hook -------------------------------------------------------------------------------------

test('exit hook notifies only when a backup was created', async (t) => {
  const w = world(t);
  w.seed();
  const push = fakePush();
  const hook = createExitHook({ db: w.db, push, dataDir: w.dataDir, env: w.env });
  await hook(APPID, { minutes: 1 });
  await hook(APPID, { minutes: 1 });
  const rows = w.db.prepare("SELECT * FROM notifications WHERE type = 'save_backup'").all();
  assert.equal(rows.length, 1);
  const file = w.list()[0].name;
  assert.deepEqual(JSON.parse(rows[0].data_json), { name: 'Save Game', appid: APPID, file });
  const events = push.events.filter((e) => e.type === 'notification');
  assert.equal(events.length, 1);
  assert.equal(events[0].data.type, 'save_backup');
  assert.deepEqual(events[0].data.data, { name: 'Save Game', appid: APPID, file });
});

test('a failing backup hook is logged and does not break session end', async (t) => {
  const w = world(t);
  w.seed();
  write(w.dataDir, 'a file where the data dir should be');
  const push = fakePush();
  const hook = createExitHook({ db: w.db, push, dataDir: w.dataDir, env: w.env });
  await hook(APPID, {});
  const child = Object.assign(new EventEmitter(), { pid: 1, exitCode: null });
  const s = watchSession({
    pid: 1, child, appid: APPID, name: 'Save Game', installPath: w.install, db: w.db, beacon: null, push,
    hooks: { onGameExit: hook }, quickExitMs: 0,
  });
  child.emit('exit', 0);
  assert.deepEqual(await s.done, { minutes: 1 });
  assert.ok(push.events.some((e) => e.type === 'game_exited'));
  assert.ok(!push.events.some((e) => e.type === 'notification'));
  assert.match(fs.readFileSync(path.join(process.env.FUME_DATA_DIR, 'fume.log'), 'utf8'), /ERROR: saves: backup after exit/);
});

// ---- API -------------------------------------------------------------------------------------------

function api(t, { session = true, running = false } = {}) {
  const services = { launcher: { isRunning: (a) => running && a === APPID } };
  const h = mk({ session, services });
  const w = world(t, undefined, { seedDb: h.db });
  services.saves = { dataDir: w.dataDir, env: w.env };
  const run = async (method, p, body) => {
    const res = await h.call(method, p, body);
    return [res.status, await res.json()];
  };
  return {
    w,
    get: (q) => run('GET', '/api/saves.php' + q),
    post: (body) => run('POST', '/api/saves.php', body),
    run,
  };
}

const failure = (status, error) => [status, { success: false, error }];

test('api: list, backup and restore', async (t) => {
  const { w, get, post } = api(t);
  assert.deepEqual(await get('?appid=' + APPID), [200, { success: true, backups: [], warnings: [] }]);
  assert.deepEqual(await post({ appid: APPID, action: 'backup' }), [200, { success: true, file: null }]);
  w.seed();
  const [s1, made] = await post({ appid: APPID, action: 'backup' });
  assert.equal(s1, 200);
  assert.match(made.file, ZIP_NAME);
  const [, listed] = await get('?appid=' + APPID);
  assert.deepEqual(listed.backups.map((b) => b.name), [made.file]);
  fs.rmSync(path.join(w.appData, 'slot1.sav'));
  assert.deepEqual(await post({ appid: APPID, action: 'restore', name: made.file }), [200, { success: true, files: 3 }]);
});

test('api: status mapping', async (t) => {
  const { get, post, run, w } = api(t);
  assert.deepEqual(await get(''), failure(400, 'Missing appid'));
  assert.deepEqual(await post({ action: 'backup' }), failure(400, 'Missing appid'));
  assert.deepEqual(await post({ appid: APPID }), failure(400, 'Bad action'));
  assert.deepEqual(await post({ appid: APPID, action: 'delete' }), failure(400, 'Bad action'));
  assert.deepEqual(await post({ appid: APPID, action: 'restore' }), failure(400, 'Bad backup name'));
  assert.deepEqual(await post({ appid: APPID, action: 'restore', name: '..\\..\\x.zip' }), failure(400, 'Bad backup name'));
  assert.deepEqual(await get('?appid=nope'), failure(404, 'Game not installed'));
  assert.deepEqual(await post({ appid: 'nope', action: 'backup' }), failure(404, 'Game not installed'));
  assert.deepEqual(await post({ appid: APPID, action: 'restore', name: '20200101-000000.zip' }), failure(404, 'Backup not found'));
  assert.deepEqual(await run('DELETE', '/api/saves.php?appid=' + APPID), failure(405, 'Method not allowed'));
  fs.mkdirSync(w.dir, { recursive: true });
  fs.writeFileSync(path.join(w.dir, '20200101-000000.zip'), 'junk');
  const [status, j] = await post({ appid: APPID, action: 'restore', name: '20200101-000000.zip' });
  assert.equal(status, 500);
  assert.equal(j.success, false);
  assert.match(j.error, /zip/i);
});

test('api: GET never changes state', async (t) => {
  const { w, get } = api(t);
  w.seed();
  assert.deepEqual(await get(`?appid=${APPID}&action=backup`), [200, { success: true, backups: [], warnings: [] }]);
});

test('api: requires a session', async (t) => {
  const { get, post } = api(t, { session: false });
  assert.deepEqual(await get('?appid=' + APPID), failure(401, 'Not authenticated'));
  assert.deepEqual(await post({ appid: APPID, action: 'backup' }), failure(401, 'Not authenticated'));
});

test('api: restore is refused while the game is running', async (t) => {
  const { w, post } = api(t, { running: true });
  w.seed();
  const [, made] = await post({ appid: APPID, action: 'backup' });
  assert.deepEqual(await post({ appid: APPID, action: 'restore', name: made.file }), failure(409, 'Game is running'));
});

// ---- notification text -----------------------------------------------------------------------------

test('notifications.js renders save_backup readably', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'notifications.js'), 'utf8');
  const toasts = [];
  let handle;
  const window = { fumeToast: (m, type) => toasts.push([m, type]), fume: { on: (_t, fn) => { handle = fn; } }, addEventListener() {} };
  const document = { getElementById: () => null, addEventListener() {}, readyState: 'loading', hidden: false };
  new Function('window', 'document', src)(window, document);
  handle({ type: 'save_backup', data: { name: 'Save Game', appid: APPID, file: 'x.zip' } });
  assert.deepEqual(toasts, [['Saves backed up: Save Game', 'success']]);
});

test('overlapping save paths store a file once, and an older backup holding it twice restores', async (t) => {
  const patterns = ['%APPDATA%\\Studio\\Game', '%APPDATA%\\Studio\\Game\\*.sav'];
  const w = world(t, patterns);
  const a = path.join(w.appData, 'a.sav');
  write(a, 'one');
  const entries = Object.keys(await entriesOf(path.join(w.dir, await w.backup()))).filter((n) => n.endsWith('a.sav'));
  assert.equal(entries.length, 1);
  const roots = patterns.map((pattern, index) => ({ index, pattern }));
  await craft(w, '20260101-000000.zip', [['p0/Studio/Game/a.sav', 'old'], ['p1/Studio/Game/a.sav', 'old']], { roots });
  await w.restore('20260101-000000.zip');
  assert.equal(fs.readFileSync(a, 'utf8'), 'old');
});
