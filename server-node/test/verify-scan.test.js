'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const format = require('../tools/lib/format');
const { textReport, jsonReport } = require('../tools/lib/report');
const { safeAppid } = require('../src/app');
const { openDb, listGames } = require('../tools/lib/db');
const { scanResult, isBadFrame } = require('../tools/lib/scan');
const { verifyBuild } = require('../src/builds');
const { mainOnly, startServer, makeGame, rewriteMeta, flipByte, runTool } = require('./helpers/depots');

const APPID = '2020860';
const CHUNK_SIZE = 8 * 1024 * 1024;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `fume-${name}-`));
const scan = (dir, ...args) => runTool('verify-depots', ['scan', '--ndjson', '--data', dir, ...args]);
const findings = (r) => r.lines.filter((l) => l.t === 'finding');
const codes = (r) => findings(r).map((f) => f.code);
const done = (r) => r.lines.at(-1);

const FILES = [
    { path: 'game.exe', data: 'MZ' },
    { path: 'data/level1.pak', data: Buffer.alloc(3000, 'p'), zstd: true },
    { path: 'data/level2.pak', data: Buffer.from('level two bytes') },
];

// chunks are in file order: [0] game.exe (.r), [1] level1.pak (.z with a .n), [2] level2.pak (.r)
// The rows are changed behind the server's back, so its metadata file is written again from them before the scan looks.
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

const lengthFile = (chunk) => chunk.file.replace(/\.z$/, '.n');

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

test('a clean depot: exit 0, no findings, nothing under data changed, a report in logs', async () => {
    const d = await depot();
    const before = tree(d.dir);
    const r = scan(d.dir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.lines.length > 0, `stdout is not NDJSON: ${r.stdout}`);
    assert.deepStrictEqual(r.lines[0], { t: 'start', v: 1, tool: 'verify', total: 1, locations: [{ id: 'main', path: path.join(d.dir, 'depots'), available: true }] });
    assert.deepStrictEqual(r.lines[1], { t: 'depot', i: 1, n: 1, appid: APPID, name: 'Rush Rally 3' });
    assert.deepStrictEqual(findings(r), []);
    const end = done(r);
    assert.deepStrictEqual({ ...end, report: undefined }, { t: 'done', code: 0, checked: 1, clean: 1, problems: 0, report: undefined });
    assert.strictEqual(path.dirname(end.report), path.join(d.dir, 'logs'));
    assert.match(path.basename(end.report), /^verify-\d{8}-\d{6}\.txt$/);
    assert.match(fs.readFileSync(end.report, 'utf8'), /Checked 1 game: 1 clean, 0 with problems/);
    assert.deepStrictEqual(tree(d.dir), before);
    assert.doesNotMatch(r.stderr, /ExperimentalWarning/);
    const progress = r.lines.filter((l) => l.t === 'progress');
    assert.deepStrictEqual(progress.at(-1), { t: 'progress', appid: APPID, done: 3, total: 3 });
});

for (const [name, pick] of [['.z', 1], ['.r', 2]]) {
    test(`a flipped byte in a ${name} chunk is one chunk-corrupt, and the report names the game file`, async () => {
        const d = await depot();
        flipByte(d.chunks[pick].file);
        const r = scan(d.dir);
        assert.strictEqual(r.status, 1, r.stderr);
        assert.deepStrictEqual(findings(r).map((f) => [f.code, f.path, f.hash, f.fix, f.hides, f.appid]),
            [['chunk-corrupt', d.rel(d.chunks[pick].file), d.chunks[pick].hash, 'quarantine', true, APPID]]);
        assert.match(findings(r)[0].detail, pick === 1 ? /does not unpack \(ZSTD_error_prefix_unknown\)/ : /does not match the name/);
        const end = done(r);
        assert.deepStrictEqual([end.code, end.checked, end.clean, end.problems], [1, 1, 0, 1]);
        const text = fs.readFileSync(end.report, 'utf8');
        const file = FILES[pick].path;
        assert.ok(text.includes(file), text);
        assert.match(text, /1 of 3 chunks bad/);
        assert.match(text, new RegExp(`${APPID}  Rush Rally 3 +re-upload needed`));
        assert.deepStrictEqual(scan(d.dir, '--workers', '1').lines.filter((l) => l.t === 'finding'), findings(r));
    });
}

