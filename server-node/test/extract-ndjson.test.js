'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const { bundle } = require('../tools/bundle');
const { buildSeaExe, seaUnavailable } = require('../tools/build-sea');
const { CHUNK_SIZE } = require('../tools/lib/format');
const { startServer, makeGame, flipByte } = require('./helpers/depots');

const ENTRY = path.join(__dirname, '..', 'tools', 'extract-depot.js');
const lib = () => require('../tools/lib/extract');
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `fume-${name}-`));

const pattern = (size) => {
    const buf = Buffer.alloc(size);
    for (let i = 0; i < size; i++) buf[i] = (i * 31 + (i >> 8)) & 255;
    return buf;
};

const CLEAN = [
    { path: 'game.exe', data: Buffer.from('MZ-game-binary') },
    { path: 'copy.exe', data: Buffer.from('MZ-game-binary') },
    { path: 'data/level1.pak', data: Buffer.alloc(3000, 'p'), zstd: true },
    { path: 'data/deep/er/big.bin', data: pattern(CHUNK_SIZE + 10), zstd: true },
    { path: 'zero.txt', data: Buffer.alloc(0) },
];
const DAMAGED = [
    { path: 'a.txt', data: Buffer.from('one') },
    { path: 'b.txt', data: Buffer.from('two') },
    { path: 'z/c.bin', data: Buffer.alloc(4000, 'z'), zstd: true },
];

let work;
let clean;
let damaged;

before(async () => {
    work = tmp('xn');
    const s = await startServer();
    try {
        const first = await makeGame(s, 'clean', CLEAN);
        clean = { dir: path.join(s.dataDir, 'depots', 'clean'), build: first.build };
        const second = await makeGame(s, 'damaged', DAMAGED);
        damaged = { dir: path.join(s.dataDir, 'depots', 'damaged'), build: second.build };
        for (const data of ['two', Buffer.alloc(4000, 'z')]) flipByte(second.chunks.find((c) => c.hash === sha(Buffer.from(data))).file);
    } finally { await s.close(); }
});

after(() => {
    fs.rmSync(work, { recursive: true, force: true });
});

function exec(file, args) {
    const r = spawnSync(file, args, { encoding: 'utf8', cwd: work, maxBuffer: 256 * 1024 * 1024, timeout: 120000 });
    assert.ifError(r.error);
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const run = (args, script = ENTRY) => exec(process.execPath, [script, ...args]);

// A run with --ndjson: stdout is lines and nothing else, the first is start, the last is done and its code is the exit code.
function lines(r) {
    assert.ok(r.stdout.endsWith('\n'), `stdout is not lines: ${JSON.stringify(r.stdout)}`);
    const found = r.stdout.slice(0, -1).split('\n').map((row) => JSON.parse(row));
    assert.strictEqual(found[0].t, 'start');
    assert.strictEqual(found.at(-1).t, 'done');
    assert.strictEqual(found.at(-1).code, r.status);
    assert.deepStrictEqual(found.filter((l) => l.t === 'start' || l.t === 'done').map((l) => l.t), ['start', 'done']);
    return found;
}

// How many progress lines there are depends on the clock, so runs are compared without them.
function answer(r) {
    const rows = r.stdout.startsWith('{') ? lines(r).filter((l) => l.t !== 'progress') : r.stdout;
    return { status: r.status, stdout: rows, stderr: r.stderr };
}

function tree(root) {
    const found = {};
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p);
            else found[path.relative(root, p).split(path.sep).join('/')] = fs.readFileSync(p);
        }
    };
    walk(root);
    return found;
}

function assertSource(root, files) {
    const got = tree(root);
    assert.deepStrictEqual(Object.keys(got).sort(), files.map((f) => f.path).sort());
    for (const f of files) assert.ok(got[f.path].equals(f.data), `${f.path} differs from the source`);
}

