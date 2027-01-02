'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { textReport } = require('../tools/lib/report');
const { openDb } = require('../tools/lib/db');
const { buildMeta } = require('../tools/lib/meta');
const { scanFolders, scanResult, plainName } = require('../tools/lib/scan');
const { adminHeaders } = require('./helpers/admin');
const { mainOnly, startServer, makeGame, rewriteMeta, flipByte, runTool } = require('./helpers/depots');

const APPID = '2020860';
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const scan = (dir, ...args) => runTool('verify-depots', ['scan', '--ndjson', '--data', dir, ...args]);
const findings = (r) => r.lines.filter((l) => l.t === 'finding');
const done = (r) => r.lines.at(-1);
const shape = (r) => findings(r).map((f) => [f.code, f.path, f.fix, f.hides]);
const FILES = [
    { path: 'game.exe', data: 'MZ' },
    { path: 'data/level1.pak', data: Buffer.alloc(3000, 'p'), zstd: true },
];
const ARCHIVE = Buffer.alloc(5000, 'rar!');
const STRAY = 'f'.repeat(64);

// Content of every file and folder, except the logs the scan itself writes.
function tree(root) {
    const rows = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            const name = path.relative(root, p).split(path.sep).join('/');
            if (name === 'logs') continue;
            if (e.isDirectory()) { rows.push(`${name}/`); walk(p); }
            else rows.push(`${name} ${sha(fs.readFileSync(p))}`);
        }
    };
    walk(root);
    return rows.sort();
}

const put = (file, data = 'x') => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
};

// The database is changed behind the server's back, which leaves depot.<appid>.json stale; starting the server again
// writes it from the rows with the server's own code.
async function depot(files = FILES, before) {
    const s = await startServer();
    let game;
    try {
        game = await makeGame(s, APPID, files);
        s.srv.db.prepare('UPDATE depots SET name=? WHERE appid=?').run('Rush Rally 3', APPID);
        before?.(s.srv.db);
    } finally { await s.close(); }
    await rewriteMeta(s.dataDir);
    const depotDir = path.join(s.dataDir, 'depots', APPID);
    return { dir: s.dataDir, depotDir, ...game };
}

async function archiveDepot({ data = ARCHIVE, name = 'game.rar', sha256 = sha(data), size = data.length, write = true } = {}) {
    const s = await startServer();
    const depotDir = path.join(s.dataDir, 'depots', APPID);
    try {
        s.srv.db.prepare('INSERT INTO depots (appid,name,version,rar_filename,sha256,file_size) VALUES (?,?,?,?,?,?)').run(APPID, 'Old Game', '1', name, sha256, size);
        fs.mkdirSync(depotDir, { recursive: true });
        if (write) fs.writeFileSync(path.join(depotDir, name), data);
    } finally { await s.close(); }
    await rewriteMeta(s.dataDir);
    return { dir: s.dataDir, depotDir, file: path.join(depotDir, name) };
}

async function admin(s, method, tail, body) {
    const form = body instanceof FormData;
    const r = await fetch(`${s.base}/admin/api/${tail}`, {
        method,
        headers: adminHeaders(s.srv, body === undefined || form ? {} : { 'Content-Type': 'application/json' }),
        body: body === undefined || form ? body : JSON.stringify(body),
    });
    const reply = await r.json();
    assert.strictEqual(r.status, 200, `${method} ${tail}: ${JSON.stringify(reply)}`);
    return reply;
}

function upload(s, appid, type, bytes) {
    const form = new FormData();
    form.append('image', new Blob([bytes]), 'a.png');
    return admin(s, 'POST', `depots/${appid}/images/${type}`, form);
}

async function imageDepot() {
    const s = await startServer();
    try {
        await makeGame(s, APPID, FILES);
        await upload(s, APPID, 'icon', 'ICON');
        await upload(s, APPID, 'cover', 'COVER');
    } finally { await s.close(); }
    return { dir: s.dataDir, depotDir: path.join(s.dataDir, 'depots', APPID) };
}

