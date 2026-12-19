'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createApp } = require('../src/app');
const { createCommands } = require('../src/commands');
const log = require('../src/log');
const { adminHeaders } = require('./helpers/admin');

const CHUNK_SIZE = 8 * 1024 * 1024;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const temps = [];
const servers = [];
let a;

const tempDir = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-backup-')); temps.push(dir); return dir; };
const start = async (dataDir) => {
    const srv = await createApp({ dataDir });
    servers.push(srv);
    return srv;
};

before(async () => {
    log.setLevel('error');
    a = await start(tempDir());
});

after(async () => {
    log.setLevel('warn');
    for (const srv of servers) await srv.close();
    for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const depot = (srv, ...p) => path.join(srv.dataDir, 'depots', ...p);
const metaPath = (srv, appid) => depot(srv, appid, `depot.${appid}.json`);
const meta = (srv, appid) => JSON.parse(fs.readFileSync(metaPath(srv, appid), 'utf8'));
const row = (srv, appid) => srv.db.prepare('SELECT * FROM depots WHERE appid=?').get(appid);
const base = (srv) => `http://127.0.0.1:${srv.port}`;

async function admin(srv, method, tail, body, type = 'application/json') {
    const json = body !== undefined && !(body instanceof FormData) && !Buffer.isBuffer(body);
    const r = await fetch(`${base(srv)}/admin/api/${tail}`, {
        method,
        headers: adminHeaders(srv, json ? { 'Content-Type': type } : Buffer.isBuffer(body) ? { 'Content-Type': 'application/octet-stream' } : {}),
        body: json ? JSON.stringify(body) : body,
    });
    const reply = await r.json();
    assert.strictEqual(r.status, 200, `${method} ${tail}: ${JSON.stringify(reply)}`);
    return reply;
}

const image = (srv, appid, kind, bytes = kind) => {
    const form = new FormData();
    form.append('image', new Blob([bytes]), 'a.png');
    return admin(srv, 'POST', `depots/${appid}/images/${kind}`, form);
};

const plain = Buffer.from('zip me '.repeat(100));
const CHUNKS = [
    { hash: sha(Buffer.from('hello')), data: Buffer.from('hello'), zstd: 0, size: 5 },
    { hash: sha(plain), data: zlib.zstdCompressSync(plain), zstd: 1, size: plain.length },
];
const LIST = Buffer.from(JSON.stringify({
    v: 1, chunk_size: CHUNK_SIZE, dirs: ['empty'],
    files: CHUNKS.map((c, i) => ({ path: `f${i}.bin`, size: c.size, chunks: [[c.hash, c.data.length, c.zstd]] })),
}));
const BUILD = sha(LIST);

async function publish(srv, appid, extra = {}) {
    await admin(srv, 'POST', 'depots', { appid, name: 'Game ' + appid, version: '1.0', genre: 'Action;RPG', release_year: '2001', ...extra });
    await admin(srv, 'PUT', `depots/${appid}`, {
        version: '2.5', description: 'About', multiplayer: 1, gbe_listen_port: 47000, gbe_offline: 1, nemir_settings_path: 'Bin',
        launch_commands_json: JSON.stringify([{ label: 'Play', exe_name: 'g.exe', primary: true }]),
        install_steps_json: JSON.stringify([{ exe: 'redist/x.exe' }]),
        save_paths_json: JSON.stringify(['{install}/saves']),
    });
    await image(srv, appid, 'cover', 'COVER');
    await image(srv, appid, 'screenshot1', 'SHOT');
    await admin(srv, 'PUT', `depots/${appid}/files`, { path: 'Bin\\a.ini', content: 'a=1' });
    for (const c of CHUNKS) await admin(srv, 'PUT', `depots/${appid}/chunks/${c.hash}?zstd=${c.zstd}`, c.data);
    await admin(srv, 'POST', `depots/${appid}/build`, LIST);
}

// A server that has never seen the game, given nothing but its depot folder.
async function restored(appid, tamper) {
    const dataDir = tempDir();
    fs.cpSync(depot(a, appid), path.join(dataDir, 'depots', appid), { recursive: true });
    tamper?.(path.join(dataDir, 'depots', appid));
    return start(dataDir);
}

const editMeta = (appid, change) => (dir) => {
    const file = path.join(dir, `depot.${appid}.json`);
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    change(value);
    fs.writeFileSync(file, JSON.stringify(value));
};
const chunkPath = (dir, c, ext = c.zstd ? 'z' : 'r') => path.join(dir, 'chunks', c.hash.slice(0, 2), `${c.hash}.${ext}`);

test('every change to a game is written to its metadata file', async () => {
    await admin(a, 'POST', 'depots', { appid: 'meta', name: 'Meta' });
    assert.strictEqual(meta(a, 'meta').game.name, 'Meta');
    await admin(a, 'PUT', 'depots/meta', { name: 'Renamed' });
    assert.strictEqual(meta(a, 'meta').game.name, 'Renamed');
    await image(a, 'meta', 'icon');
    assert.deepStrictEqual(meta(a, 'meta').images, [{ type: 'icon', filename: 'icon.png' }]);
    await admin(a, 'DELETE', 'depots/meta/images/icon');
    assert.deepStrictEqual(meta(a, 'meta').images, []);
    await admin(a, 'PUT', 'depots/meta/files', { path: 'x.ini', content: '1' });
    assert.deepStrictEqual(meta(a, 'meta').files, [{ path: 'x.ini', content: '1' }]);
    await admin(a, 'DELETE', 'depots/meta/files', { path: 'x.ini' });
    assert.deepStrictEqual(meta(a, 'meta').files, []);
    for (const c of CHUNKS) await admin(a, 'PUT', `depots/meta/chunks/${c.hash}?zstd=${c.zstd}`, c.data);
    await admin(a, 'POST', 'depots/meta/build', LIST);
    assert.strictEqual(meta(a, 'meta').game.build_id, BUILD);
    assert.ok(!('id' in meta(a, 'meta').game));
    assert.deepStrictEqual(fs.readdirSync(depot(a, 'meta')).filter((n) => n.endsWith('.tmp')), []);
});

test('a metadata file that cannot be written never fails the request', async (t) => {
    await admin(a, 'POST', 'depots', { appid: 'stuck', name: 'Stuck' });
    const real = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === metaPath(a, 'stuck')) throw Object.assign(new Error('locked'), { code: 'EPERM' });
        return real(from, to);
    });
    const warn = t.mock.method(log, 'warn', () => {});
    await admin(a, 'PUT', 'depots/stuck', { name: 'New name' });
    assert.strictEqual(row(a, 'stuck').name, 'New name');
    assert.strictEqual(warn.mock.callCount(), 1);
    assert.deepStrictEqual(fs.readdirSync(depot(a, 'stuck')).filter((n) => n.endsWith('.tmp')), []);
});

