'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');
const { initSchema } = require('../src/app');
const { runMigrations } = require('../src/migrations');
const { createStorage, StorageUnavailable, MARKER } = require('../src/storage');

const win = { skip: process.platform !== 'win32' };
const SAME = 'There is already a depot location on that drive';
const SYSTEM = 'System folders cannot hold depots';
const NETWORK = 'Network drives cannot hold depots';
const NO_DRIVE = 'That drive does not exist';

const freeLetters = () => [...'ZYXWVUTSRQPONMLKJIHGFED'].filter((l) => !fs.existsSync(`${l}:\\`));

function setup(t) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fume-storage-')));
    const dirs = Object.fromEntries(['data', 'e', 'f'].map((n) => [n, path.join(root, n)]));
    for (const d of Object.values(dirs)) fs.mkdirSync(d);
    fs.mkdirSync(path.join(dirs.data, 'depots'));
    const db = new Database(':memory:');
    initSchema(db);
    runMigrations(db, { fresh: true });
    const env = { ...process.env, FUME_TEST_VOLUMES: `${dirs.data}=C;${dirs.e}=E;${dirs.f}=F` };
    t.after(() => {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    const storage = createStorage({ db, dataDir: dirs.data, env });
    const game = (appid, location = null) =>
        db.prepare('INSERT INTO depots (appid, name, location_id) VALUES (?, ?, ?)').run(appid, appid, location);
    return { root, ...dirs, db, env, storage, game };
}

const added = (storage, p) => {
    const r = storage.add(p);
    assert.strictEqual(r.success, true, r.error);
    return r.location;
};
const refused = (storage, p, error) => assert.deepStrictEqual(storage.add(p), { success: false, error }, p);
// For inputs that name real drives: a wrong answer must not be able to create anything there.
function noWrites(t) {
    const calls = [];
    for (const name of ['mkdirSync', 'writeFileSync']) t.mock.method(fs, name, (p) => { calls.push(p); });
    return calls;
}
const markerId = (dir) => JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8')).id;

test('add creates the folder and marker; list shows main first', (t) => {
    const { data, e, storage, game } = setup(t);
    const dir = path.join(e, 'new', 'games');
    const loc = added(storage, dir);
    assert.match(loc.id, /^[0-9a-f]{12}$/);
    assert.strictEqual(loc.path, dir);
    assert.strictEqual(markerId(dir), loc.id);
    game('1');
    game('2', loc.id);
    game('3', 'main');
    const [main, extra, ...rest] = storage.list();
    assert.strictEqual(rest.length, 0);
    assert.deepStrictEqual([main.id, main.path, main.available, main.games], ['main', path.join(data, 'depots'), true, 2]);
    assert.deepStrictEqual([extra.id, extra.path, extra.available, extra.games], [loc.id, dir, true, 1]);
    assert.ok(main.free > 0 && main.total >= main.free);
    assert.ok(extra.free > 0 && extra.total >= extra.free);
});

test('one location per volume, including the volume of main', (t) => {
    const { root, data, e, storage } = setup(t);
    const first = path.join(e, 'one');
    const second = path.join(e, 'two');
    added(storage, first);
    for (const p of [second, `"${second.toUpperCase()}${path.sep}"`, first, `"${first}${path.sep}"`]) refused(storage, p, SAME);
    refused(storage, path.join(data, 'other'), SAME);
    assert.strictEqual(fs.existsSync(second), false);
    assert.strictEqual(fs.existsSync(path.join(root, 'data', 'other')), false);
    assert.strictEqual(storage.list().length, 2);
});

test('empty and relative paths create nothing', (t) => {
    const { storage } = setup(t);
    const writes = noWrites(t);
    // A leading separator alone would land on whatever drive the server happens to run from.
    const rooted = process.platform === 'win32' ? ['\\fume-rooted', '/fume-rooted'] : [];
    for (const p of ['', '  ', 'fume-relative', ...rooted]) refused(storage, p, NO_DRIVE);
    assert.deepStrictEqual(writes, []);
});

test('network paths are refused', win, (t) => {
    const { storage } = setup(t);
    const writes = noWrites(t);
    for (const p of [
        '\\\\server\\share\\x', '"//server/share/x"', '\\\\fume-server', '\\\\fume-server\\', '//fume-server', '"\\\\fume-server"', '//', '\\\\',
    ]) {
        refused(storage, p, NETWORK);
        assert.deepStrictEqual(storage.browse(p), { success: false, error: NETWORK }, p);
    }
    assert.deepStrictEqual(writes, []);
});

test('system folders are refused', win, (t) => {
    const { storage } = setup(t);
    const drive = process.env.SystemDrive;
    const writes = noWrites(t);
    for (const p of [
        path.join(process.env.SystemRoot, 'x'), process.env.ProgramFiles, path.join(process.env.ProgramData, 'a'),
        `${drive}\\Users\\x`, `${drive}\\$Recycle.Bin`, `${drive}\\System Volume Information\\x`,
    ]) refused(storage, p, SYSTEM);
    const letter = freeLetters()[0];
    refused(storage, `${letter}:\\Program Files\\x`, SYSTEM);
    refused(storage, `${letter}:\\Windows`, SYSTEM);
    assert.deepStrictEqual(writes, []);
});

test('names ending in a dot or space are refused', win, (t) => {
    const { e, storage } = setup(t);
    const drive = process.env.SystemDrive;
    const writes = noWrites(t);
    for (const p of [
        `${drive}\\Windows.\\x`, `${drive}\\Program Files \\x`, `${drive}\\Users.\\Public\\x`, `${drive}\\Windows.`,
        path.join(e, 'games.', 'x'), path.join(e, 'games ', 'x'),
    ]) refused(storage, p, SYSTEM);
    assert.deepStrictEqual(writes, []);
});

// Stream syntax makes a folder that only looks like another one.
test('a colon after the drive letter is refused', win, (t) => {
    const { e, storage } = setup(t);
    const writes = noWrites(t);
    for (const p of [`${process.env.SystemDrive}\\Windows.::$INDEX_ALLOCATION\\x`, path.join(e, 'x:y'), path.join(e, 'a::$INDEX_ALLOCATION', 'x')]) {
        refused(storage, p, SYSTEM);
        assert.deepStrictEqual(storage.browse(p), { success: false, error: SYSTEM }, p);
    }
    assert.deepStrictEqual(writes, []);
});

test('a path that resolves to a drive root gets its own folder', win, (t) => {
    const { f, storage } = setup(t);
    const link = path.join(f, 'link');
    fs.symlinkSync(`${process.env.SystemDrive}\\`, link, 'junction');
    try {
        const writes = noWrites(t);
        const dir = path.join(link, 'FUME-depots');
        assert.strictEqual(added(storage, link).path, dir);
        assert.deepStrictEqual(writes, [dir, path.join(dir, MARKER)]);
    } finally {
        fs.unlinkSync(link);
    }
});

test('the Linux root is refused', { skip: process.platform === 'win32' }, (t) => {
    const { storage } = setup(t);
    const writes = noWrites(t);
    refused(storage, '/', SYSTEM);
    assert.deepStrictEqual(writes, []);
});

test('a drive that cannot be queried is reported, not thrown', (t) => {
    const { storage } = setup(t);
    const drive = process.platform === 'win32' ? `${process.env.SystemDrive}\\` : '/';
    const writes = noWrites(t);
    t.mock.method(fs, 'statSync', () => { throw new Error('EPERM: stat'); });
    refused(storage, path.join(drive, 'fume-unqueried'), 'EPERM: stat');
    const r = storage.browse(drive);
    assert.strictEqual(r.success, true);
    assert.ok(r.entries.length > 0 && r.entries.every((x) => x.taken === false));
    assert.deepStrictEqual(writes, []);
});

test('the recorded path of a location that lost its marker reclaims it', (t) => {
    const { e, storage, game } = setup(t);
    const dir = path.join(e, 'one');
    const { id } = added(storage, dir);
    game('1', id);
    for (const lose of [() => fs.rmSync(dir, { recursive: true }), () => fs.rmSync(path.join(dir, MARKER))]) {
        lose();
        assert.deepStrictEqual(storage.check(), { gone: [id], back: [] });
        const loc = added(storage, `"${dir}${path.sep}"`);
        assert.deepStrictEqual([loc.id, loc.path, loc.available, loc.games], [id, dir, true, 1]);
        assert.strictEqual(markerId(dir), id);
        assert.strictEqual(storage.list().length, 2);
        assert.deepStrictEqual(storage.check(), { gone: [], back: [id] });
    }
});

test('a junction into a system folder is refused', win, (t) => {
    const { f, storage } = setup(t);
    const link = path.join(f, 'link');
    fs.symlinkSync(process.env.SystemRoot, link, 'junction');
    try {
        const writes = noWrites(t);
        refused(storage, path.join(link, 'fume-x'), SYSTEM);
        assert.deepStrictEqual(writes, []);
        const entry = storage.browse(f).entries.find((x) => x.name === 'link');
        assert.strictEqual(entry.blocked, true);
    } finally {
        fs.unlinkSync(link);
    }
});

test('a missing drive is refused', win, (t) => {
    const { storage } = setup(t);
    const letter = freeLetters()[0];
    for (const p of [`${letter}:\\games`, `${letter}:\\`, `${letter}:`]) refused(storage, p, NO_DRIVE);
});

test('subst drives are judged by their target', win, (t) => {
    const { e, storage } = setup(t);
    const used = path.join(e, 'one');
    added(storage, used);
    const withSubst = (target, check) => {
        const letter = freeLetters()[0];
        assert.strictEqual(spawnSync('subst', [`${letter}:`, target]).status, 0);
        try { check(letter); } finally { spawnSync('subst', [`${letter}:`, '/d']); }
    };
    withSubst(used, (l) => {
        refused(storage, `${l}:\\`, SAME);
        refused(storage, `${l}:`, SAME);
    });
    const writes = noWrites(t);
    withSubst(process.env.SystemRoot, (l) => refused(storage, `${l}:\\`, SYSTEM));
    assert.deepStrictEqual(writes, []);
});

test('a missing or foreign marker makes the location unavailable', (t) => {
    const { data, e, storage, game } = setup(t);
    const dir = path.join(e, 'one');
    const { id } = added(storage, dir);
    game('Abc_1', id);
    game('2');
    const marker = path.join(dir, MARKER);
    const original = fs.readFileSync(marker);
    const main = { id: 'main', path: path.join(data, 'depots') };

    assert.strictEqual(storage.rootOf('Abc_1'), dir);
    assert.deepStrictEqual(storage.availableRoots(), [main, { id, path: dir }]);
    assert.deepStrictEqual(storage.check(), { gone: [], back: [] });

    for (const breakIt of [() => fs.rmSync(marker), () => fs.writeFileSync(marker, '{"id":"000000000000"}')]) {
        breakIt();
        assert.strictEqual(storage.isAvailable(id), false);
        assert.throws(() => storage.rootFor(id), (err) =>
            err instanceof StorageUnavailable && err.status === 503 && err.message === 'Game storage is unavailable');
        assert.throws(() => storage.rootOf('Abc_1'), StorageUnavailable);
        assert.deepStrictEqual(storage.unavailableAppids(), ['Abc_1']);
        assert.deepStrictEqual(storage.availableRoots(), [main]);
        const entry = storage.list()[1];
        assert.deepStrictEqual([entry.available, entry.free, entry.total, entry.games], [false, null, null, 1]);
        assert.deepStrictEqual(storage.check(), { gone: [id], back: [] });
        assert.deepStrictEqual(storage.check(), { gone: [], back: [] });
        fs.writeFileSync(marker, original);
        assert.deepStrictEqual(storage.check(), { gone: [], back: [id] });
        assert.deepStrictEqual(storage.unavailableAppids(), []);
    }
});

test('a location listed as unavailable is reported back even if no check saw it gone', (t) => {
    const { e, storage, game } = setup(t);
    const dir = path.join(e, 'one');
    const { id } = added(storage, dir);
    game('1', id);
    const marker = path.join(dir, MARKER);
    const original = fs.readFileSync(marker);
    fs.rmSync(marker);
    assert.deepStrictEqual(storage.unavailableAppids(), ['1']);
    fs.writeFileSync(marker, original);
    assert.deepStrictEqual(storage.check(), { gone: [], back: [id] });
    assert.deepStrictEqual(storage.check(), { gone: [], back: [] });
});

test('a new instance reports a location that returns', (t) => {
    const { data, e, db, env, storage } = setup(t);
    const dir = path.join(e, 'one');
    const { id } = added(storage, dir);
    fs.renameSync(dir, `${dir}-away`);
    const restarted = createStorage({ db, dataDir: data, env });
    assert.deepStrictEqual(restarted.check(), { gone: [], back: [] });
    fs.renameSync(`${dir}-away`, dir);
    assert.deepStrictEqual(restarted.check(), { gone: [], back: [id] });
});

test('locationOf falls back to a sibling differing in case', (t) => {
    const { storage, game } = setup(t);
    game('ABC_1', 'aaaaaaaaaaaa');
    game('xyz_2');
    assert.strictEqual(storage.locationOf('ABC_1'), 'aaaaaaaaaaaa');
    assert.strictEqual(storage.locationOf('abc_1'), 'aaaaaaaaaaaa');
    assert.strictEqual(storage.locationOf('xyz_2'), 'main');
    assert.strictEqual(storage.locationOf('new_3'), 'main');
    assert.throws(() => storage.rootOf('ABC_1'), StorageUnavailable);
});

test('a folder with a known marker repoints its location once the old path is gone', (t) => {
    const { e, f, storage, game } = setup(t);
    const dir = path.join(e, 'one');
    const copy = path.join(f, 'copy');
    const { id } = added(storage, dir);
    game('1', id);
    fs.cpSync(dir, copy, { recursive: true });
    refused(storage, copy, `This location is still available at ${dir}`);

    fs.rmSync(dir, { recursive: true });
    assert.deepStrictEqual(storage.check(), { gone: [id], back: [] });
    const loc = added(storage, copy);
    assert.deepStrictEqual([loc.id, loc.path, loc.games], [id, copy, 1]);
    assert.strictEqual(storage.list().length, 2);
    assert.deepStrictEqual(storage.check(), { gone: [], back: [id] });
});

test('a moved folder can be repointed on its own volume', (t) => {
    const { e, storage } = setup(t);
    const { id } = added(storage, path.join(e, 'one'));
    fs.renameSync(path.join(e, 'one'), path.join(e, 'moved'));
    assert.strictEqual(added(storage, path.join(e, 'moved')).id, id);
});

test('remove deletes only the row and the marker, and only when unused', (t) => {
    const { e, db, storage, game } = setup(t);
    const dir = path.join(e, 'one');
    const { id } = added(storage, dir);
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'x');
    game('1', id);
    assert.deepStrictEqual(storage.remove(id), { success: false, error: 'Games still use this location' });
    assert.deepStrictEqual(storage.remove('main'), { success: false, error: 'The main depot folder cannot be removed' });
    db.prepare('DELETE FROM depots').run();
    assert.deepStrictEqual(storage.remove(id), { success: true });
    assert.deepStrictEqual(fs.readdirSync(dir), ['keep.txt']);
    assert.strictEqual(storage.list().length, 1);
    assert.deepStrictEqual(storage.check(), { gone: [], back: [] });
});

