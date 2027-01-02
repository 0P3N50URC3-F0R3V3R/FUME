'use strict';
// lockForRepair, spike (Windows 10, Node 24.22; the running server is this repo's own, better-sqlite3 in WAL mode): another
// process running new DatabaseSync(db) and "PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE" fails with SQLITE_BUSY (errcode 5,
// "database is locked") while the server is up, and succeeds once close() has run. The lock also outlives the COMMIT of that
// transaction and keeps every other connection out, a starting server included. So the database lock alone tells a running
// server and no port fallback is needed. A refusal test must run the tool in a child process: two SQLite copies in one
// process do not see each other's locks on POSIX.
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn, spawnSync } = require('node:child_process');
const { openDb } = require('../tools/lib/db');
const { buildMeta } = require('../tools/lib/meta');
const { adminHeaders } = require('./helpers/admin');
const { mainOnly, startServer, makeGame, rewriteMeta, flipByte, runTool } = require('./helpers/depots');

const APPID = '2020860';
const CHUNK_SIZE = 8 * 1024 * 1024;
const STRAY = 'f'.repeat(64);
const OLD = `build.${'c'.repeat(64)}.json`;
const ARCHIVE = Buffer.alloc(5000, 'rar!');
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `fume-${name}-`));
const repair = (dir, ...args) => runTool('verify-depots', ['repair', '--ndjson', '--yes', '--data', dir, ...args]);
const scan = (dir, ...args) => runTool('verify-depots', ['scan', '--ndjson', '--data', dir, ...args]);
const kind = (r, t) => r.lines.filter((l) => l.t === t);
const done = (r) => r.lines.at(-1);
const shape = (r) => kind(r, 'finding').map((f) => [f.code, f.path, f.fix, f.hides]);
const lazy = () => require('../tools/lib/repair');

const FILES = [
    { path: 'game.exe', data: 'MZ' },
    { path: 'data/level1.pak', data: Buffer.alloc(3000, 'p'), zstd: true },
    { path: 'data/level2.pak', data: Buffer.from('level two bytes') },
];

const put = (file, data = 'x') => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
};

// Name -> content hash, folders as 'dir'; the logs a run writes and the database files are left out (see rows()).
function tree(root) {
    const found = new Map();
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            const name = path.relative(root, p).split(path.sep).join('/');
            if (name === 'logs' || /^fume\.db/.test(name)) continue;
            if (e.isDirectory()) { found.set(name, 'dir'); walk(p); }
            else found.set(name, sha(fs.readFileSync(p)));
        }
    };
    walk(root);
    return found;
}

// A run's quarantine folder is named by the clock, so two runs differ in it only by that.
const unstamped = (name) => name.replace(/(^|\/)quarantine\/\d{8}-\d{6}/, '$1quarantine/STAMP');
const diff = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k)).map(unstamped).sort();
const normal = (map) => new Map([...map].map(([k, v]) => [unstamped(k), v]));

function rows(dir) {
    const db = openDb(dir, { write: true });
    try {
        return Object.fromEntries(['depots', 'depot_images', 'depot_files'].map((t) => [t, db.prepare(`SELECT * FROM ${t}`).all().map((r) => ({ ...r }))]));
    } finally { db.close(); }
}
const active = (dir) => rows(dir).depots[0].is_active;
const snapshot = (dir) => ({ files: tree(dir), db: rows(dir) });

function metaEqualsDb(d) {
    const db = openDb(d.dir, { write: true });
    try {
        const file = fs.readFileSync(path.join(d.depotDir, `depot.${APPID}.json`));
        assert.ok(file.equals(Buffer.from(buildMeta(db, APPID))), file.toString());
    } finally { db.close(); }
}

// The rows are changed behind the server's back, so its metadata file is written again from them before the tool looks.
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
    const rel = (file) => path.relative(depotDir, file).split(path.sep).join('/');
    return { dir: s.dataDir, depotDir, rel, ...game };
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

async function imageDepot() {
    const s = await startServer();
    try {
        await makeGame(s, APPID, FILES);
        for (const [type, bytes] of [['icon', 'ICON'], ['cover', 'COVER']]) {
            const form = new FormData();
            form.append('image', new Blob([bytes]), 'a.png');
            const r = await fetch(`${s.base}/admin/api/depots/${APPID}/images/${type}`, { method: 'POST', headers: adminHeaders(s.srv), body: form });
            assert.strictEqual(r.status, 200, await r.text());
        }
    } finally { await s.close(); }
    return { dir: s.dataDir, depotDir: path.join(s.dataDir, 'depots', APPID) };
}

// The one quarantine folder a run made.
function stampDir(depotDir) {
    const root = path.join(depotDir, 'quarantine');
    const stamps = fs.existsSync(root) ? fs.readdirSync(root) : [];
    assert.strictEqual(stamps.length, 1, `quarantine holds ${JSON.stringify(stamps)}`);
    assert.match(stamps[0], /^\d{8}-\d{6}$/);
    return path.join(root, stamps[0]);
}
const noQuarantine = (depotDir) => assert.ok(!fs.existsSync(path.join(depotDir, 'quarantine')), 'nothing was quarantined');

test('a bit-flipped chunk is moved to quarantine/<stamp>/chunks/xx/<hash>, the game is hidden, exit 1', async () => {
    for (const [name, pick] of [['.z', 1], ['.r', 2]]) {
        const d = await depot();
        const chunk = d.chunks[pick];
        flipByte(chunk.file);
        const flipped = fs.readFileSync(chunk.file);
        const r = repair(d.dir);
        assert.strictEqual(r.status, 1, `${name}: ${r.stderr}`);
        assert.ok(r.lines.length > 0, `stdout is not NDJSON: ${r.stdout}`);
        const moved = path.join(stampDir(d.depotDir), 'chunks', chunk.hash.slice(0, 2), `${chunk.hash}${name}`);
        assert.ok(fs.readFileSync(moved).equals(flipped), name);
        assert.ok(!fs.existsSync(chunk.file), name);
        assert.strictEqual(active(d.dir), 0, name);

        assert.deepStrictEqual(kind(r, 'plan'), [{ t: 'plan', appid: APPID, name: 'Rush Rally 3', actions: 2, bytes: flipped.length, hide: true }], name);
        assert.deepStrictEqual(kind(r, 'fixed').map((f) => [f.appid, f.kind, f.path]),
            [[APPID, 'quarantine', d.rel(chunk.file)], [APPID, 'hide', undefined], [APPID, 'rewrite-meta', `depot.${APPID}.json`]], name);
        const end = done(r);
        assert.deepStrictEqual([end.code, end.moved, end.bytes, end.hidden], [1, 1, flipped.length, [APPID]], name);
        const text = fs.readFileSync(end.report, 'utf8');
        assert.match(text, new RegExp(`${APPID}  Rush Rally 3 +HIDDEN, re-upload needed`), name);
        assert.match(text, /1 of 3 chunks bad/, name);
        assert.ok(text.includes(FILES[pick].path), text);
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(d.depotDir, `depot.${APPID}.json`), 'utf8')).game.is_active, 0, name);
        metaEqualsDb(d);
    }
});

