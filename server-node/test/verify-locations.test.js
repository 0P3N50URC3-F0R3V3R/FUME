'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { openDb, lockForRepair } = require('../tools/lib/db');
const { readContext } = require('../tools/lib/context');
const { scanResult } = require('../tools/lib/scan');
const { planRepair, applyRepair } = require('../tools/lib/repair');
const { startServer, makeGame, rewriteMeta, flipByte, runTool } = require('./helpers/depots');

const ID = 'aabbccddeeff';
const MAIN = '100';
const EXTRA = '200';
const MARKER = '.fume-depot.json';
const FILES = [
    { path: 'game.exe', data: 'MZ' },
    { path: 'data/level1.pak', data: Buffer.alloc(3000, 'p'), zstd: true },
];

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-locations-'));
after(() => fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }));

const tool = (command) => (d, ...args) => runTool('verify-depots', [command, '--ndjson', ...(command === 'repair' ? ['--yes'] : []), '--data', d.dir, ...args]);
const [list, scan, repair] = ['list', 'scan', 'repair'].map(tool);
const kind = (r, t) => r.lines.filter((l) => l.t === t);
const codes = (r) => kind(r, 'finding').map((f) => [f.appid, f.code, f.fix, f.hides]);
const LOST = [[EXTRA, 'storage-unavailable', 'none', false]];

function sql(d, fn) {
    const db = openDb(d.dir, { write: true });
    try { return fn(db); } finally { db.close(); }
}
const rows = (d) => sql(d, (db) => ['depots', 'depot_images', 'depot_files', 'depot_locations'].map((t) => db.prepare(`SELECT * FROM ${t}`).all().map((r) => ({ ...r }))));
const isActive = (d, appid) => sql(d, (db) => db.prepare('SELECT is_active FROM depots WHERE appid=?').get(appid).is_active);