test('games from before get a metadata file at start', async () => {
    const dataDir = tempDir();
    const first = await createApp({ dataDir });
    first.db.prepare("INSERT INTO depots (appid,name) VALUES ('old','Old')").run();
    await first.close();
    const srv = await start(dataDir);
    assert.strictEqual(meta(srv, 'old').game.name, 'Old');
});

test('a copied depot folder is imported at start with everything and can be downloaded', async () => {
    await publish(a, 'trip');
    a.db.prepare("UPDATE depots SET upload_date=12345 WHERE appid='trip'").run();
    await admin(a, 'PUT', 'depots/trip', { collection: 'C' });
    const b = await restored('trip');

    const { id: _a, ...before } = row(a, 'trip');
    const { id: _b, ...now } = row(b, 'trip');
    assert.deepStrictEqual(now, before);
    assert.strictEqual(now.upload_date, 12345);
    assert.strictEqual(now.version, '2.5');
    assert.strictEqual(now.install_size, 5 + plain.length);
    assert.strictEqual(now.file_size, 5 + CHUNKS[1].data.length);

    const get = (query) => fetch(`${base(b)}/api.php?${query}`);
    const manifest = await (await get('action=manifest&appid=trip')).json();
    assert.strictEqual(manifest.build, BUILD);
    assert.deepStrictEqual(manifest.file_overrides, [{ path: 'Bin/a.ini', content: 'a=1' }]);
    assert.strictEqual(await (await fetch(base(b) + manifest.images.screenshot1)).text(), 'SHOT');
    assert.deepStrictEqual(Buffer.from(await (await get('action=filelist&appid=trip')).arrayBuffer()), LIST);
    for (const c of CHUNKS) {
        const r = await get(`action=chunk&appid=trip&hash=${c.hash}`);
        assert.deepStrictEqual(Buffer.from(await r.arrayBuffer()), c.data);
    }
});

test('the import button reports, and an existing game is never overwritten', async () => {
    const b = await start(tempDir());
    fs.cpSync(depot(a, 'trip'), depot(b, 'trip'), { recursive: true });
    const reply = await admin(b, 'POST', 'depots/import');
    assert.deepStrictEqual(reply, { success: true, imported: [{ appid: 'trip', name: 'Game trip', notes: [] }], skipped: [] });

    b.db.prepare("UPDATE depots SET name='Mine' WHERE appid='trip'").run();
    assert.deepStrictEqual(await admin(b, 'POST', 'depots/import'), { success: true, imported: [], skipped: [] });
    assert.strictEqual(row(b, 'trip').name, 'Mine');

    b.db.prepare("UPDATE depots SET appid='TRIP' WHERE appid='trip'").run();
    assert.deepStrictEqual((await admin(b, 'POST', 'depots/import')).imported, []);
});

