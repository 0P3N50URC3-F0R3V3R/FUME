'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-gbe-log-'));

const { openDb, activeUser } = require('../core/db');
const { writeGbeSettings, detectPeMachine, parseArgs } = require('../core/gbe_settings');
const { CASES, APPID, buildCase, seedCase, snapshotCase } = require('../scripts/lib/gbe-cases');

const GOLDEN = path.join(__dirname, 'golden', 'gbe');
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fume-gbe-'));

function runCase(c, extra = {}) {
  const root = tmpRoot();
  const p = buildCase(root, c);
  const db = openDb(':memory:');
  seedCase(db, c, p);
  const game = { ...db.prepare('SELECT * FROM games WHERE appid = ?').get(APPID), exe_path: p.exePath };
  const user = activeUser(db);
  const base = writeGbeSettings({
    game, user, vpnIps: String(user.vpn_ips ?? ''), opts: c.opts, db, dataDir: p.dataDir, gbeDir: p.gbeDir, ...extra,
  });
  const tree = snapshotCase(p);
  db.close();
  return { root, p, base, tree };
}

test('golden fixtures exist for every case', () => {
  const have = fs.readdirSync(GOLDEN).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
  assert.deepEqual(have, CASES.map((c) => c.name).sort());
});

for (const c of CASES) {
  test(`writeGbeSettings == PHP golden: ${c.name}`, () => {
    const golden = JSON.parse(fs.readFileSync(path.join(GOLDEN, `${c.name}.json`), 'utf8'));
    // GD-converted avatars are not byte-reproducible; the stub stands in for the Electron nativeImage converter.
    const convertAvatar = (src, dst) => {
      if (fs.readFileSync(src).subarray(1, 4).toString() !== 'PNG') return false;
      fs.writeFileSync(dst, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x4a]));
      return true;
    };
    const { root, base, p, tree } = runCase(c, { convertAvatar });
    try {
      assert.equal(base, path.join(p.dataDir, 'games', APPID, 'steam_settings'));
      for (const k of golden.volatile) {
        assert.ok(tree[k] && tree[k].size > 0, `${k} present`);
        golden.tree[k] = tree[k];
      }
      // Deviation from PHP: the identity file gbe_fork actually reads.
      const identity = Object.keys(tree).filter((k) => k.endsWith('configs.user.ini'));
      assert.ok(identity.length >= 1);
      for (const k of identity) delete tree[k];
      assert.deepEqual(tree, golden.tree);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('avatar without a converter: raw copy of the user image (PHP without GD)', () => {
  const c = CASES.find((x) => x.name === 'avatar_user_png_converted');
  const { root, p, tree } = runCase(c);
  try {
    const key = `data/games/${APPID}/steam_settings/account_avatar.jpg`;
    assert.equal(tree[key].size, fs.statSync(p.avatarPath).size);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('avatar converter returning false falls back to a raw copy', () => {
  const c = CASES.find((x) => x.name === 'avatar_user_png_converted');
  const { root, p, tree } = runCase(c, { convertAvatar: () => false });
  try {
    assert.equal(tree[`data/games/${APPID}/steam_settings/account_avatar.jpg`].size, fs.statSync(p.avatarPath).size);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('gbe_settings_path escaping the install dir is refused (no dll or settings written outside)', () => {
  const root = tmpRoot();
  const c = { ...CASES[0], layout: { gbeSettingsPath: '..\\outside' } };
  const p = buildCase(root, c);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  const db = openDb(':memory:');
  seedCase(db, c, p);
  const game = { ...db.prepare('SELECT * FROM games WHERE appid = ?').get(APPID), exe_path: p.exePath };
  try {
    writeGbeSettings({ game, user: activeUser(db), vpnIps: '', opts: {}, db, dataDir: p.dataDir, gbeDir: p.gbeDir });
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.ok(fs.existsSync(path.join(p.dataDir, 'games', APPID, 'steam_settings', 'configs.main.ini')));
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('real gbe/ templates and dlls are readable sources (output goes to a temp dir only)', (t) => {
  const realGbe = path.join(__dirname, '..', 'gbe');
  if (!fs.existsSync(path.join(realGbe, 'steam_settings_template', 'configs.overlay.ini'))) return t.skip('gbe/ absent');
  const root = tmpRoot();
  const c = { ...CASES[0], settings: { gbe_overlay_hook_delay: '9' } };
  const p = buildCase(root, c);
  const db = openDb(':memory:');
  seedCase(db, c, p);
  const game = { ...db.prepare('SELECT * FROM games WHERE appid = ?').get(APPID), exe_path: p.exePath };
  try {
    const base = writeGbeSettings({ game, user: activeUser(db), vpnIps: '', opts: {}, db, dataDir: p.dataDir, gbeDir: realGbe });
    const ini = fs.readFileSync(path.join(base, 'configs.overlay.ini'), 'utf8');
    assert.match(ini, /^hook_delay_sec=9$/m);
    assert.match(ini, /^enable_experimental_overlay=1$/m);
    assert.ok(fs.existsSync(path.join(p.gameRoot, 'steam_settings', 'fonts')));
    if (fs.existsSync(path.join(realGbe, 'win64', 'steam_api64.dll'))) {
      assert.equal(fs.statSync(path.join(p.gameRoot, 'steam_api64.dll')).size, fs.statSync(path.join(realGbe, 'win64', 'steam_api64.dll')).size);
    }
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the game runs under the FUME user: configs.user.ini, in FUME data and in the game folder', () => {
  const root = tmpRoot();
  const c = CASES[0];
  const p = buildCase(root, c);
  const db = openDb(':memory:');
  seedCase(db, c, p);
  const game = { ...db.prepare('SELECT * FROM games WHERE appid = ?').get(APPID), exe_path: p.exePath };
  const user = { ...activeUser(db), persona_name: 'Ann\r\n[user::saves]\r\nlocal_save_path=C:/x', steam_id: '76561199000000001' };
  try {
    const base = writeGbeSettings({ game, user, vpnIps: '', opts: {}, db, dataDir: p.dataDir, gbeDir: p.gbeDir });
    const want = '[user::general]\naccount_name=Ann [user::saves] local_save_path=C:/x\naccount_steamid=76561199000000001\nlanguage=english\n';
    assert.equal(fs.readFileSync(path.join(base, 'configs.user.ini'), 'utf8'), want);
    assert.equal(fs.readFileSync(path.join(path.dirname(p.exePath), 'steam_settings', 'configs.user.ini'), 'utf8'), want);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('detectPeMachine', () => {
  const root = tmpRoot();
  try {
    const mk = (n, buf) => { const f = path.join(root, n); fs.writeFileSync(f, buf); return f; };
    const pe = (machine) => {
      const b = Buffer.alloc(0x100);
      b.write('MZ');
      b.writeUInt32LE(0x80, 0x3c);
      b.write('PE\0\0', 0x80, 'latin1');
      b.writeUInt16LE(machine, 0x84);
      return b;
    };
    assert.equal(detectPeMachine(mk('a', pe(0x8664))), 'x64');
    assert.equal(detectPeMachine(mk('b', pe(0x014c))), 'x86');
    assert.equal(detectPeMachine(mk('c', pe(0x01c0))), 'unknown');
    assert.equal(detectPeMachine(mk('d', Buffer.from('short'))), 'unknown');
    assert.equal(detectPeMachine(path.join(root, 'missing')), 'unknown');
    const badSig = pe(0x8664);
    badSig.write('XX', 0x80);
    assert.equal(detectPeMachine(mk('e', badSig)), 'unknown');
    const farOffset = pe(0x8664);
    farOffset.writeUInt32LE(0xffff, 0x3c);
    assert.equal(detectPeMachine(mk('f', farOffset)), 'unknown');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parseArgs: whitespace split like PHP, plus double-quoted groups', () => {
  assert.deepEqual(parseArgs(''), []);
  assert.deepEqual(parseArgs('  -a   -b\t-c '), ['-a', '-b', '-c']);
  assert.deepEqual(parseArgs('-name "Big Bob" +x'), ['-name', 'Big Bob', '+x']);
  assert.deepEqual(parseArgs('-path="C:\\a b\\c" end'), ['-path=C:\\a b\\c', 'end']);
  assert.deepEqual(parseArgs('-unterminated "a b'), ['-unterminated', 'a b']);
  assert.deepEqual(parseArgs('""'), ['']);
});

test('a game shipping the old Goldberg keeps its own dll, also after FUME had replaced it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-legacy-'));
  const install = path.join(root, 'game');
  const gbeDir = path.join(root, 'gbe');
  fs.mkdirSync(path.join(install, 'bin', 'steam_settings', 'settings'), { recursive: true });
  fs.mkdirSync(path.join(gbeDir, 'win64'), { recursive: true });
  fs.writeFileSync(path.join(gbeDir, 'win64', 'steam_api64.dll'), 'configs.user.ini');
  const dll = path.join(install, 'bin', 'steam_api64.dll');
  fs.writeFileSync(dll, 'configs.user.ini');
  fs.writeFileSync(dll + '.original', 'old force_account_name.txt');
  const db = openDb(':memory:');
  const game = { appid: '5', install_path: install, gbe_settings_path: 'bin', exe_path: '' };
  let info;
  writeGbeSettings({ game, user: { persona_name: 'Ann', steam_id: '76561199000000001' }, db, dataDir: root, gbeDir, onTarget: (_d, i) => { info = i; } });
  assert.deepEqual(info, { legacy: true });
  assert.equal(fs.readFileSync(dll, 'utf8'), 'old force_account_name.txt');
  assert.equal(fs.readFileSync(path.join(install, 'bin', 'steam_settings', 'settings', 'listen_port.txt'), 'utf8'), '47584');
});