function tree(root) {
    return Object.fromEntries(fs.readdirSync(root, { withFileTypes: true, recursive: true })
        .map((e) => path.join(e.parentPath, e.name))
        .filter((p) => !/^(logs|fume\.db)/.test(path.relative(root, p)))
        .map((p) => [path.relative(root, p), fs.statSync(p).isFile() ? crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') : 'dir'])
        .sort());
}
const state = (d) => ({ rows: rows(d), main: tree(d.dir), extra: tree(d.root) });

// One game in the main folder, one on an extra location.
async function library(more) {
    const root = fs.mkdtempSync(path.join(work, 'E-'));
    fs.writeFileSync(path.join(root, MARKER), JSON.stringify({ id: ID }));
    const s = await startServer();
    let main;
    let extra;
    try {
        s.srv.db.prepare('INSERT INTO depot_locations (id, path) VALUES (?, ?)').run(ID, root);
        main = await makeGame(s, MAIN, FILES);
        s.srv.db.prepare("INSERT INTO depots (appid,name,version,location_id) VALUES (?,'On E','1',?)").run(EXTRA, ID);
        extra = await makeGame(s, EXTRA, FILES, root);
        await more?.(s, root);
    } finally { await s.close(); }
    await rewriteMeta(s.dataDir);
    return { dir: s.dataDir, root, main, extra };
}

const unplug = (d) => fs.renameSync(d.root, `${d.root}-gone`);
const quarantined = (folder) => fs.readdirSync(path.join(folder, 'quarantine'), { recursive: true }).filter((n) => /\.[zr]$/.test(n));

test('a game on an extra location scans clean and is listed with its folder', async () => {
    const d = await library();
    const r = scan(d);
    assert.deepStrictEqual(codes(r), []);
    assert.strictEqual(r.status, 0, r.stderr);
    const locations = [{ id: 'main', path: path.join(d.dir, 'depots'), available: true }, { id: ID, path: d.root, available: true }];
    assert.deepStrictEqual(r.lines[0].locations, locations);

    const l = list(d);
    assert.deepStrictEqual(l.lines[0].locations, locations);
    assert.deepStrictEqual(kind(l, 'game').map((g) => [g.appid, g.kind, g.folder, g.location, g.available]), [
        [MAIN, 'chunks', path.join(d.dir, 'depots', MAIN), 'main', true],
        [EXTRA, 'chunks', path.join(d.root, EXTRA), ID, true],
    ]);
});

for (const [name, lose] of [
    ['an unplugged drive', unplug],
    ['a folder with no marker', (d) => fs.rmSync(path.join(d.root, MARKER))],
    ['another drive at the same path', (d) => fs.writeFileSync(path.join(d.root, MARKER), '{"id":"000000000000"}')],
    ['a location the database does not know', (d) => sql(d, (db) => db.exec('DELETE FROM depot_locations'))],
]) {
    test(`${name}: the game is unavailable and repair leaves it alone`, async () => {
        const d = await library();
        lose(d);
        const before = { rows: rows(d), main: tree(d.dir) };
        const r = scan(d);
        assert.deepStrictEqual(codes(r), LOST);
        assert.strictEqual(r.status, 1);
        assert.match(r.stderr, /^200 {2}On E {3}unavailable$/m);
        assert.strictEqual(kind(list(d), 'game')[1].available, false);

        for (const args of [[], ...(rows(d)[3].length ? [['--allow-location', d.root]] : [])]) {
            const fix = repair(d, '--prune', ...args);
            assert.deepStrictEqual(codes(fix), LOST);
            assert.strictEqual(fix.status, 1);
            assert.deepStrictEqual([kind(fix, 'plan'), kind(fix, 'fixed')], [[], []]);
        }
        assert.strictEqual(isActive(d, EXTRA), 1);
        assert.deepStrictEqual({ rows: rows(d), main: tree(d.dir) }, before);
    });
}

test('damage on an extra location is repaired only when its path is allowed', async () => {
    const d = await library();
    flipByte(d.extra.chunks[1].file);
    fs.writeFileSync(path.join(d.root, EXTRA, 'junk.tmp'), 'x');
    sql(d, (db) => db.prepare('UPDATE depots SET install_size=1 WHERE appid=?').run(EXTRA));
    const before = state(d);
    const held = repair(d, '--prune');
    assert.strictEqual(held.status, 1);
    assert.deepStrictEqual(codes(held).map((c) => c[1]).sort(), ['chunk-corrupt', 'meta-bad', 'sizes', 'unused']);
    assert.deepStrictEqual([kind(held, 'plan'), kind(held, 'fixed')], [[], []]);
    assert.ok(held.stderr.includes(`--allow-location "${d.root}"`), held.stderr);
    assert.deepStrictEqual(state(d), before);

    const done = repair(d, '--allow-location', d.root + path.sep);
    assert.strictEqual(done.status, 1);
    assert.strictEqual(quarantined(path.join(d.root, EXTRA)).length, 1);
    assert.strictEqual(isActive(d, EXTRA), 0);
    assert.ok(!fs.existsSync(path.join(d.dir, 'depots', EXTRA)));
});

test('repair of the main folder goes on beside an extra location that is not allowed', async () => {
    const d = await library();
    flipByte(d.main.chunks[1].file);
    flipByte(d.extra.chunks[1].file);
    const before = tree(d.root);
    const r = repair(d);
    assert.deepStrictEqual(kind(r, 'plan').map((p) => p.appid), [MAIN]);
    assert.strictEqual(quarantined(path.join(d.dir, 'depots', MAIN)).length, 1);
    assert.deepStrictEqual([isActive(d, MAIN), isActive(d, EXTRA)], [0, 1]);
    assert.deepStrictEqual(tree(d.root), before);
});

test('--allow-location takes only the path of a location, and only for repair', async () => {
    const d = await library();
    flipByte(d.main.chunks[1].file);
    const before = state(d);
    const typo = repair(d, '--allow-location', `${d.root}x`);
    assert.strictEqual(typo.status, 2);
    assert.ok(typo.stderr.includes(`${d.root}x`), typo.stderr);
    assert.deepStrictEqual(state(d), before);
    assert.match(scan(d, '--allow-location', d.root).stderr, /usage/);
});

// A dead disk keeps its recorded path, and a live one may have been given its letter.
test('--allow-location means the available one of two locations with the same path', async () => {
    const d = await library();
    sql(d, (db) => db.prepare("INSERT INTO depot_locations (rowid, id, path) VALUES (0, '000000000000', ?)").run(d.root));
    flipByte(d.extra.chunks[1].file);
    const r = repair(d, '--allow-location', d.root);
    assert.deepStrictEqual(kind(r, 'plan').map((p) => p.appid), [EXTRA], r.stderr);
    assert.strictEqual(quarantined(path.join(d.root, EXTRA)).length, 1);
    assert.strictEqual(isActive(d, EXTRA), 0);
});

test('stray folders are reported in every location', async () => {
    const d = await library();
    fs.mkdirSync(path.join(d.root, '777'));
    fs.mkdirSync(path.join(d.root, '.trash-1-0123456789ab'));
    fs.mkdirSync(path.join(d.dir, 'depots', '888'));
    const before = state(d);
    const r = repair(d, '--allow-location', d.root);
    assert.deepStrictEqual(kind(r, 'finding').map((f) => [f.appid, f.code, f.folder]), [
        ['888', 'folder-no-row', path.join(d.dir, 'depots', '888')],
        ['777', 'folder-no-row', path.join(d.root, '777')],
    ]);
    assert.ok(kind(r, 'finding')[1].detail.includes(path.join(d.root, '777')));
    assert.deepStrictEqual(state(d), before);
});

test('a second folder of a game in another location is a finding of that game, and stays one after a repair', async () => {
    const d = await library();
    flipByte(d.extra.chunks[1].file);
    const copy = path.join(d.dir, 'depots', EXTRA);
    fs.mkdirSync(copy);
    const r = scan(d);
    assert.deepStrictEqual(kind(r, 'depot').map((l) => l.appid), [MAIN, EXTRA]);
    assert.deepStrictEqual(codes(r).map((c) => c[1]), ['chunk-corrupt', 'folder-no-row']);
    assert.match(kind(r, 'finding')[1].detail, /another depot location/);
    const fixed = repair(d, '--allow-location', d.root);
    assert.match(fixed.stderr.slice(fixed.stderr.indexOf('quarantine/')), /folder-no-row/);
    assert.deepStrictEqual(fs.readdirSync(copy), []);
});

test('games differing only in case share a folder only within one location', async () => {
    const d = await library(async (s, root) => {
        await makeGame(s, 'Twin', FILES);
        s.srv.db.prepare("INSERT INTO depots (appid,name,version,location_id) VALUES ('twin','t','1',?)").run(ID);
        await makeGame(s, 'twin', [{ path: 'other.bin', data: 'other' }], root);
    });
    sql(d, (db) => {
        const { ctx } = readContext(db, d.dir);
        assert.deepStrictEqual([...ctx.shared], []);
    });
    assert.deepStrictEqual(codes(scan(d)), []);
});

test('a drive lost in the middle of a scan makes the game unavailable, not damaged', async () => {
    const d = await library();
    const db = openDb(d.dir, { write: true });
    try {
        const { ctx, games } = readContext(db, d.dir, [EXTRA]);
        let lost = false;
        const r = await scanResult(ctx, games[0], { onProgress: () => { if (!lost) { lost = true; unplug(d); } } });
        assert.deepStrictEqual(r.findings.map((f) => f.code), ['storage-unavailable']);
        assert.deepStrictEqual([r.badChunks, r.badBytes, r.affected], [0, 0, []]);
    } finally { db.close(); }
});

// What a scan of the game on the extra location finds, and what a repair allowed there would do.
async function lookAt(d, opts) {
    const db = openDb(d.dir, { write: true });
    try {
        const { ctx, games } = readContext(db, d.dir, [EXTRA]);
        const result = await scanResult(ctx, games[0], opts);
        return { codes: result.findings.map((f) => f.code), details: result.findings.map((f) => f.detail), plan: planRepair([result]).games };
    } finally { db.close(); }
}

test('a drive that drops out and is back before the scan of the game ends makes it unavailable, not damaged', async () => {
    const d = await library();
    const seen = await lookAt(d, {
        workers: 1,
        onProgress: (done, total) => {
            if (done === 0) unplug(d);
            else if (done === total) fs.renameSync(`${d.root}-gone`, d.root);
        },
    });
    assert.deepStrictEqual([seen.codes, seen.plan], [['storage-unavailable'], []]);
});

for (const [name, file, error] of [['the archive', 'game.rar', 'ENOENT'], ['an image', 'icon.png', 'ENOENT'], ['the build list', 'build.', 'EIO']]) {
    test(`a drive that drops out only while ${name} is looked at does not cost the game anything`, async (t) => {
        const d = await library((s, root) => {
            if (file === 'game.rar') {
                s.srv.db.prepare("UPDATE depots SET build_id=NULL, rar_filename='game.rar', file_size=3 WHERE appid=?").run(EXTRA);
                fs.writeFileSync(path.join(root, EXTRA, 'game.rar'), 'rar');
            }
            s.srv.db.prepare("INSERT INTO depot_images (appid,type,filename) VALUES (?,'icon','icon.png')").run(EXTRA);
            fs.mkdirSync(path.join(root, EXTRA, 'images'), { recursive: true });
            fs.writeFileSync(path.join(root, EXTRA, 'images', 'icon.png'), 'png');
        });
        const { stat } = fsp;
        let failed = false;
        t.mock.method(fsp, 'stat', async (p, ...rest) => {
            if (!failed && path.basename(p).startsWith(file)) {
                failed = true;
                throw Object.assign(new Error('gone'), { code: error });
            }
            return stat(p, ...rest);
        });
        const seen = await lookAt(d);
        assert.deepStrictEqual([seen.codes, seen.plan], [['storage-unavailable'], []]);
        assert.match(seen.details[0], /there a moment later/);
        assert.ok(failed);
    });
}

test('what is really missing or wrong on an extra location is still found', async () => {
    const d = await library();
    fs.rmSync(d.extra.chunks[1].file);
    fs.rmSync(path.join(d.root, EXTRA, `depot.${EXTRA}.json`));
    assert.deepStrictEqual((await lookAt(d)).codes.filter((c) => c !== 'unused'), ['chunk-missing', 'meta-bad']);
    fs.rmSync(path.join(d.root, EXTRA), { recursive: true });
    assert.deepStrictEqual((await lookAt(d)).codes, ['row-no-folder']);

    // A list whose sizes do not add up is only found by unpacking, which the second look does not do.
    const e = await library();
    const file = path.join(e.root, EXTRA, `build.${e.extra.build}.json`);
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    list.files[1].size += 1;
    const text = JSON.stringify(list);
    const build = crypto.createHash('sha256').update(text).digest('hex');
    fs.rmSync(file);
    fs.writeFileSync(path.join(e.root, EXTRA, `build.${build}.json`), text);
    sql(e, (db) => db.prepare('UPDATE depots SET build_id=? WHERE appid=?').run(build, EXTRA));
    assert.ok((await lookAt(e)).codes.includes('list-bad'));
});

test('the archive fields stay when the archive could not be moved because the drive dropped out for a moment', async (t) => {
    const d = await library((s, root) => {
        s.srv.db.prepare("UPDATE depots SET build_id=NULL, rar_filename='game.rar', sha256=?, file_size=9 WHERE appid=?").run('a'.repeat(64), EXTRA);
        fs.writeFileSync(path.join(root, EXTRA, 'game.rar'), 'rar');
    });
    const db = openDb(d.dir, { write: true });
    try {
        lockForRepair(db);
        const { ctx, games } = readContext(db, d.dir, [EXTRA]);
        const plan = planRepair([await scanResult(ctx, games[0])]);
        assert.deepStrictEqual(plan.games[0].actions.map((a) => a.kind), ['quarantine', 'clear-archive', 'rewrite-meta']);
        const { lstatSync } = fs;
        let dropped = false;
        t.mock.method(fs, 'lstatSync', (p, ...rest) => {
            if (!dropped && path.basename(p) === 'game.rar') {
                dropped = true;
                throw Object.assign(new Error('gone'), { code: 'ENOENT' });
            }
            return lstatSync(p, ...rest);
        });
        const out = await applyRepair(ctx, db, plan, { line() {}, text() {} });
        assert.ok(dropped);
        assert.deepStrictEqual([out.moved, out.failed.map((f) => [f.kind, f.path])], [0, [['quarantine', 'game.rar']]]);
        const row = db.prepare('SELECT rar_filename, sha256, file_size FROM depots WHERE appid=?').get(EXTRA);
        assert.deepStrictEqual({ ...row }, { rar_filename: 'game.rar', sha256: 'a'.repeat(64), file_size: 9 });
    } finally { db.close(); }
    assert.ok(fs.existsSync(path.join(d.root, EXTRA, 'game.rar')));
});

test('an extra location whose folders cannot be listed is named, and the rest is scanned', async () => {
    const d = await library();
    unplug(d);
    const gone = scan(d);
    assert.ok(gone.stderr.includes(`Stray folders on ${d.root} were not looked for: not available`), gone.stderr);
    fs.renameSync(`${d.root}-gone`, d.root);

    flipByte(d.main.chunks[1].file);
    const hook = path.join(work, 'no-listing.js');
    fs.writeFileSync(hook, `const fs = require('node:fs');
const { readdirSync } = fs;
fs.readdirSync = (dir, ...rest) => {
    if (dir === ${JSON.stringify(d.root)}) throw Object.assign(new Error('refused'), { code: 'EPERM' });
    return readdirSync(dir, ...rest);
};`);
    const r = runTool('verify-depots', ['scan', '--ndjson', '--data', d.dir], { env: { NODE_OPTIONS: `--require ${JSON.stringify(hook.replaceAll(path.sep, '/'))}` } });
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(codes(r).map((c) => c.slice(0, 2)), [[MAIN, 'chunk-corrupt']]);
    assert.ok(r.stderr.includes(`Stray folders on ${d.root} were not looked for: EPERM`), r.stderr);
});

test('a drive lost before or during the repair leaves the row as it is', async () => {
    for (const when of ['before', 'during']) {
        const d = await library();
        flipByte(d.extra.chunks[1].file);
        const db = openDb(d.dir, { write: true });
        try {
            lockForRepair(db);
            const { ctx, games } = readContext(db, d.dir, [EXTRA]);
            const plan = planRepair([await scanResult(ctx, games[0])]);
            assert.strictEqual(plan.games[0].hide, true);
            if (when === 'before') unplug(d);
            const emit = { line: (t) => { if (when === 'during' && t === 'fixed') unplug(d); }, text() {} };
            const out = await applyRepair(ctx, db, plan, emit);
            assert.deepStrictEqual([out.failed.length, out.hidden], [1, []], when);
            assert.strictEqual(db.prepare('SELECT is_active FROM depots WHERE appid=?').get(EXTRA).is_active, 1, when);
        } finally { db.close(); }
        assert.ok(!fs.existsSync(d.root), when);
    }
});

test('a database from before depot locations has everything in the main folder', async () => {
    const s = await startServer();
    let game;
    try { game = await makeGame(s, MAIN, FILES); } finally { await s.close(); }
    await rewriteMeta(s.dataDir);
    const d = { dir: s.dataDir };
    sql(d, (db) => db.exec('ALTER TABLE depots DROP COLUMN location_id; DROP TABLE depot_locations'));
    const r = scan(d);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(r.lines[0].locations, [{ id: 'main', path: path.join(d.dir, 'depots'), available: true }]);
    flipByte(game.chunks[1].file);
    assert.strictEqual(repair(d).status, 1);
    assert.strictEqual(quarantined(path.join(d.dir, 'depots', MAIN)).length, 1);
});
