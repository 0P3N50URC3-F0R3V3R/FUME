'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const format = require('../tools/lib/format');
const { bundle } = require('../tools/bundle');
const builds = require('../src/builds');
const depotfiles = require('../src/depotfiles');
const { startServer, makeGame, flipByte, runTool } = require('./helpers/depots');

const { CHUNK_SIZE, MAX_FILES, MAX_DEPTH } = format;
const HASH = 'a'.repeat(64);
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `fume-${name}-`));

const file = (p, size = 5, chunks = [[HASH, size, 0]]) => ({ path: p, size, chunks });
const list = (files, extra) => ({ v: 1, chunk_size: CHUNK_SIZE, dirs: [], files, ...extra });

const cases = [
    ['valid', list([file('Game/a.txt'), file('Game/b.bin', CHUNK_SIZE + 1, [[HASH, CHUNK_SIZE, 1], ['b'.repeat(64), 1, 0]]), file('zero', 0, [])], { dirs: ['Empty/Folder'] }), null],
    ['null', null, /not an object/],
    ['array', [], /not an object/],
    ['string', 'x', /not an object/],
    ['version', list([], { v: 2 }), /unknown version/],
    ['chunk size', list([], { chunk_size: 1024 }), /wrong chunk_size/],
    ['dirs not array', list([], { dirs: {} }), /dirs is not an array/],
    ['files not array', list([], { files: 'x' }), /files is not an array/],
    ['too many dirs', list([], { dirs: new Array(MAX_FILES + 1).fill('d') }), /too many dirs/],
    ['too many files', list(new Array(MAX_FILES + 1).fill(null)), /too many files/],
    ['path not a string', list([file(5)]), /path is not allowed/],
    ['path with backslash', list([file('a\\b')]), /path is not allowed/],
    ['path with colon', list([file('C:/x')]), /path is not allowed/],
    ['path with star', list([file('a*b')]), /path is not allowed/],
    ['dir with colon', list([], { dirs: ['a:b'] }), /path is not allowed/],
    ['dot dot', list([file('a/../b')]), /path is not allowed/],
    ['leading slash', list([file('/a')]), /path is not allowed/],
    ['device name', list([file('con.txt')]), /path is not allowed/],
    ['too deep', list([file(Array(MAX_DEPTH + 1).fill('d').join('/'))]), /path is too deep/],
    ['file under file', list([file('a'), file('a/b')]), /both a file and a folder/],
    ['dir over file', list([file('a')], { dirs: ['a'] }), /both a file and a folder/],
    ['file over dir', list([file('a')], { dirs: ['A/b'] }), /both a file and a folder/],
    ['duplicate', list([file('a'), file('a')]), /duplicate path/],
    ['duplicate by case', list([file('Ab'), file('aB')]), /duplicate path/],
    ['file not object', list([5]), /file is not an object/],
    ['negative size', list([file('a', -1, [])]), /bad size/],
    ['fractional size', list([file('a', 1.5)]), /bad size/],
    ['chunks not array', list([file('a', 5, 'x')]), /chunks is not an array/],
    ['chunk count', list([file('a', CHUNK_SIZE + 1)]), /wrong chunk count/],
    ['chunk not a triple', list([file('a', 5, [[HASH, 5]])]), /bad chunk:/],
    ['bad hash', list([file('a', 5, [['A'.repeat(64), 5, 0]])]), /bad chunk hash/],
    ['stored size zero', list([file('a', 5, [[HASH, 0, 0]])]), /bad chunk stored size/],
    ['stored size too big', list([file('a', 5, [[HASH, CHUNK_SIZE + 1, 0]])]), /bad chunk stored size/],
    ['zstd flag', list([file('a', 5, [[HASH, 5, 2]])]), /bad chunk zstd flag/],
];

test('listError parity: the copy answers like the server for every branch', () => {
    assert.ok(cases.length >= 25);
    for (const [name, value, expected] of cases) {
        const server = builds.listError(value);
        if (expected) assert.match(server, expected, `${name}: the case misses its branch`);
        else assert.strictEqual(server, null, name);
        assert.strictEqual(format.listError(value), server, name);
    }
});

test('badSegments and the constants match the server', () => {
    for (const p of ['a/b', 'a//b', '/a', 'a/', 'a/..', 'a/b.', 'a/b ', 'con', 'NUL.txt', 'com1', 'com\u00b9.x', 'a:b', 'a\tb', 'a\\b', 'x/aux /y', 'Game/lpt9.cfg'])
        assert.strictEqual(format.badSegments(p), depotfiles.badSegments(p), JSON.stringify(p));
    assert.deepStrictEqual([CHUNK_SIZE, MAX_FILES, MAX_DEPTH, format.MAX_LIST_BYTES], [8 * 1024 * 1024, 200000, 64, 64 * 1024 * 1024]);
});