test('good chunks, the list and everything else stay byte-identical', async () => {
    const d = await depot();
    const before = tree(d.dir);
    flipByte(d.chunks[1].file);
    const damaged = tree(d.dir);
    const r = repair(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    const rel = d.rel(d.chunks[1].file);
    assert.deepStrictEqual(diff(damaged, tree(d.dir)), [
        `depots/${APPID}/${rel}`,
        `depots/${APPID}/depot.${APPID}.json`,
        `depots/${APPID}/quarantine`,
        `depots/${APPID}/quarantine/STAMP`,
        `depots/${APPID}/quarantine/STAMP/chunks`,
        `depots/${APPID}/quarantine/STAMP/chunks/${d.chunks[1].hash.slice(0, 2)}`,
        `depots/${APPID}/quarantine/STAMP/${rel}`,
    ].sort());
    const after = tree(d.dir);
    for (const file of [d.chunks[0].file, d.chunks[2].file, d.chunks[1].file.replace(/\.z$/, '.n'), path.join(d.depotDir, `build.${d.build}.json`)]) {
        const name = `depots/${APPID}/${d.rel(file)}`;
        assert.ok(before.has(name) && after.get(name) === before.get(name), name);
    }
});

test('a .n that is missing, not a number or wrong is rewritten, the chunk is kept and the game stays published', async () => {
    const ways = [
        ['deleted', (file) => fs.rmSync(file), []],
        ['not a number', (file) => fs.writeFileSync(file, '12abc'), []],
        ['the wrong number', (file) => fs.writeFileSync(file, '3001'), ['--quick']],
    ];
    for (const [name, damage, args] of ways) {
        const d = await depot();
        const length = d.chunks[1].file.replace(/\.z$/, '.n');
        damage(length);
        const before = tree(d.dir);
        const r = repair(d.dir, ...args);
        assert.strictEqual(r.status, 0, `${name}: ${r.stderr}`);
        assert.strictEqual(fs.readFileSync(length, 'utf8'), '3000', name);
        assert.deepStrictEqual(diff(before, tree(d.dir)), [`depots/${APPID}/${d.rel(length)}`], name);
        assert.strictEqual(active(d.dir), 1, name);
        noQuarantine(d.depotDir);
        assert.deepStrictEqual(kind(r, 'plan').map((p) => [p.actions, p.hide, p.bytes]), [[1, false, 0]], name);
        assert.deepStrictEqual(kind(r, 'fixed').map((f) => [f.kind, f.path]), [['rewrite-n', d.rel(length)]], name);
        assert.strictEqual(scan(d.dir).status, 0, name);
    }
});

test('an empty .n of a used chunk is rewritten, never deleted', async () => {
    const d = await depot();
    const length = d.chunks[1].file.replace(/\.z$/, '.n');
    fs.writeFileSync(length, '');
    const found = scan(d.dir);
    assert.deepStrictEqual(shape(found).sort(), [['empty', d.rel(length), 'delete', false], ['length-bad', d.rel(length), 'rewrite-n', false]]);
    const r = repair(d.dir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(fs.readFileSync(length, 'utf8'), '3000');
    assert.deepStrictEqual(kind(r, 'fixed').map((f) => [f.kind, f.path]), [['rewrite-n', d.rel(length)]]);
    assert.strictEqual(scan(d.dir).status, 0);
});

test('a .n is not written beside a chunk that does not match its name: quick scan could not know, repair checks', async () => {
    const d = await depot();
    const length = d.chunks[1].file.replace(/\.z$/, '.n');
    flipByte(d.chunks[1].file);
    fs.writeFileSync(length, '3001');
    const before = snapshot(d.dir);
    const r = repair(d.dir, '--quick');
    assert.strictEqual(r.status, 1, r.stderr);
    assert.strictEqual(fs.readFileSync(length, 'utf8'), '3001');
    assert.deepStrictEqual(snapshot(d.dir).files, before.files);
    assert.deepStrictEqual(kind(r, 'fixed'), []);
    const errors = kind(r, 'error');
    assert.strictEqual(errors.length, 1, r.stdout);
    assert.deepStrictEqual([errors[0].appid, errors[0].kind, errors[0].path], [APPID, 'rewrite-n', d.rel(length)]);
    assert.match(errors[0].message, /does not match its name/);
    assert.strictEqual(done(r).code, 1);

    const full = repair(d.dir);
    assert.strictEqual(full.status, 1, full.stderr);
    assert.ok(!fs.existsSync(d.chunks[1].file));
    assert.strictEqual(active(d.dir), 0);

    // A chunk that unpacks fine but to other bytes of the same stored size: only the hash tells.
    const e = await depot();
    const other = zlib.zstdCompressSync(Buffer.alloc(3000, 'q'));
    assert.strictEqual(other.length, fs.statSync(e.chunks[1].file).size, 'same stored size, so quick scan cannot tell');
    fs.writeFileSync(e.chunks[1].file, other);
    const lengthFile = e.chunks[1].file.replace(/\.z$/, '.n');
    fs.writeFileSync(lengthFile, '3001');
    const swapped = repair(e.dir, '--quick');
    assert.strictEqual(swapped.status, 1, swapped.stderr);
    assert.strictEqual(fs.readFileSync(lengthFile, 'utf8'), '3001');
    assert.match(kind(swapped, 'error')[0].message, /does not match its name/);
});

test('sizes that differ from the list are set from it', async () => {
    let expected;
    const d = await depot(FILES, (db) => {
        expected = { ...db.prepare('SELECT install_size, file_size FROM depots WHERE appid=?').get(APPID) };
        db.prepare('UPDATE depots SET install_size=1, file_size=2 WHERE appid=?').run(APPID);
    });
    assert.ok(expected.install_size > 0 && expected.file_size > 0);
    const r = repair(d.dir);
    assert.strictEqual(r.status, 0, r.stderr);
    const [row] = rows(d.dir).depots;
    assert.deepStrictEqual([row.install_size, row.file_size, row.is_active], [expected.install_size, expected.file_size, 1]);
    assert.deepStrictEqual(kind(r, 'plan').map((p) => [p.actions, p.hide, p.bytes]), [[2, false, 0]]);
    assert.deepStrictEqual(kind(r, 'fixed').map((f) => f.kind), ['set-sizes', 'rewrite-meta']);
    metaEqualsDb(d);
    noQuarantine(d.depotDir);
});

test('an archive that is corrupt, short or gone is moved, its fields are cleared and the game is hidden', async () => {
    const ways = [
        ['corrupt', (d) => flipByte(d.file, 100), true],
        ['short', (d) => fs.truncateSync(d.file, ARCHIVE.length - 1), true],
        ['deleted', (d) => fs.rmSync(d.file), false],
    ];
    for (const [name, damage, moves] of ways) {
        const d = await archiveDepot();
        damage(d);
        const bad = moves ? fs.readFileSync(d.file) : null;
        const r = repair(d.dir);
        assert.strictEqual(r.status, 1, `${name}: ${r.stderr}`);
        const [row] = rows(d.dir).depots;
        assert.deepStrictEqual([row.rar_filename, row.sha256, row.file_size, row.is_active], ['', null, 0, 0], name);
        assert.ok(!fs.existsSync(d.file), name);
        if (moves) assert.ok(fs.readFileSync(path.join(stampDir(d.depotDir), 'game.rar')).equals(bad), name);
        else noQuarantine(d.depotDir);
        assert.deepStrictEqual(kind(r, 'fixed').map((f) => f.kind), [...(moves ? ['quarantine'] : []), 'clear-archive', 'hide', 'rewrite-meta'], name);
        assert.deepStrictEqual(kind(r, 'plan').map((p) => [p.actions, p.bytes, p.hide]), [[moves ? 3 : 2, moves ? bad.length : 0, true]], name);
        const text = fs.readFileSync(done(r).report, 'utf8');
        assert.match(text, /Old Game +HIDDEN, re-upload needed/, name);
        assert.match(text, /the whole archive must be uploaded again/, name);
        metaEqualsDb(d);
        const again = repair(d.dir);
        assert.strictEqual(again.status, 0, `${name}: the row and the disk no longer show a game that needs a re-upload`);
    }
});

test('an image row whose file is gone is dropped, the other rows stay', async () => {
    const d = await imageDepot();
    fs.rmSync(path.join(d.depotDir, 'images', 'icon.png'));
    const r = repair(d.dir);
    assert.strictEqual(r.status, 0, r.stderr);
    const data = rows(d.dir);
    assert.deepStrictEqual(data.depot_images.map((i) => [i.type, i.filename]), [['cover', 'cover.png']]);
    assert.strictEqual(data.depots[0].is_active, 1);
    assert.strictEqual(fs.readFileSync(path.join(d.depotDir, 'images', 'cover.png'), 'utf8'), 'COVER');
    assert.deepStrictEqual(kind(r, 'fixed').map((f) => f.kind), ['drop-image-row', 'rewrite-meta']);
    metaEqualsDb(d);
});

test('a metadata file that is missing, edited or not JSON is rewritten, equal to buildMeta', async () => {
    for (const [name, damage] of [
        ['deleted', (file) => fs.rmSync(file)],
        ['edited', (file) => { const v = JSON.parse(fs.readFileSync(file, 'utf8')); v.game.name = 'Other'; fs.writeFileSync(file, JSON.stringify(v, null, 2)); }],
        ['not JSON', (file) => fs.writeFileSync(file, '{ nope')],
    ]) {
        const d = await depot();
        const file = path.join(d.depotDir, `depot.${APPID}.json`);
        const before = tree(d.dir);
        const good = fs.readFileSync(file);
        damage(file);
        const r = repair(d.dir);
        assert.strictEqual(r.status, 0, `${name}: ${r.stderr}`);
        assert.ok(fs.readFileSync(file).equals(good), name);
        assert.deepStrictEqual(diff(before, tree(d.dir)), [], name);
        assert.deepStrictEqual(kind(r, 'fixed').map((f) => [f.kind, f.path]), [['rewrite-meta', `depot.${APPID}.json`]], name);
        metaEqualsDb(d);
    }
});

test('unused files are kept without --prune and removed with it, what the build uses stays', async () => {
    const d = await depot();
    const stray = [
        put(path.join(d.depotDir, 'chunks', 'ff', `${STRAY}.z`)),
        put(path.join(d.depotDir, 'chunks', 'ff', `${STRAY}.n`), '1'),
        put(path.join(d.depotDir, OLD), '{}'),
        put(path.join(d.depotDir, `depot.${APPID}.json.0123456789ab.tmp`)),
    ];
    const before = snapshot(d.dir);
    const kept = repair(d.dir);
    assert.strictEqual(kept.status, 0, kept.stderr);
    assert.deepStrictEqual(snapshot(d.dir), before);
    assert.deepStrictEqual(kind(kept, 'plan'), []);
    assert.match(kept.stderr, /4 unused files kept.*--prune/);
    for (const file of stray) assert.ok(fs.existsSync(file), file);

    const pruned = repair(d.dir, '--prune');
    assert.strictEqual(pruned.status, 0, pruned.stderr);
    for (const file of stray) assert.ok(!fs.existsSync(file), file);
    assert.deepStrictEqual(kind(pruned, 'plan').map((p) => [p.actions, p.hide, p.bytes]), [[4, false, 0]]);
    assert.deepStrictEqual(kind(pruned, 'fixed').map((f) => f.kind), ['delete', 'delete', 'delete', 'delete']);
    const after = tree(d.dir);
    assert.deepStrictEqual(diff(before.files, after), stray.map((f) => `depots/${APPID}/${path.relative(d.depotDir, f).split(path.sep).join('/')}`).sort());
    assert.strictEqual(scan(d.dir).status, 0);
    assert.strictEqual(done(pruned).deleted, 4);
    noQuarantine(d.depotDir);
});

test('a game whose build is not set has every chunk unused: the plan says so, and --prune deletes them only with a line about it', async () => {
    const d = await archiveDepot();
    const chunk = put(path.join(d.depotDir, 'chunks', 'ff', `${STRAY}.r`), 'partial upload');
    const none = repair(d.dir);
    assert.strictEqual(none.status, 0, none.stderr);
    assert.ok(fs.existsSync(chunk));
    assert.match(none.stderr, /2020860 +Old Game: no build, so every chunk in it counts as unused \(1 file\); a game that was only partly uploaded looks like this/);
    assert.match(none.stderr, /kept; --prune would delete them/);

    const pruned = repair(d.dir, '--prune');
    assert.strictEqual(pruned.status, 0, pruned.stderr);
    assert.ok(!fs.existsSync(chunk));
    assert.match(pruned.stderr, /2020860 +Old Game: no build, so every chunk in it counts as unused \(1 file\); a game that was only partly uploaded looks like this/);
    assert.match(pruned.stderr, /will be deleted \(--prune\); the admin client would have resumed that upload from them/);
});

test('empty files in chunks/ are deleted, an empty used chunk is deleted too and the game is hidden', async () => {
    const d = await depot();
    const files = [put(path.join(d.depotDir, 'chunks', 'ab', `${STRAY}.z`), ''), put(path.join(d.depotDir, 'chunks', 'notes.txt'), '')];
    const r = repair(d.dir);
    assert.strictEqual(r.status, 0, r.stderr);
    for (const file of files) assert.ok(!fs.existsSync(file), file);
    assert.deepStrictEqual(kind(r, 'fixed').map((f) => f.kind), ['delete', 'delete']);
    assert.strictEqual(active(d.dir), 1);
    noQuarantine(d.depotDir);

    const e = await depot();
    fs.truncateSync(e.chunks[2].file, 0);
    const used = repair(e.dir);
    assert.strictEqual(used.status, 1, used.stderr);
    assert.ok(!fs.existsSync(e.chunks[2].file));
    assert.strictEqual(active(e.dir), 0);
    noQuarantine(e.depotDir);
    assert.match(fs.readFileSync(done(used).report, 'utf8'), /1 of 3 chunks bad/);
});

test('--ndjson without --yes is exit 2 and changes nothing', async () => {
    const d = await depot();
    flipByte(d.chunks[1].file);
    const before = snapshot(d.dir);
    const r = runTool('verify-depots', ['repair', '--ndjson', '--data', d.dir]);
    assert.strictEqual(r.status, 2, r.stderr);
    assert.match(r.stderr, /--ndjson needs --yes/);
    assert.strictEqual(r.stdout, '');
    assert.deepStrictEqual(snapshot(d.dir), before);
});

test('answering n, or nothing, changes nothing; answering y repairs', async () => {
    const d = await depot();
    flipByte(d.chunks[1].file);
    const before = snapshot(d.dir);
    for (const input of ['n\n', '\n', '', 'no\n', 'yep\n']) {
        const r = runTool('verify-depots', ['repair', '--data', d.dir], { input });
        assert.strictEqual(r.status, 1, `${JSON.stringify(input)}: ${r.stderr}`);
        assert.match(r.stdout, /Repair plan/);
        assert.ok(r.stdout.includes(d.rel(d.chunks[1].file)), r.stdout);
        assert.match(r.stdout, /Apply this plan\? \[y\/N\]/);
        assert.match(r.stdout, /Nothing was changed/);
        assert.deepStrictEqual(snapshot(d.dir), before, JSON.stringify(input));
    }
    const yes = runTool('verify-depots', ['repair', '--data', d.dir], { input: 'y\n' });
    assert.strictEqual(yes.status, 1, yes.stderr);
    assert.ok(!fs.existsSync(d.chunks[1].file));
    assert.strictEqual(active(d.dir), 0);
    assert.match(yes.stdout, /HIDDEN, re-upload needed/);
    assert.match(yes.stdout, /Checked 1 game: 0 clean, 0 repaired, 1 with problems, .* quarantined/);
});

test('repair twice: the second run moves nothing and changes nothing; exit 1 while a game needs a re-upload, 0 for cleanup only', async () => {
    const d = await depot();
    flipByte(d.chunks[1].file);
    const first = repair(d.dir);
    assert.strictEqual(first.status, 1, first.stderr);
    const after = snapshot(d.dir);
    const second = repair(d.dir);
    assert.strictEqual(second.status, 1, second.stderr);
    assert.deepStrictEqual(snapshot(d.dir), after);
    assert.deepStrictEqual([kind(second, 'plan'), kind(second, 'fixed')], [[], []]);
    assert.deepStrictEqual([done(second).moved, done(second).bytes, done(second).hidden], [0, 0, []]);
    assert.match(fs.readFileSync(done(second).report, 'utf8'), /HIDDEN, re-upload needed/);

    const e = await depot();
    put(path.join(e.depotDir, 'chunks', 'ab', `${STRAY}.z`), '');
    const cleaned = repair(e.dir);
    assert.strictEqual(cleaned.status, 0, cleaned.stderr);
    const clean = snapshot(e.dir);
    const again = repair(e.dir);
    assert.strictEqual(again.status, 0, again.stderr);
    assert.deepStrictEqual(snapshot(e.dir), clean);
    assert.deepStrictEqual([kind(again, 'plan'), kind(again, 'fixed')], [[], []]);
});

test('repair refuses while a server is running: exit 2, nothing changed, and scan still works', async () => {
    const d = await depot();
    flipByte(d.chunks[1].file);
    fs.writeFileSync(path.join(d.depotDir, 'chunks', 'ab-empty'), '');
    const s = await startServer(d.dir);
    try {
        assert.strictEqual(s.srv.db.pragma('journal_mode', { simple: true }), 'wal');
        const data = () => ['depots', 'depot_images', 'depot_files'].map((t) => s.srv.db.prepare(`SELECT * FROM ${t}`).all());
        const before = { files: tree(d.dir), db: data() };
        const r = repair(d.dir);
        assert.strictEqual(r.status, 2, r.stderr);
        assert.match(r.stderr, /The server is running: stop it before repairing/);
        assert.deepStrictEqual(r.lines.map((l) => l.t), ['error', 'done']);
        assert.deepStrictEqual(done(r), { t: 'done', code: 2 });
        assert.deepStrictEqual(tree(d.dir), before.files);
        assert.deepStrictEqual(data(), before.db);
        noQuarantine(d.depotDir);

        const plain = runTool('verify-depots', ['repair', '--data', d.dir], { input: 'y\n' });
        assert.strictEqual(plain.status, 2, plain.stderr);
        assert.deepStrictEqual(tree(d.dir), before.files);

        const found = scan(d.dir);
        assert.strictEqual(found.status, 1, found.stderr);
        assert.ok(shape(found).some(([code]) => code === 'chunk-corrupt'), found.stdout);
    } finally { await s.close(); }
    assert.strictEqual(repair(d.dir).status, 1);
    assert.strictEqual(active(d.dir), 0);
});

test('lockForRepair says so when another process holds the database, and holds it against the others once it has it', async () => {
    const d = await depot();
    const dbJs = path.join(__dirname, '..', 'tools', 'lib', 'db.js');
    const holder = `const { openDb, lockForRepair } = require(${JSON.stringify(dbJs)});
        const { spawnSync } = require('node:child_process');
        const db = openDb(${JSON.stringify(d.dir)}, { write: true });
        try { lockForRepair(db); console.log('locked'); } catch (e) { console.log(e.message); }
        if (process.argv[1] === 'hold') console.log(spawnSync(process.execPath, ['-e', process.argv[2]], { encoding: 'utf8' }).stdout.trim());
        db.close();`;
    const reader = `const { DatabaseSync } = require('node:sqlite');
        try { new DatabaseSync(${JSON.stringify(path.join(d.dir, 'fume.db'))}, { readOnly: true }).prepare('SELECT 1 FROM depots').get(); console.log('read'); }
        catch (e) { console.log(e.message); }`;
    const run = (arg) => spawnSync(process.execPath, ['-e', holder, arg, reader], { encoding: 'utf8' }).stdout.trim().split(/\r?\n/);

    assert.deepStrictEqual(run('hold'), ['locked', 'database is locked']);
    const s = await startServer(d.dir);
    try { assert.deepStrictEqual(run('plain'), ['The server is running: stop it before repairing']); }
    finally { await s.close(); }
    assert.deepStrictEqual(run('plain'), ['locked']);
});

test('crash safety: killed after the file moves and before the database step, a rerun ends as an uninterrupted run does', async (t) => {
    const d = await depot();
    flipByte(d.chunks[1].file);
    flipByte(d.chunks[2].file);
    put(path.join(d.depotDir, 'chunks', 'ab', `${STRAY}.z`), '');
    const copy = tmp('crash');
    t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
    fs.cpSync(d.dir, copy, { recursive: true });
    const before = rows(d.dir);

    const crashed = runTool('verify-depots', ['repair', '--yes', '--data', d.dir], { env: { FUME_VERIFY_CRASH_AFTER: 'move' } });
    assert.strictEqual(crashed.status, 9, crashed.stderr);
    assert.ok(!fs.existsSync(d.chunks[2].file) && !fs.existsSync(path.join(d.depotDir, 'chunks', 'ab', `${STRAY}.z`)), 'the files were moved');
    stampDir(d.depotDir);
    assert.deepStrictEqual(rows(d.dir), before, 'the database step has not run');

    const rerun = repair(d.dir);
    assert.strictEqual(rerun.status, 1, rerun.stderr);
    const whole = repair(copy);
    assert.strictEqual(whole.status, 1, whole.stderr);
    assert.deepStrictEqual(normal(tree(d.dir)), normal(tree(copy)));
    assert.deepStrictEqual(rows(d.dir), rows(copy));
    assert.deepStrictEqual(rows(d.dir).depots.map((r) => r.is_active), [0]);
    assert.ok(fs.readFileSync(path.join(d.depotDir, `depot.${APPID}.json`)).equals(fs.readFileSync(path.join(copy, 'depots', APPID, `depot.${APPID}.json`))));
    stampDir(d.depotDir);
    assert.deepStrictEqual(done(rerun).hidden, [APPID]);
    assert.deepStrictEqual(done(rerun).moved, 0);
});

test('crash safety after the database step: the metadata file still says the game is active, a rerun rewrites it and moves nothing', async () => {
    const d = await depot();
    const meta = path.join(d.depotDir, `depot.${APPID}.json`);
    const stale = fs.readFileSync(meta);
    flipByte(d.chunks[1].file);
    assert.strictEqual(repair(d.dir).status, 1);
    assert.strictEqual(active(d.dir), 0);
    fs.writeFileSync(meta, stale);
    const after = snapshot(d.dir);

    const rerun = repair(d.dir);
    assert.strictEqual(rerun.status, 1, rerun.stderr);
    assert.deepStrictEqual(kind(rerun, 'finding').map((f) => [f.code, f.path]), [['chunk-missing', d.rel(d.chunks[1].file)], ['meta-bad', `depot.${APPID}.json`]]);
    assert.deepStrictEqual(kind(rerun, 'fixed').map((f) => [f.kind, f.path]), [['rewrite-meta', `depot.${APPID}.json`]]);
    assert.deepStrictEqual(done(rerun).moved, 0);
    assert.strictEqual(JSON.parse(fs.readFileSync(meta, 'utf8')).game.is_active, 0);
    metaEqualsDb(d);
    assert.deepStrictEqual(rows(d.dir), after.db);
});

test('crash safety for an archive: moved, not yet cleared, a rerun clears and hides', async (t) => {
    const d = await archiveDepot();
    flipByte(d.file, 100);
    const copy = tmp('crash');
    t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
    fs.cpSync(d.dir, copy, { recursive: true });

    const crashed = runTool('verify-depots', ['repair', '--yes', '--data', d.dir], { env: { FUME_VERIFY_CRASH_AFTER: 'move' } });
    assert.strictEqual(crashed.status, 9, crashed.stderr);
    assert.ok(!fs.existsSync(d.file));
    assert.strictEqual(rows(d.dir).depots[0].rar_filename, 'game.rar');
    assert.strictEqual(rows(d.dir).depots[0].is_active, 1);

    assert.strictEqual(repair(d.dir).status, 1);
    assert.strictEqual(repair(copy).status, 1);
    assert.deepStrictEqual(normal(tree(d.dir)), normal(tree(copy)));
    assert.deepStrictEqual(rows(d.dir), rows(copy));
    assert.deepStrictEqual(rows(d.dir).depots.map((r) => [r.rar_filename, r.sha256, r.file_size, r.is_active]), [['', null, 0, 0]]);
});

test('archive names from the database: only the file the server serves is moved, and a name that is no file name is not acted on', async () => {
    const names = ['../../game.rar', 'a/b.rar', ...(process.platform === 'win32' ? ['..\\x.rar'] : [])];
    for (const name of names) {
        const base = path.basename(name);
        const d = await archiveDepot({ name: base, write: true });
        const decoy = put(path.join(d.dir, 'depots', base), 'decoy');
        const outside = put(path.join(d.dir, base), 'outside');
        const s = await startServer(d.dir);
        s.srv.db.prepare('UPDATE depots SET rar_filename=? WHERE appid=?').run(name, APPID);
        await s.close();
        await rewriteMeta(d.dir);
        flipByte(d.file, 100);
        const r = repair(d.dir);
        assert.strictEqual(r.status, 1, `${name}: ${r.stderr}`);
        assert.ok(fs.existsSync(path.join(stampDir(d.depotDir), base)), name);
        assert.ok(!fs.existsSync(d.file), name);
        assert.strictEqual(fs.readFileSync(decoy, 'utf8'), 'decoy', name);
        assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'outside', name);
        assert.deepStrictEqual(kind(r, 'fixed').filter((f) => f.kind === 'quarantine').map((f) => f.path), [base], name);
    }

    const bad = ['.', '..', ...(process.platform === 'win32' ? [] : ['a\\b.rar', 'c:x.rar'])];
    for (const name of bad) {
        const d = await archiveDepot({ name, write: false });
        const before = tree(d.dir);
        const r = repair(d.dir);
        assert.strictEqual(r.status, 1, `${name}: ${r.stderr}`);
        const found = kind(r, 'finding');
        assert.deepStrictEqual(found.map((f) => [f.code, f.path]), [['archive-missing', undefined]], name);
        assert.match(found[0].detail, /bad archive file name/, name);
        assert.deepStrictEqual(kind(r, 'fixed').map((f) => f.kind), ['hide', 'rewrite-meta'], name);
        assert.strictEqual(rows(d.dir).depots[0].rar_filename, name, name);
        assert.strictEqual(active(d.dir), 0, name);
        noQuarantine(d.depotDir);
        assert.deepStrictEqual(diff(before, tree(d.dir)), [`depots/${APPID}/depot.${APPID}.json`], name);
    }
});

test('a list with a ../ path is list-bad: the list file is moved, nothing is moved by a name from it', async () => {
    const decoy = Buffer.from('decoy');
    const text = JSON.stringify({ v: 1, chunk_size: CHUNK_SIZE, dirs: [], files: [{ path: '../../x', size: 5, chunks: [[sha(decoy), 5, 0]] }] });
    const s = await startServer();
    const build = sha(Buffer.from(text));
    const depotDir = path.join(s.dataDir, 'depots', APPID);
    try {
        put(path.join(depotDir, `build.${build}.json`), text);
        put(path.join(depotDir, 'chunks', sha(decoy).slice(0, 2), `${sha(decoy)}.r`), decoy);
        put(path.join(s.dataDir, 'depots', 'x'), 'outside');
        s.srv.db.prepare('INSERT INTO depots (appid,name,version,build_id) VALUES (?,?,?,?)').run(APPID, 'Hostile', '1', build);
    } finally { await s.close(); }
    await rewriteMeta(s.dataDir);
    const before = tree(s.dataDir);
    const r = repair(s.dataDir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(kind(r, 'finding').map((f) => [f.code, f.path]), [['list-bad', `build.${build}.json`]]);
    assert.ok(fs.existsSync(path.join(stampDir(depotDir), `build.${build}.json`)));
    assert.deepStrictEqual(diff(before, tree(s.dataDir)).filter((n) => !/quarantine|depot\.2020860\.json/.test(n)), [`depots/${APPID}/build.${build}.json`]);
    assert.strictEqual(fs.readFileSync(path.join(s.dataDir, 'depots', 'x'), 'utf8'), 'outside');
    assert.ok(fs.existsSync(path.join(depotDir, 'chunks', sha(decoy).slice(0, 2), `${sha(decoy)}.r`)));
    assert.strictEqual(active(s.dataDir), 0);
});

test('a quarantine folder or a chunk folder that leads out of the depot is never moved into or out of', async (t) => {
    const outside = tmp('outside');
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));

    const d = await depot();
    fs.symlinkSync(outside, path.join(d.depotDir, 'quarantine'), 'junction');
    flipByte(d.chunks[1].file);
    const bad = fs.readFileSync(d.chunks[1].file);
    const r = repair(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(fs.readdirSync(outside), []);
    assert.ok(fs.readFileSync(d.chunks[1].file).equals(bad), 'the chunk stays where it is');
    const errors = kind(r, 'error');
    assert.deepStrictEqual(errors.map((e) => [e.kind, e.path]), [['quarantine', d.rel(d.chunks[1].file)]]);
    assert.match(errors[0].message, /quarantine/);
    assert.strictEqual(active(d.dir), 0);
    assert.match(fs.readFileSync(done(r).report, 'utf8'), /HIDDEN, re-upload needed/);

    const e = await depot();
    const folder = path.join(e.depotDir, 'chunks', e.chunks[2].hash.slice(0, 2));
    const away = path.join(outside, 'moved-chunks');
    fs.renameSync(folder, away);
    fs.symlinkSync(away, folder, 'junction');
    flipByte(path.join(away, path.basename(e.chunks[2].file)));
    const kept = fs.readFileSync(path.join(away, path.basename(e.chunks[2].file)));
    const q = repair(e.dir);
    assert.strictEqual(q.status, 1, q.stderr);
    assert.ok(fs.readFileSync(path.join(away, path.basename(e.chunks[2].file))).equals(kept));
    assert.deepStrictEqual(kind(q, 'error').map((x) => x.kind), ['quarantine']);
    noQuarantine(e.depotDir);
});

test('an archive that could not be moved is still hidden, but its fields stay, so a rerun finds it again and the file is not forgotten', async (t) => {
    const outside = tmp('outside');
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const d = await archiveDepot();
    flipByte(d.file, 100);
    const bad = fs.readFileSync(d.file);
    fs.symlinkSync(outside, path.join(d.depotDir, 'quarantine'), 'junction');
    const r = repair(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(kind(r, 'error').map((e) => [e.kind, e.path]), [['quarantine', 'game.rar']]);
    assert.ok(fs.readFileSync(d.file).equals(bad));
    assert.deepStrictEqual(fs.readdirSync(outside), []);
    const [row] = rows(d.dir).depots;
    assert.deepStrictEqual([row.rar_filename, row.sha256, row.file_size, row.is_active], ['game.rar', sha(ARCHIVE), ARCHIVE.length, 0]);
    assert.deepStrictEqual(kind(r, 'fixed').map((f) => f.kind), ['hide', 'rewrite-meta']);
    assert.match(fs.readFileSync(done(r).report, 'utf8'), /Old Game +HIDDEN, re-upload needed\n {2}archive-corrupt: /);

    fs.rmSync(path.join(d.depotDir, 'quarantine'), { recursive: true });
    const again = repair(d.dir);
    assert.strictEqual(again.status, 1, again.stderr);
    assert.ok(fs.readFileSync(path.join(stampDir(d.depotDir), 'game.rar')).equals(bad));
    assert.deepStrictEqual(rows(d.dir).depots.map((x) => [x.rar_filename, x.sha256, x.file_size, x.is_active]), [['', null, 0, 0]]);
});

test('depots sharing a folder are never pruned, whatever else repair does in it', async () => {
    const s = await startServer();
    let first;
    try {
        first = await makeGame(s, 'Game', [{ path: 'a.txt', data: 'one' }]);
        await makeGame(s, 'game', [{ path: 'b.txt', data: 'two' }]);
    } finally { await s.close(); }
    await rewriteMeta(s.dataDir);
    const folder = path.join(s.dataDir, 'depots', 'Game');
    const stray = put(path.join(folder, 'chunks', 'ff', `${STRAY}.z`));
    const pruned = repair(s.dataDir, '--prune');
    assert.strictEqual(pruned.status, 0, pruned.stderr);
    assert.ok(fs.existsSync(stray));
    assert.deepStrictEqual([kind(pruned, 'plan'), kind(pruned, 'fixed')], [[], []]);

    flipByte(first.chunks[0].file);
    const r = repair(s.dataDir, '--prune');
    assert.strictEqual(r.status, 1, r.stderr);
    assert.ok(fs.existsSync(stray));
    assert.ok(!fs.existsSync(first.chunks[0].file));
    assert.deepStrictEqual([done(r).moved, done(r).hidden], [1, ['Game']]);
});

test('an archive named like a device or ending in a dot or space is moved under its own name, inside the depot', async () => {
    for (const name of ['aux.rar', 'x.rar.', 'x.rar ', 'NUL', 'con.rar']) {
        const d = await archiveDepot({ name });
        flipByte(d.file, 100);
        const bad = fs.readFileSync(d.file);
        const r = repair(d.dir);
        assert.strictEqual(r.status, 1, `${JSON.stringify(name)}: ${r.stdout}${r.stderr}`);
        const moved = path.join(stampDir(d.depotDir), name);
        assert.ok(fs.readFileSync(moved).equals(bad), JSON.stringify(name));
        assert.ok(!fs.readdirSync(d.depotDir).includes(name), JSON.stringify(name));
        assert.deepStrictEqual(kind(r, 'error'), [], JSON.stringify(name));
        assert.strictEqual(rows(d.dir).depots[0].rar_filename, '', JSON.stringify(name));
    }
});

test('a second run in the same second does not overwrite what the first put in quarantine', async () => {
    const { planRepair, applyRepair } = lazy();
    const { lockForRepair } = require('../tools/lib/db');
    const { readContext } = require('../tools/lib/context');
    const d = await depot();
    flipByte(d.chunks[1].file);
    const bad = fs.readFileSync(d.chunks[1].file);
    const stamp = '20260101-000000';
    const taken = put(path.join(d.depotDir, 'quarantine', stamp, d.rel(d.chunks[1].file)), 'an earlier run');
    const db = openDb(d.dir, { write: true });
    try {
        lockForRepair(db);
        const { ctx, games } = readContext(db, d.dir, []);
        ctx.stamp = stamp;
        const { scanResult } = require('../tools/lib/scan');
        const result = await scanResult(ctx, games[0], { workers: 1 });
        const plan = planRepair([result], { prune: false });
        const out = await applyRepair(ctx, db, plan, { line() {}, text() {} });
        assert.strictEqual(out.moved, 1);
    } finally { db.close(); }
    assert.strictEqual(fs.readFileSync(taken, 'utf8'), 'an earlier run');
    assert.ok(fs.readFileSync(`${taken}.1`).equals(bad));
});

test('applyRepair run twice does nothing the second time, and never deletes an empty file that is no longer empty', async () => {
    const { planRepair, applyRepair } = lazy();
    const { lockForRepair } = require('../tools/lib/db');
    const { readContext } = require('../tools/lib/context');
    const { scanResult } = require('../tools/lib/scan');
    const d = await depot();
    flipByte(d.chunks[1].file);
    const db = openDb(d.dir, { write: true });
    const lines = [];
    const emit = { line: (t, f) => lines.push({ t, ...f }), text() {} };
    try {
        lockForRepair(db);
        const { ctx, games } = readContext(db, d.dir, []);
        const plan = planRepair([await scanResult(ctx, games[0], { workers: 1 })], { prune: false });
        const first = await applyRepair(ctx, db, plan, emit);
        assert.deepStrictEqual([first.moved, first.hidden, first.failed], [1, [APPID], []]);
        const again = await applyRepair(ctx, db, plan, emit);
        assert.deepStrictEqual([again.moved, again.bytes, again.deleted, again.hidden, again.failed], [0, 0, 0, [], []]);
        assert.deepStrictEqual(lines.map((l) => l.kind), ['quarantine', 'hide', 'rewrite-meta']);

        const kept = put(path.join(d.depotDir, 'chunks', 'ab', `${STRAY}.z`), 'no longer empty');
        const gone = { kind: 'delete', path: `chunks/ab/${STRAY}.z`, why: 'empty' };
        const absent = { kind: 'delete', path: `chunks/ab/${'e'.repeat(64)}.z`, why: 'empty' };
        const moved = { kind: 'quarantine', path: `chunks/ab/${'e'.repeat(64)}.z`, bytes: 0 };
        const out = await applyRepair(ctx, db, { games: [{ appid: APPID, name: 'x', hide: false, bytes: 0, actions: [gone, absent, moved] }], unused: [], skipped: [] }, emit);
        assert.deepStrictEqual([out.moved, out.deleted, out.failed], [0, 0, []]);
        assert.strictEqual(fs.readFileSync(kept, 'utf8'), 'no longer empty');
    } finally { db.close(); }
});

test('planRepair acts on nothing it should not and is the same plan twice', () => {
    const { planRepair } = lazy();
    const HASH = 'a'.repeat(64);
    const CODES = {
        'appid-bad': ['none', false], 'list-missing': ['hide', true], 'list-bad': ['quarantine', true], 'chunk-missing': ['hide', true],
        'chunk-size': ['quarantine', true], 'chunk-corrupt': ['quarantine', true], 'chunk-unreadable': ['none', false], 'length-bad': ['rewrite-n', false],
        'sizes': ['set-sizes', false], 'archive-missing': ['quarantine', true], 'archive-size': ['quarantine', true], 'archive-corrupt': ['quarantine', true],
        'archive-unreadable': ['none', false], 'image-missing': ['drop-image-row', false], 'image-extra': ['none', false], 'meta-bad': ['rewrite-meta', false],
        'unused': ['prune', false], 'empty': ['delete', false], 'row-no-folder': ['hide', true], 'folder-no-row': ['none', false],
    };
    const game = (extra) => ({ appid: APPID, name: 'G', is_active: 1, build_id: HASH, rar_filename: '', sha256: null, file_size: 0, install_size: 0, ...extra });
    const find = (code, extra) => ({ code, appid: APPID, detail: 'x', fix: CODES[code][0], hides: CODES[code][1], ...extra });
    const result = (findings, extra) => ({ game: game(extra), findings, chunks: 3, badChunks: 0, badBytes: 0, affected: [] });
    const chunk = (h, ext) => `chunks/${h.slice(0, 2)}/${h}.${ext}`;
    const plan = (findings, opts = { prune: false }, extra) => planRepair([result(findings, extra)], opts);
    const kinds = (p) => p.games.flatMap((g) => g.actions.map((a) => a.kind));

    for (const code of ['appid-bad', 'folder-no-row', 'chunk-unreadable', 'image-extra', 'archive-unreadable']) {
        assert.deepStrictEqual(plan([find(code, { path: chunk(HASH, 'z') })]).games, [], code);
    }
    assert.deepStrictEqual(plan([find('chunk-unreadable', { path: chunk(HASH, 'z') }), find('image-extra', { path: 'images/a.png' })]).games, []);

    const hit = plan([find('chunk-corrupt', { path: chunk(HASH, 'z'), hash: HASH })]);
    assert.deepStrictEqual(hit.games.map((g) => [g.appid, g.hide, g.actions.map((a) => a.kind)]), [[APPID, true, ['quarantine', 'rewrite-meta']]]);
    assert.deepStrictEqual(hit.games[0].actions[0], { kind: 'quarantine', path: chunk(HASH, 'z'), code: 'chunk-corrupt', bytes: 0 });
    assert.deepStrictEqual(plan([find('chunk-corrupt', { path: chunk(HASH, 'z'), hash: HASH })]), hit);
    const hidden = planRepair([result([find('chunk-corrupt', { path: chunk(HASH, 'z'), hash: HASH })], { is_active: 0 })], { prune: false });
    assert.deepStrictEqual(hidden.games.map((g) => [g.hide, g.actions.map((a) => a.kind)]), [[false, ['quarantine']]], 'already hidden: moved, not hidden again, no row changes');
    assert.deepStrictEqual(planRepair([result([find('chunk-missing', { path: chunk(HASH, 'z'), hash: HASH })], { is_active: 0 })], { prune: false }).games, []);
    assert.deepStrictEqual(planRepair([result([find('chunk-corrupt', { path: chunk(HASH, 'z'), hash: HASH })])], { prune: false, sizeOf: (appid, p) => (p === chunk(HASH, 'z') ? 77 : 0) }).games[0].bytes, 77);

    assert.deepStrictEqual(kinds(plan([find('archive-corrupt', { path: 'game.rar' })], undefined, { rar_filename: 'game.rar' })), ['quarantine', 'clear-archive', 'rewrite-meta']);
    assert.deepStrictEqual(kinds(plan([find('archive-size', { path: 'game.rar' })])), ['quarantine', 'clear-archive', 'rewrite-meta']);
    assert.deepStrictEqual(kinds(plan([find('archive-missing', { path: 'game.rar' })])), ['clear-archive', 'rewrite-meta']);
    assert.deepStrictEqual(kinds(plan([find('archive-missing')])), ['rewrite-meta'], 'a name that is no file name is not acted on, the game is hidden');
    assert.strictEqual(plan([find('archive-missing')]).games[0].hide, true);
    const noFile = plan([find('archive-corrupt', { path: 'a/b.rar' })]);
    assert.deepStrictEqual(noFile.games.map((g) => [g.hide, g.actions.map((a) => a.kind)]), [[true, ['rewrite-meta']]], 'a path that is no plain name: nothing is done to files or the archive fields, the game is hidden all the same');
    assert.strictEqual(noFile.skipped.length, 1);

    for (const path of ['../x', 'a/../b', '/etc/passwd', 'C:/x', 'chunks\\ab\\x', 'quarantine/20260101-000000/x', 'Quarantine/x', 'a/b/c/d', '', 'chunks/ab/.']) {
        assert.deepStrictEqual(plan([find('empty', { path })]).games, [], JSON.stringify(path));
        assert.deepStrictEqual(plan([find('unused', { path, fix: 'prune' })], { prune: true }).games, [], JSON.stringify(path));
    }
    for (const path of [chunk(HASH, 'z').replace('aa', 'bb'), `chunks/aa/${'b'.repeat(64)}.z`, 'chunks/aa/x.z', 'build.x.json', '../build.json']) {
        const bad = plan([find('chunk-corrupt', { path, hash: HASH })]);
        assert.deepStrictEqual(bad.games.map((g) => [g.hide, g.actions.map((a) => a.kind)]), [[true, ['rewrite-meta']]], path);
        assert.strictEqual(bad.skipped.length, 1, path);
    }
    assert.deepStrictEqual(plan([find('list-bad', { path: `build.${HASH}.json` })]).games[0].actions[0].kind, 'quarantine');
    for (const path of [`build.${HASH}.json.tmp`, chunk(HASH, 'z')]) {
        const bad = plan([find('list-bad', { path })]);
        assert.deepStrictEqual(bad.games.map((g) => [g.hide, g.actions.map((a) => a.kind)]), [[true, ['rewrite-meta']]], path);
        assert.strictEqual(bad.skipped.length, 1, path);
    }

    const both = plan([find('length-bad', { path: chunk(HASH, 'n'), hash: HASH }), find('empty', { path: chunk(HASH, 'n'), hash: HASH })]);
    assert.deepStrictEqual(both.games[0].actions.map((a) => [a.kind, a.path]), [['rewrite-n', chunk(HASH, 'n')]], 'one action on one path, the rewrite wins');
    assert.deepStrictEqual(plan([find('empty', { path: chunk(HASH, 'n'), hash: HASH }), find('length-bad', { path: chunk(HASH, 'n'), hash: HASH })]).games[0].actions.map((a) => a.kind), ['rewrite-n']);
    assert.deepStrictEqual(plan([find('length-bad', { path: chunk(HASH, 'n'), hash: 'b'.repeat(64) })]).games, []);

    const unused = [find('unused', { path: chunk(HASH, 'z'), fix: 'prune' }), find('unused', { path: OLD, fix: 'prune' }), find('unused', { path: 'game.rar', fix: 'prune' }), find('unused', { path: 'depot.2020860.json', fix: 'prune' })];
    assert.deepStrictEqual(plan(unused).games, []);
    assert.deepStrictEqual(plan(unused, { prune: true }).games[0].actions.map((a) => a.path), [chunk(HASH, 'z'), OLD], 'only what the scan found unused and has the shape of an old list, a chunk or a tmp file');
    assert.deepStrictEqual(plan([find('unused', { path: chunk(HASH, 'z'), fix: 'none' })], { prune: true }).games, [], 'a shared folder is never pruned');
    assert.deepStrictEqual(plan([find('empty', { path: 'chunks/ab/x.z' })]).games[0].actions, [{ kind: 'delete', path: 'chunks/ab/x.z', why: 'empty' }]);
    assert.deepStrictEqual(plan([find('empty', { path: 'game.rar' })]).games, [], 'an empty file outside chunks/ is not for repair to delete');
    assert.deepStrictEqual(plan(unused).unused, [{ appid: APPID, name: 'G', count: 4, noBuild: false, prune: false }]);
    assert.deepStrictEqual(plan([find('unused', { path: chunk(HASH, 'r'), fix: 'prune' })], { prune: true }, { build_id: null }).unused, [{ appid: APPID, name: 'G', count: 1, noBuild: true, prune: true }]);

    assert.deepStrictEqual(plan([find('sizes', { install_size: 5, file_size: 6 })]).games[0].actions, [{ kind: 'set-sizes', install_size: 5, file_size: 6 }, { kind: 'rewrite-meta', path: `depot.${APPID}.json` }]);
    assert.deepStrictEqual(plan([find('sizes')]).games, [], 'no numbers, nothing to set');
    assert.deepStrictEqual(plan([find('sizes', { install_size: -1, file_size: 6 })]).games, []);
    assert.deepStrictEqual(plan([find('image-missing', { type: 'icon', path: 'images/icon.png' })]).games[0].actions[0], { kind: 'drop-image-row', type: 'icon' });
    assert.deepStrictEqual(plan([find('image-missing', { type: 'banner' })]).games[0].actions[0], { kind: 'drop-image-row', type: 'banner' });
    assert.deepStrictEqual(plan([find('image-missing', { path: 'images/icon.png' })]).games, [], 'no type, no row');
    assert.deepStrictEqual(plan([find('meta-bad', { path: `depot.${APPID}.json` })]).games[0].actions, [{ kind: 'rewrite-meta', path: `depot.${APPID}.json` }]);
    assert.deepStrictEqual(plan([find('meta-bad', { path: 'depot.other.json' })]).games, []);
    assert.deepStrictEqual(plan([find('row-no-folder')]).games.map((g) => [g.hide, g.actions]), [[true, []]], 'no folder, so no metadata file to write');
    assert.deepStrictEqual(plan([find('chunk-missing', { path: chunk(HASH, 'r'), hash: HASH })]).games[0].actions.map((a) => a.kind), ['rewrite-meta']);
    assert.deepStrictEqual(plan([find('list-missing', { path: `build.${HASH}.json` })]).games[0].hide, true);
    assert.deepStrictEqual(plan([find('list-missing')]).games[0].hide, true);
});

test('planRepair copes with 200,000 findings in one game', () => {
    const { planRepair } = lazy();
    const found = Array.from({ length: 200000 }, (_, i) => {
        const hash = i.toString(16).padStart(64, '0');
        return { code: 'unused', appid: APPID, detail: 'x', path: `chunks/${hash.slice(0, 2)}/${hash}.z`, hash, fix: 'prune', hides: false };
    });
    const game = { appid: APPID, name: 'G', is_active: 1, build_id: 'a'.repeat(64), rar_filename: '', sha256: null, file_size: 0, install_size: 0 };
    const p = planRepair([{ game, findings: found, chunks: 0, badChunks: 0, badBytes: 0, affected: [] }], { prune: true });
    assert.strictEqual(p.games[0].actions.length, 200000);
});

test('the scan context is built in one place and refuses a part that is missing', () => {
    const { makeContext, readContext } = require('../tools/lib/context');
    const part = { dataDir: 'd', locations: mainOnly('d'), all: [], games: [], images: new Map(), meta: new Map() };
    assert.strictEqual(typeof makeContext(part).depotDir, 'function');
    for (const key of Object.keys(part)) assert.throws(() => makeContext({ ...part, [key]: undefined }), new RegExp(key), key);
    assert.throws(() => makeContext({ ...part, images: [] }), /images/);
    assert.throws(() => makeContext({ ...part, meta: {} }), /meta/);
    assert.throws(() => makeContext({ ...part, all: [{ appid: 'a' }], games: [{ appid: 'a' }] }), /meta.*a/);
    assert.throws(() => readContext(undefined, 'd', []), /database/);
    const ctx = makeContext({ ...part, all: [{ appid: 'Game' }, { appid: 'game' }, { appid: 'x' }] });
    assert.deepStrictEqual([...ctx.shared], ['game']);
    assert.throws(() => ctx.depotDir('..'), /not a safe App ID/);
});

test('after repair the server brings the game back: the chunk is asked for, uploaded, the build is accepted, publishing works', async () => {
    const d = await depot();
    const original = fs.readFileSync(d.chunks[1].file);
    flipByte(d.chunks[1].file);
    const list = fs.readFileSync(path.join(d.depotDir, `build.${d.build}.json`));
    const hashes = JSON.parse(list).files.flatMap((f) => f.chunks.map(([h]) => h));
    assert.strictEqual(repair(d.dir).status, 1);

    const s = await startServer(d.dir);
    try {
        // The first server of this folder left its test admin behind, and adminHeaders makes one per server.
        s.srv.db.prepare("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username='_testadmin')").run();
        s.srv.db.prepare("DELETE FROM users WHERE username='_testadmin'").run();
        const admin = (tail, init) => fetch(`${s.base}/admin/api/depots/${APPID}/${tail}`, { ...init, headers: adminHeaders(s.srv, init.headers) });
        const asked = await (await admin('chunks/missing', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hashes }) })).json();
        assert.deepStrictEqual(asked.missing, [d.chunks[1].hash]);
        assert.strictEqual(s.srv.db.prepare('SELECT is_active FROM depots WHERE appid=?').get(APPID).is_active, 0);

        const sent = await admin(`chunks/${d.chunks[1].hash}?zstd=1`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: original });
        assert.strictEqual(sent.status, 200, await sent.text());
        const built = await admin('build', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: list });
        const answer = await built.json();
        assert.strictEqual(built.status, 200, JSON.stringify(answer));
        assert.strictEqual(answer.build, d.build);
        assert.strictEqual(s.srv.db.prepare('SELECT is_active FROM depots WHERE appid=?').get(APPID).is_active, 0, 'hidden until the admin publishes');
        const published = await admin('', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ is_active: 1 }) });
        assert.strictEqual(published.status, 200);
        assert.strictEqual(s.srv.db.prepare('SELECT is_active FROM depots WHERE appid=?').get(APPID).is_active, 1);
    } finally { await s.close(); }
    const r = scan(d.dir);
    assert.strictEqual(r.status, 0, r.stderr + JSON.stringify(shape(r)));
});

