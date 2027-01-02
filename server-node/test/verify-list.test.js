'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resolveDataDir, kindOf } = require('../tools/lib/db');
const { startServer, makeGame, runTool } = require('./helpers/depots');

const HASH = 'a'.repeat(64);
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `fume-${name}-`));
const list = (...args) => runTool('verify-depots', args);

// One chunked game, one archive game and one row with nothing behind it.
async function library(dataDir) {
    const s = await startServer(dataDir);
    await makeGame(s, '2020860', [
        { path: 'game.exe', data: 'MZ' },
        { path: 'data/level1.pak', data: Buffer.alloc(3000, 'p'), zstd: true },
    ]);
    const { db } = s.srv;
    db.prepare('UPDATE depots SET name=?, is_active=1 WHERE appid=?').run('Rush Rally 3', '2020860');
    db.prepare('INSERT INTO depots (appid,name,version,rar_filename,file_size,is_active) VALUES (?,?,?,?,?,?)').run('4400', 'Old Game', '1', 'game.rar', 13, 0);
    fs.mkdirSync(path.join(s.dataDir, 'depots', '4400'), { recursive: true });
    fs.writeFileSync(path.join(s.dataDir, 'depots', '4400', 'game.rar'), 'Rar!hello-rar');
    db.prepare("INSERT INTO depots (appid,name,version) VALUES ('9100','Empty One','1')").run();
    return s;
}

function snapshot(dir) {
    const rows = [];
    const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else { const st = fs.statSync(p); rows.push(`${path.relative(dir, p)} ${st.size} ${st.mtimeMs}`); }
        }
    };
    walk(dir);
    return rows.sort();
}

test('list prints every game with its kind', async () => {
    const s = await library();
    await s.close();
    const r = list('list', '--data', s.dataDir);
    assert.strictEqual(r.status, 0, r.stderr);
    const rows = r.stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/));
    const row = (appid) => rows.find((c) => c[0] === appid)?.join(' ');
    assert.match(row('2020860'), /chunks.*Rush Rally 3/);
    assert.match(row('4400'), /archive.*Old Game/);
    assert.match(row('9100'), /none.*Empty One/);
    assert.doesNotMatch(r.stderr, /ExperimentalWarning/);
});

test('list --ndjson is one parsable object per line and nothing else', async () => {
    const s = await library();
    await s.close();
    const r = list('list', '--ndjson', '--data', s.dataDir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.lines.length > 0, `stdout is not NDJSON: ${r.stdout}`);
    assert.strictEqual(r.stdout.split(/\r?\n/).filter(Boolean).length, r.lines.length);
    const at = (appid) => ({ folder: path.join(s.dataDir, 'depots', appid), location: 'main', available: true });
    assert.deepStrictEqual(r.lines, [
        { t: 'start', v: 1, tool: 'verify', total: 3, locations: [{ id: 'main', path: path.join(s.dataDir, 'depots'), available: true }] },
        { t: 'game', appid: '2020860', name: 'Rush Rally 3', kind: 'chunks', active: true, size: 3002, ...at('2020860') },
        { t: 'game', appid: '4400', name: 'Old Game', kind: 'archive', active: false, size: 13, ...at('4400') },
        { t: 'game', appid: '9100', name: 'Empty One', kind: 'none', active: true, size: 0, ...at('9100') },
        { t: 'done', code: 0 },
    ]);
    assert.doesNotMatch(r.stderr, /ExperimentalWarning/);
});

test('list leaves the data folder as it was', async () => {
    const s = await library();
    await s.close();
    const before = snapshot(s.dataDir);
    assert.strictEqual(list('list', '--data', s.dataDir).status, 0);
    assert.strictEqual(list('list', '--ndjson', '--data', s.dataDir).status, 0);
    assert.deepStrictEqual(snapshot(s.dataDir), before);
});

test('list works while the server is running', async () => {
    const s = await library();
    try {
        const r = list('list', '--ndjson', '--data', s.dataDir);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.deepStrictEqual(r.lines.map((l) => l.appid), [undefined, '2020860', '4400', '9100', undefined]);
        assert.strictEqual(r.lines.at(-1).code, 0);
    } finally { await s.close(); }
});