test('--quick misses a flipped byte but still finds a deleted chunk', async () => {
    const d = await depot();
    flipByte(d.chunks[2].file);
    fs.rmSync(d.chunks[0].file);
    const quick = scan(d.dir, '--quick');
    assert.strictEqual(quick.status, 1, quick.stderr);
    assert.deepStrictEqual(findings(quick).map((f) => [f.code, f.path]), [['chunk-missing', d.rel(d.chunks[0].file)]]);
    assert.deepStrictEqual(findings(quick)[0].hash, d.chunks[0].hash);
    assert.strictEqual(findings(quick)[0].fix, 'hide');
    assert.strictEqual(findings(quick)[0].hides, true);
    const full = scan(d.dir);
    assert.deepStrictEqual(codes(full), ['chunk-missing', 'chunk-corrupt']);

    const flippedOnly = await depot();
    flipByte(flippedOnly.chunks[2].file);
    const r = scan(flippedOnly.dir, '--quick');
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(findings(r), []);
});

test('a truncated chunk is chunk-size and is not unpacked or hashed as well', async () => {
    for (const pick of [1, 2]) {
        const d = await depot();
        fs.truncateSync(d.chunks[pick].file, 3);
        const r = scan(d.dir);
        assert.strictEqual(r.status, 1, r.stderr);
        assert.deepStrictEqual(findings(r).map((f) => [f.code, f.path, f.fix, f.hides]), [['chunk-size', d.rel(d.chunks[pick].file), 'quarantine', true]]);
        assert.deepStrictEqual(codes(scan(d.dir, '--quick')), ['chunk-size']);
    }
});

test('a chunk whose zstd flag differs from the list is chunk-size, in both directions', async () => {
    const d = await depot();
    const raw = d.chunks[2].file;
    fs.renameSync(raw, raw.replace(/\.r$/, '.z'));
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(findings(r).map((f) => [f.code, f.path]), [['chunk-size', d.rel(raw.replace(/\.r$/, '.z'))]]);

    const e = await depot();
    const packed = e.chunks[1].file;
    fs.renameSync(packed, packed.replace(/\.z$/, '.r'));
    const q = scan(e.dir);
    assert.deepStrictEqual(findings(q).map((f) => [f.code, f.path]), [['chunk-size', e.rel(packed.replace(/\.z$/, '.r'))]]);
});

test('a zero-byte chunk file counts as absent: chunk-missing', async () => {
    const d = await depot();
    fs.truncateSync(d.chunks[2].file, 0);
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(findings(r).map((f) => [f.code, f.path, f.hash, f.fix, f.hides]), [
        ['chunk-missing', d.rel(d.chunks[2].file), d.chunks[2].hash, 'hide', true],
        ['empty', d.rel(d.chunks[2].file), d.chunks[2].hash, 'delete', false],
    ]);
});

test('a zero-byte .z next to a good .r does not hide the chunk, the server picks the .r: the file is only empty', async () => {
    const d = await depot();
    const stray = d.chunks[2].file.replace(/\.r$/, '.z');
    fs.writeFileSync(stray, '');
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(findings(r).map((f) => [f.code, f.path, f.fix, f.hides]), [['empty', d.rel(stray), 'delete', false]]);
});

test('a folder where a chunk should be is chunk-unreadable: exit 1, nothing hidden, nothing moved', async () => {
    const d = await depot();
    fs.rmSync(d.chunks[2].file);
    fs.mkdirSync(d.chunks[2].file);
    const before = tree(d.dir);
    for (const args of [[], ['--quick']]) {
        const r = scan(d.dir, ...args);
        assert.strictEqual(r.status, 1, r.stderr);
        assert.deepStrictEqual(findings(r).map((f) => [f.code, f.path, f.fix, f.hides]), [['chunk-unreadable', d.rel(d.chunks[2].file), 'none', false]]);
        assert.deepStrictEqual(tree(d.dir), before);
    }
});

test('a list that was edited is list-bad, and the chunks are not looked at', async () => {
    const d = await depot();
    const file = path.join(d.depotDir, `build.${d.build}.json`);
    fs.appendFileSync(file, ' ');
    fs.rmSync(d.chunks[2].file);
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(findings(r).map((f) => [f.code, f.path, f.fix, f.hides]), [['list-bad', `build.${d.build}.json`, 'quarantine', true]]);
    assert.match(findings(r)[0].detail, /name/);
});

test('a list that was deleted is list-missing', async () => {
    const d = await depot();
    fs.rmSync(path.join(d.depotDir, `build.${d.build}.json`));
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(findings(r).map((f) => [f.code, f.path, f.fix, f.hides]), [['list-missing', `build.${d.build}.json`, 'hide', true]]);
    assert.strictEqual(done(r).problems, 1);
});