test('--app limits the repair to the games named, not case sensitive', async () => {
    const s = await startServer();
    let one;
    let two;
    try {
        one = await makeGame(s, 'Alpha', FILES);
        two = await makeGame(s, 'beta', [{ path: 'b.bin', data: 'bbb' }]);
    } finally { await s.close(); }
    await rewriteMeta(s.dataDir);
    flipByte(one.chunks[0].file);
    flipByte(two.chunks[0].file);
    const r = repair(s.dataDir, '--app', 'ALPHA');
    assert.strictEqual(r.status, 1, r.stderr);
    assert.ok(!fs.existsSync(one.chunks[0].file));
    assert.ok(fs.existsSync(two.chunks[0].file));
    assert.deepStrictEqual(kind(r, 'plan').map((p) => p.appid), ['Alpha']);
    assert.deepStrictEqual(rows(s.dataDir).depots.map((x) => [x.appid, x.is_active]), [['Alpha', 0], ['beta', 1]]);
});

test('the report block of a repaired game, a stray folder and a clean game, and the counts of the done line', async () => {
    const d = await depot();
    fs.writeFileSync(path.join(d.depotDir, 'chunks', 'ab-x'), '');
    fs.rmSync(path.join(d.depotDir, `depot.${APPID}.json`));
    fs.mkdirSync(path.join(d.dir, 'depots', '4400'));
    const r = repair(d.dir);
    assert.strictEqual(r.status, 0, r.stderr);
    const end = done(r);
    assert.deepStrictEqual([end.checked, end.clean, end.repaired, end.problems, end.code], [2, 0, 1, 1, 0]);
    assert.deepStrictEqual(r.lines[0], { t: 'start', v: 1, tool: 'verify', total: 2, locations: [{ id: 'main', path: path.join(d.dir, 'depots'), available: true }] });
    const text = fs.readFileSync(end.report, 'utf8');
    assert.match(text, /^4400 .*PROBLEMS\n {2}folder-no-row: /m);
    assert.match(text, /Checked 2 games: 0 clean, 1 repaired, 1 with problems\./);
    assert.deepStrictEqual(r.lines.map((l) => l.t).filter((t, i, all) => all.indexOf(t) === i), ['start', 'depot', 'progress', 'finding', 'plan', 'fixed', 'done']);
});