// A depot the server would never write: chunks of raw bytes under a list made by hand.
function handDepot(files, { dirs = [], build = 'a'.repeat(64) } = {}) {
    const dir = tmp('xnh');
    const list = { v: 1, chunk_size: CHUNK_SIZE, dirs, files: [] };
    for (const [name, data] of files) {
        const hash = sha(data);
        fs.mkdirSync(path.join(dir, 'chunks', hash.slice(0, 2)), { recursive: true });
        fs.writeFileSync(path.join(dir, 'chunks', hash.slice(0, 2), `${hash}.r`), data);
        list.files.push({ path: name, size: data.length, chunks: [[hash, data.length, 0]] });
    }
    fs.writeFileSync(path.join(dir, `build.${build}.json`), JSON.stringify(list));
    return dir;
}

const sizeOf = (files) => files.reduce((n, f) => n + f.data.length, 0);
const mb = (files) => (sizeOf(files) / 1048576).toFixed(1);

test('--ndjson --check on a clean depot: only lines on stdout, done is last and says 0', () => {
    const r = run([clean.dir, '--check', '--ndjson']);
    assert.strictEqual(r.status, 0, r.stderr);
    const found = lines(r);
    assert.deepStrictEqual(found[0], { t: 'start', v: 1, tool: 'extract', total: CLEAN.length });
    assert.deepStrictEqual(found.at(-1), { t: 'done', code: 0, files: CLEAN.length, bad: 0, bytes: sizeOf(CLEAN) });
    const middle = found.slice(1, -1);
    assert.ok(middle.length > 0 && middle.every((l) => l.t === 'progress'), JSON.stringify(middle));
    for (const p of middle) {
        assert.deepStrictEqual(Object.keys(p), ['t', 'done', 'total', 'bytes']);
        assert.strictEqual(p.total, CLEAN.length);
        assert.ok(Number.isInteger(p.done) && p.done >= 0 && p.done <= p.total);
        assert.ok(Number.isInteger(p.bytes) && p.bytes >= 0 && p.bytes <= sizeOf(CLEAN));
    }
    assert.deepStrictEqual([middle.at(-1).done, middle.at(-1).bytes], [CLEAN.length, sizeOf(CLEAN)]);
    assert.strictEqual(r.stderr, `build.${clean.build}.json: ${CLEAN.length} files (check only)\n${CLEAN.length} files checked (${mb(CLEAN)} MB), 0 failed\n`);
});

test('a damaged chunk: an error line with the file path, done says 2, the exit code is 2', () => {
    const r = run([damaged.dir, '--check', '--ndjson']);
    assert.strictEqual(r.status, 2);
    const found = lines(r);
    const errors = found.filter((l) => l.t === 'error');
    assert.deepStrictEqual(errors.map((e) => e.path), ['b.txt', 'z/c.bin']);
    assert.match(errors[0].message, /^chunk [0-9a-f]{64} is damaged$/);
    assert.deepStrictEqual(Object.keys(errors[0]), ['t', 'path', 'message']);
    assert.deepStrictEqual(found.at(-1), { t: 'done', code: 2, files: 3, bad: 2, bytes: 3 });
    assert.deepStrictEqual(found.filter((l) => l.t === 'progress').at(-1), { t: 'progress', done: 3, total: 3, bytes: 3 });
    assert.match(r.stderr, /^  b\.txt: chunk [0-9a-f]{64} is damaged$/m);
    assert.match(r.stderr, /^  z\/c\.bin: .+$/m);
});

test('without --ndjson nothing is printed that was not printed before', () => {
    const ok = run([clean.dir, '--check']);
    assert.deepStrictEqual(ok, {
        status: 0,
        stdout: `build.${clean.build}.json: ${CLEAN.length} files (check only)\n${CLEAN.length} files checked (${mb(CLEAN)} MB), 0 failed\n`,
        stderr: '',
    });
    const bad = run([damaged.dir, '--check']);
    assert.strictEqual(bad.status, 2);
    assert.strictEqual(bad.stdout, `build.${damaged.build}.json: 3 files (check only)\n1 files checked (0.0 MB), 2 failed\n`);
    assert.match(bad.stderr, /^  b\.txt: chunk [0-9a-f]{64} is damaged\n  z\/c\.bin: .+\n$/);
});