test('the console command imports and says what it did and why not', async () => {
    const b = await start(tempDir());
    const run = createCommands(b, { stop() {} });
    assert.match(await run('help'), /^\s*import\b/m);
    assert.strictEqual(await run('import'), 'Nothing to import.');
    fs.cpSync(depot(a, 'trip'), depot(b, 'trip'), { recursive: true });
    fs.mkdirSync(depot(b, 'bare'));
    fs.mkdirSync(depot(b, 'no spaces'));
    const out = await run('import');
    assert.match(out, /Imported trip \(Game trip\)/);
    assert.match(out, /Skipped bare: no depot\.bare\.json/);
    assert.match(out, /Skipped no spaces: not a valid App ID/);
});

test('a deleted game stays deleted, also when its files stay behind', async (t) => {
    await publish(a, 'gone');
    const rm = t.mock.method(fs.promises, 'rm', () => new Promise(() => {}));
    await admin(a, 'DELETE', 'depots/gone');
    const trash = fs.readdirSync(depot(a)).find((n) => n.startsWith('.trash-gone-'));
    assert.ok(!fs.existsSync(depot(a, trash, 'depot.gone.json')));
    rm.mock.restore();

    await publish(a, 'locked');
    const original = fs.renameSync;
    const locked = () => Object.assign(new Error('locked'), { code: 'EBUSY' });
    t.mock.method(fs, 'renameSync', (target, ...rest) => {
        if (target === depot(a, 'locked')) throw locked();
        return original(target, ...rest);
    });
    t.mock.method(fs.promises, 'rm', async () => { throw locked(); });
    assert.match((await admin(a, 'DELETE', 'depots/locked')).warning, /could not be deleted/);
    assert.ok(!fs.existsSync(metaPath(a, 'locked')));
    assert.deepStrictEqual(a.importDepots().imported, []);
    assert.ok(!row(a, 'locked') && !row(a, 'gone'));
});

test('a trash folder that still holds a metadata file is not imported', async () => {
    const dataDir = tempDir();
    const trash = path.join(dataDir, 'depots', '.trash-trip-abc');
    const b = await start(dataDir);
    fs.cpSync(depot(a, 'trip'), trash, { recursive: true });
    assert.deepStrictEqual(b.importDepots(), { imported: [], skipped: [] });
});

test('deleting one of two games sharing a folder keeps the other one backed up', async () => {
    const b = await start(tempDir());
    await admin(b, 'POST', 'depots', { appid: 'twin', name: 'Lower' });
    b.db.prepare("INSERT INTO depots (appid,name) VALUES ('TWIN','Upper')").run();
    await admin(b, 'DELETE', 'depots/twin');
    assert.strictEqual(meta(b, 'TWIN').game.appid, 'TWIN');
    await admin(b, 'DELETE', 'depots/TWIN');
    assert.deepStrictEqual(b.importDepots().imported, []);
});

const BROKEN_BUILD = {
    'a missing chunk': (dir) => fs.rmSync(chunkPath(dir, CHUNKS[0])),
    'a chunk of the wrong size': (dir) => fs.appendFileSync(chunkPath(dir, CHUNKS[0]), 'x'),
    'a compressed chunk without its length record': (dir) => fs.rmSync(chunkPath(dir, CHUNKS[1], 'n')),
    'a wrong length record': (dir) => fs.writeFileSync(chunkPath(dir, CHUNKS[1], 'n'), '1'),
    'no file list': (dir) => fs.rmSync(path.join(dir, `build.${BUILD}.json`)),
    'a file list not matching its name': (dir) => fs.appendFileSync(path.join(dir, `build.${BUILD}.json`), ' '),
};

for (const [what, tamper] of Object.entries(BROKEN_BUILD)) {
    test(`${what}: the game is imported hidden, without a build, and reported`, async () => {
        const b = await restored('trip', tamper);
        const g = row(b, 'trip');
        assert.deepStrictEqual([g.is_active, g.build_id, g.install_size, g.file_size], [0, null, 0, 0]);
    });
}

test('an incomplete build is named in the report', async () => {
    const b = await start(tempDir());
    fs.cpSync(depot(a, 'trip'), depot(b, 'trip'), { recursive: true });
    fs.rmSync(chunkPath(depot(b, 'trip'), CHUNKS[0]));
    const [game] = b.importDepots().imported;
    assert.match(game.notes.join(), /build is incomplete.*hidden/);
});