// A file that can be looked at but not read, as one on a failing disk is: another process holds it open without sharing (Windows),
// or it has no read permission. Answers a function that lets go of it, or null where the machine cannot do that (root).
async function unreadable(file) {
    if (process.platform === 'win32') {
        const script = '$f = [IO.File]::Open($env:HOLD, "Open", "ReadWrite", "None"); [Console]::Out.WriteLine("held"); [Console]::In.ReadLine() | Out-Null; $f.Close()';
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { env: { ...process.env, HOLD: file }, stdio: ['pipe', 'pipe', 'ignore'] });
        child.stdin.on('error', () => {});
        const held = await new Promise((resolve) => { child.stdout.once('data', () => resolve(true)); child.once('exit', () => resolve(false)); child.once('error', () => resolve(false)); });
        if (!held) return null;
        return () => new Promise((resolve) => {
            if (child.exitCode !== null) return resolve();
            child.once('exit', resolve);
            setTimeout(() => child.kill(), 10000).unref();
            child.stdin.end('\n');
        });
    }
    fs.chmodSync(file, 0);
    try { fs.readFileSync(file); } catch { return async () => fs.chmodSync(file, 0o644); }
    fs.chmodSync(file, 0o644);
    return null;
}

test('settle keeps what a quick re-check cannot see again, and nothing it sees itself or that the repair fixed', () => {
    const { settle } = lazy();
    const KINDS = {
        'chunk-corrupt': ['quarantine', true], 'chunk-missing': ['hide', true], 'chunk-unreadable': ['none', false], 'archive-corrupt': ['quarantine', true],
        'archive-unreadable': ['none', false], 'list-bad': ['quarantine', true], 'list-missing': ['hide', true], 'row-no-folder': ['hide', true],
        'length-bad': ['rewrite-n', false], 'sizes': ['set-sizes', false], 'meta-bad': ['rewrite-meta', false], 'image-missing': ['drop-image-row', false],
        'empty': ['delete', false], 'unused': ['prune', false], 'image-extra': ['none', false],
    };
    const find = (code, extra) => ({ code, appid: APPID, detail: 'x', fix: KINDS[code][0], hides: KINDS[code][1], ...extra });
    const chunk = (code, c) => find(code, { hash: c.repeat(64), path: `chunks/${c}${c}/${c.repeat(64)}.z` });
    const result = (findings, extra) => ({ game: { appid: APPID }, findings, chunks: 3, badChunks: 0, badBytes: 0, affected: [], ...extra });
    const codes = (r) => r.findings.map((f) => f.code + (f.hash ? ':' + f.hash[0] : ''));

    const kept = settle(result([chunk('chunk-unreadable', 'a'), find('empty', { path: 'chunks/x' })]), result([]));
    assert.deepStrictEqual(codes(kept), ['chunk-unreadable:a']);

    const before = result([chunk('chunk-corrupt', 'a'), chunk('chunk-corrupt', 'b')], { badChunks: 2, badBytes: 20, affected: ['f1', 'f2'] });
    const some = settle(before, result([chunk('chunk-missing', 'a')], { badChunks: 1, badBytes: 10, affected: ['f1'] }));
    assert.deepStrictEqual(codes(some), ['chunk-corrupt:b', 'chunk-missing:a']);
    assert.deepStrictEqual([some.chunks, some.badChunks, some.badBytes, some.affected], [3, 2, 20, ['f1', 'f2']]);

    const same = (code, extra) => settle(result([find(code, extra)]), result([find(code, extra)]));
    for (const [code, extra] of [['chunk-unreadable', { hash: 'a'.repeat(64), path: 'chunks/aa/x.r' }], ['row-no-folder'], ['list-missing', { path: `build.${'b'.repeat(64)}.json` }]]) {
        assert.deepStrictEqual(codes(same(code, extra)), [code + (extra?.hash ? ':a' : '')], code);
    }
    const list = `build.${'b'.repeat(64)}.json`;
    assert.deepStrictEqual(codes(settle(result([find('list-bad', { path: list })]), result([find('list-missing', { path: list })]))), ['list-missing']);

    const archive = settle(result([find('archive-corrupt', { path: 'game.rar' })]), result([]));
    assert.deepStrictEqual(codes(archive), ['archive-corrupt']);
    assert.deepStrictEqual(codes(settle(result([find('archive-unreadable', { path: 'game.rar' })]), result([]))), ['archive-unreadable']);

    const fixed = result([]);
    const nothing = settle(result([find('length-bad', { path: 'chunks/aa/x.n' }), find('sizes'), find('meta-bad'), find('image-missing'), find('empty'), find('unused'), find('image-extra')]), fixed);
    assert.strictEqual(nothing, fixed);
});