test('a long list is not cut off', async () => {
    const s = await startServer();
    try {
        const insert = s.srv.db.prepare("INSERT INTO depots (appid,name,version) VALUES (?,?,'1')");
        s.srv.db.transaction(() => { for (let i = 0; i < 3000; i++) insert.run(String(100000 + i), `Game number ${i} ${'x'.repeat(60)}`); })();
    } finally { await s.close(); }
    const json = list('list', '--ndjson', '--data', s.dataDir);
    assert.strictEqual(json.status, 0, json.stderr);
    assert.strictEqual(json.lines.length, 3002);
    assert.deepStrictEqual(json.lines.at(-1), { t: 'done', code: 0 });
    const text = list('list', '--data', s.dataDir);
    assert.strictEqual(text.status, 0, text.stderr);
    assert.ok(text.stdout.includes('Game number 2999'));
});

for (const [name, folder] of [
    ['a missing data folder', () => path.join(tmp('nodata'), 'nope')],
    ['a data folder without fume.db', () => tmp('nodb')],
]) {
    test(`${name} is one readable line and exit 2`, () => {
        const dir = folder();
        const r = list('list', '--data', dir);
        assert.strictEqual(r.status, 2);
        assert.strictEqual(r.stdout, '');
        assert.strictEqual(r.stderr.trim().split(/\r?\n/).length, 1, r.stderr);
        assert.match(r.stderr, /^Error: .*\S/);
        assert.doesNotMatch(r.stderr, /^\s+at /m);
        assert.ok(r.stderr.includes(dir), 'the message names the folder it looked in');
    });
}

test('with --ndjson a failure still ends the stream with done', () => {
    const r = list('list', '--ndjson', '--data', path.join(tmp('nodata'), 'nope'));
    assert.strictEqual(r.status, 2);
    assert.strictEqual(r.lines.length, 2, r.stdout);
    assert.strictEqual(r.lines[0].t, 'error');
    assert.match(r.lines[0].message, /\S/);
    assert.deepStrictEqual(r.lines[1], { t: 'done', code: 2 });
    assert.strictEqual(r.stderr.trim().split(/\r?\n/).length, 1, r.stderr);
    assert.match(r.stderr, /^Error: /);
});

test('a data folder with spaces and non-ASCII letters works', async () => {
    const root = tmp('uni');
    const dir = path.join(root, 'fume ádat');
    fs.mkdirSync(dir);
    const s = await library(dir);
    await s.close();
    const r = list('list', '--ndjson', '--data', dir);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.lines[0].total, 3);
    fs.rmSync(root, { recursive: true, force: true });
});

test('DATA_DIR and --data are both honoured and --data wins', async () => {
    const a = await startServer();
    await makeGame(a, 'from-env', [{ path: 'a.txt', data: 'a' }]);
    await a.close();
    const b = await startServer();
    await makeGame(b, 'from-flag', [{ path: 'b.txt', data: 'b' }]);
    await b.close();
    const appids = (r) => r.lines.filter((l) => l.t === 'game').map((l) => l.appid);

    const env = runTool('verify-depots', ['list', '--ndjson'], { env: { DATA_DIR: a.dataDir } });
    assert.strictEqual(env.status, 0, env.stderr);
    assert.deepStrictEqual(appids(env), ['from-env']);

    const both = runTool('verify-depots', ['list', '--ndjson', '--data', b.dataDir], { env: { DATA_DIR: a.dataDir } });
    assert.strictEqual(both.status, 0, both.stderr);
    assert.deepStrictEqual(appids(both), ['from-flag']);
});

test('usage errors exit 2 with the usage on stderr and nothing on stdout', () => {
    for (const args of [[], ['frobnicate'], ['list', '--bogus'], ['list', '--data'], ['list', 'extra']]) {
        const r = list(...args);
        assert.strictEqual(r.status, 2, JSON.stringify(args));
        assert.strictEqual(r.stdout, '', JSON.stringify(args));
        assert.match(r.stderr, /usage/i, JSON.stringify(args));
    }
});