test('extract writes the files byte for byte, as text and as --ndjson', () => {
    for (const flags of [[], ['--ndjson']]) {
        const out = path.join(work, `out${flags.length}`);
        const r = run([clean.dir, out, ...flags]);
        assert.strictEqual(r.status, 0, r.stderr);
        assertSource(out, CLEAN);
        assert.ok(fs.statSync(path.join(out, 'zero.txt')).size === 0);
        const text = flags.length ? r.stderr : r.stdout;
        assert.strictEqual(text, `build.${clean.build}.json: ${CLEAN.length} files -> ${out}\n${CLEAN.length} files written (${mb(CLEAN)} MB), 0 failed\n`);
        if (flags.length) assert.deepStrictEqual(lines(r).at(-1), { t: 'done', code: 0, files: CLEAN.length, bad: 0, bytes: sizeOf(CLEAN) });
        else assert.strictEqual(r.stderr, '');
    }
});

test('--check with a target folder writes nothing', () => {
    const out = path.join(work, 'check-target');
    const r = run([clean.dir, out, '--check']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /\(check only\)/);
    assert.ok(!fs.existsSync(out));
});

test('a depot that extracts with failures leaves the good files and says which are bad', () => {
    const out = path.join(work, 'out-damaged');
    const r = run([damaged.dir, out, '--ndjson']);
    assert.strictEqual(r.status, 2);
    assert.deepStrictEqual(Object.keys(tree(out)).sort(), ['a.txt', 'b.txt', 'z/c.bin']);
    assert.strictEqual(tree(out)['a.txt'].toString(), 'one');
    assert.deepStrictEqual(lines(r).filter((l) => l.t === 'error').map((e) => e.path), ['b.txt', 'z/c.bin']);
});

test('a path that leaves the target folder is refused: exit 1, nothing outside, an error line without a path', () => {
    for (const bad of ['../evil.txt', 'sub/../../evil.txt', '..\\evil.txt', '/abs.txt', 'C:/win.txt', 'a:b']) {
        const depot = handDepot([['good.txt', Buffer.from('good')], [bad, Buffer.from('evil')]]);
        const parent = tmp('xnp');
        const out = path.join(parent, 'out');
        try {
            const text = run([depot, out]);
            assert.strictEqual(text.status, 1, bad);
            assert.strictEqual(text.stderr, `Error: refusing the path ${bad}\n`);
            assert.strictEqual(fs.readFileSync(path.join(out, 'good.txt'), 'utf8'), 'good', 'files before the refused one are written');

            const json = run([depot, out, '--ndjson']);
            assert.strictEqual(json.status, 1, bad);
            const found = lines(json);
            assert.deepStrictEqual(found.filter((l) => l.t === 'error'), [{ t: 'error', message: `refusing the path ${bad}` }]);
            assert.strictEqual(found.at(-1).code, 1);
            assert.strictEqual(json.stderr.split('\n').filter((l) => l.startsWith('Error: ')).join(), `Error: refusing the path ${bad}`);

            assert.deepStrictEqual(fs.readdirSync(parent), ['out'], `${bad}: nothing is written beside the target`);
            assert.deepStrictEqual(Object.keys(tree(out)), ['good.txt']);
        } finally {
            fs.rmSync(depot, { recursive: true, force: true });
            fs.rmSync(parent, { recursive: true, force: true });
        }
    }
});

