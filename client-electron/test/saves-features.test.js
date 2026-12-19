'use strict';

// New save tokens, zip export/import, server saves and the admin's save path rows. Folders are injected: no
// real profile folder and no registry are touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-sf-log-'));

const { openDb, settingSet, settingGet } = require('../core/db');
const { createZipWriter, openZip } = require('../game/zip');
const { removeTree } = require('../core/saferemove');
const saves = require('../game/saves');
const { createSaveSync } = require('../game/savesync');
const { knownFolders, savedGamesFolder } = require('../core/knownfolders');
const { createSourceHandlers } = require('../core/ipc');
const { createRemote } = require('../net/remote');
const { createServerAccount } = require('../core/serveraccount');
const { startRealServer } = require('./helpers/realserver');
const { fakePush } = require('./helpers/fake-server');
const { mk } = require('./helpers/harness');
const { adminScript } = require('./helpers/admin-dom');

const SEVEN = path.join(__dirname, '..', 'tools', '7za.exe');
const APPID = '3001';

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const read = (file) => fs.readFileSync(file, 'utf8');

function world(t, savePaths = ['%DOCUMENTS%\\Studio', '{install}\\saves'], db = openDb(':memory:')) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-sf-'));
  const home = path.join(root, 'home');
  const env = { USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local') };
  const folders = { documents: path.join(root, 'redirected', 'Docs'), savedGames: path.join(root, 'redirected', 'Saved') };
  const install = path.join(root, 'games', 'G');
  for (const d of [env.APPDATA, env.LOCALAPPDATA, install]) fs.mkdirSync(d, { recursive: true });
  const dataDir = path.join(root, 'data');
  db.prepare('INSERT INTO games (appid, name, install_path, manifest_json) VALUES (?, ?, ?, ?)')
    .run(APPID, 'Gáme: One', install, JSON.stringify({ save_paths: savePaths }));
  let clock = new Date(2026, 0, 2, 3, 4, 5).getTime();
  const opts = { dataDir, env, folders, now: () => (clock += 1000) };
  t.after(() => removeTree(root));
  const docSave = path.join(folders.documents, 'Studio', 'ü slot.sav');
  const gameSave = path.join(install, 'saves', 'cfg.ini');
  const seed = (text = 'v1') => {
    write(docSave, text + ' documents');
    write(gameSave, text + ' install');
  };
  const now = () => [read(docSave), read(gameSave)];
  const safety = () => saves.listBackups(APPID, { dataDir }).filter((b) => b.name.endsWith('-prerestore.zip'));
  const regular = () => saves.listBackups(APPID, { dataDir }).filter((b) => !b.name.endsWith('-prerestore.zip'));
  return { root, env, folders, install, dataDir, db, opts, docSave, gameSave, seed, now, safety, regular };
}

async function entryNames(file) {
  const z = await openZip(file);
  const names = z.entries.map((e) => e.name).sort();
  await z.close();
  return names;
}

// ---- tokens -------------------------------------------------------------------------------------------

test('%DOCUMENTS% and %SAVEDGAMES% resolve to the real known folders', (t) => {
  const w = world(t);
  assert.equal(saves.expandSavePath('%documents%/Studio', w.opts), path.join(w.folders.documents, 'Studio'));
  assert.equal(saves.expandSavePath('%SAVEDGAMES%\\Studio\\*.sav', w.opts), path.join(w.folders.savedGames, 'Studio', '*.sav'));
  const plain = { env: w.env };
  assert.equal(saves.expandSavePath('%DOCUMENTS%\\X', plain), path.join(w.env.USERPROFILE, 'Documents', 'X'));
  assert.equal(saves.expandSavePath('%SAVEDGAMES%\\X', plain), path.join(w.env.USERPROFILE, 'Saved Games', 'X'));
});

test('the new tokens cannot name a whole or broad folder, also when redirected', (t) => {
  const w = world(t);
  for (const bad of ['%DOCUMENTS%', '%DOCUMENTS%\\*', '%DOCUMENTS%\\*.sav', '%DOCUMENTS%\\My Games', '%DOCUMENTS%\\My Games\\*',
    '%DOCUMENTS%\\PowerShell', '%DOCUMENTS%\\..\\x', '%SAVEDGAMES%', '%SAVEDGAMES%\\*', '%SAVEDGAMES%\\Stu*']) {
    assert.throws(() => saves.expandSavePath(bad, w.opts), /Disallowed save path/, bad);
  }
  const rootDrive = { env: w.env, folders: { documents: path.parse(w.root).root, savedGames: 'relative' } };
  assert.throws(() => saves.expandSavePath('%DOCUMENTS%\\X', rootDrive), /not usable/);
  assert.throws(() => saves.expandSavePath('%SAVEDGAMES%\\X', rootDrive), /not usable/);
});

