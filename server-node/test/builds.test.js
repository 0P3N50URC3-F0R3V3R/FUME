'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createApp } = require('../src/app');
const { adminHeaders: signedIn } = require('./helpers/admin');

const CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_FILES = 200000;
const HASH = 'a'.repeat(64);
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
let dataDir, srv, base;

before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-build-'));
    srv = await createApp({ dataDir });
    base = `http://127.0.0.1:${srv.port}`;
});

after(async () => {
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

function game(appid, extra = '') {
    srv.db.prepare('INSERT INTO depots (appid,name,version) VALUES (?,?,?)').run(appid, appid + extra, '1');
    return appid;
}

const raw = (text) => { const data = Buffer.from(text); return { hash: sha(data), data, zstd: 0, size: data.length }; };
const packed = (text) => {
    const plain = Buffer.from(text.repeat(100));
    return { hash: sha(plain), data: zlib.zstdCompressSync(plain), zstd: 1, size: plain.length };
};
const tuple = (c) => [c.hash, c.data.length, c.zstd];
const entry = (p, ...chunks) => ({ path: p, size: chunks.reduce((n, c) => n + c.size, 0), chunks: chunks.map(tuple) });
const list = (files, extra) => ({ v: 1, chunk_size: CHUNK_SIZE, dirs: [], files, ...extra });

const admin = (appid, tail) => `${base}/admin/api/depots/${appid}/${tail}`;
const octet = () => signedIn(srv, { 'Content-Type': 'application/octet-stream' });

const missing = (appid, hashes) => fetch(admin(appid, 'chunks/missing'), {
    method: 'POST', headers: signedIn(srv, { 'Content-Type': 'application/json' }), body: JSON.stringify({ hashes }),
});
const put = (appid, hash, data, zstd, headers = octet()) =>
    fetch(admin(appid, `chunks/${hash}?zstd=${zstd}`), { method: 'PUT', headers, body: data });
const send = async (appid, ...chunks) => {
    for (const c of chunks) assert.strictEqual((await put(appid, c.hash, c.data, c.zstd)).status, 200);
};
const finish = (appid, value) => fetch(admin(appid, 'build'), {
    method: 'POST', headers: octet(), body: Buffer.isBuffer(value) ? value : JSON.stringify(value),
});

const player = (query) => fetch(`${base}/api.php?${query}`);
const bytes = async (response) => Buffer.from(await response.arrayBuffer());
const manifest = async (appid) => (await player(`action=manifest&appid=${appid}`)).json();
const row = (appid) => srv.db.prepare('SELECT * FROM depots WHERE appid=?').get(appid);

function stored(appid) {
    const dir = path.join(dataDir, 'depots', appid, 'chunks');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).flatMap((sub) => fs.readdirSync(path.join(dir, sub))).filter((n) => !n.endsWith('.n')).sort();
}
const fileOf = (c) => `${c.hash}.${c.zstd ? 'z' : 'r'}`;
const lengthOf = (appid, c) => path.join(dataDir, 'depots', appid, 'chunks', c.hash.slice(0, 2), `${c.hash}.n`);
const lists = (appid) => fs.readdirSync(path.join(dataDir, 'depots', appid)).filter((n) => n.startsWith('build')).sort();
const listName = (value) => `build.${sha(Buffer.from(JSON.stringify(value)))}.json`;
const sized = (size, ...chunks) => list([{ path: 'a', size, chunks: chunks.map(tuple) }]);

test('missing, put and finish; players get the same bytes', async () => {
    const appid = game('round');
    const a = raw('hello');
    const b = packed('zip me ');

    let m = await (await missing(appid, [a.hash, b.hash, a.hash])).json();
    assert.deepStrictEqual(m, { success: true, missing: [a.hash, b.hash], have: {} });

    const first = await put(appid, a.hash, a.data, 0);
    assert.deepStrictEqual(await first.json(), { success: true, stored: tuple(a).slice(1) });
    await send(appid, b);
    assert.deepStrictEqual(stored(appid), [fileOf(a), fileOf(b)].sort());
    assert.ok(fs.existsSync(path.join(dataDir, 'depots', appid, 'chunks', a.hash.slice(0, 2), `${a.hash}.r`)));

    m = await (await missing(appid, [a.hash, b.hash, HASH])).json();
    assert.deepStrictEqual(m, { success: true, missing: [HASH], have: { [a.hash]: [5, 0], [b.hash]: [b.data.length, 1] } });
    assert.strictEqual((await player(`action=filelist&appid=${appid}`)).status, 404);
    assert.strictEqual((await player(`action=chunk&appid=${appid}&hash=${a.hash}`)).status, 404);

    const body = Buffer.from(JSON.stringify(list([entry('Game/a.txt', a), entry('Game/b.bin', b), entry('copy.txt', a), entry('zero')],
        { dirs: ['Empty/Folder'] }), null, 1));
    const done = await (await finish(appid, body)).json();
    assert.deepStrictEqual(done, { success: true, build: sha(body) });

    const served = await player(`action=filelist&appid=${appid}`);
    assert.strictEqual(served.status, 200);
    assert.ok((await bytes(served)).equals(body));
    for (const c of [a, b]) {
        const r = await player(`action=chunk&appid=${appid}&hash=${c.hash}`);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('content-length'), String(c.data.length));
        assert.ok((await bytes(r)).equals(c.data));
    }

    const got = await manifest(appid);
    assert.strictEqual(got.build, sha(body));
    assert.strictEqual(got.size, a.data.length + b.data.length);
    assert.strictEqual(got.install_size, 5 + b.size + 5);
    assert.strictEqual(got.sha256, null);
    const info = (await (await player(`action=depot_info&appid=${appid}`)).json()).depot;
    assert.deepStrictEqual([info.build, info.install_size, info.file_size], [got.build, got.install_size, got.size]);
});