test('a chunk that cannot be read is still reported after repair touched the game for another reason: exit 1, not repaired', async (t) => {
    const d = await depot();
    const stray = put(path.join(d.depotDir, 'chunks', 'ab', `${STRAY}.z`), '');
    const out = path.join(d.dir, 'report.json');
    const release = await unreadable(d.chunks[0].file);
    if (!release) return t.skip('a file cannot be made unreadable here (running as root?)');
    try {
        const found = scan(d.dir);
        assert.strictEqual(found.status, 1, found.stderr);
        assert.deepStrictEqual(shape(found).map(([code]) => code).sort(), ['chunk-unreadable', 'empty']);

        const r = repair(d.dir, '--json', out);
        assert.strictEqual(r.status, 1, r.stderr);
        assert.ok(!fs.existsSync(stray), 'the empty file was deleted');
        const end = done(r);
        assert.deepStrictEqual([end.code, end.checked, end.clean, end.repaired, end.problems, end.deleted], [1, 1, 0, 0, 1, 1]);
        const [game] = JSON.parse(fs.readFileSync(out, 'utf8')).games;
        assert.deepStrictEqual(game.findings.map((f) => [f.code, f.path]), [['chunk-unreadable', d.rel(d.chunks[0].file)]]);
        assert.match(fs.readFileSync(end.report, 'utf8'), /chunk-unreadable: /);
        assert.match(fs.readFileSync(end.report, 'utf8'), /0 repaired, 1 with problems/);
    } finally { await release(); }
    assert.strictEqual(scan(d.dir).status, 0, 'nothing but the empty file was wrong with the game');
});