test('Saved Games comes from the registry, with the profile folder as fallback', () => {
  const env = { USERPROFILE: 'C:\\Users\\Pé' };
  const line = (type, value) => () => `\r\nHKEY_CURRENT_USER\\...\r\n    {4C5C32FF-BB9D-43B0-B5B4-2D72E54EAAA4}    ${type}    ${value}\r\n\r\n`;
  assert.equal(savedGamesFolder({ env, query: line('REG_EXPAND_SZ', '%USERPROFILE%\\OneDrive\\Saved Games') }), 'C:\\Users\\Pé\\OneDrive\\Saved Games');
  assert.equal(savedGamesFolder({ env, query: line('REG_SZ', 'D:\\Játék mentések') }), 'D:\\Játék mentések');
  const fallback = 'C:\\Users\\Pé\\Saved Games';
  assert.equal(savedGamesFolder({ env, query: line('REG_EXPAND_SZ', '%NOPE%\\x') }), fallback);
  assert.equal(savedGamesFolder({ env, query: () => { throw new Error('no value'); } }), fallback);
  assert.deepEqual(knownFolders({ getPath: (n) => 'E:\\' + n }, { env, query: () => '' }), { documents: 'E:\\documents', savedGames: fallback });
});

test('client, server and admin page agree on the token list', async () => {
  const { SAVE_PREFIXES } = require('../../server-node/src/manifest');
  assert.deepEqual(saves.SAVE_TOKENS.map((t) => t.toLowerCase()), SAVE_PREFIXES);
  const source = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'admin.js'), 'utf8');
  const list = /const SAVE_TOKENS = \[([^\]]*)\]/.exec(source)[1];
  assert.deepEqual([...list.matchAll(/'([^']*)'/g)].map((m) => m[1]), saves.SAVE_TOKENS);
});

// ---- zip export and import ----------------------------------------------------------------------------

test('export writes a zip named after the game, and importing it backs up first', async (t) => {
  const w = world(t);
  w.seed('v1');
  assert.equal(saves.exportName(w.db, APPID), 'Gáme_ One_3001.zip');
  const out = path.join(w.root, 'out.zip');
  write(out, 'an older export');
  assert.deepEqual(await saves.exportSaves(w.db, APPID, out, w.opts), { files: 2 });
  assert.deepEqual(fs.readdirSync(w.root).filter((n) => n.endsWith('.tmp')), []);
  w.seed('v2');
  assert.deepEqual(await saves.importSaves(w.db, APPID, out, w.opts), { files: 2 });
  assert.deepEqual(w.now(), ['v1 documents', 'v1 install']);
  const [safe] = w.safety();
  await saves.restoreSaves(w.db, APPID, safe.name, w.opts);
  assert.deepEqual(w.now(), ['v2 documents', 'v2 install']);
  assert.deepEqual(fs.readdirSync(path.join(w.dataDir, 'tmp')), []);
});

test('a backup made by FUME imports as a zip, also after being re-packed with folder entries', async (t) => {
  const w = world(t);
  w.seed('v1');
  const name = await saves.backupSaves(w.db, APPID, w.opts);
  const made = path.join(w.dataDir, 'saves', APPID, name);
  const stage = path.join(w.root, 'stage');
  execFileSync(SEVEN, ['x', made, `-o${stage}`], { stdio: 'ignore' });
  const repacked = path.join(w.root, 'repacked.zip');
  execFileSync(SEVEN, ['a', '-tzip', repacked, '.'], { cwd: stage, stdio: 'ignore' });
  for (const file of [made, repacked]) {
    w.seed('v2');
    assert.deepEqual(await saves.importSaves(w.db, APPID, file, w.opts), { files: 2 });
    assert.deepEqual(w.now(), ['v1 documents', 'v1 install']);
  }
});

