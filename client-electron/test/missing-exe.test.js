'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createLauncher, exeMissing } = require('../game/launcher');
const { mk } = require('./helpers/harness');

function install(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-missing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'bin', 'main.exe'), 'x');
  return root;
}

const MANIFEST = JSON.stringify({ launch_commands: [
  { exe_path: 'bin', exe_name: 'main.exe', primary: true },
  { exe_path: '', exe_name: 'server.exe' },
] });

function addGame(db, appid, installPath, { manifest = null, exe = '' } = {}) {
  db.prepare('INSERT INTO games (appid, name, install_path, exe_path, manifest_json) VALUES (?,?,?,?,?)').run(appid, appid, installPath, exe, manifest);
}

test('the executable Play would start is what counts', async (t) => {
  const root = install(t);
  const { db } = mk();
  addGame(db, 'ok', root, { manifest: MANIFEST });
  addGame(db, 'legacy', root, { exe: path.join(root, 'bin', 'main.exe') });
  addGame(db, 'gone', root, { exe: path.join(root, 'gone.exe') });
  addGame(db, 'folder', root, { exe: path.join(root, 'bin') });
  addGame(db, 'outside', path.join(root, 'bin'), { exe: __filename });
  addGame(db, 'none', '', {});
  const results = {};
  for (const appid of ['ok', 'legacy', 'gone', 'folder', 'outside', 'none']) results[appid] = await exeMissing(db, appid);
  assert.deepEqual(results, { ok: false, legacy: false, gone: true, folder: true, outside: true, none: true });

  db.prepare('INSERT INTO game_gbe_settings (appid, launch_preset, updated_at) VALUES (?,?,1)').run('ok', JSON.stringify(['', 'server.exe', '']));
  assert.equal(await exeMissing(db, 'ok'), true, 'the player\'s default option has no executable');
});

test('an absent drive means missing; a drive that does not answer leaves the launch to decide', async () => {
  const { db } = mk();
  const drive = [...'QRSTUVWXYZ'].find((d) => !fs.existsSync(d + ':\\'));
  addGame(db, 'absent', drive + ':\\Games\\x', { exe: drive + ':\\Games\\x\\a.exe' });
  assert.equal(await exeMissing(db, 'absent'), true);
  let stats = 0;
  const hung = { stat: () => { stats++; return new Promise(() => {}); }, timeoutMs: 20 };
  assert.equal(await exeMissing(db, 'absent', hung), false);
  assert.equal(await exeMissing(db, 'absent', hung), false);
  assert.equal(stats, 1, 'an unanswered check is not repeated: each one holds a thread of the pool');
});

test('games.php says which games have no executable, and the launch API refuses them', async (t) => {
  const root = install(t);
  const spawned = [];
  const services = {};
  const { db, call } = mk({ services });
  services.launcher = createLauncher({ db, dataDir: root, spawnFn: () => spawned.push(1) });
  t.after(() => services.launcher.stop());
  addGame(db, 'ok', root, { manifest: MANIFEST });
  addGame(db, 'gone', root, { exe: path.join(root, 'gone.exe') });

  const games = (await (await call('GET', '/api/games.php')).json()).games;
  assert.deepEqual(Object.fromEntries(games.filter((g) => ['ok', 'gone'].includes(g.appid)).map((g) => [g.appid, g.exe_missing])), { ok: false, gone: true });

  const res = await call('POST', '/api/launch.php', { appid: 'gone' });
  assert.deepEqual([res.status, await res.json()], [404, { success: false, error: 'Game executable not found' }]);
  assert.equal(spawned.length, 0);
});

test('Play of the download history is disabled for games without an executable', async () => {
  const buttons = ['ok', 'gone', 'removed', 'uninstalled'].map((appid) => ({ dataset: { launchAppid: appid }, disabled: false, title: '' }));
  const window = {};
  const source = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'app.js'), 'utf8');
  vm.runInNewContext(source, {
    window,
    document: { readyState: 'loading', addEventListener() {}, querySelectorAll: () => buttons },
    fetch: async () => ({ json: async () => ({ games: [
      { appid: 'ok', install_path: 'C:\\g\\ok' },
      { appid: 'gone', install_path: 'C:\\g\\gone', exe_missing: true },
      { appid: 'removed', install_path: '', exe_missing: true },
    ] }) }),
  });
  await window.fumeDisableMissing();
  assert.deepEqual(buttons.map((b) => b.disabled), [false, true, true, true]);
  assert.deepEqual(buttons.map((b) => b.title), ['', 'Game executable not found', 'Not installed', 'Not installed']);
});