test('a list entry whose path is not a string is one failed file (exit 2), not a fatal error', () => {
    const depot = handDepot([['good.txt', Buffer.from('good')]]);
    const parent = tmp('xns');
    try {
        const file = path.join(depot, fs.readdirSync(depot).find((n) => n.startsWith('build.')));
        const list = JSON.parse(fs.readFileSync(file, 'utf8'));
        list.files.unshift({ path: 7, size: 0, chunks: [] });
        fs.writeFileSync(file, JSON.stringify(list));
        const out = path.join(parent, 'out');
        const r = run([depot, out, '--ndjson']);
        assert.strictEqual(r.status, 2, r.stderr);
        const found = lines(r);
        assert.deepStrictEqual(found.filter((l) => l.t === 'error').map((e) => e.path), ['7']);
        assert.deepStrictEqual(found.at(-1), { t: 'done', code: 2, files: 2, bad: 1, bytes: 4 });
        assert.deepStrictEqual(Object.keys(tree(out)), ['good.txt']);
    } finally {
        fs.rmSync(depot, { recursive: true, force: true });
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test('progress.bytes never goes down after a file failed part-way', () => {
    const depot = handDepot([['ok.txt', Buffer.from('ok')]]);
    try {
        const file = path.join(depot, fs.readdirSync(depot).find((n) => n.startsWith('build.')));
        const list = JSON.parse(fs.readFileSync(file, 'utf8'));
        const first = list.files[0].chunks[0];
        list.files.unshift({ path: 'half.bin', size: 99, chunks: [first, ['f'.repeat(64), 1, 0]] });
        fs.writeFileSync(file, JSON.stringify(list));
        const r = run([depot, '--check', '--ndjson']);
        assert.strictEqual(r.status, 2, r.stderr);
        const seen = lines(r).filter((l) => l.t === 'progress').map((l) => l.bytes);
        assert.ok(seen.length > 1 && seen[0] > 0, JSON.stringify(seen));
        assert.deepStrictEqual(seen, [...seen].sort((a, b) => a - b));
    } finally { fs.rmSync(depot, { recursive: true, force: true }); }
});

test('a build with no files: start, done and exit 0, no progress', () => {
    const depot = handDepot([]);
    try {
        const r = run([depot, '--check', '--ndjson']);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.deepStrictEqual(lines(r), [{ t: 'start', v: 1, tool: 'extract', total: 0 }, { t: 'done', code: 0, files: 0, bad: 0, bytes: 0 }]);
    } finally { fs.rmSync(depot, { recursive: true, force: true }); }
});

test('a folder of the list that leaves the target folder is refused before any file is written', () => {
    const depot = handDepot([['good.txt', Buffer.from('good')]], { dirs: ['ok', '../elsewhere'] });
    const parent = tmp('xnp');
    const out = path.join(parent, 'out');
    try {
        const r = run([depot, out]);
        assert.strictEqual(r.status, 1);
        assert.strictEqual(r.stderr, 'Error: refusing the path ../elsewhere\n');
        assert.deepStrictEqual(fs.readdirSync(parent), ['out']);
        assert.ok(!fs.existsSync(path.join(out, 'good.txt')));
    } finally {
        fs.rmSync(depot, { recursive: true, force: true });
        fs.rmSync(parent, { recursive: true, force: true });
    }
});

test('fatal errors: exit 1, the message on stderr, and with --ndjson start, an error line and done', () => {
    const archive = tmp('xna');
    try {
        fs.writeFileSync(path.join(archive, 'game.rar'), 'Rar!');
        fs.writeFileSync(path.join(archive, 'depot.arch.json'), '{}');
        const cases = [
            [[], 'usage: fume-extract <depot folder> <target folder> [--build <id>] [--check]\n  depot folder: data\\depots\\<appid> of the server\n  --check: only verify every part, write nothing'],
            [[clean.dir], 'usage: fume-extract'],
            [[path.join(work, 'nowhere'), '--check'], `${path.join(work, 'nowhere')} is not a folder`],
            [[archive, '--check'], `no build.<id>.json in ${archive}: this depot holds no chunked build`],
            [[clean.dir, '--check', '--build', 'b'.repeat(64)], `no build.${'b'.repeat(64)}.json in ${clean.dir}`],
        ];
        for (const [args, message] of cases) {
            const text = run(args);
            assert.strictEqual(text.status, 1, args.join(' '));
            assert.strictEqual(text.stdout, '');
            assert.ok(text.stderr.startsWith(`Error: ${message}`), text.stderr);
            assert.ok(text.stderr.endsWith('\n'), text.stderr);

            const json = run([...args, '--ndjson']);
            assert.strictEqual(json.status, 1);
            const found = lines(json);
            assert.deepStrictEqual(found.map((l) => l.t), ['start', 'error', 'done'], args.join(' '));
            assert.deepStrictEqual(found[0], { t: 'start', v: 1, tool: 'extract', total: 0 });
            assert.ok(!('path' in found[1]));
            assert.ok(found[1].message.startsWith(message));
            assert.deepStrictEqual(found[2], { t: 'done', code: 1, files: 0, bad: 0, bytes: 0 });
            assert.strictEqual(json.stderr, text.stderr);
        }
    } finally { fs.rmSync(archive, { recursive: true, force: true }); }
});

test('a list that is not JSON is a fatal error with a message, not a stack trace', () => {
    const depot = handDepot([['a.txt', Buffer.from('a')]]);
    try {
        fs.writeFileSync(path.join(depot, `build.${'a'.repeat(64)}.json`), '{ nope');
        const r = run([depot, '--check', '--ndjson']);
        assert.strictEqual(r.status, 1);
        assert.deepStrictEqual(lines(r).map((l) => l.t), ['start', 'error', 'done']);
        assert.match(r.stderr, /^Error: .+\n$/);
        fs.writeFileSync(path.join(depot, `build.${'a'.repeat(64)}.json`), 'null');
        assert.strictEqual(run([depot, '--check']).stderr, `Error: build.${'a'.repeat(64)}.json is not a file list this tool knows\n`);
    } finally { fs.rmSync(depot, { recursive: true, force: true }); }
});

test('a chunk that unpacks to more than a chunk is a failed file, not a crash', () => {
    const plain = Buffer.alloc(CHUNK_SIZE + 1);
    const hash = sha(plain);
    const stored = zlib.zstdCompressSync(plain);
    const depot = tmp('xnb');
    try {
        fs.mkdirSync(path.join(depot, 'chunks', hash.slice(0, 2)), { recursive: true });
        fs.writeFileSync(path.join(depot, 'chunks', hash.slice(0, 2), `${hash}.z`), stored);
        fs.writeFileSync(path.join(depot, `build.${'a'.repeat(64)}.json`), JSON.stringify({ v: 1, files: [{ path: 'bomb.bin', size: plain.length, chunks: [[hash, stored.length, 1]] }] }));
        const r = run([depot, '--check', '--ndjson']);
        assert.strictEqual(r.status, 2);
        const found = lines(r);
        assert.deepStrictEqual(found.filter((l) => l.t === 'error').map((e) => e.path), ['bomb.bin']);
        assert.deepStrictEqual(found.at(-1), { t: 'done', code: 2, files: 1, bad: 1, bytes: 0 });
    } finally { fs.rmSync(depot, { recursive: true, force: true }); }
});

test('pickList: the build asked for, else the one the depot file names, else the newest', () => {
    const { pickList } = lib();
    const depot = tmp('xnl');
    try {
        const [a, b, c] = ['a', 'b', 'c'].map((x) => x.repeat(64));
        for (const [i, id] of [a, b, c].entries()) {
            fs.writeFileSync(path.join(depot, `build.${id}.json`), '{}');
            fs.utimesSync(path.join(depot, `build.${id}.json`), 1000 + i, 1000 + i);
        }
        assert.strictEqual(pickList(depot), `build.${c}.json`);
        assert.strictEqual(pickList(depot, b), `build.${b}.json`);
        fs.writeFileSync(path.join(depot, 'depot.730.json'), JSON.stringify({ game: { build_id: a } }));
        assert.strictEqual(pickList(depot), `build.${a}.json`);
        fs.writeFileSync(path.join(depot, 'depot.730.json'), JSON.stringify({ game: { build_id: 'f'.repeat(64) } }));
        assert.strictEqual(pickList(depot), `build.${c}.json`);
        fs.writeFileSync(path.join(depot, 'depot.730.json'), '{ not json');
        assert.strictEqual(pickList(depot), `build.${c}.json`);
        assert.throws(() => pickList(depot, 'd'.repeat(64)), new Error(`no build.${'d'.repeat(64)}.json in ${depot}`));
        assert.throws(() => pickList(work), new Error(`no build.<id>.json in ${work}: this depot holds no chunked build`));
    } finally { fs.rmSync(depot, { recursive: true, force: true }); }
});

test('readChunk: raw and zstd chunks, and what it refuses', () => {
    const { readChunk } = lib();
    const depot = tmp('xnr');
    const outside = path.join(path.dirname(depot), `${path.basename(depot)}-secret`);
    const put = (data, ext, stored = data) => {
        const hash = sha(data);
        fs.mkdirSync(path.join(depot, 'chunks', hash.slice(0, 2)), { recursive: true });
        fs.writeFileSync(path.join(depot, 'chunks', hash.slice(0, 2), `${hash}.${ext}`), stored);
        return hash;
    };
    try {
        const raw = Buffer.from('raw chunk');
        const packed = Buffer.alloc(5000, 'q');
        assert.ok(readChunk(depot, put(raw, 'r')).equals(raw));
        assert.ok(readChunk(depot, put(packed, 'z', zlib.zstdCompressSync(packed))).equals(packed));

        const flipped = Buffer.from('flipped');
        assert.throws(() => readChunk(depot, put(flipped, 'r', Buffer.from('flippeD'))), new Error(`chunk ${sha(flipped)} is damaged`));
        const empty = Buffer.from('empty');
        put(empty, 'r', Buffer.alloc(0));
        assert.throws(() => readChunk(depot, sha(empty)), new Error(`chunk ${sha(empty)} is missing`));
        assert.throws(() => readChunk(depot, sha(Buffer.from('never stored'))), /is missing$/);

        const wrongName = Buffer.from('named for another');
        const hash = put(wrongName, 'z', zlib.zstdCompressSync(Buffer.from('something else')));
        assert.throws(() => readChunk(depot, hash), new Error(`chunk ${hash} is damaged`));

        const both = Buffer.from('in both encodings');
        put(both, 'r', Buffer.from('garbage'));
        put(both, 'z', zlib.zstdCompressSync(both));
        assert.ok(readChunk(depot, sha(both)).equals(both), 'the zstd file is tried first, as the server does');

        fs.writeFileSync(`${outside}.r`, 'x');
        for (const name of [`../${path.basename(depot)}-secret`, '../..', 'ab', '', 5, undefined]) {
            assert.throws(() => readChunk(depot, name), /is missing$/, String(name));
        }
    } finally {
        fs.rmSync(`${outside}.r`, { force: true });
        fs.rmSync(depot, { recursive: true, force: true });
    }
});

test('readChunk: a raw chunk larger than a chunk is damaged even if its bytes match its name', () => {
    const { readChunk } = lib();
    const depot = handDepot([]);
    try {
        const big = Buffer.alloc(CHUNK_SIZE + 1, 'b');
        const hash = sha(big);
        fs.mkdirSync(path.join(depot, 'chunks', hash.slice(0, 2)), { recursive: true });
        fs.writeFileSync(path.join(depot, 'chunks', hash.slice(0, 2), `${hash}.r`), big);
        assert.throws(() => readChunk(depot, hash), new Error(`chunk ${hash} is damaged`));
    } finally { fs.rmSync(depot, { recursive: true, force: true }); }
});

test('extractDepot returns the counts and emits through the emitter it is given', () => {
    const { extractDepot } = lib();
    const seen = [];
    const emit = { line: (t, f) => seen.push([t, f]), text: (m) => seen.push(['text', m]), warn: (m) => seen.push(['warn', m]) };
    const result = extractDepot({ depot: damaged.dir, check: true }, emit);
    assert.deepStrictEqual(result, { files: 3, done: 1, bad: 2, bytes: 3 });
    assert.deepStrictEqual(seen[0], ['text', `build.${damaged.build}.json: 3 files (check only)`]);
    assert.deepStrictEqual(seen.filter(([t]) => t === 'start'), [['start', { v: 1, tool: 'extract', total: 3 }]]);
    assert.deepStrictEqual(seen.filter(([t]) => t === 'error').map(([, f]) => f.path), ['b.txt', 'z/c.bin']);
    assert.deepStrictEqual(seen.filter(([t]) => t === 'warn').length, 2);
    assert.throws(() => extractDepot({ depot: path.join(work, 'nowhere'), check: true }, emit), new Error(`${path.join(work, 'nowhere')} is not a folder`));
});

test('the bundled script behaves like the entry, on a clean and a damaged depot', () => {
    const out = tmp('xnbundle');
    try {
        const script = bundle(ENTRY);
        assert.ok(!script.startsWith('#!'));
        const bundled = path.join(out, 'fume-extract.js');
        fs.writeFileSync(bundled, script);
        assert.deepStrictEqual(fs.readdirSync(out), ['fume-extract.js'], 'one file, with no lib folder beside it');

        const cases = [
            [clean.dir, '--check'], [clean.dir, '--check', '--ndjson'],
            [damaged.dir, '--check'], [damaged.dir, '--check', '--ndjson'],
            [damaged.dir, '--check', '--build', damaged.build], [damaged.dir, '--check', '--build', 'b'.repeat(64), '--ndjson'],
            [], ['--ndjson'], [path.join(work, 'nowhere'), '--check', '--ndjson'],
        ];
        for (const args of cases) {
            const fromEntry = answer(run(args));
            assert.deepStrictEqual(answer(run(args, bundled)), fromEntry, args.join(' '));
        }
        assert.strictEqual(answer(run(cases[0])).status, 0);
        assert.strictEqual(answer(run(cases[2])).status, 2);
        assert.strictEqual(answer(run(cases[6])).status, 1);

        for (const flags of [[], ['--ndjson']]) {
            const target = path.join(out, 'target');
            const fromEntry = answer(run([damaged.dir, target, ...flags]));
            const entryTree = tree(target);
            fs.rmSync(target, { recursive: true, force: true });
            assert.deepStrictEqual(answer(run([damaged.dir, target, ...flags], bundled)), fromEntry);
            assert.deepStrictEqual(tree(target), entryTree);
            fs.rmSync(target, { recursive: true, force: true });
        }
    } finally { fs.rmSync(out, { recursive: true, force: true }); }
});

test('fume-extract.exe built from the entry answers like the script', (t) => {
    const unavailable = seaUnavailable();
    if (unavailable) return t.skip(`no exe test: ${unavailable}`);
    const out = tmp('xnexe');
    try {
        const exe = buildSeaExe({ entry: ENTRY, exe: 'fume-extract.exe', outDir: path.join(out, 'srv', 'tools'), quiet: true });
        const viaExe = (args) => exec(exe, args);
        const checked = viaExe([clean.dir, '--check']);
        assert.strictEqual(checked.status, 0, checked.stderr);
        for (const args of [[clean.dir, '--check'], [clean.dir, '--check', '--ndjson'], [damaged.dir, '--check'], [damaged.dir, '--check', '--ndjson'], [], ['--ndjson'], [path.join(work, 'nowhere'), '--check']]) {
            assert.deepStrictEqual(answer(viaExe(args)), answer(run(args)), args.join(' '));
        }
        const target = path.join(out, 'target');
        assert.strictEqual(viaExe([clean.dir, target, '--ndjson']).status, 0);
        assertSource(target, CLEAN);
    } finally { fs.rmSync(out, { recursive: true, force: true }); }
});