test('a bad chunk that could not be moved is still reported beside the one that was, and counted', async (t) => {
    const outside = tmp('outside');
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const d = await depot();
    const [, first, second] = d.chunks;
    assert.notStrictEqual(first.hash.slice(0, 2), second.hash.slice(0, 2));
    flipByte(first.file);
    flipByte(second.file);
    const folder = path.dirname(second.file);
    const away = path.join(outside, 'moved-chunks');
    fs.renameSync(folder, away);
    fs.symlinkSync(away, folder, 'junction');
    const out = path.join(d.dir, 'report.json');

    const r = repair(d.dir, '--json', out);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(kind(r, 'error').map((e) => [e.kind, e.path]), [['quarantine', d.rel(second.file)]]);
    assert.ok(fs.existsSync(path.join(stampDir(d.depotDir), d.rel(first.file))));
    assert.ok(fs.existsSync(path.join(away, path.basename(second.file))));
    const [game] = JSON.parse(fs.readFileSync(out, 'utf8')).games;
    assert.deepStrictEqual(game.findings.map((f) => [f.code, f.hash]).sort(), [['chunk-corrupt', second.hash], ['chunk-missing', first.hash]].sort());
    assert.deepStrictEqual([game.chunks, game.badChunks, game.active], [3, 2, false]);
    assert.match(fs.readFileSync(done(r).report, 'utf8'), /2 of 3 chunks bad/);
});