test('a refused zip writes nothing at all', async (t) => {
  const w = world(t);
  w.seed('mine');
  const roots = [{ index: 0, pattern: '%DOCUMENTS%\\Studio' }];
  const craft = async (name, entries, meta = { appid: APPID, roots }) => {
    const file = path.join(w.root, name);
    const z = await createZipWriter(file);
    if (meta) await z.add('fume-saves.json', Buffer.from(JSON.stringify(meta)));
    for (const [entry, content] of entries) await z.add(entry, Buffer.from(content));
    await z.finish();
    return file;
  };
  const good = ['p0/Studio/new.sav', 'x'];
  const cases = {
    'climbs.zip': [[good, ['p0/Studio/../../up.txt', 'x']]],
    'absolute.zip': [[good, ['/abs.txt', 'x']]],
    'drive.zip': [[good, ['C:/c.txt', 'x']]],
    'stray.zip': [[good, ['readme.txt', 'x']]],
    'outside.zip': [[good, ['p0/Other/x.sav', 'x']]],
    'unknownroot.zip': [[good, ['p7/Studio/x.sav', 'x']]],
    'otherpattern.zip': [[good], { appid: APPID, roots: [{ index: 0, pattern: '%DOCUMENTS%\\Elsewhere' }] }],
    'othergame.zip': [[good], { appid: '9', roots }],
    'nometa.zip': [[good], null],
    'twice.zip': [[['p0/Studio/a.sav', '1'], ['p0/studio/A.SAV', '2']]],
  };
  for (const [name, [entries, meta]] of Object.entries(cases)) {
    const file = await craft(name, entries, meta);
    await assert.rejects(saves.importSaves(w.db, APPID, file, w.opts), undefined, name);
  }
  await assert.rejects(saves.importSaves(w.db, APPID, await craft('big.zip', [good]), { ...w.opts, limits: { maxBytes: -1024 * 1024 } }), /too large/);
  await assert.rejects(saves.importSaves(w.db, APPID, await craft('many.zip', [good, ['p0/Studio/b', '1']]), { ...w.opts, limits: { maxFiles: 1 } }), /too many/);
  write(path.join(w.root, 'not.zip'), 'plain text');
  await assert.rejects(saves.importSaves(w.db, APPID, path.join(w.root, 'not.zip'), w.opts), /not a zip/);
  assert.deepEqual(w.now(), ['mine documents', 'mine install']);
  assert.deepEqual(fs.readdirSync(path.join(w.folders.documents, 'Studio')), ['ü slot.sav']);
  assert.equal(fs.existsSync(path.join(w.root, 'redirected', 'up.txt')), false);
  assert.deepEqual(w.safety(), []);
});

test('the dialogs pick the zip; a running game or a pending download refuses the import', async (t) => {
  const w = world(t);
  w.seed('v1');
  settingSet(w.db, 'session_user_id', 1);
  const out = path.join(w.root, 'picked.zip');
  let running = false;
  let asked = null;
  const sources = createSourceHandlers({
    db: w.db, services: { saves: w.opts, launcher: { isRunning: () => running } },
    showSaveDialog: async (o) => { asked = o; return { canceled: false, filePath: out }; },
    showOpenDialog: async () => ({ canceled: false, filePaths: [out] }),
  });
  assert.deepEqual(await sources.exportSaves({ appid: APPID }, 'https://evil/'), { ok: false, error: 'Not allowed' });
  assert.deepEqual(await sources.exportSaves({ appid: APPID }, 'fume://app/'), { ok: true, files: 2 });
  assert.equal(asked.defaultPath, 'Gáme_ One_3001.zip');
  w.seed('v2');
  running = true;
  assert.deepEqual(await sources.exportSaves({ appid: APPID }, 'fume://app/'), { ok: false, error: 'Game is running' });
  assert.deepEqual(await sources.importSaves({ appid: APPID }, 'fume://app/'), { ok: false, error: 'Game is running' });
  running = false;
  w.db.prepare("INSERT INTO downloads (appid, status) VALUES (?, 'paused')").run(APPID);
  assert.match((await sources.importSaves({ appid: APPID }, 'fume://app/')).error, /download/);
  assert.deepEqual(w.now(), ['v2 documents', 'v2 install']);
  w.db.prepare('DELETE FROM downloads').run();
  assert.deepEqual(await sources.importSaves({ appid: APPID }, 'fume://app/'), { ok: true, files: 2 });
  assert.deepEqual(w.now(), ['v1 documents', 'v1 install']);
});