// A depot written by hand, so a list the server would refuse can be stored under its own hash.
async function handmade(text, chunkFiles = {}, [installSize, fileSize] = [0, 0]) {
    const s = await startServer();
    try {
        const build = sha(Buffer.from(text));
        const depotDir = path.join(s.dataDir, 'depots', APPID);
        fs.mkdirSync(path.join(depotDir, 'chunks'), { recursive: true });
        fs.writeFileSync(path.join(depotDir, `build.${build}.json`), text);
        for (const [name, data] of Object.entries(chunkFiles)) {
            fs.mkdirSync(path.join(depotDir, 'chunks', name.slice(0, 2)), { recursive: true });
            fs.writeFileSync(path.join(depotDir, 'chunks', name.slice(0, 2), name), data);
        }
        s.srv.db.prepare('INSERT INTO depots (appid,name,version,build_id,install_size,file_size) VALUES (?,?,?,?,?,?)').run(APPID, 'Hand made', '1', build, installSize, fileSize);
        return { dir: s.dataDir, depotDir, build };
    } finally {
        await s.close();
        await rewriteMeta(s.dataDir);
    }
}

test('lists that listError refuses are list-bad, with the same reason as the server', async () => {
    const list = (extra) => JSON.stringify({ v: 1, chunk_size: CHUNK_SIZE, dirs: [], files: [], ...extra });
    for (const [text, reason] of [
        [list({ chunk_size: 1024 }), /wrong chunk_size/],
        [list({ files: [{ path: '../x', size: 0, chunks: [] }] }), /path is not allowed/],
        ['not json at all', /not JSON/],
    ]) {
        const d = await handmade(text);
        const r = scan(d.dir);
        assert.strictEqual(r.status, 1, r.stderr);
        assert.deepStrictEqual(findings(r).map((f) => [f.code, f.path]), [['list-bad', `build.${d.build}.json`]]);
        assert.match(findings(r)[0].detail, reason);
    }
});

test('chunk sizes that do not add up are list-bad, as verifyBuild says', async () => {
    const plain = Buffer.from('hello');
    const hash = sha(plain);
    const text = JSON.stringify({ v: 1, chunk_size: CHUNK_SIZE, dirs: [], files: [{ path: 'a.bin', size: 10, chunks: [[hash, 5, 0]] }] });
    const d = await handmade(text, { [`${hash}.r`]: plain });
    const server = verifyBuild((...parts) => path.join(d.dir, 'depots', ...parts), APPID, d.build);
    assert.match(server.error, /chunk sizes do not add up: a\.bin/);
    for (const args of [[], ['--quick']]) {
        const r = scan(d.dir, ...args);
        assert.strictEqual(r.status, 1, r.stderr);
        assert.deepStrictEqual(findings(r).map((f) => [f.code, f.path]), [['list-bad', `build.${d.build}.json`]]);
        assert.match(findings(r)[0].detail, /chunk sizes do not add up: a\.bin/);
    }
});

test('a .n that is missing, not a number, or the wrong number is length-bad and the chunk is not condemned', async () => {
    const ways = [
        ['deleted', (file) => fs.rmSync(file), /missing/],
        ['holding 12abc', (file) => fs.writeFileSync(file, '12abc'), /not a number/],
        ['holding a newline after the number', (file) => fs.writeFileSync(file, '3000\n'), /not a number/],
        ['holding the wrong number', (file) => fs.writeFileSync(file, '3001'), /3001/],
    ];
    for (const [name, damage, why] of ways) {
        const d = await depot();
        damage(lengthFile(d.chunks[1]));
        for (const args of [[], ['--quick']]) {
            const r = scan(d.dir, ...args);
            assert.strictEqual(r.status, 1, `${name} ${args}: ${r.stderr}`);
            assert.deepStrictEqual(findings(r).map((f) => [f.code, f.path, f.hash, f.fix, f.hides]),
                [['length-bad', d.rel(lengthFile(d.chunks[1])), d.chunks[1].hash, 'rewrite-n', false]], `${name} ${args}`);
            assert.match(findings(r)[0].detail, why, `${name} ${args}`);
        }
    }
});

test('the length of a last chunk is what is left of the file, and a .n of a full chunk does not fit it', async () => {
    const big = Buffer.concat([Buffer.alloc(CHUNK_SIZE, 'a'), Buffer.from('tail')]);
    const d = await depot([{ path: 'big.bin', data: big, zstd: true }]);
    assert.strictEqual(d.chunks.length, 2);
    for (const args of [[], ['--quick']]) assert.strictEqual(scan(d.dir, ...args).status, 0, String(args));
    fs.writeFileSync(lengthFile(d.chunks[1]), String(CHUNK_SIZE));
    for (const args of [[], ['--quick']]) {
        const r = scan(d.dir, ...args);
        assert.deepStrictEqual(findings(r).map((f) => [f.code, f.hash]), [['length-bad', d.chunks[1].hash]], String(args));
    }
});