test('a game without a build has build null and install_size 0', async () => {
    const appid = game('plain');
    const got = await manifest(appid);
    assert.deepStrictEqual([got.build, got.install_size], [null, 0]);
    assert.strictEqual((await player(`action=filelist&appid=${appid}`)).status, 404);
});

test('an existing chunk is kept, whatever encoding comes next', async () => {
    const appid = game('keep');
    const c = packed('again ');
    const plain = zlib.zstdDecompressSync(c.data);
    await send(appid, c);
    const r = await put(appid, c.hash, plain, 0);
    assert.deepStrictEqual(await r.json(), { success: true, stored: [c.data.length, 1] });
    assert.deepStrictEqual(stored(appid), [fileOf(c)]);
});

test('bad chunks are refused and nothing is stored', async () => {
    const appid = game('bad');
    const c = raw('content');
    const big = Buffer.alloc(CHUNK_SIZE + 1);
    const status = async (r) => (await r).status;

    assert.strictEqual(await status(put(appid, c.hash, Buffer.from('other'), 0)), 422);
    assert.strictEqual(await status(put(appid, c.hash, c.data, 1)), 422);
    assert.strictEqual(await status(put(appid, sha(big), zlib.zstdCompressSync(big), 1)), 422);
    assert.strictEqual(await status(put(appid, sha(big), big, 0)), 413);
    assert.strictEqual(await status(put(appid, 'a'.repeat(63), c.data, 0)), 400);
    assert.strictEqual(await status(put(appid, c.hash.toUpperCase(), c.data, 0)), 400);
    assert.strictEqual(await status(put(appid, '..%2F..%2Fx', c.data, 0)), 400);
    assert.strictEqual(await status(put(appid, c.hash, c.data, 2)), 400);
    assert.strictEqual(await status(put(appid, c.hash, Buffer.alloc(0), 0)), 400);
    assert.strictEqual(await status(put(appid, c.hash, '{}', 0, signedIn(srv, { 'Content-Type': 'application/json' }))), 400);
    assert.strictEqual(await status(put('..%2Fx', c.hash, c.data, 0)), 400);
    assert.strictEqual(await status(put('nosuch', c.hash, c.data, 0)), 404);
    assert.strictEqual(await status(put(appid, c.hash, c.data, 0, { 'Content-Type': 'application/octet-stream' })), 401);
    assert.deepStrictEqual(stored(appid), []);
    assert.ok(!fs.existsSync(path.join(dataDir, 'depots', 'nosuch')));

    assert.strictEqual(await status(missing(appid, 'x')), 400);
    assert.strictEqual(await status(missing(appid, ['../x'])), 400);
    assert.strictEqual(await status(missing(appid, [[HASH]])), 400);
    assert.strictEqual(await status(missing(appid, Array(5001).fill(HASH))), 400);
    assert.strictEqual(await status(missing(appid, Array(5000).fill(HASH))), 200);
    assert.strictEqual(await status(missing('..%2Fx', [])), 400);
    assert.strictEqual(await status(missing('nosuch', [])), 404);
    assert.strictEqual(await status(finish('..%2Fx', list([]))), 400);
    assert.strictEqual(await status(finish('nosuch', list([]))), 404);
    assert.strictEqual(await status(fetch(admin(appid, 'chunks/missing'), { method: 'POST' })), 401);
    assert.strictEqual(await status(fetch(admin(appid, 'build'), { method: 'POST', body: JSON.stringify(list([])) })), 401);
    assert.strictEqual(row(appid).build_id, null);
});