test('keep and restore answer the question about existing saves', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-sf-api-'));
  t.after(() => removeTree(dataDir));
  const { db, call } = mk({ services: { saves: { dataDir } } });
  settingSet(db, 'saves_ask_1001', '1');
  const list = async () => (await (await call('GET', '/api/saves.php?appid=1001')).json()).ask;
  assert.equal(await list(), true);
  settingSet(db, 'saves_ask_1001', '20260101-000000.zip');
  assert.equal((await (await call('GET', '/api/saves.php?appid=1001')).json()).offer, '20260101-000000.zip');
  assert.equal((await call('POST', '/api/saves.php', { appid: '1001', action: 'keep' })).status, 200);
  assert.equal(await list(), undefined);
  assert.equal((await call('POST', '/api/saves.php', { appid: '1001', action: 'server_restore', which: 'x' })).status, 400);
  assert.equal((await call('POST', '/api/saves.php', { appid: '1001', action: 'upload' })).status, 503);
});

// ---- server saves -------------------------------------------------------------------------------------

let server;
test.before(async () => { server = await startRealServer(); });
test.after(() => server.stop());

async function admin(token, method, p, body) {
  return fetch(server.url + p, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

let ownerToken;
async function owner() {
  if (ownerToken) return ownerToken;
  const post = (action, body) => fetch(`${server.url}/api.php?action=${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  await post('register', { username: 'owner', password: 'ownerpass' });
  ownerToken = (await post('login', { username: 'owner', password: 'ownerpass' })).token;
  await admin(ownerToken, 'POST', '/admin/api/depots', { appid: APPID, name: 'Saved Game' });
  return ownerToken;
}

// A PC of its own: local database, files and sign-in.
async function pc(t, username, { mode = 'both', signIn = true } = {}) {
  await owner();
  const db = openDb(':memory:');
  db.prepare("INSERT INTO users (id, username, password_hash, steam_id, persona_name, is_active) VALUES (1,'local','x','1','Local',1)").run();
  settingSet(db, 'session_user_id', 1);
  settingSet(db, 'server_url', server.url);
  settingSet(db, 'save_sync', mode);
  const remote = createRemote({ db, push: null });
  t.after(() => remote.stop());
  const account = createServerAccount({ db, remote });
  if (signIn) {
    const r = await account.register(username, 'password123');
    if (!r.ok) assert.deepEqual(await account.signIn(username, 'password123'), { ok: true });
  }
  const w = world(t, undefined, db);
  const push = fakePush();
  const sync = createSaveSync({ db, account, push, ...w.opts });
  const hook = saves.createExitHook({ db, push, sync, ...w.opts });
  const notes = () => db.prepare('SELECT type, data_json FROM notifications ORDER BY id').all().map((n) => [n.type, JSON.parse(n.data_json).error]);
  return { ...w, sync, hook, account, notes, remote };
}

test('both: after a session the save is backed up here and sent; unchanged saves are not sent twice', async (t) => {
  const a = await pc(t, 'anna');
  a.seed('v1');
  await a.hook(APPID);
  await a.hook(APPID);
  assert.deepEqual(a.notes().map((n) => n[0]), ['save_backup', 'save_uploaded']);
  assert.equal(a.regular().length, 1);
  const status = await a.sync.status(APPID);
  assert.ok(status.current.created_at > 0);
  assert.equal(status.previous, null);
});

test('server: no local backup is kept once the server has it, and a restore backs up the local files first', async (t) => {
  const a = await pc(t, 'bela', { mode: 'server' });
  a.seed('v1');
  await a.hook(APPID);
  assert.deepEqual([a.regular().length, a.notes().map((n) => n[0])], [0, ['save_uploaded']]);
  a.seed('v2');
  await a.hook(APPID);
  a.seed('unsent');
  assert.deepEqual(await a.sync.restore(APPID, 'current'), { files: 2 });
  assert.deepEqual(a.now(), ['v2 documents', 'v2 install']);
  assert.equal(a.safety().length, 1);
  await saves.restoreSaves(a.db, APPID, a.safety()[0].name, a.opts);
  assert.deepEqual(a.now(), ['unsent documents', 'unsent install']);
  await a.sync.restore(APPID, 'previous');
  assert.deepEqual(a.now(), ['v1 documents', 'v1 install']);
});

test('a PC that has not seen the server save does not replace it unasked', async (t) => {
  const first = await pc(t, 'cili');
  first.seed('progress');
  await first.hook(APPID);
  const second = await pc(t, 'cili', { mode: 'server' });
  second.seed('fresh');
  await second.hook(APPID);
  const [[type, error]] = second.notes();
  assert.equal(type, 'save_upload_failed');
  assert.match(error, /has not seen/);
  assert.equal(second.regular().length, 1, 'the save that was not sent stays as a local backup');
  await first.sync.restore(APPID, 'current');
  assert.deepEqual(first.now(), ['progress documents', 'progress install']);
  assert.equal(await second.sync.uploadNow(APPID), true);
  await first.sync.restore(APPID, 'previous');
  assert.deepEqual(first.now(), ['progress documents', 'progress install']);
});

test('a failed upload is shown and the local backup stays', async (t) => {
  const a = await pc(t, 'dani', { mode: 'server', signIn: false });
  a.seed('v1');
  await a.hook(APPID);
  assert.deepEqual(a.notes().map((n) => n[0]), ['save_upload_failed']);
  assert.match(a.notes()[0][1], /Sign in/);
  assert.equal(a.regular().length, 1);
});

for (const [status, error] of [[413, 'Your save storage on the server is full (100 MB)'], [413, 'The save storage of the server is full'], [429, 'Another save of yours is still uploading']]) {
  test(`an upload refused with ${status} "${error}" is shown as the server says it, and the backup stays`, async (t) => {
    const db = openDb(':memory:');
    settingSet(db, 'save_sync', 'server');
    const w = world(t, undefined, db);
    const account = {
      status: () => ({ url: 'u', username: 'n', signedIn: true }),
      call: async (_p, init) => (init?.method === 'PUT' ? { status, data: { success: false, error } } : { status: 200, data: { success: true } }),
    };
    const sync = createSaveSync({ db, account, push: fakePush(), ...w.opts });
    w.seed('v1');
    await sync.afterExit(APPID);
    const note = db.prepare("SELECT data_json FROM notifications WHERE type = 'save_upload_failed'").get();
    assert.equal(JSON.parse(note.data_json).error, error);
    assert.equal(w.regular().length, 1);
    await assert.rejects(sync.uploadNow(APPID), { message: error });
    assert.equal(w.regular().length, 1);
  });
}

test('local (the default) sends nothing', async (t) => {
  const a = await pc(t, 'emma', { mode: 'local' });
  a.db.prepare("DELETE FROM app_settings WHERE key = 'save_sync'").run();
  a.seed('v1');
  await a.hook(APPID);
  assert.equal(a.sync.mode(), 'local');
  assert.deepEqual(a.notes().map((n) => n[0]), ['save_backup']);
  assert.equal((await a.sync.status(APPID)).current, null);
  assert.equal(settingGet(a.db, 'save_server_' + APPID, ''), '');
});

// ---- admin rows ---------------------------------------------------------------------------------------

test('admin: save paths are rows with a token list; untouched strings come back byte for byte', async () => {
  const stored = ['%appdata%/Game/Saves', '{install}\\profiles\\*.sav', 'not a token', '%DOCUMENTS%\\Studio'];
  const game = {
    appid: APPID, name: 'G', launch_commands: [], install_steps: [], save_paths: stored,
    gbe_settings_path: '', gbe_listen_port: 47584, gbe_offline: false, nemir_settings_path: '',
  };
  const a = adminScript({ depots: { depots: [game] }, [`depots/${APPID}/files`]: { files: [] }, news: { news: [] }, users: { users: [] } });
  await a.settle();
  await a.open('games');
  a.buttons('Edit')[0].onclick();
  await a.settle();
  const rows = () => a.find((n) => n.className === 'fume-admin-savepath');
  const parts = (row) => row.children.slice(0, 2).map((c) => c.value);
  assert.deepEqual(rows().map(parts), [['%APPDATA%', 'Game/Saves'], ['{install}', 'profiles\\*.sav'], ['', 'not a token'], ['%DOCUMENTS%', 'Studio']]);
  const submit = async () => {
    const form = a.find((n) => n.tag === 'form')[0];
    await form.listeners.submit({ preventDefault() {} });
    await a.settle();
    return JSON.parse(a.changes().filter((c) => c[1] === 'depots/' + APPID).at(-1)[2].save_paths_json);
  };
  assert.deepEqual(await submit(), stored);

  a.buttons('Edit')[0]?.onclick();
  await a.settle();
  rows()[2].children[2].onclick();
  rows()[2].children[1].value = 'Studio2';
  a.buttons('Add save path')[0].onclick();
  a.buttons('Add save path')[0].onclick();
  const added = rows().at(-2);
  added.children[0].value = '%SAVEDGAMES%';
  added.children[1].value = '\\Studio';
  assert.deepEqual(await submit(), ['%appdata%/Game/Saves', '{install}\\profiles\\*.sav', '%DOCUMENTS%\\Studio2', '%SAVEDGAMES%\\Studio']);
});