test('only a bad frame makes a chunk corrupt: any other unpack error leaves the game alone', async () => {
    const zeros = zlib.zstdCompressSync(Buffer.alloc(3000, 'p'));
    const real = {};
    for (const [name, input, options] of [
        ['wrong magic', Buffer.concat([Buffer.from([0xff]), zeros.subarray(1)]), {}],
        ['cut short', zeros.subarray(0, zeros.length - 3), {}],
        ['too large', zlib.zstdCompressSync(Buffer.alloc(CHUNK_SIZE + 1)), { maxOutputLength: CHUNK_SIZE }],
    ]) {
        const e = await new Promise((resolve) => zlib.zstdDecompress(input, options, (err) => resolve(err)));
        assert.ok(e, `${name} unpacks`);
        real[name] = e.code;
        assert.strictEqual(isBadFrame(e), true, `${name}: ${e.code}`);
    }
    assert.deepStrictEqual(real, { 'wrong magic': 'ZSTD_error_prefix_unknown', 'cut short': 'Z_BUF_ERROR', 'too large': 'ERR_BUFFER_TOO_LARGE' });
    for (const code of ['ERR_MEMORY_ALLOCATION_FAILED', 'ZSTD_error_memory_allocation', 'ZSTD_error_workSpace_tooSmall', 'ENOMEM', 'EMFILE', undefined])
        assert.strictEqual(isBadFrame(Object.assign(new Error('x'), { code })), false, String(code));
    assert.strictEqual(isBadFrame(new TypeError('x')), false);
    assert.strictEqual(isBadFrame(undefined), false);

    const d = await depot();
    const db = openDb(d.dir, { write: false });
    let row;
    try { [row] = listGames(db); } finally { db.close(); }
    const ctx = { dataDir: d.dir, locations: mainOnly(d.dir), depotDir: (appid) => path.join(d.dir, 'depots', appid), shared: new Set() };
    const failing = (code) => async () => { throw Object.assign(new Error('boom'), { code }); };
    for (const code of ['ERR_MEMORY_ALLOCATION_FAILED', 'ZSTD_error_memory_allocation', undefined]) {
        const r = await scanResult(ctx, row, { unpack: failing(code) });
        assert.deepStrictEqual(r.findings.map((f) => [f.code, f.fix, f.hides, f.hash, f.path]),
            [['chunk-unreadable', 'none', false, d.chunks[1].hash, d.rel(d.chunks[1].file)]], String(code));
        assert.match(r.findings[0].detail, new RegExp(code ?? 'boom'));
        assert.deepStrictEqual([r.badChunks, r.badBytes, r.affected], [0, 0, []]);
    }
    const r = await scanResult(ctx, row, { unpack: failing('ZSTD_error_corruption_detected') });
    assert.deepStrictEqual(r.findings.map((f) => [f.code, f.fix, f.hides]), [['chunk-corrupt', 'quarantine', true]]);
    assert.match(r.findings[0].detail, /ZSTD_error_corruption_detected/);
    assert.strictEqual(r.badChunks, 1);
});