test('finish with an absent or different chunk answers 409 and keeps the previous build', async () => {
    const appid = game('partial');
    const a = raw('old');
    const b = raw('never sent');
    await send(appid, a);
    const old = Buffer.from(JSON.stringify(list([entry('a', a)])));
    assert.strictEqual((await finish(appid, old)).status, 200);

    for (const [files, want] of [
        [[entry('a', a), entry('b', b)], [b.hash]],
        [[{ path: 'a', size: a.size, chunks: [[a.hash, a.data.length + 1, 0]] }], [a.hash]],
        [[{ path: 'a', size: a.size, chunks: [[a.hash, a.data.length, 1]] }], [a.hash]],
    ]) {
        const r = await finish(appid, list(files));
        assert.strictEqual(r.status, 409);
        const body = await r.json();
        assert.strictEqual(body.success, false);
        assert.ok(body.error);
        assert.deepStrictEqual(body.missing, want);
    }
    assert.strictEqual(row(appid).build_id, sha(old));
    assert.ok((await bytes(await player(`action=filelist&appid=${appid}`))).equals(old));
    assert.deepStrictEqual(stored(appid), [fileOf(a)]);
});

test('a failed commit leaves the previous build served and its chunks stored', async () => {
    const appid = game('busy');
    const a = raw('first');
    const b = raw('second');
    await send(appid, a);
    const old = Buffer.from(JSON.stringify(list([entry('a', a)])));
    assert.strictEqual((await finish(appid, old)).status, 200);
    await send(appid, b);

    srv.db.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY);
        CREATE TABLE child (p INTEGER REFERENCES parent DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER broken AFTER UPDATE OF build_id ON depots WHEN NEW.appid='busy' BEGIN INSERT INTO child VALUES (1); END`);
    try {
        assert.ok((await finish(appid, list([entry('b', b)]))).status >= 400);
    } finally { srv.db.exec('DROP TRIGGER broken; DROP TABLE child; DROP TABLE parent'); }

    assert.strictEqual(row(appid).build_id, sha(old));
    assert.ok((await bytes(await player(`action=filelist&appid=${appid}`))).equals(old));
    assert.deepStrictEqual(stored(appid), [fileOf(a), fileOf(b)].sort());

    const next = list([entry('b', b)]);
    assert.strictEqual((await finish(appid, next)).status, 200);
    assert.deepStrictEqual(lists(appid), [listName(next)]);
});

for (const [kind, make] of [['raw', raw], ['zstd', packed]]) {
    test(`finish refuses a ${kind} chunk that does not fill its place and keeps the previous build and archive`, async () => {
        const appid = game(`short-${kind}`);
        const old = make('previous ');
        const c = make('short ');
        await send(appid, old);
        const first = list([entry('a', old)]);
        assert.strictEqual((await finish(appid, first)).status, 200);
        await send(appid, c);
        const archive = path.join(dataDir, 'depots', appid, 'old.rar');
        fs.writeFileSync(archive, 'archive');
        srv.db.prepare("UPDATE depots SET rar_filename='old.rar' WHERE appid=?").run(appid);

        for (const value of [
            sized(c.size + 5, c),
            sized(c.size - 1, c),
            sized(CHUNK_SIZE + c.size, c, c),
        ]) {
            const r = await finish(appid, value);
            assert.strictEqual(r.status, 400);
            assert.match((await r.json()).error, /add up/);
        }
        assert.strictEqual(row(appid).build_id, sha(Buffer.from(JSON.stringify(first))));
        assert.deepStrictEqual(lists(appid), [listName(first)]);
        assert.deepStrictEqual(stored(appid), [fileOf(old), fileOf(c)].sort());
        assert.ok(fs.existsSync(archive));
    });
}

test('a full chunk and a tail add up, also when reused by the next build', async () => {
    const appid = game('tail');
    const plain = Buffer.alloc(CHUNK_SIZE);
    const full = { hash: sha(plain), data: zlib.zstdCompressSync(plain), zstd: 1, size: CHUNK_SIZE };
    const tail = raw('tail!');
    await send(appid, full, tail);
    assert.strictEqual((await finish(appid, sized(CHUNK_SIZE + 5, full, tail))).status, 200);
    assert.strictEqual((await finish(appid, sized(CHUNK_SIZE + 6, full, tail))).status, 400);
    assert.strictEqual((await finish(appid, sized(CHUNK_SIZE, full))).status, 200);
    assert.strictEqual((await finish(appid, sized(CHUNK_SIZE - 1, full))).status, 400);
});

test('a zstd chunk with no recorded length counts as missing until it is sent again', async () => {
    const appid = game('unrecorded');
    const c = packed('old store ');
    const value = list([entry('a', c)]);
    await send(appid, c);
    assert.strictEqual((await finish(appid, value)).status, 200);

    for (const damage of [() => fs.unlinkSync(lengthOf(appid, c)), () => fs.writeFileSync(lengthOf(appid, c), '')]) {
        damage();
        assert.deepStrictEqual((await (await missing(appid, [c.hash])).json()).missing, [c.hash]);
        const r = await finish(appid, value);
        assert.strictEqual(r.status, 409);
        assert.deepStrictEqual((await r.json()).missing, [c.hash]);
        assert.strictEqual((await player(`action=chunk&appid=${appid}&hash=${c.hash}`)).status, 200);

        const again = await put(appid, c.hash, zlib.zstdDecompressSync(c.data), 0);
        assert.deepStrictEqual(await again.json(), { success: true, stored: [c.data.length, 1] });
        assert.deepStrictEqual(stored(appid), [fileOf(c)]);
        assert.strictEqual((await finish(appid, value)).status, 200);
    }
});

test('a stray file under chunks does not fail the finish or keep the archive', async () => {
    const appid = game('stray');
    const dir = path.join(dataDir, 'depots', appid);
    const gone = packed('gone ');
    const kept = raw('kept');
    await send(appid, gone);
    assert.strictEqual((await finish(appid, list([entry('g', gone)]))).status, 200);
    await send(appid, kept);
    fs.writeFileSync(path.join(dir, 'chunks', '00-stray'), 'x');
    fs.writeFileSync(path.join(dir, 'old.rar'), 'archive');
    srv.db.prepare("UPDATE depots SET rar_filename='old.rar' WHERE appid=?").run(appid);

    const value = list([entry('k', kept)]);
    const r = await finish(appid, value);
    assert.strictEqual(r.status, 200);
    assert.ok(!fs.existsSync(path.join(dir, 'old.rar')));
    assert.ok(!fs.existsSync(path.join(dir, 'chunks', gone.hash.slice(0, 2), fileOf(gone))));
    assert.ok(!fs.existsSync(lengthOf(appid, gone)));
    assert.deepStrictEqual(lists(appid), [listName(value)]);
});

test('finish refuses a hostile list', async () => {
    const appid = game('hostile');
    const file = (p, size = 10, chunks = [[HASH, 19, 1]]) => ({ path: p, size, chunks });
    const refused = async (value, reason) => {
        const r = await finish(appid, value);
        const label = `${reason} ${String(JSON.stringify(value)).slice(0, 200)}`;
        assert.strictEqual(r.status, 400, label);
        assert.match((await r.json()).error, reason, label);
    };

    for (const p of ['../a', 'C:/a', 'a./b', 'a /b', 'CON', 'x/nul.txt', '/a', 'a//b', 'a\\b', 'a\u0001', '', 5, null,
        'a<b', 'a>b', 'a"b', 'a|b', 'a?b', 'a*b', 'd/e?/f', Array(65).fill('d').join('/')]) {
        await refused(list([file(p)]), /path/);
        await refused(list([], { dirs: [p] }), /path/);
    }
    await refused(list([file('Game/a'), file('game/A')]), /duplicate/);
    await refused(list([file('a'), file('a/b')]), /both a file and a folder/);
    await refused(list([file('a/b'), file('A')]), /both a file and a folder/);
    await refused(list([file('a')], { dirs: ['A'] }), /both a file and a folder/);
    await refused(list([file('a')], { dirs: ['a/b'] }), /both a file and a folder/);

    await refused(list([file('a', 10, [])]), /chunk count/);
    await refused(list([file('a', 0)]), /chunk count/);
    await refused(list([file('a', CHUNK_SIZE + 1)]), /chunk count/);
    for (const size of [-1, 1.5, '10', null, 2 ** 53]) await refused(list([file('a', size)]), /size/);
    for (const chunks of [null, 'x', { length: 1 }]) await refused(list([file('a', 10, chunks)]), /chunks/);
    for (const chunk of [null, 'abc', [HASH, 19], [HASH, 19, 1, 0]]) await refused(list([file('a', 10, [chunk])]), /chunk/);
    for (const hash of ['a'.repeat(63), 'g'.repeat(64), 'A'.repeat(64), [HASH], 5]) await refused(list([file('a', 10, [[hash, 19, 1]])]), /hash/);
    for (const size of [CHUNK_SIZE + 1, 0, -1, 1.5, '19']) await refused(list([file('a', 10, [[HASH, size, 1]])]), /stored size/);
    for (const flag of [2, true, '1', null]) await refused(list([file('a', 10, [[HASH, 19, flag]])]), /zstd/);

    for (const value of ['x', []]) await refused(Buffer.from(JSON.stringify(value)), /object/);
    await refused(Buffer.from('null'), /object/);
    await refused(Buffer.from('{'), /JSON/);
    await refused(list([], { v: 2 }), /version/);
    await refused(list([], { v: '1' }), /version/);
    await refused(list([], { chunk_size: 4194304 }), /chunk_size/);
    await refused(list([], { chunk_size: '8388608' }), /chunk_size/);
    await refused(list(null), /files/);
    await refused(list([], { dirs: null }), /dirs/);
    await refused(list([null]), /file/);
    await refused(list(Array.from({ length: MAX_FILES + 1 }, (_, i) => file(`f${i}`, 0, []))), /too many files/);
    await refused(list([], { dirs: Array(MAX_FILES + 1).fill('d') }), /too many dirs/);

    assert.strictEqual((await finish(appid, Buffer.alloc(64 * 1024 * 1024 + 1, 32))).status, 413);
    assert.strictEqual(row(appid).build_id, null);
    assert.deepStrictEqual(fs.existsSync(path.join(dataDir, 'depots', appid)) ? lists(appid) : [], []);
});

test('finish accepts a path of 64 segments', async () => {
    const appid = game('deep');
    assert.strictEqual((await finish(appid, list([], { dirs: [Array(64).fill('d').join('/')] }))).status, 200);
});

test('a second build drops unused chunks, keeps shared ones and removes the archive', async () => {
    const appid = game('second');
    const dir = path.join(dataDir, 'depots', appid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'old.rar'), 'archive');
    srv.db.prepare("UPDATE depots SET rar_filename='old.rar', sha256=?, file_size=7 WHERE appid=?").run(HASH, appid);

    const shared = raw('shared');
    const gone = raw('gone');
    const added = packed('added ');
    await send(appid, shared, gone);
    const refused = await finish(appid, list([entry('s', shared), entry('n', added)]));
    assert.strictEqual(refused.status, 409);
    assert.ok(fs.existsSync(path.join(dir, 'old.rar')));
    assert.strictEqual(row(appid).rar_filename, 'old.rar');

    assert.strictEqual((await finish(appid, list([entry('s', shared), entry('g', gone)]))).status, 200);
    assert.ok(!fs.existsSync(path.join(dir, 'old.rar')));
    assert.deepStrictEqual([row(appid).rar_filename, row(appid).sha256], ['', null]);
    assert.strictEqual((await player(`action=download&appid=${appid}`)).status, 404);

    await send(appid, added);
    assert.strictEqual((await finish(appid, list([entry('s', shared), entry('n', added)]))).status, 200);
    assert.deepStrictEqual(stored(appid), [fileOf(shared), fileOf(added)].sort());
    assert.strictEqual((await player(`action=chunk&appid=${appid}&hash=${gone.hash}`)).status, 404);
});

test('two uploads of one game: the later finish asks for what the earlier cleanup removed', async () => {
    const appid = game('two');
    const base1 = raw('base');
    const onlyA = raw('from a');
    const onlyB = raw('from b');
    await send(appid, base1);
    assert.strictEqual((await finish(appid, list([entry('x', base1)]))).status, 200);

    await send(appid, onlyB);
    await send(appid, onlyA);
    assert.strictEqual((await finish(appid, list([entry('x', onlyA)]))).status, 200);

    const listB = list([entry('x', onlyB), entry('y', base1)]);
    const r = await finish(appid, listB);
    assert.strictEqual(r.status, 409);
    assert.deepStrictEqual((await r.json()).missing, [onlyB.hash, base1.hash]);
    await send(appid, onlyB, base1);
    assert.strictEqual((await finish(appid, listB)).status, 200);
    assert.deepStrictEqual(stored(appid), [fileOf(onlyB), fileOf(base1)].sort());
});

test('an appid that differs from an existing one only in case is refused', async () => {
    const create = (appid) => fetch(`${base}/admin/api/depots`, {
        method: 'POST', headers: signedIn(srv, { 'Content-Type': 'application/json' }), body: JSON.stringify({ appid, name: appid }),
    }).then((r) => r.json());
    assert.strictEqual((await create('CaseGame')).success, true);
    const again = await create('casegame');
    assert.strictEqual(again.success, false);
    assert.match(again.error, /CaseGame/);
    assert.strictEqual(row('casegame'), undefined);
});

// Windows keeps both in one folder: a finish of one must not delete what the other serves.
test('a finished build keeps the chunks and list of a depot whose appid differs only in case', async () => {
    const upper = game('Pair');
    const lower = game('pair');
    const mine = raw('upper only');
    const theirs = raw('lower one');
    const next = raw('lower two');
    await send(upper, mine);
    assert.strictEqual((await finish(upper, list([entry('a', mine)]))).status, 200);
    await send(lower, theirs);
    assert.strictEqual((await finish(lower, list([entry('b', theirs)]))).status, 200);
    await send(lower, next);
    assert.strictEqual((await finish(lower, list([entry('b', next)]))).status, 200);

    assert.strictEqual((await player(`action=chunk&appid=${upper}&hash=${mine.hash}`)).status, 200);
    assert.strictEqual((await player(`action=filelist&appid=${upper}`)).status, 200);
    assert.strictEqual((await player(`action=chunk&appid=${lower}&hash=${theirs.hash}`)).status, 404);
});

test('an inactive game serves neither list nor chunk, and bad requests are refused', async () => {
    const appid = game('off');
    const c = raw('secret');
    await send(appid, c);
    assert.strictEqual((await finish(appid, list([entry('a', c)]))).status, 200);
    assert.strictEqual((await player(`action=chunk&appid=${appid}&hash=${c.hash}`)).status, 200);

    for (const url of [
        `/data/depots/${appid}/build.${row(appid).build_id}.json`,
        `/data/depots/${appid}/chunks/${c.hash.slice(0, 2)}/${c.hash}.r`,
        `/data/depots/${appid}/images/..%2Fbuild.json`,
        `/data/depots/${appid}/images/..%5Cchunks%5C${c.hash.slice(0, 2)}%5C${c.hash}.r`,
    ]) assert.strictEqual((await fetch(base + url)).status, 404, url);

    assert.strictEqual((await player('action=filelist&appid=..%2Fx')).status, 400);
    assert.strictEqual((await player(`action=chunk&appid=..%2Fx&hash=${c.hash}`)).status, 400);
    assert.strictEqual((await player(`action=chunk&appid=${appid}&hash=..%2Fbuild.json`)).status, 400);
    assert.strictEqual((await player(`action=chunk&appid=${appid}`)).status, 400);
    assert.strictEqual((await player(`action=chunk&appid=${appid}&hash[]=${c.hash}`)).status, 400);
    assert.strictEqual((await player(`action=chunk&appid=${appid}&hash=${HASH}`)).status, 404);

    srv.db.prepare('UPDATE depots SET is_active=0 WHERE appid=?').run(appid);
    assert.strictEqual((await player(`action=filelist&appid=${appid}`)).status, 404);
    assert.strictEqual((await player(`action=chunk&appid=${appid}&hash=${c.hash}`)).status, 404);
});

test('an empty chunk file left by a crash is uploaded again', async () => {
    const appid = game('empty');
    const c = raw('crash leftover');
    const dir = path.join(dataDir, 'depots', appid, 'chunks', c.hash.slice(0, 2));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${c.hash}.r`), '');
    const missing = await fetch(admin(appid, 'chunks/missing'), { method: 'POST', headers: signedIn(srv, { 'Content-Type': 'application/json' }), body: JSON.stringify({ hashes: [c.hash] }) });
    assert.deepStrictEqual((await missing.json()).missing, [c.hash]);
    const put = await fetch(admin(appid, `chunks/${c.hash}?zstd=0`), { method: 'PUT', headers: octet(), body: c.data });
    assert.deepStrictEqual((await put.json()).stored, [c.size, 0]);
});