test('a clean archive game: exit 0, progress counts bytes, nothing written', async () => {
    const d = await archiveDepot();
    const before = tree(d.dir);
    const r = scan(d.dir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(findings(r), []);
    assert.deepStrictEqual(r.lines.filter((l) => l.t === 'progress').at(-1), { t: 'progress', appid: APPID, done: ARCHIVE.length, total: ARCHIVE.length });
    assert.deepStrictEqual(tree(d.dir), before);
    assert.match(r.stderr, /archive/);
});

test('archive deleted', async () => {
    const d = await archiveDepot();
    fs.rmSync(d.file);
    for (const args of [[], ['--quick']]) {
        const r = scan(d.dir, ...args);
        assert.strictEqual(r.status, 1, r.stderr);
        assert.deepStrictEqual(shape(r), [['archive-missing', 'game.rar', 'quarantine', true]]);
        assert.match(findings(r)[0].detail, /missing/);
    }
});

test('archive one byte shorter', async () => {
    const d = await archiveDepot();
    fs.truncateSync(d.file, ARCHIVE.length - 1);
    for (const args of [[], ['--quick']]) {
        const r = scan(d.dir, ...args);
        assert.strictEqual(r.status, 1, r.stderr);
        assert.deepStrictEqual(shape(r), [['archive-size', 'game.rar', 'quarantine', true]], String(args));
        assert.match(findings(r)[0].detail, /4999.*5000/);
    }
});

test('archive byte flipped with sha256 set', async () => {
    const d = await archiveDepot();
    flipByte(d.file, 100);
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(shape(r), [['archive-corrupt', 'game.rar', 'quarantine', true]]);
    assert.match(fs.readFileSync(done(r).report, 'utf8'), /whole archive must be uploaded again/);
    const quick = scan(d.dir, '--quick');
    assert.strictEqual(quick.status, 0, quick.stderr);
    assert.deepStrictEqual(findings(quick), []);
});

test('archive with sha256 NULL checks only size', async () => {
    const d = await archiveDepot({ sha256: null });
    flipByte(d.file, 100);
    const r = scan(d.dir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(findings(r), []);
    fs.truncateSync(d.file, 10);
    assert.deepStrictEqual(shape(scan(d.dir)), [['archive-size', 'game.rar', 'quarantine', true]]);
});

test('an unknown file_size is not held against the archive, an empty archive is bad whatever the row says', async () => {
    for (const size of [0, null]) {
        const d = await archiveDepot({ size });
        const r = scan(d.dir);
        assert.strictEqual(r.status, 0, `${size}: ${r.stderr}`);
        assert.deepStrictEqual(findings(r), []);
        fs.truncateSync(d.file, 0);
        assert.deepStrictEqual(shape(scan(d.dir, '--quick')), [['archive-size', 'game.rar', 'quarantine', true]], String(size));
    }
});

test('a recorded sha256 that is in capitals still matches, one that is no hash proves nothing', async () => {
    const upper = await archiveDepot({ sha256: sha(ARCHIVE).toUpperCase() });
    assert.deepStrictEqual(findings(scan(upper.dir)), []);
    const junk = await archiveDepot({ sha256: 'not a hash' });
    flipByte(junk.file, 100);
    const r = scan(junk.dir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(findings(r), []);
});

test('an archive name with a folder in it is looked up by its file name, as the server serves it, never outside the depot folder', async () => {
    const names = ['../../game.rar', 'a/b.rar', ...(process.platform === 'win32' ? ['..\\x.rar'] : [])];
    for (const name of names) {
        const base = path.basename(name);
        const d = await archiveDepot({ name: base, write: false });
        const decoy = put(path.join(d.dir, 'depots', base), 'decoy');
        const s = await startServer(d.dir);
        s.srv.db.prepare('UPDATE depots SET rar_filename=? WHERE appid=?').run(name, APPID);
        await s.close();
        await rewriteMeta(d.dir);
        const before = tree(d.dir);
        const r = scan(d.dir);
        assert.strictEqual(r.status, 1, `${name}: ${r.stderr}`);
        assert.deepStrictEqual(shape(r), [['archive-missing', base, 'quarantine', true]], name);
        assert.deepStrictEqual(tree(d.dir), before, name);
        assert.strictEqual(fs.readFileSync(decoy, 'utf8'), 'decoy');

        fs.writeFileSync(path.join(d.depotDir, base), ARCHIVE);
        for (const args of [[], ['--quick']]) assert.deepStrictEqual(findings(scan(d.dir, ...args)), [], `${name} ${args}`);
        fs.rmSync(decoy);
    }
});

test('an archive name that is no plain file name even by its file name is refused, never turned into a path', async () => {
    const names = ['.', '..', ...(process.platform === 'win32' ? [] : ['a\\b.rar', 'c:x.rar'])];
    for (const name of names) {
        const d = await archiveDepot({ name, write: false });
        const before = tree(d.dir);
        const r = scan(d.dir);
        assert.strictEqual(r.status, 1, `${name}: ${r.stderr}`);
        assert.deepStrictEqual(shape(r), [['archive-missing', undefined, 'quarantine', true]], name);
        assert.match(findings(r)[0].detail, /bad archive file name/, name);
        assert.deepStrictEqual(tree(d.dir), before, name);
    }
});

test('plainName accepts what the server accepts as a file name, device names and trailing dots included, and nothing with a separator', () => {
    for (const name of ['game.rar', 'aux.rar', 'con', 'NUL.rar', 'x.rar.', 'x.rar ', 'a b.rar', '\u00e9.rar', '.hidden', '...']) assert.strictEqual(plainName(name), true, name);
    for (const name of ['', '.', '..', 'a/b.rar', 'a\\b.rar', '../x.rar', 'c:x.rar', 'a:b', 'a\0b', 'x\0', undefined, null, 5]) assert.strictEqual(plainName(name), false, JSON.stringify(name));
});

test('an archive named like a device is looked at, not reported missing: it is a file the server serves', async () => {
    const d = await archiveDepot({ name: 'aux.rar' });
    for (const args of [[], ['--quick']]) {
        const r = scan(d.dir, ...args);
        assert.strictEqual(r.status, 0, `${args}: ${r.stderr}`);
        assert.deepStrictEqual(findings(r), []);
    }
    flipByte(d.file, 100);
    assert.deepStrictEqual(shape(scan(d.dir)), [['archive-corrupt', 'aux.rar', 'quarantine', true]]);
    fs.rmSync(d.file);
    assert.deepStrictEqual(shape(scan(d.dir)), [['archive-missing', 'aux.rar', 'quarantine', true]]);
});

test('a folder where the archive should be is archive-unreadable: reported, nothing hides', async () => {
    const d = await archiveDepot({ write: false });
    fs.mkdirSync(d.file);
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(shape(r), [['archive-unreadable', 'game.rar', 'none', false]]);
});

test('image row without file', async () => {
    const d = await imageDepot();
    assert.strictEqual(scan(d.dir).status, 0);
    fs.rmSync(path.join(d.depotDir, 'images', 'icon.png'));
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(shape(r), [['image-missing', 'images/icon.png', 'drop-image-row', false]]);
    assert.strictEqual(findings(r)[0].type, 'icon');
});

test('an image row whose file is a folder, or whose name is no file name, is image-missing and no path is built from the name', async () => {
    const d = await imageDepot();
    fs.rmSync(path.join(d.depotDir, 'images', 'icon.png'));
    fs.mkdirSync(path.join(d.depotDir, 'images', 'icon.png'));
    const s = await startServer(d.dir);
    s.srv.db.prepare("INSERT INTO depot_images (appid,type,filename) VALUES (?,?,?)").run(APPID, 'banner', '../../x.png');
    await s.close();
    await rewriteMeta(d.dir);
    const r = scan(d.dir);
    assert.deepStrictEqual(shape(r), [['image-missing', undefined, 'drop-image-row', false], ['image-missing', 'images/icon.png', 'drop-image-row', false]]);
    assert.deepStrictEqual(findings(r).map((f) => f.type), ['banner', 'icon']);
});

test('file without row', async () => {
    const d = await imageDepot();
    put(path.join(d.depotDir, 'images', 'old.png'));
    fs.mkdirSync(path.join(d.depotDir, 'images', 'sub'));
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(shape(r), [['image-extra', 'images/old.png', 'none', false]]);
});

test('a game without an images folder and without images is clean', async () => {
    const d = await depot();
    assert.ok(!fs.existsSync(path.join(d.depotDir, 'images')));
    assert.strictEqual(scan(d.dir).status, 0);
});

test('meta file deleted', async () => {
    const d = await depot();
    fs.rmSync(path.join(d.depotDir, `depot.${APPID}.json`));
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(shape(r), [['meta-bad', `depot.${APPID}.json`, 'rewrite-meta', false]]);
    assert.match(findings(r)[0].detail, /missing/);
});

test('meta file edited', async () => {
    const d = await depot();
    const file = path.join(d.depotDir, `depot.${APPID}.json`);
    const original = fs.readFileSync(file, 'utf8');
    const edits = [
        ['the game', (v) => { v.game.name = 'Other'; return JSON.stringify(v, null, 2); }, /game/],
        ['the images', (v) => { v.images.push({ type: 'icon', filename: 'icon.png' }); return JSON.stringify(v, null, 2); }, /images/],
        ['the settings files', (v) => { v.files.push({ path: 'a.ini', content: '' }); return JSON.stringify(v, null, 2); }, /files/],
        ['not JSON', () => '{ nope', /JSON/],
        ['not an object', () => '[]', /differs/],
        ['empty', () => '', /JSON/],
    ];
    for (const [name, edit, why] of edits) {
        fs.writeFileSync(file, edit(JSON.parse(original)));
        const r = scan(d.dir);
        assert.strictEqual(r.status, 1, `${name}: ${r.stderr}`);
        assert.deepStrictEqual(shape(r), [['meta-bad', `depot.${APPID}.json`, 'rewrite-meta', false]], name);
        assert.match(findings(r)[0].detail, why, name);
    }
    fs.rmSync(file);
    fs.mkdirSync(file);
    assert.deepStrictEqual(shape(scan(d.dir)), [['meta-bad', `depot.${APPID}.json`, 'rewrite-meta', false]]);
});

test('meta whitespace-only change is clean', async () => {
    const d = await depot();
    const file = path.join(d.depotDir, `depot.${APPID}.json`);
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const text of [JSON.stringify(value), JSON.stringify(value, null, 4) + '\n', JSON.stringify(Object.fromEntries(Object.entries(value).reverse()), null, 2)]) {
        fs.writeFileSync(file, text);
        const r = scan(d.dir);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.deepStrictEqual(findings(r), []);
    }
});

test('buildMeta equals the file depotmeta.write produced, and what the server wrote scans clean', async () => {
    const s = await startServer();
    const appid = '555';
    const written = {};
    try {
        await admin(s, 'POST', 'depots', { appid, name: 'Ünïcode "Game" \\ /', description: 'line one\nline two\ttab é', dev: 'Dév', genre: 'Action;RPG' });
        await admin(s, 'PUT', `depots/${appid}`, {
            version: '2.5', multiplayer: 1, gbe_listen_port: 47000, gbe_offline: 1, nemir_settings_path: 'Bin',
            launch_commands_json: JSON.stringify([{ label: 'Play', exe_name: 'g.exe', primary: true }]),
            install_steps_json: JSON.stringify([{ exe: 'redist/x.exe' }]),
            save_paths_json: JSON.stringify(['{install}/saves']),
        });
        await makeGame(s, appid, FILES);
        await upload(s, appid, 'screenshot1', 'SHOT');
        await upload(s, appid, 'cover', 'COVER');
        await upload(s, appid, 'icon', 'ICON');
        await admin(s, 'PUT', `depots/${appid}/files`, { path: 'Bin\\b.ini', content: 'b=ü\r\n[x]\n' });
        await admin(s, 'PUT', `depots/${appid}/files`, { path: 'A/z.cfg', content: '' });
        await admin(s, 'POST', 'depots', { appid: '556', name: 'Bare' });
        for (const id of ['555', '556']) written[id] = fs.readFileSync(path.join(s.dataDir, 'depots', id, `depot.${id}.json`));
    } finally { await s.close(); }

    const db = openDb(s.dataDir, { write: false });
    try {
        assert.ok(Buffer.from(buildMeta(db, appid)).equals(written[appid]), buildMeta(db, appid));
        assert.ok(Buffer.from(buildMeta(db, '556')).equals(written['556']), buildMeta(db, '556'));
        assert.throws(() => buildMeta(db, 'nope'), /nope/);
    } finally { db.close(); }
    const meta = JSON.parse(written[appid]);
    assert.deepStrictEqual(Object.keys(meta), ['v', 'game', 'images', 'files']);
    assert.deepStrictEqual(meta.images.map((i) => i.type), ['cover', 'icon', 'screenshot1']);
    assert.deepStrictEqual(meta.files.map((f) => f.path), ['A/z.cfg', 'Bin/b.ini']);
    assert.strictEqual(meta.game.release_year, null);

    const r = scan(s.dataDir);
    assert.strictEqual(r.status, 0, r.stderr + JSON.stringify(findings(r)));
    assert.deepStrictEqual(findings(r), []);
});

test('a game with no files yet is clean', async () => {
    const s = await startServer();
    try { await admin(s, 'POST', 'depots', { appid: '77', name: 'Bare' }); } finally { await s.close(); }
    const r = scan(s.dataDir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(findings(r), []);
});

test('unused chunk', async () => {
    const d = await depot();
    put(path.join(d.depotDir, 'chunks', 'ff', `${STRAY}.z`));
    put(path.join(d.depotDir, 'chunks', 'ff', `${STRAY}.n`), '1');
    const before = tree(d.dir);
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(shape(r), [
        ['unused', `chunks/ff/${STRAY}.n`, 'prune', false],
        ['unused', `chunks/ff/${STRAY}.z`, 'prune', false],
    ]);
    assert.strictEqual(findings(r)[1].hash, STRAY);
    assert.deepStrictEqual(tree(d.dir), before);
    assert.deepStrictEqual(findings(scan(d.dir, '--workers', '1')), findings(scan(d.dir, '--workers', '4')));
    assert.deepStrictEqual(shape(scan(d.dir, '--quick')), shape(r));
});

test('old build list', async () => {
    const d = await depot();
    const old = `build.${'c'.repeat(64)}.json`;
    put(path.join(d.depotDir, old), '{}');
    const r = scan(d.dir);
    assert.deepStrictEqual(shape(r), [['unused', old, 'prune', false]]);
    assert.ok(!findings(r).some((f) => f.path === `build.${d.build}.json`));
});

test('.tmp file', async () => {
    const d = await depot();
    put(path.join(d.depotDir, `build.${'c'.repeat(64)}.json.0123456789ab.tmp`));
    put(path.join(d.depotDir, `depot.${APPID}.json.0123456789ab.tmp`));
    put(path.join(d.depotDir, 'chunks', 'ab', `${STRAY}.z.0123456789ab.tmp`));
    put(path.join(d.depotDir, 'images', 'icon.0123456789ab.tmp'));
    const r = scan(d.dir);
    assert.deepStrictEqual(shape(r).sort(), [
        ['unused', `build.${'c'.repeat(64)}.json.0123456789ab.tmp`, 'prune', false],
        ['unused', `chunks/ab/${STRAY}.z.0123456789ab.tmp`, 'prune', false],
        ['unused', `depot.${APPID}.json.0123456789ab.tmp`, 'prune', false],
        ['unused', 'images/icon.0123456789ab.tmp', 'prune', false],
    ]);
});

test('what the current build names is never unused, and neither are the quarantine folder, a folder named like a chunk or a file beside the chunk folders', async () => {
    const d = await depot();
    put(path.join(d.depotDir, 'quarantine', '20261218-101010', 'chunks', 'ab', `${STRAY}.z`));
    put(path.join(d.depotDir, 'quarantine', '20261218-101010', `build.${'c'.repeat(64)}.json`));
    fs.mkdirSync(path.join(d.depotDir, 'chunks', 'ab', `${STRAY}.z`), { recursive: true });
    put(path.join(d.depotDir, 'chunks', 'readme'));
    const r = scan(d.dir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(findings(r), []);
});

test('with a build list that cannot be read, no chunk or list is called unused', async () => {
    const d = await depot();
    put(path.join(d.depotDir, 'chunks', 'ff', `${STRAY}.z`));
    put(path.join(d.depotDir, `build.${'c'.repeat(64)}.json`));
    fs.appendFileSync(path.join(d.depotDir, `build.${d.build}.json`), ' ');
    assert.deepStrictEqual(shape(scan(d.dir)), [['list-bad', `build.${d.build}.json`, 'quarantine', true]]);
    fs.rmSync(path.join(d.depotDir, `build.${d.build}.json`));
    assert.deepStrictEqual(shape(scan(d.dir)), [['list-missing', `build.${d.build}.json`, 'hide', true]]);
});

test('a game with no build calls every chunk it holds unused', async () => {
    const d = await archiveDepot();
    put(path.join(d.depotDir, 'chunks', 'ff', `${STRAY}.r`));
    assert.deepStrictEqual(shape(scan(d.dir)), [['unused', `chunks/ff/${STRAY}.r`, 'prune', false]]);
});

test('empty file in chunks/', async () => {
    const d = await depot();
    put(path.join(d.depotDir, 'chunks', 'ab', `${STRAY}.z`), '');
    put(path.join(d.depotDir, 'chunks', 'notes.txt'), '');
    put(path.join(d.depotDir, 'chunks', 'cd', 'notes.txt'), '');
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(shape(r), [['empty', `chunks/ab/${STRAY}.z`, 'delete', false], ['empty', 'chunks/cd/notes.txt', 'delete', false], ['empty', 'chunks/notes.txt', 'delete', false]]);
    assert.strictEqual(findings(r)[0].hash, STRAY);
});

test('an empty file of a listed chunk is empty and chunk-missing both: the chunk is absent, the file goes', async () => {
    const d = await depot();
    fs.truncateSync(d.chunks[0].file, 0);
    const r = scan(d.dir, '--quick');
    assert.deepStrictEqual(shape(r), [
        ['chunk-missing', `chunks/${d.chunks[0].hash.slice(0, 2)}/${d.chunks[0].hash}.r`, 'hide', true],
        ['empty', `chunks/${d.chunks[0].hash.slice(0, 2)}/${d.chunks[0].hash}.r`, 'delete', false],
    ]);
});

test('row without folder', async () => {
    const d = await depot();
    fs.rmSync(d.depotDir, { recursive: true });
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(shape(r), [['row-no-folder', undefined, 'hide', true]]);
    assert.match(fs.readFileSync(done(r).report, 'utf8'), /HIDDEN|re-upload needed/);

    const e = await depot();
    fs.rmSync(e.depotDir, { recursive: true });
    put(e.depotDir);
    assert.deepStrictEqual(shape(scan(e.dir)), [['row-no-folder', undefined, 'hide', true]]);
});

test('folder without row', async () => {
    const d = await depot();
    fs.mkdirSync(path.join(d.dir, 'depots', '4400', 'chunks'), { recursive: true });
    fs.mkdirSync(path.join(d.dir, 'depots', '.trash-4400-0123456789ab'));
    put(path.join(d.dir, 'depots', 'readme.txt'));
    const before = tree(d.dir);
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(findings(r).map((f) => [f.code, f.appid, f.path, f.fix, f.hides]), [['folder-no-row', '4400', undefined, 'none', false]]);
    assert.deepStrictEqual(r.lines.filter((l) => l.t === 'depot').map((l) => [l.i, l.n, l.appid]), [[1, 2, APPID], [2, 2, '4400']]);
    assert.deepStrictEqual([r.lines[0].total, done(r).checked, done(r).clean, done(r).problems, done(r).code], [2, 2, 1, 1, 1]);
    const text = fs.readFileSync(done(r).report, 'utf8');
    assert.match(text, /^4400 .*PROBLEMS\n {2}folder-no-row: /m);
    assert.deepStrictEqual(tree(d.dir), before);

    const some = scan(d.dir, '--app', APPID);
    assert.strictEqual(some.status, 0, some.stderr);
    assert.deepStrictEqual([some.lines[0].total, findings(some)], [1, []]);
});

test('scanFolders skips the folders of rows in any case, dot names, files and links', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-folders-'));
    try {
        const depots = path.join(root, 'depots');
        for (const name of ['Game_One', 'ghost', '.trash-x-0123456789ab', 'Other']) fs.mkdirSync(path.join(depots, name), { recursive: true });
        put(path.join(depots, 'file.txt'));
        try { fs.symlinkSync(path.join(depots, 'Other'), path.join(depots, 'link'), 'junction'); } catch {}
        const ctx = { locations: mainOnly(root) };
        const [main] = ctx.locations.roots;
        const games = [{ appid: 'game_one' }, { appid: 'OTHER' }];
        const found = scanFolders(ctx, games, fs.readdirSync(depots), main);
        assert.deepStrictEqual(found.map((f) => f.appid), ['ghost']);
        assert.deepStrictEqual(found.map((f) => [f.code, f.fix, f.hides]), [['folder-no-row', 'none', false]]);
        assert.deepStrictEqual(scanFolders(ctx, games, ['gone'], main), []);
        assert.deepStrictEqual(scanFolders(ctx, games, [], main), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Game and game share a folder', async () => {
    const s = await startServer();
    try {
        await makeGame(s, 'Game', [{ path: 'a.txt', data: 'one' }]);
        await makeGame(s, 'game', [{ path: 'b.txt', data: 'two' }]);
        await upload(s, 'Game', 'icon', 'ICON');
        await upload(s, 'game', 'cover', 'COVER');
    } finally { await s.close(); }
    await rewriteMeta(s.dataDir);
    const same = process.platform === 'win32';
    const folder = path.join(s.dataDir, 'depots', 'Game');

    const clean = scan(s.dataDir);
    assert.strictEqual(clean.status, 0, clean.stderr + JSON.stringify(findings(clean)));
    assert.deepStrictEqual(findings(clean), []);

    put(path.join(folder, 'chunks', 'ff', `${STRAY}.z`));
    put(path.join(folder, 'junk.0123456789ab.tmp'));
    const r = scan(s.dataDir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(findings(r).map((f) => [f.code, f.appid, f.fix, f.hides]).sort(),
        ['Game', ...(same ? ['game'] : [])].flatMap((appid) => [['unused', appid, 'none', false], ['unused', appid, 'none', false]]));

    const both = scan(s.dataDir, '--app', 'GAME');
    assert.deepStrictEqual(both.lines.filter((l) => l.t === 'depot').map((l) => l.appid), ['Game', 'game']);
    assert.strictEqual(both.lines[0].total, 2);
    const one = scan(s.dataDir, '--app', 'game');
    assert.deepStrictEqual(one.lines.filter((l) => l.t === 'depot').map((l) => l.appid), ['Game', 'game']);
});

test('a chunk of the other game in a shared folder is not unused, and a build of theirs that cannot be read stops the reporting', { skip: process.platform !== 'win32' && 'the folders are shared on Windows only' }, async () => {
    const s = await startServer();
    let build;
    try {
        await makeGame(s, 'Game', [{ path: 'a.txt', data: 'one' }]);
        ({ build } = await makeGame(s, 'game', [{ path: 'b.txt', data: 'two' }]));
    } finally { await s.close(); }
    await rewriteMeta(s.dataDir);
    const folder = path.join(s.dataDir, 'depots', 'Game');
    put(path.join(folder, 'chunks', 'ff', `${STRAY}.z`));
    assert.deepStrictEqual(findings(scan(s.dataDir)).map((f) => f.code), ['unused', 'unused']);
    fs.appendFileSync(path.join(folder, `build.${build}.json`), ' ');
    const r = scan(s.dataDir);
    assert.ok(!findings(r).some((f) => f.code === 'unused'), JSON.stringify(findings(r)));
});

const MANY = 200000;

// scanResult against a depot folder whose listings are made up, so 200,000 stray files need not exist: a list of that
// size must not be spread into a call (push(...list) throws RangeError from about 125,000 items).
async function scanWithListings(t, { chunks = 0, images = 0 }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-many-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const depotDir = path.join(root, 'depots', APPID);
    fs.mkdirSync(depotDir, { recursive: true });
    const fake = (n, name) => Array.from({ length: n }, (_, i) => ({ name: name(i), isFile: () => true, isDirectory: () => false }));
    const folder = (name) => ({ name, isFile: () => false, isDirectory: () => true });
    const sub = path.join(depotDir, 'chunks', 'ab');
    const real = { readdir: fsp.readdir, stat: fsp.stat };
    t.mock.method(fsp, 'readdir', async (dir, ...rest) => {
        if (chunks && dir === path.join(depotDir, 'chunks')) return [folder('ab')];
        if (chunks && dir === sub) return fake(chunks, (i) => `${i.toString(16).padStart(64, '0')}.z`);
        if (images && dir === path.join(depotDir, 'images')) return fake(images, (i) => `shot${i}.png`);
        return real.readdir(dir, ...rest);
    });
    t.mock.method(fsp, 'stat', async (file, ...rest) => (String(file).startsWith(sub + path.sep) ? { size: 1 } : real.stat(file, ...rest)));
    const ctx = { dataDir: root, locations: mainOnly(root), depotDir: (appid) => path.join(root, 'depots', appid), shared: new Set(), images: new Map() };
    const game = { appid: APPID, name: 'Many', is_active: 1, build_id: null, rar_filename: '', sha256: null, file_size: 0, install_size: 0 };
    return scanResult(ctx, game);
}

test('200,000 unused chunks are 200,000 findings, not a crash', async (t) => {
    const r = await scanWithListings(t, { chunks: MANY });
    assert.strictEqual(r.findings.length, MANY);
    assert.ok(r.findings.every((f) => f.code === 'unused' && f.fix === 'prune' && f.hides === false));
    assert.strictEqual(r.findings[0].path, `chunks/ab/${'0'.repeat(64)}.z`);
});

test('200,000 files in the images folder are 200,000 findings, not a crash', async (t) => {
    const r = await scanWithListings(t, { images: MANY });
    assert.strictEqual(r.findings.length, MANY);
    assert.ok(r.findings.every((f) => f.code === 'image-extra'));
});

test('report: an archive game says the whole archive has to be uploaded again', () => {
    const game = { appid: APPID, name: 'Old Game', is_active: 0, build_id: null, rar_filename: 'game.rar', sha256: null, file_size: 1, install_size: 0 };
    const hit = { code: 'archive-corrupt', appid: APPID, detail: 'the archive game.rar does not match its SHA-256', path: 'game.rar', fix: 'quarantine', hides: true };
    const text = textReport([{ game, findings: [hit], chunks: 0, badChunks: 0, badBytes: 0, affected: [] }], { checked: 1, clean: 0, problems: 1, quarantinedBytes: 0 });
    assert.match(text, /^2020860 {2}Old Game {3}HIDDEN, re-upload needed\n {2}archive-corrupt: .*\n {2}the whole archive must be uploaded again\.\n/);
});