const BAD = {
    'another appid': (m) => { m.game.appid = 'other'; },
    'no name': (m) => { m.game.name = ''; },
    'a GBE folder that is not text': (m) => { m.game.gbe_settings_path = {}; },
    'a bad save path': (m) => { m.game.save_paths_json = '["C:/Windows"]'; },
    'a bad launch command list': (m) => { m.game.launch_commands_json = '{}'; },
    'a bad install step': (m) => { m.game.install_steps_json = '[{"exe":"../x.exe"}]'; },
    'a bad Nemir folder': (m) => { m.game.nemir_settings_path = '../x'; },
    'a bad build id': (m) => { m.game.build_id = '../x'; },
    'an unknown image type': (m) => { m.images[0].type = 'poster'; },
    'an image name with a separator': (m) => { m.images[0].filename = '..\\x.png'; },
    'an image that is not a picture': (m) => { m.images[0].filename = 'x.html'; },
    'a bad settings file': (m) => { m.files[0].path = '../a.ini'; },
    'a settings file given twice': (m) => { m.files.push({ path: 'bin/A.ini', content: '' }); },
    'an archive name with a path': (m) => { m.game.rar_filename = '../../fume.db'; },
    'an unknown format version': (m) => { m.v = 2; },
};

test('invalid metadata is refused with a reason and nothing is stored', async () => {
    for (const [what, change] of Object.entries(BAD)) {
        const b = await restored('trip', editMeta('trip', change));
        assert.strictEqual(row(b, 'trip'), undefined, what);
        const { imported, skipped } = b.importDepots();
        assert.deepStrictEqual([imported, skipped.map((s) => s.folder)], [[], ['trip']], what);
        assert.ok(skipped[0].reason, what);
        for (const table of ['depot_images', 'depot_files']) assert.strictEqual(b.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, what);
    }
    const b = await restored('trip', (dir) => fs.writeFileSync(path.join(dir, 'depot.trip.json'), '{'));
    assert.match(b.importDepots().skipped[0].reason, /not valid JSON/);
});

test('a backup of what the server itself accepted is imported; odd values are reset and reported', async () => {
    await publish(a, 'odd');
    await admin(a, 'PUT', 'depots/odd', { gbe_listen_port: 70000 });
    a.db.prepare("UPDATE depots SET release_year='', sha256='' WHERE appid='odd'").run();
    await admin(a, 'PUT', 'depots/odd', { engine: 'E' });
    const b = await start(tempDir());
    fs.cpSync(depot(a, 'odd'), depot(b, 'odd'), { recursive: true });
    const [game] = b.importDepots().imported;
    for (const column of ['gbe_listen_port', 'release_year', 'sha256']) assert.match(game.notes.join(), new RegExp(column));
    const g = row(b, 'odd');
    assert.deepStrictEqual([g.gbe_listen_port, g.release_year, g.sha256, g.build_id, g.is_active], [47584, null, null, BUILD, 1]);
});

test('a visibility that makes no sense leaves the game hidden', async () => {
    const b = await restored('trip', editMeta('trip', (m) => { m.game.is_active = 2; m.game.dev = {}; }));
    assert.deepStrictEqual([row(b, 'trip').is_active, row(b, 'trip').dev], [0, '']);
});

test('column names in the file never reach the database; a missing picture or archive is reported', async () => {
    const dataDir = tempDir();
    fs.cpSync(depot(a, 'trip'), path.join(dataDir, 'depots', 'trip'), { recursive: true });
    const dir = path.join(dataDir, 'depots', 'trip');
    editMeta('trip', (m) => {
        m.game['x) VALUES (1); --'] = 1;
        m.game.id = 999;
        m.game.build_id = null;
        m.game.rar_filename = 'old.rar';
    })(dir);
    fs.rmSync(path.join(dir, 'images', 'cover.png'));
    const b = await createApp({ dataDir });
    servers.push(b);
    const g = row(b, 'trip');
    assert.deepStrictEqual([g.id, g.rar_filename, g.is_active], [1, '', 0]);
    assert.deepStrictEqual(b.db.prepare('SELECT type FROM depot_images').all(), [{ type: 'screenshot1' }]);
});

test('a legacy archive game comes back with its archive', async () => {
    const dataDir = tempDir();
    const dir = path.join(dataDir, 'depots', 'rar');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'g.rar'), 'RAR');
    fs.writeFileSync(path.join(dir, 'depot.rar.json'), JSON.stringify({
        v: 1, game: { appid: 'rar', name: 'Rar', rar_filename: 'g.rar', file_size: 3, is_active: 1 }, images: [], files: [],
    }));
    const b = await start(dataDir);
    assert.strictEqual(await (await fetch(`${base(b)}/api.php?action=download&appid=rar`)).text(), 'RAR');
});