// Compressible text, as game data is: a bit flipped in the body makes the decoder fail with codes a flip in the magic never shows.
const TEXT = Buffer.from(Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\n'));

function flipBits(file, offset, mask) {
    const data = fs.readFileSync(file);
    data[offset] ^= mask;
    fs.writeFileSync(file, data);
}

test('every way a flipped byte can fail the decoder is a bad frame, whatever the code', async () => {
    const frame = zlib.zstdCompressSync(TEXT);
    const failures = new Map();
    for (const mask of [0x01, 0x80, 0xff]) {
        for (let i = 0; i < frame.length; i++) {
            const damaged = Buffer.from(frame);
            damaged[i] ^= mask;
            try { zlib.zstdDecompressSync(damaged, { maxOutputLength: CHUNK_SIZE }); }
            catch (e) {
                assert.strictEqual(isBadFrame(e), true, `byte ${i} ^ ${mask}: ${e.code} ${e.message}`);
                failures.set(e.code, (failures.get(e.code) ?? 0) + 1);
            }
        }
    }
    assert.ok(failures.size >= 3, JSON.stringify([...failures]));
    assert.ok(failures.has('ZSTD_error_dstSize_tooSmall'), JSON.stringify([...failures]));

    const damaged = Buffer.from(frame);
    damaged[5] ^= 0x80;
    const e = await new Promise((resolve) => zlib.zstdDecompress(damaged, { maxOutputLength: CHUNK_SIZE }, (err) => resolve(err)));
    assert.strictEqual(e?.code, 'ZSTD_error_dstSize_tooSmall');
    assert.strictEqual(isBadFrame(e), true);
});

test('a chunk with one bad bit in its body is chunk-corrupt, not unreadable', async () => {
    const d = await depot([{ path: 'text.txt', data: TEXT, zstd: true }]);
    flipBits(d.chunks[0].file, 5, 0x80);
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(findings(r).map((f) => [f.code, f.path, f.hash, f.fix, f.hides]),
        [['chunk-corrupt', d.rel(d.chunks[0].file), d.chunks[0].hash, 'quarantine', true]]);
    assert.match(findings(r)[0].detail, /ZSTD_error_dstSize_tooSmall/);
    assert.match(fs.readFileSync(done(r).report, 'utf8'), /1 of 1 chunks bad .*affects: text\.txt/);
});

test('a chunk that unpacks to more than a chunk is corrupt even when its name is the hash of what it unpacks to', async () => {
    const plain = Buffer.alloc(CHUNK_SIZE + 1024 * 1024);
    const hash = sha(plain);
    const packed = zlib.zstdCompressSync(plain);
    const text = JSON.stringify({ v: 1, chunk_size: CHUNK_SIZE, dirs: [], files: [{ path: 'big.bin', size: 5, chunks: [[hash, packed.length, 1]] }] });
    const d = await handmade(text, { [`${hash}.z`]: packed, [`${hash}.n`]: String(plain.length) }, [5, packed.length]);
    const r = scan(d.dir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(findings(r).map((f) => [f.code, f.path, f.hash, f.fix, f.hides]),
        [['chunk-corrupt', `chunks/${hash.slice(0, 2)}/${hash}.z`, hash, 'quarantine', true]]);
    assert.match(findings(r)[0].detail, /ERR_BUFFER_TOO_LARGE/);
});

test('install_size or file_size that differ from the list are sizes', async () => {
    for (const column of ['install_size', 'file_size']) {
        const d = await depot(FILES, (db) => db.prepare(`UPDATE depots SET ${column}=? WHERE appid=?`).run(1, APPID));
        const r = scan(d.dir);
        assert.strictEqual(r.status, 1, r.stderr);
        assert.deepStrictEqual(findings(r).map((f) => [f.code, f.path, f.fix, f.hides]), [['sizes', undefined, 'set-sizes', false]]);
        assert.match(findings(r)[0].detail, new RegExp(column));
    }
    const d = await depot();
    assert.strictEqual(scan(d.dir).status, 0);
});

test('sizes come from the list: a deleted chunk is chunk-missing and nothing else', async () => {
    const d = await depot();
    fs.rmSync(d.chunks[1].file);
    assert.deepStrictEqual(codes(scan(d.dir)), ['chunk-missing']);
});

test('a chunk used by two files is one finding, and both files are affected', async () => {
    const d = await depot([
        { path: 'a/one.bin', data: 'shared bytes' },
        { path: 'b/two.bin', data: 'shared bytes' },
        { path: 'c/other.bin', data: 'other bytes' },
    ]);
    assert.strictEqual(d.chunks.length, 2);
    flipByte(d.chunks[0].file);
    const r = scan(d.dir);
    assert.deepStrictEqual(codes(r), ['chunk-corrupt']);
    const text = fs.readFileSync(done(r).report, 'utf8');
    assert.match(text, /1 of 2 chunks bad .*affects: a\/one\.bin, b\/two\.bin\n/);
    assert.ok(!text.includes('c/other.bin'));
});

test('scanning twice leaves the data folder byte-identical', async () => {
    const d = await depot();
    flipByte(d.chunks[2].file);
    fs.rmSync(path.join(d.depotDir, 'chunks', d.chunks[1].hash.slice(0, 2), `${d.chunks[1].hash}.n`));
    const before = tree(d.dir);
    for (let i = 0; i < 2; i++) {
        assert.strictEqual(scan(d.dir).status, 1);
        assert.strictEqual(scan(d.dir, '--quick').status, 1);
        assert.deepStrictEqual(tree(d.dir), before);
    }
    assert.ok(fs.readdirSync(path.join(d.dir, 'logs')).some((n) => n.startsWith('verify-')));
});

test('when the logs folder cannot be made the scan still runs and says the report was not written', async () => {
    const d = await depot();
    fs.rmSync(path.join(d.dir, 'logs'), { recursive: true, force: true });
    fs.writeFileSync(path.join(d.dir, 'logs'), 'a file where the folder should be');
    const r = scan(d.dir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stderr, /report/i);
    assert.strictEqual(done(r).report, null);
});

test('--app picks games case-insensitively, may repeat, and an unknown App ID cannot run', async () => {
    const s = await startServer();
    try {
        await makeGame(s, 'Game_One', [{ path: 'a.txt', data: 'one' }]);
        await makeGame(s, 'game_two', [{ path: 'b.txt', data: 'two' }]);
        const two = await makeGame(s, 'GAME_THREE', [{ path: 'c.txt', data: 'three' }]);
        fs.rmSync(two.chunks[0].file);
    } finally { await s.close(); }
    const names = (r) => r.lines.filter((l) => l.t === 'depot').map((l) => l.appid);

    const all = scan(s.dataDir);
    assert.deepStrictEqual(names(all), ['Game_One', 'GAME_THREE', 'game_two']);
    assert.deepStrictEqual(findings(all).map((f) => f.appid), ['GAME_THREE']);
    assert.strictEqual(all.lines[0].total, 3);

    const one = scan(s.dataDir, '--app', 'GAME_ONE');
    assert.strictEqual(one.status, 0, one.stderr);
    assert.deepStrictEqual(names(one), ['Game_One']);
    assert.strictEqual(one.lines[0].total, 1);

    const bad = scan(s.dataDir, '--app', 'game_three');
    assert.strictEqual(bad.status, 1, bad.stderr);
    assert.deepStrictEqual(names(bad), ['GAME_THREE']);

    const several = scan(s.dataDir, '--app', 'game_one', '--app', 'GAME_TWO');
    assert.strictEqual(several.status, 0, several.stderr);
    assert.deepStrictEqual(names(several), ['Game_One', 'game_two']);
    const spread = scan(s.dataDir, '--app', 'game_one', 'game_two');
    assert.deepStrictEqual(names(spread), ['Game_One', 'game_two']);

    const none = scan(s.dataDir, '--app', 'game_one', '--app', 'nope');
    assert.strictEqual(none.status, 2);
    assert.match(none.stderr, /nope/);
    assert.deepStrictEqual(none.lines.map((l) => l.t), ['error', 'done']);
    assert.deepStrictEqual(done(none), { t: 'done', code: 2 });
});

test('a build with zero files is clean and progress is never NaN', async () => {
    const d = await depot([]);
    const r = scan(d.dir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(findings(r), []);
    assert.strictEqual(done(r).clean, 1);
    assert.strictEqual(r.lines.filter((x) => x.t === 'progress').length, 0);
    const some = scan((await depot()).dir);
    for (const l of some.lines.filter((x) => x.t === 'progress')) {
        assert.ok(Number.isInteger(l.done) && Number.isInteger(l.total) && l.total === 3 && l.done <= 3, JSON.stringify(l));
    }
});

test('scan works next to a running server', async () => {
    const s = await startServer();
    try {
        const game = await makeGame(s, APPID, FILES);
        let r = scan(s.dataDir);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.deepStrictEqual(findings(r), []);
        flipByte(game.chunks[2].file);
        r = scan(s.dataDir);
        assert.strictEqual(r.status, 1, r.stderr);
        assert.deepStrictEqual(codes(r), ['chunk-corrupt']);
    } finally { await s.close(); }
});

test('an App ID that is not safe in a path is reported, never followed', async () => {
    const s = await startServer();
    const evil = ['../outside', '..', 'a/b', 'a\\b', 'aux', 'x y', ''];
    try {
        await makeGame(s, APPID, FILES);
        const decoy = path.join(s.dataDir, 'outside');
        fs.mkdirSync(decoy);
        const build = 'b'.repeat(64);
        fs.writeFileSync(path.join(decoy, `build.${build}.json`), 'decoy');
        const insert = s.srv.db.prepare('INSERT INTO depots (appid,name,version,build_id) VALUES (?,?,?,?)');
        for (const appid of evil) insert.run(appid, 'Evil', '1', build);
    } finally { await s.close(); }
    const before = tree(s.dataDir);
    const r = scan(s.dataDir);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.deepStrictEqual(findings(r).map((f) => [f.code, f.appid, f.fix, f.hides, f.path]), evil.map((appid) => ['appid-bad', appid, 'none', false, undefined]).sort((a, b) => a[1].toLowerCase() < b[1].toLowerCase() ? -1 : 1));
    assert.deepStrictEqual(done(r).checked, evil.length + 1);
    assert.deepStrictEqual(tree(s.dataDir), before);
    const listed = runTool('verify-depots', ['list', '--ndjson', '--data', s.dataDir]);
    assert.strictEqual(listed.status, 0, listed.stderr);
    assert.deepStrictEqual([...new Set(listed.lines.filter((l) => l.t === 'game' && l.appid !== APPID).map((l) => l.kind))], ['none']);
});

test('safeAppid is the server rule, and refuses names Windows treats as devices', () => {
    for (const v of ['2020860', 'Game_1', 'a-b', 'A', '..', '../x', 'a b', 'a.b', '', 'a/b', 'a\\b', 'é', 5, null, undefined, 'a\n'])
        assert.strictEqual(format.safeAppid(v), safeAppid(v), JSON.stringify(v));
    for (const v of ['con', 'NUL', 'com1', 'LPT9', 'aux', 'prn']) assert.strictEqual(format.safeAppid(v), false, v);
});

test('--workers must be a whole number from 1 to 64, and the result does not depend on it', async () => {
    const d = await depot();
    flipByte(d.chunks[1].file);
    fs.truncateSync(d.chunks[2].file, 2);
    const base = findings(scan(d.dir));
    assert.deepStrictEqual(base.map((f) => f.code), ['chunk-corrupt', 'chunk-size']);
    for (const n of ['1', '3', '64']) assert.deepStrictEqual(findings(scan(d.dir, '--workers', n)), base, n);
    for (const n of ['0', '-1', '1.5', 'abc', '65', '']) {
        const r = runTool('verify-depots', ['scan', '--data', d.dir, '--workers', n]);
        assert.strictEqual(r.status, 2, n);
        assert.strictEqual(r.stdout, '', n);
        assert.match(r.stderr, /workers/, n);
    }
});

test('flags are per command: list takes no scan flags, scan needs its values', () => {
    const root = tmp('nowhere');
    try {
        const nowhere = path.join(root, 'x');
        for (const flag of [['--quick'], ['--json', 'x'], ['--app', '1'], ['--workers', '2']]) {
            const r = runTool('verify-depots', ['list', '--data', nowhere, ...flag]);
            assert.strictEqual(r.status, 2, String(flag));
            assert.match(r.stderr, /usage/i);
        }
        for (const args of [['extra'], ['--bogus'], ['--json'], ['--app'], ['--app', '--quick']]) {
            const r = runTool('verify-depots', ['scan', '--data', nowhere, ...args]);
            assert.strictEqual(r.status, 2, String(args));
            assert.strictEqual(r.stdout, '', String(args));
        }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('text mode: one line per depot, the report on stdout, nothing but JSON in ndjson mode', async () => {
    const d = await depot();
    flipByte(d.chunks[2].file);
    const text = runTool('verify-depots', ['scan', '--data', d.dir]);
    assert.strictEqual(text.status, 1, text.stderr);
    assert.match(text.stdout, new RegExp(`^1/1 +${APPID} +Rush Rally 3`, 'm'));
    assert.match(text.stdout, /1 of 3 chunks bad .*affects: data\/level2\.pak/);
    assert.match(text.stdout, /Checked 1 game: 0 clean, 1 with problems/);
    assert.doesNotMatch(text.stdout, /^\{/m);

    const json = scan(d.dir);
    assert.strictEqual(json.stdout.split(/\r?\n/).filter(Boolean).length, json.lines.length);
    assert.match(json.stderr, /affects: data\/level2\.pak/);
});

test('--json writes the report as JSON where asked', async () => {
    const d = await depot();
    flipByte(d.chunks[2].file);
    const root = tmp('json');
    try {
        const out = path.join(root, 'report.json');
        const r = scan(d.dir, '--json', out);
        assert.strictEqual(r.status, 1, r.stderr);
        const report = JSON.parse(fs.readFileSync(out, 'utf8'));
        assert.deepStrictEqual(report.summary, { checked: 1, clean: 0, problems: 1, quarantinedBytes: 0 });
        assert.strictEqual(report.games.length, 1);
        assert.deepStrictEqual(report.games[0].affected, ['data/level2.pak']);
        assert.deepStrictEqual(report.games[0].findings, findings(r).map(({ t, ...f }) => f));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const game = (extra) => ({ appid: '2020860', name: 'Rush Rally 3', is_active: 0, build_id: 'a'.repeat(64), rar_filename: '', sha256: null, file_size: 0, install_size: 0, ...extra });
const bad = (code, extra) => ({ code, appid: '2020860', detail: 'd', fix: 'quarantine', hides: true, ...extra });
const summary = { checked: 41, clean: 38, problems: 3, quarantinedBytes: 0 };

test('report: the block of a hidden game, as in the design', () => {
    const text = textReport([{
        game: game(), findings: [bad('chunk-corrupt')], chunks: 412, badChunks: 3, badBytes: 24 * 1024 * 1024,
        affected: ['Data/level3.pak', 'Data/level4.pak'],
    }], summary);
    assert.strictEqual(text, [
        '2020860  Rush Rally 3   HIDDEN, re-upload needed',
        '  3 of 412 chunks bad (24.0 MB), affects: Data/level3.pak, Data/level4.pak',
        '  admin client: upload the same game folder again, then Publish.',
        '',
        'Checked 41 games: 38 clean, 3 with problems.',
        '',
    ].join('\n'));
});

test('report: an active game is not yet hidden, so the report does not say it is', () => {
    const text = textReport([{ game: game({ is_active: 1 }), findings: [bad('chunk-missing')], chunks: 3, badChunks: 1, badBytes: 5, affected: ['a'] }], summary);
    assert.match(text, /^2020860  Rush Rally 3   re-upload needed \(repair hides it\)\n/);
    assert.doesNotMatch(text, /HIDDEN/);
});

test('report: 20 affected files are named, the rest only counted', () => {
    const affected = Array.from({ length: 25 }, (_, i) => `f${i}.pak`);
    const text = textReport([{ game: game(), findings: [bad('chunk-missing')], chunks: 100, badChunks: 25, badBytes: 1, affected }], summary);
    const line = text.split('\n')[1];
    assert.ok(line.endsWith(`${affected.slice(0, 20).join(', ')} and 5 more`), line);
    assert.ok(!text.includes('f20.pak'));
    const exactly = textReport([{ game: game(), findings: [bad('chunk-missing')], chunks: 100, badChunks: 20, badBytes: 1, affected: affected.slice(0, 20) }], summary);
    assert.ok(!/more/.test(exactly), exactly);
});

test('report: list and cleanup findings, and a game that is only fixable', () => {
    const text = textReport([
        { game: game(), findings: [bad('list-missing', { detail: 'the file list is missing', path: 'build.x.json' })], chunks: 0, badChunks: 0, badBytes: 0, affected: [] },
        { game: game({ appid: '77', name: 'Fixable' }), findings: [bad('length-bad', { detail: '4f.n says 5', fix: 'rewrite-n', hides: false }), bad('sizes', { detail: 'install_size 1', fix: 'set-sizes', hides: false })], chunks: 2, badChunks: 0, badBytes: 0, affected: [] },
    ], { checked: 2, clean: 0, problems: 2, quarantinedBytes: 2048 });
    assert.match(text, /^2020860  Rush Rally 3   HIDDEN, re-upload needed\n  list-missing: the file list is missing\n  admin client:/);
    assert.match(text, /\n77  Fixable   PROBLEMS\n  length-bad: 4f\.n says 5\n  sizes: install_size 1\n/);
    assert.ok(!text.includes('chunks bad'));
    assert.match(text, /Checked 2 games: 0 clean, 2 with problems, 2\.0 KB quarantined\.\n$/);
});

test('report: nothing wrong is one line, and the JSON keeps every field', () => {
    assert.strictEqual(textReport([], { checked: 0, clean: 0, problems: 0, quarantinedBytes: 0 }), 'Checked 0 games: 0 clean, 0 with problems.\n');
    assert.strictEqual(textReport([], { checked: 1, clean: 1, problems: 0, quarantinedBytes: 0 }), 'Checked 1 game: 1 clean, 0 with problems.\n');
    const r = { game: game(), findings: [bad('chunk-corrupt', { path: 'chunks/aa/x.r', hash: 'b'.repeat(64) })], chunks: 3, badChunks: 1, badBytes: 9, affected: ['a/b'] };
    const parsed = JSON.parse(jsonReport([r], summary));
    assert.deepStrictEqual(parsed, {
        v: 1, summary,
        games: [{ appid: '2020860', name: 'Rush Rally 3', active: false, chunks: 3, badChunks: 1, badBytes: 9, affected: ['a/b'], findings: r.findings }],
    });
});

test('two runs in the same second leave two report files, and done.report names the file each one wrote', async () => {
    const s = await startServer();
    const frozen = path.join(tmp('frozen'), 'frozen-date.js');
    try {
        await makeGame(s, APPID, [{ path: 'a.txt', data: 'hello' }]);
        fs.writeFileSync(frozen, "const Real = Date;\nglobal.Date = class extends Real { constructor(...a) { super(...(a.length ? a : [Date.UTC(2026, 0, 2, 3, 4, 5)])); } };\n");
        const env = { NODE_OPTIONS: `--require "${frozen.replace(/\\/g, '/')}"` };
        const runs = [1, 2, 3].map(() => runTool('verify-depots', ['scan', '--ndjson', '--quick', '--data', s.dataDir], { env }));
        const reports = runs.map((r) => { assert.strictEqual(r.status, 0, r.stderr); return done(r).report; });
        assert.deepStrictEqual(reports.map((p) => path.basename(p)), ['verify-20260102-030405.txt', 'verify-20260102-030405-1.txt', 'verify-20260102-030405-2.txt']);
        for (const p of reports) assert.ok(fs.existsSync(p), p);
    } finally {
        fs.rmSync(path.dirname(frozen), { recursive: true, force: true });
        await s.close();
    }
});