test('resolveDataDir: --data, then DATA_DIR, then data in the server folder', () => {
    const server = path.join(os.tmpdir(), 'fume server');
    assert.strictEqual(resolveDataDir('x', { DATA_DIR: 'y' }, server), path.resolve('x'));
    assert.strictEqual(resolveDataDir(undefined, { DATA_DIR: 'y' }, server), path.resolve('y'));
    assert.strictEqual(resolveDataDir(undefined, {}, server), path.join(server, 'data'));
    assert.strictEqual(resolveDataDir('', { DATA_DIR: '' }, server), path.join(server, 'data'));
});

// The tools sit in <server>/tools and the server keeps <server>/data, so the entry is copied into such a layout.
function toolInServer() {
    const server = tmp('srv');
    const src = path.join(__dirname, '..', 'tools');
    fs.mkdirSync(path.join(server, 'tools', 'lib'), { recursive: true });
    fs.copyFileSync(path.join(src, 'verify-depots.js'), path.join(server, 'tools', 'verify-depots.js'));
    for (const name of fs.readdirSync(path.join(src, 'lib'))) fs.copyFileSync(path.join(src, 'lib', name), path.join(server, 'tools', 'lib', name));
    const run = (...args) => {
        const env = { ...process.env };
        delete env.DATA_DIR;
        const r = spawnSync(process.execPath, [path.join(server, 'tools', 'verify-depots.js'), ...args], { encoding: 'utf8', env });
        return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    return { server, run };
}

test('with no --data and no DATA_DIR the tool lists the data folder beside its tools folder', async () => {
    const { server, run } = toolInServer();
    try {
        fs.mkdirSync(path.join(server, 'data'));
        const s = await library(path.join(server, 'data'));
        await s.close();
        const r = run('list');
        assert.strictEqual(r.status, 0, r.stderr);
        for (const appid of ['2020860', '4400', '9100']) assert.ok(r.stdout.split(/\s+/).includes(appid), r.stdout);
    } finally { fs.rmSync(server, { recursive: true, force: true }); }
});

test('with no --data and no DATA_DIR and no data folder beside tools the error names that folder', () => {
    const { server, run } = toolInServer();
    try {
        const r = run('list');
        assert.strictEqual(r.status, 2);
        assert.strictEqual(r.stdout, '');
        assert.match(r.stderr, /^Error: /);
        assert.ok(r.stderr.includes(path.join(server, 'data')), r.stderr);
        assert.ok(!r.stderr.includes(path.join(server, 'tools', 'data')), r.stderr);
    } finally { fs.rmSync(server, { recursive: true, force: true }); }
});

test('kindOf looks at what is on disk, and never trusts a build id as a path', () => {
    const dir = tmp('kind');
    const game = (extra) => ({ appid: '1', name: 'g', is_active: 1, build_id: null, rar_filename: '', sha256: null, file_size: 0, install_size: 0, ...extra });
    assert.strictEqual(kindOf(game({}), dir), 'none');
    assert.strictEqual(kindOf(game({ build_id: HASH }), dir), 'none');
    fs.writeFileSync(path.join(dir, `build.${HASH}.json`), '{}');
    assert.strictEqual(kindOf(game({ build_id: HASH }), dir), 'chunks');
    assert.strictEqual(kindOf(game({ build_id: '../outside' }), dir), 'none');
    assert.strictEqual(kindOf(game({ rar_filename: 'game.rar' }), dir), 'none');
    fs.writeFileSync(path.join(dir, 'game.rar'), 'x');
    assert.strictEqual(kindOf(game({ rar_filename: 'game.rar' }), dir), 'archive');
    assert.strictEqual(kindOf(game({ rar_filename: '../../game.rar' }), dir), 'archive');
    assert.strictEqual(kindOf(game({ build_id: HASH, rar_filename: 'game.rar' }), dir), 'chunks');
});
