'use strict';

const test = require('node:test');
const { addLocation, listLocations } = require('../core/locations');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-pg-'));

const { isSystemPath, isProtectedDeleteTarget } = require('../core/pathguard');
const { settingGet, settingSet } = require('../core/db');
const { mk } = require('./helpers/harness');

const WIN = process.platform === 'win32';
const winOnly = { skip: !WIN };
const tmpDir = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function shortName(p) {
  if (/\s/.test(p)) return '';
  const r = spawnSync('cmd', ['/c', 'for %I in (' + p + ') do @echo %~sI'], { encoding: 'utf8' });
  const out = (r.stdout || '').trim();
  return /^[A-Za-z]:\\/.test(out) ? out : '';
}

// Junctions here can point at real folders (home, drive root, Windows): always unlink them, even if a test fails.
const links = [];
test.after(() => {
  for (const l of links) {
    try {
      fs.unlinkSync(l);
    } catch {}
  }
});

function mkJunction(target, link) {
  try {
    fs.symlinkSync(target, link, 'junction');
    links.push(link);
    return true;
  } catch {
    return false;
  }
}

// ---- isSystemPath ----------------------------------------------------------------

test('isSystemPath: roots, relative, empty', winOnly, () => {
  for (const p of ['C:\\', 'C:', 'D:\\', 'c:/', '\\\\server\\share', '\\\\server\\share\\', 'relative\\dir', 'Games', '', '.', '\\\\?\\C:\\']) {
    assert.equal(isSystemPath(p), true, p);
  }
});

test('isSystemPath: env-derived system folders and their children', winOnly, () => {
  for (const name of ['SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']) {
    const dir = process.env[name];
    if (!dir) continue;
    for (const p of [dir, dir + '\\', path.join(dir, 'sub', 'deeper'), dir.toLowerCase(), dir.toUpperCase(), dir.replace(/\\/g, '/'), '\\\\?\\' + dir]) {
      assert.equal(isSystemPath(p), true, `${name}: ${p}`);
    }
  }
});

test('isSystemPath: literal system folders on any drive', winOnly, () => {
  for (const drive of ['C', 'D', 'Z']) {
    for (const d of ['$Recycle.Bin', 'System Volume Information', 'Recovery', 'Boot', 'Windows']) {
      assert.equal(isSystemPath(`${drive}:\\${d}`), true, `${drive}:\\${d}`);
      assert.equal(isSystemPath(`${drive}:\\${d.toUpperCase()}\\x\\y`), true);
    }
  }
});

test('isSystemPath: spelling tricks', winOnly, () => {
  const sr = process.env.SystemRoot || 'C:\\Windows';
  assert.equal(isSystemPath(sr + '\\System32\\..\\System32'), true);
  assert.equal(isSystemPath('C:\\Games\\..\\Windows'), true);
  assert.equal(isSystemPath('C:/Windows/'), true);
  assert.equal(isSystemPath('\\\\?\\C:\\Windows'), true);
  assert.equal(isSystemPath('\\\\localhost\\C$\\Windows'), true);
  assert.equal(isSystemPath('\\\\127.0.0.1\\c$\\Program Files'), true);
  assert.equal(isSystemPath('C:\\WINDOWS'), true);
});

test('isSystemPath: home itself refused (also via ../, case, slashes, short name, \\\\?\\), subfolders allowed', winOnly, () => {
  const home = os.homedir();
  const spellings = [home, home + '\\', home.toUpperCase(), home.replace(/\\/g, '/'), path.join(home, 'x', '..'), '\\\\?\\' + home];
  const short = shortName(home);
  if (short && short.toLowerCase() !== home.toLowerCase()) spellings.push(short);
  for (const p of spellings) assert.equal(isSystemPath(p), true, p);
  assert.equal(isSystemPath(path.join(home, 'Games')), false);
  assert.equal(isSystemPath(path.join(home, 'Games') + '\\'), false);
});

test('isSystemPath: allowed locations', winOnly, () => {
  for (const p of ['D:\\Games', 'C:\\Games', 'C:\\Games\\Steam', 'E:\\', tmpDir('fume-ok-')].filter((x) => x !== 'E:\\')) {
    assert.equal(isSystemPath(p), false, p);
  }
});

test('isSystemPath: junction in an ancestor pointing at a system dir is detected', winOnly, () => {
  const root = tmpDir('fume-junc-');
  const link = path.join(root, 'link');
  const sr = process.env.SystemRoot;
  if (!sr || !mkJunction(sr, link)) return;
  assert.equal(isSystemPath(link), true);
  assert.equal(isSystemPath(path.join(link, 'System32', 'newfolder')), true);
});

// ---- isProtectedDeleteTarget -------------------------------------------------------

test('delete guard: lexical spellings of download_path, home and roots', () => {
  const root = tmpDir('fume-dg-');
  const dl = path.join(root, 'Games');
  fs.mkdirSync(path.join(dl, 'Alpha'), { recursive: true });
  const guarded = [dl];

  assert.equal(isProtectedDeleteTarget(dl, guarded), true);
  assert.equal(isProtectedDeleteTarget(dl + path.sep, guarded), true, 'trailing slash');
  assert.equal(isProtectedDeleteTarget(path.join(dl, 'Alpha', '..'), guarded), true, '..');
  assert.equal(isProtectedDeleteTarget(path.join(dl, 'Alpha', '..', '..'), guarded), true, 'ancestor via ..');
  assert.equal(isProtectedDeleteTarget(root, guarded), true, 'ancestor');
  assert.equal(isProtectedDeleteTarget(path.parse(root).root, guarded), true, 'root');
  assert.equal(isProtectedDeleteTarget(os.homedir(), guarded), true, 'home');
  assert.equal(isProtectedDeleteTarget(path.dirname(os.homedir()), guarded), true, 'parent of home');
  assert.equal(isProtectedDeleteTarget('relative/dir', guarded), true);
  assert.equal(isProtectedDeleteTarget('', guarded), true);
  assert.equal(isProtectedDeleteTarget(path.join(dl, 'Alpha'), guarded), false);
  assert.equal(isProtectedDeleteTarget(path.join(dl, 'Alpha', 'sub'), guarded), false);
});