test('hash helpers', () => {
    assert.strictEqual(format.sha256(Buffer.from('abc')), sha(Buffer.from('abc')));
    assert.ok(format.isHash(HASH));
    for (const v of [HASH.toUpperCase(), 'a'.repeat(63), 'a'.repeat(65), `${'a'.repeat(63)}g`, 5, null, undefined])
        assert.strictEqual(format.isHash(v), false, String(v));
});

test('path helpers', () => {
    const d = path.join('x', 'depots', '730');
    const h = 'ab' + 'c'.repeat(62);
    assert.strictEqual(format.chunkName(h, 1), `${h}.z`);
    assert.strictEqual(format.chunkName(h, 0), `${h}.r`);
    assert.strictEqual(format.chunkPath(d, h, 1), path.join(d, 'chunks', 'ab', `${h}.z`));
    assert.strictEqual(format.chunkPath(d, h, 0), path.join(d, 'chunks', 'ab', `${h}.r`));
    assert.strictEqual(format.lengthPath(d, h), path.join(d, 'chunks', 'ab', `${h}.n`));
    assert.strictEqual(format.listPath(d, HASH), path.join(d, `build.${HASH}.json`));
    assert.strictEqual(format.metaPath(d, '730'), path.join(d, 'depot.730.json'));
    for (const name of [`build.${HASH}.json`, `build.${HASH}.json.0123456789ab.tmp`]) assert.ok(format.OLD_LIST.test(name), name);
    for (const name of [`build.${HASH}.json.tmp`, `build.${HASH.toUpperCase()}.json`, 'build.json', `xbuild.${HASH}.json`]) assert.ok(!format.OLD_LIST.test(name), name);
});

const TOY_ENTRY = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const zlib = require('node:zlib');
const format = require('./lib/format');
const { describe } = require('./lib/summary.js');