// A trigger that refuses the hide, after the first UPDATE of the transaction (the totals) went through.
const REFUSE_HIDE = "CREATE TRIGGER refuse_hide BEFORE UPDATE OF is_active ON depots WHEN NEW.is_active = 0 BEGIN SELECT RAISE(ABORT, 'refused by the test'); END";
async function refusingDepot() {
    const d = await depot();
    flipByte(d.chunks[1].file);
    const db = openDb(d.dir, { write: true });
    try {
        db.prepare('UPDATE depots SET install_size=1 WHERE appid=?').run(APPID);
    } finally { db.close(); }
    d.refuse = () => {
        const w = openDb(d.dir, { write: true });
        try { w.exec(REFUSE_HIDE); } finally { w.close(); }
    };
    d.allow = () => {
        const w = openDb(d.dir, { write: true });
        try { w.exec('DROP TRIGGER refuse_hide'); } finally { w.close(); }
    };
    return d;
}

test('a failing UPDATE rolls the whole transaction back: the connection is clean, the first UPDATE is undone, the moved file stays moved', async () => {
    const { planRepair, applyRepair } = lazy();
    const { lockForRepair } = require('../tools/lib/db');
    const { readContext } = require('../tools/lib/context');
    const { scanResult } = require('../tools/lib/scan');
    const d = await refusingDepot();
    d.refuse();
    const db = openDb(d.dir, { write: true });
    try {
        lockForRepair(db);
        const { ctx, games } = readContext(db, d.dir, []);
        const plan = planRepair([await scanResult(ctx, games[0], { workers: 1 })], { prune: false });
        assert.deepStrictEqual(plan.games[0].actions.map((a) => a.kind), ['quarantine', 'set-sizes', 'rewrite-meta']);
        assert.strictEqual(plan.games[0].hide, true);
        await assert.rejects(applyRepair(ctx, db, plan, { line() {}, text() {} }), /refused by the test/);
        assert.deepStrictEqual({ ...db.prepare('SELECT install_size, is_active FROM depots WHERE appid=?').get(APPID) }, { install_size: 1, is_active: 1 });
        assert.ok(!fs.existsSync(d.chunks[1].file));
        assert.ok(fs.existsSync(path.join(stampDir(d.depotDir), d.rel(d.chunks[1].file))));
        db.exec('BEGIN IMMEDIATE');
        db.exec('ROLLBACK');
    } finally { db.close(); }
});