test('delete guard: case, \\\\?\\ and UNC-admin-share prefixes', winOnly, () => {
  const root = tmpDir('fume-dg2-');
  const dl = path.join(root, 'Games');
  fs.mkdirSync(dl, { recursive: true });
  assert.equal(isProtectedDeleteTarget(dl.toUpperCase(), [dl]), true);
  assert.equal(isProtectedDeleteTarget(dl.replace(/\\/g, '/'), [dl]), true);
  assert.equal(isProtectedDeleteTarget('\\\\?\\' + dl, [dl]), true);
  const unc = '\\\\localhost\\' + dl[0] + '$' + dl.slice(2);
  assert.equal(isProtectedDeleteTarget(unc, [dl]), true);
  assert.equal(isProtectedDeleteTarget('\\\\?\\' + path.parse(dl).root, [dl]), true);
  assert.equal(isProtectedDeleteTarget('\\\\localhost\\' + dl[0] + '$\\', [dl]), true);
});

test('delete guard: 8.3 short-name spelling of home and download_path', winOnly, () => {
  const home = os.homedir();
  const short = shortName(home);
  if (short && short.toLowerCase() !== home.toLowerCase()) {
    assert.equal(isProtectedDeleteTarget(short, []), true, short);
  }
  const root = tmpDir('fume-dg3-');
  const dl = path.join(root, 'LongGamesFolderName');
  fs.mkdirSync(dl);
  const sdl = shortName(dl);
  if (sdl && sdl.toLowerCase() !== dl.toLowerCase()) {
    assert.equal(isProtectedDeleteTarget(sdl, [dl]), true, sdl);
    assert.equal(isProtectedDeleteTarget(dl, [sdl]), true, 'guard given as short name');
  }
});

test('delete guard: junction in an ancestor pointing at download_path / home / root', winOnly, () => {
  const root = tmpDir('fume-dg4-');
  const dl = path.join(root, 'Games');
  fs.mkdirSync(path.join(dl, 'Alpha'), { recursive: true });
  const j1 = path.join(root, 'j1');
  if (!mkJunction(dl, j1)) return;
  assert.equal(isProtectedDeleteTarget(j1, [dl]), true, 'junction to download_path');
  assert.equal(isProtectedDeleteTarget(j1 + '\\.', [dl]), true);
  assert.equal(isProtectedDeleteTarget(path.join(j1, 'Alpha'), [dl]), false, 'child through junction is a normal game dir');
  const j2 = path.join(root, 'j2');
  if (mkJunction(os.homedir(), j2)) assert.equal(isProtectedDeleteTarget(j2, [dl]), true, 'junction to home');
  const j3 = path.join(root, 'j3');
  if (mkJunction(path.parse(root).root, j3)) assert.equal(isProtectedDeleteTarget(j3, [dl]), true, 'junction to drive root');
  const j4 = path.join(root, 'j4');
  if (mkJunction(root, j4)) assert.equal(isProtectedDeleteTarget(path.join(j4, 'Games'), [dl]), true, 'ancestor junction -> download_path');
});

test('game_delete via API: junction to download_path is refused, contents intact', winOnly, async () => {
  const root = tmpDir('fume-dg5-');
  const dl = path.join(root, 'Games');
  fs.mkdirSync(dl);
  fs.writeFileSync(path.join(dl, 'keep.txt'), 'x');
  const link = path.join(root, 'link');
  if (!mkJunction(dl, link)) return;
  const { db, call } = mk();
  settingSet(db, 'download_path', dl);
  db.prepare("UPDATE games SET install_path = ? WHERE appid = '1001'").run(link);
  const body = await (await call('POST', '/api/game_delete.php', { appid: '1001' })).json();
  assert.deepEqual(body, { success: true, files_deleted: false, path: link, refused: true });
  assert.ok(fs.existsSync(path.join(dl, 'keep.txt')));
});

// ---- install locations ------------------------------------------------------------

test('addLocation: forbidden folders are refused, nothing saved', () => {
  const { db } = mk();
  const before = listLocations(db);
  const bad = WIN
    ? [process.env.SystemRoot, process.env.ProgramFiles, process.env.ProgramData, 'C:\\', 'D:\\', '\\\\srv\\share', 'C:\\$Recycle.Bin', 'D:\\System Volume Information', 'D:\\Recovery', 'D:\\Boot', 'D:\\Windows\\x', os.homedir(), 'relative\\dir'].filter(Boolean)
    : ['/', 'relative'];
  for (const v of bad) {
    assert.throws(() => addLocation(db, v), { status: 400 }, v);
    assert.deepEqual(listLocations(db), before, v);
  }
});

test('addLocation: allowed folders are saved', () => {
  const { db } = mk();
  const ok = WIN ? ['D:\\Games', 'E:\\Games', tmpDir('fume-sv-'), path.join(os.homedir(), 'Games')] : [tmpDir('fume-sv-')];
  for (const v of ok) assert.equal(addLocation(db, v), v);
  for (const v of ok) assert.ok(listLocations(db).includes(v), v);
});