const depot = process.argv[2];
const name = fs.readdirSync(depot).find((n) => format.OLD_LIST.test(n));
const list = JSON.parse(fs.readFileSync(format.listPath(depot, name.split('.')[1]), 'utf8'));
let bad = 0;
for (const f of list.files) {
    for (const [hash, , zstd] of f.chunks) {
        const data = fs.readFileSync(format.chunkPath(depot, hash, zstd));
        if (format.sha256(zstd ? zlib.zstdDecompressSync(data) : data) !== hash) { bad++; console.error(f.path + ': chunk ' + hash + ' is damaged'); }
    }
}
console.log(describe(list, bad));
process.exit(bad ? 2 : 0);
`;
const TOY_SUMMARY = `'use strict';
const { CHUNK_SIZE } = require('./format');
exports.describe = (list, bad) => list.files.length + ' files checked, ' + bad + ' failed (chunk size ' + CHUNK_SIZE + ')';
`;

test('bundle: the single script behaves like its entry', async () => {
    const s = await startServer();
    const source = tmp('toy');
    const out = tmp('bundled');
    try {
        const made = await makeGame(s, 'toygame', [
            { path: 'a.txt', data: 'hello' },
            { path: 'sub/b.bin', data: Buffer.alloc(5000, 'x'), zstd: true },
        ]);
        const depot = path.join(s.dataDir, 'depots', 'toygame');
        fs.mkdirSync(path.join(source, 'lib'));
        fs.writeFileSync(path.join(source, 'entry.js'), TOY_ENTRY);
        fs.writeFileSync(path.join(source, 'lib', 'summary.js'), TOY_SUMMARY);
        fs.copyFileSync(path.join(__dirname, '..', 'tools', 'lib', 'format.js'), path.join(source, 'lib', 'format.js'));

        const script = bundle(path.join(source, 'entry.js'));
        assert.ok(!script.startsWith('#!'));
        const bundled = path.join(out, 'toy.js');
        fs.writeFileSync(bundled, script);

        const run = (file) => { const r = spawnSync(process.execPath, [file, depot, '--check'], { encoding: 'utf8' }); return [r.status, r.stdout, r.stderr]; };
        const before = run(path.join(source, 'entry.js'));
        assert.deepStrictEqual(before.slice(0, 2), [0, '2 files checked, 0 failed (chunk size 8388608)\n']);

        flipByte(made.chunks.find((c) => c.zstd === 0).file);
        const damaged = run(path.join(source, 'entry.js'));
        assert.strictEqual(damaged[0], 2);
        assert.match(damaged[2], /a\.txt: chunk .* is damaged/);

        fs.rmSync(source, { recursive: true, force: true });
        assert.deepStrictEqual(run(bundled), damaged);
    } finally {
        fs.rmSync(source, { recursive: true, force: true });
        fs.rmSync(out, { recursive: true, force: true });
        await s.close();
    }
});

test('bundle: a ../ require and a cycle between two modules work as in the sources', () => {
    const dir = tmp('toycycle');
    try {
        fs.mkdirSync(path.join(dir, 'lib'));
        fs.writeFileSync(path.join(dir, 'shared.js'), "exports.word = 'shared';\n");
        fs.writeFileSync(path.join(dir, 'lib', 'a.js'), "const b = require('./b');\nconst { word } = require('../shared');\nexports.name = 'a';\nexports.say = () => word + ' ' + b.name + ' ' + b.peer();\n");
        fs.writeFileSync(path.join(dir, 'lib', 'b.js'), "const a = require('./a');\nexports.name = 'b';\nexports.peer = () => a.name;\n");
        fs.writeFileSync(path.join(dir, 'entry.js'), "'use strict';\nconsole.log(require('./lib/a').say());\n");
        const bundled = path.join(dir, 'out.js');
        fs.writeFileSync(bundled, bundle(path.join(dir, 'entry.js')));
        const run = (file) => spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 30000 });
        const expected = run(path.join(dir, 'entry.js'));
        assert.strictEqual(expected.stdout, 'shared b a\n', expected.stderr);
        fs.rmSync(path.join(dir, 'lib'), { recursive: true });
        fs.rmSync(path.join(dir, 'shared.js'));
        const got = run(bundled);
        assert.deepStrictEqual([got.status, got.stdout], [0, 'shared b a\n'], got.stderr);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('bundle: a relative require that resolves nowhere is an error at bundle time', () => {
    const dir = tmp('toybad');
    try {
        fs.writeFileSync(path.join(dir, 'entry.js'), "'use strict';\nrequire('./nothing');\n");
        assert.throws(() => bundle(path.join(dir, 'entry.js')), /nothing/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('makeGame uploads through the server and runTool reads NDJSON', async () => {
    const s = await startServer();
    try {
        const big = Buffer.alloc(CHUNK_SIZE + 10, 7);
        const made = await makeGame(s, 'fixture', [
            { path: 'one.txt', data: 'one' },
            { path: 'big.bin', data: big, zstd: true },
            { path: 'dup.txt', data: 'one' },
            { path: 'zero.txt', data: '' },
        ]);
        assert.match(made.build, /^[0-9a-f]{64}$/);
        assert.strictEqual(made.chunks.length, 3);
        for (const c of made.chunks) {
            assert.ok(c.file.endsWith(`${c.hash}.${c.zstd ? 'z' : 'r'}`), c.file);
            assert.ok(fs.statSync(c.file).size > 0);
        }
        const row = s.srv.db.prepare('SELECT build_id, install_size FROM depots WHERE appid=?').get('fixture');
        assert.deepStrictEqual([row.build_id, row.install_size], [made.build, 3 + big.length + 3]);
        const served = await (await fetch(`${s.base}/api.php?action=filelist&appid=fixture`)).arrayBuffer();
        assert.strictEqual(sha(Buffer.from(served)), made.build);

        const zipped = made.chunks.find((c) => c.zstd === 1);
        assert.ok(zlib.zstdDecompressSync(fs.readFileSync(zipped.file)).length <= CHUNK_SIZE);
        const target = made.chunks.find((c) => c.zstd === 0).file;
        const original = fs.readFileSync(target);
        flipByte(target, 1);
        const flipped = fs.readFileSync(target);
        assert.deepStrictEqual([...flipped.keys()].filter((i) => flipped[i] !== original[i]), [1]);

        const r = runTool('extract-depot', [path.join(s.dataDir, 'depots', 'fixture'), '--check']);
        assert.strictEqual(r.status, 2);
        assert.deepStrictEqual(r.lines, []);
        assert.match(r.stdout, /files checked/);
    } finally { await s.close(); }
});

test('makeGame lists a chunk the server already holds with the encoding it kept', async () => {
    const s = await startServer();
    try {
        const first = await makeGame(s, 'kept', [{ path: 'a', data: 'same bytes' }]);
        const second = await makeGame(s, 'kept', [{ path: 'b', data: 'same bytes', zstd: true }, { path: 'c', data: 'new bytes', zstd: true }]);
        assert.deepStrictEqual(second.chunks.map((c) => [c.hash, c.zstd]), [[first.chunks[0].hash, 0], [sha(Buffer.from('new bytes')), 1]]);
        assert.notStrictEqual(second.build, first.build);
    } finally { await s.close(); }
});

test('startServer keeps the data folder after close and can reopen it', async () => {
    const first = await startServer();
    try {
        await makeGame(first, 'again', [{ path: 'a', data: 'a' }]);
    } finally {
        await first.close();
        await first.close();
    }
    assert.ok(fs.existsSync(path.join(first.dataDir, 'fume.db')));
    const second = await startServer(first.dataDir);
    try {
        assert.strictEqual(second.srv.db.prepare('SELECT COUNT(*) AS n FROM depots').get().n, 1);
    } finally { await second.close(); }
});