test('a database error in the middle of a repair: rows unchanged, moved files stay in quarantine, exit 1, and a rerun ends as an uninterrupted run does', async (t) => {
    const d = await refusingDepot();
    const copy = tmp('rollback');
    t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
    fs.cpSync(d.dir, copy, { recursive: true });
    d.refuse();
    const meta = fs.readFileSync(path.join(d.depotDir, `depot.${APPID}.json`));
    const before = rows(d.dir);

    const r = repair(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(r.lines.slice(-2).map((l) => l.t), ['error', 'done']);
    assert.match(kind(r, 'error').at(-1).message, /refused by the test/);
    assert.match(kind(r, 'error').at(-1).message, /run (it |repair )?again/i);
    assert.doesNotMatch(kind(r, 'error').at(-1).message, /\.\./);
    assert.deepStrictEqual(done(r), { t: 'done', code: 1 });
    assert.match(r.stderr, /refused by the test/);
    assert.deepStrictEqual(rows(d.dir), before);
    assert.ok(fs.readFileSync(path.join(d.depotDir, `depot.${APPID}.json`)).equals(meta), 'the metadata file was not written');
    assert.ok(fs.existsSync(path.join(stampDir(d.depotDir), d.rel(d.chunks[1].file))));

    d.allow();
    const rerun = repair(d.dir);
    assert.strictEqual(rerun.status, 1, rerun.stderr);
    const whole = repair(copy);
    assert.strictEqual(whole.status, 1, whole.stderr);
    assert.deepStrictEqual(normal(tree(d.dir)), normal(tree(copy)));
    assert.deepStrictEqual(rows(d.dir), rows(copy));
    assert.deepStrictEqual(rows(d.dir).depots.map((x) => [x.install_size > 1, x.is_active]), [[true, 0]]);
    assert.deepStrictEqual(done(rerun).moved, 0);
    metaEqualsDb(d);
});

test('a --json path that cannot be written after the repair ran is exit 1, not 2: the files are moved, and the message says to run it again', async () => {
    const d = await depot();
    flipByte(d.chunks[1].file);
    const r = repair(d.dir, '--json', path.join(d.dir, 'no-such-folder', 'out.json'));
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(r.lines.slice(-2).map((l) => l.t), ['error', 'done']);
    assert.match(kind(r, 'error').at(-1).message, /ENOENT/);
    assert.match(kind(r, 'error').at(-1).message, /run (it |repair )?again/i);
    assert.deepStrictEqual(done(r), { t: 'done', code: 1 });
    assert.ok(fs.existsSync(path.join(stampDir(d.depotDir), d.rel(d.chunks[1].file))));
    assert.strictEqual(active(d.dir), 0);

    const again = repair(d.dir);
    assert.strictEqual(again.status, 1, again.stderr);
    assert.deepStrictEqual([kind(again, 'plan'), kind(again, 'fixed'), done(again).moved], [[], [], 0]);
});

test('a quarantine/<stamp> folder, or one below it, that leads out of the depot gets nothing created behind it', async (t) => {
    const { planRepair, applyRepair } = lazy();
    const { lockForRepair } = require('../tools/lib/db');
    const { readContext } = require('../tools/lib/context');
    const { scanResult } = require('../tools/lib/scan');
    const outside = tmp('outside');
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const stamp = '20260101-000000';

    for (const [name, linked] of [['the stamp folder', [stamp]], ['a folder below it', [stamp, 'chunks']]]) {
        const d = await depot();
        flipByte(d.chunks[1].file);
        const bad = fs.readFileSync(d.chunks[1].file);
        const root = path.join(d.depotDir, 'quarantine', ...linked.slice(0, -1));
        fs.mkdirSync(root, { recursive: true });
        const target = fs.mkdtempSync(path.join(outside, 'link-'));
        fs.symlinkSync(target, path.join(root, linked.at(-1)), 'junction');

        const db = openDb(d.dir, { write: true });
        const errors = [];
        try {
            lockForRepair(db);
            const { ctx, games } = readContext(db, d.dir, []);
            ctx.stamp = stamp;
            const plan = planRepair([await scanResult(ctx, games[0], { workers: 1 })], { prune: false });
            const out = await applyRepair(ctx, db, plan, { line: (t, f) => { if (t === 'error') errors.push(f); }, text() {} });
            assert.strictEqual(out.moved, 0, name);
        } finally { db.close(); }
        assert.deepStrictEqual(fs.readdirSync(target), [], `${name}: nothing was created behind the link`);
        assert.deepStrictEqual(errors.map((e) => [e.kind, e.path]), [['quarantine', d.rel(d.chunks[1].file)]], name);
        assert.match(errors[0].message, /quarantine/, name);
        assert.ok(fs.readFileSync(d.chunks[1].file).equals(bad), name);
        assert.strictEqual(active(d.dir), 0, name);
    }
});

test('--prune never plans the deletion of a chunk or length file whose name is not the lowercase one the server writes', () => {
    const { planRepair } = lazy();
    const hash = 'ab'.repeat(32);
    const names = [`chunks/ab/${hash}.z`, `chunks/ab/${hash}.n`, `chunks/ab/${hash.toUpperCase()}.z`, `chunks/ab/${hash.toUpperCase()}.n`, `chunks/AB/${hash}.z`, 'chunks/ab/x.tmp'];
    const findings = names.map((p) => ({ code: 'unused', appid: APPID, detail: 'x', fix: 'prune', hides: false, path: p }));
    const result = { game: { appid: APPID, name: 'g', is_active: 1 }, findings, chunks: 1, badChunks: 0, badBytes: 0, affected: [] };
    const plan = planRepair([result], { prune: true });
    const planned = plan.games.flatMap((g) => g.actions.map((a) => a.path)).sort();
    assert.deepStrictEqual(planned, [`chunks/ab/${hash}.n`, `chunks/ab/${hash}.z`, 'chunks/ab/x.tmp']);
});