test('remove leaves another location\'s marker alone', (t) => {
    const { e, storage } = setup(t);
    const dir = path.join(e, 'one');
    const { id } = added(storage, dir);
    fs.writeFileSync(path.join(dir, MARKER), '{"id":"000000000000"}');
    assert.deepStrictEqual(storage.remove(id), { success: true });
    assert.strictEqual(markerId(dir), '000000000000');
});

test('browse lists directories and marks blocked and taken ones', (t) => {
    const { root, e, f, storage } = setup(t);
    fs.writeFileSync(path.join(root, 'file.txt'), 'x');
    added(storage, path.join(e, 'one'));
    const r = storage.browse(root);
    assert.strictEqual(r.success, true);
    assert.strictEqual(r.path, root);
    assert.deepStrictEqual(r.entries, [
        { name: 'data', path: path.join(root, 'data'), blocked: false, taken: true },
        { name: 'e', path: e, blocked: false, taken: true },
        { name: 'f', path: f, blocked: false, taken: false },
    ]);
    assert.strictEqual(storage.browse(path.join(root, 'nope')).success, false);
});

test('browse lists drives for an empty path', win, (t) => {
    const { storage } = setup(t);
    const r = storage.browse('');
    const drive = `${process.env.SystemDrive}\\`;
    assert.strictEqual(r.path, '');
    assert.ok(r.entries.some((x) => x.path === drive));
    const top = storage.browse(process.env.SystemDrive).entries;
    assert.strictEqual(top.find((x) => x.name.toLowerCase() === 'windows').blocked, true);
    assert.deepStrictEqual(storage.browse('\\\\server\\share'), { success: false, error: NETWORK });
});
