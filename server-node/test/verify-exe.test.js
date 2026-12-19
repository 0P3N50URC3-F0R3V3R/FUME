'use strict';
// fume-verify.exe is the script and the Node runtime in one file: it has to answer the way the script does. The exe is built
// once for this file, into a temp folder that looks like a server's (srv/tools/fume-verify.exe, srv/data), never into tools/out.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildSeaExe, seaUnavailable } = require('../tools/build-sea');
const { startServer, makeGame, rewriteMeta, flipByte, runTool } = require('./helpers/depots');

const TOOLS = path.join(__dirname, '..', 'tools');
const GOOD = [
    { path: 'game.exe', data: Buffer.from('MZ-game-binary') },
    { path: 'data/level1.pak', data: Buffer.alloc(3000, 'p'), zstd: true },
];
const BAD = [
    { path: 'a.bin', data: Buffer.alloc(4000, 'z'), zstd: true },
    { path: 'b.txt', data: Buffer.from('bee') },
];

const unavailable = seaUnavailable();
let work;
let exe;
let fixture;

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `fume-${name}-`));

// Two games, one of them with a zstd chunk gone bad, as a closed server folder the tool can be pointed at.
async function library(dataDir) {
    const s = await startServer(dataDir);
    let bad;
    try {
        await makeGame(s, '2020860', GOOD);
        bad = await makeGame(s, '4400', BAD);
        s.srv.db.prepare('UPDATE depots SET name=? WHERE appid=?').run('Rush Rally 3', '2020860');
        s.srv.db.prepare('UPDATE depots SET name=? WHERE appid=?').run('Old Game', '4400');
    } finally { await s.close(); }
    await rewriteMeta(s.dataDir);
    flipByte(bad.chunks[0].file);
    return s.dataDir;
}

function runExe(args, { env = {}, cwd } = {}) {
    const { DATA_DIR, ...inherited } = process.env;
    const r = spawnSync(exe, args, { encoding: 'utf8', env: { ...inherited, ...env }, cwd, maxBuffer: 256 * 1024 * 1024, timeout: 120000 });
    assert.ifError(r.error);
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const parse = (stdout) => stdout.split(/\r?\n/).filter(Boolean).map((row) => JSON.parse(row));

// The data folder's path and the clock-named folders and files differ between two runs.
function scrub(value, dir) {
    if (typeof value === 'string') return value.split(dir).join('<data>').replace(/\d{8}-\d{6}(-\d+)?\.txt/g, '<stamp>.txt').replace(/\d{8}-\d{6}/g, '<stamp>');
    if (Array.isArray(value)) return value.map((v) => scrub(v, dir));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, dir)]));
    return value;
}

// NDJSON stdout is compared line by line, minus the progress lines: they come at most every 100 ms, so how many there are
// depends on the machine.
function answer(r, dir) {
    const lines = r.stdout.startsWith('{') ? parse(r.stdout).filter((l) => l.t !== 'progress') : null;
    return { status: r.status, stdout: scrub(lines ?? r.stdout, dir), stderr: scrub(r.stderr, dir) };
}

function tree(root) {
    const found = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            const name = path.relative(root, p).split(path.sep).join('/');
            if (e.isDirectory()) walk(p);
            else if (!/^(fume\.db|logs\/)/.test(name)) found.push(`${scrub(name, root)} ${fs.statSync(p).size}`);
        }
    };
    walk(root);
    return found.sort();
}

before(() => {
    work = tmp('exe');
    if (unavailable) return;
    exe = buildSeaExe({ entry: path.join(TOOLS, 'verify-depots.js'), exe: 'fume-verify.exe', outDir: path.join(work, 'srv', 'tools'), quiet: true });
});

after(() => {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const available = (t) => {
    if (unavailable) t.skip(`no exe test: ${unavailable}`);
    return !unavailable;
};

// A fresh copy of the one fixture: repair changes what it runs on.
async function copy(to) {
    fixture ??= await library(path.join(work, 'pristine'));
    fs.cpSync(fixture, to, { recursive: true });
    return to;
}

test('list, scan and repair: the exe prints what the script prints and exits as it does', async (t) => {
    if (!available(t)) return;
    const dir = await copy(path.join(work, 'read'));
    const data = ['--data', dir];
    const same = (args, label) => {
        const fromScript = answer(runTool('verify-depots', args), dir);
        const fromExe = answer(runExe(args), dir);
        assert.deepStrictEqual(fromExe, fromScript, label);
        return fromExe;
    };

    assert.strictEqual(same(['list', ...data], 'list').status, 0);
    const listed = same(['list', '--ndjson', ...data], 'list --ndjson');
    assert.deepStrictEqual(listed.stdout.filter((l) => l.t === 'game').map((g) => [g.appid, g.kind, g.active]), [['2020860', 'chunks', true], ['4400', 'chunks', true]]);

    const scanned = same(['scan', '--ndjson', ...data], 'scan --ndjson');
    assert.strictEqual(scanned.status, 1, 'the flipped chunk is unpacked and hashed inside the exe too');
    assert.deepStrictEqual(scanned.stdout.filter((l) => l.t === 'finding').map((f) => [f.code, f.appid]), [['chunk-corrupt', '4400']]);
    assert.strictEqual(same(['scan', ...data], 'scan').status, 1);
    assert.strictEqual(same(['scan', '--quick', ...data], 'scan --quick').status, 0, 'quick does not hash, so the flipped chunk goes unseen');
    same(['scan', '--app', '4400', '--json', path.join(dir, 'report.json'), ...data], 'scan --app --json');
    assert.strictEqual(same([], 'no command').status, 2);
    assert.strictEqual(same(['bogus'], 'unknown command').status, 2);
    assert.strictEqual(same(['repair', '--ndjson', ...data], 'repair --ndjson without --yes').status, 2);

    for (const [name, args] of [['text', ['repair', '--yes']], ['ndjson', ['repair', '--yes', '--ndjson']]]) {
        const a = await copy(path.join(work, `script-${name}`));
        const b = await copy(path.join(work, `exe-${name}`));
        const fromScript = answer(runTool('verify-depots', [...args, '--data', a]), a);
        const fromExe = answer(runExe([...args, '--data', b]), b);
        assert.deepStrictEqual(fromExe, fromScript, `repair --yes (${name})`);
        assert.strictEqual(fromExe.status, 1, 'the damage stays until the chunk is uploaded again');
        assert.deepStrictEqual(tree(b), tree(a), `repair --yes (${name}) leaves the same files`);
        assert.ok(tree(b).some((n) => /^depots\/4400\/quarantine\/<stamp>\/chunks\//.test(n)), 'the bad chunk is in quarantine');
        assert.deepStrictEqual(answer(runExe(['scan', '--ndjson', '--data', b]), b), answer(runTool('verify-depots', ['scan', '--ndjson', '--data', a]), a));
    }
});

test('with no --data and no DATA_DIR the exe takes the data folder beside its tools folder, wherever it is run from', async (t) => {
    if (!available(t)) return;
    const data = await copy(path.join(work, 'srv', 'data'));
    const away = path.join(work, 'srv', 'data-away');
    const elsewhere = tmp('elsewhere');
    const games = (r) => parse(r.stdout).filter((l) => l.t === 'game').map((g) => g.appid);
    try {
        const found = runExe(['list', '--ndjson'], { cwd: elsewhere });
        assert.strictEqual(found.status, 0, found.stderr);
        assert.deepStrictEqual(games(found), ['2020860', '4400']);

        fs.renameSync(data, away);
        const gone = runExe(['list'], { cwd: elsewhere });
        assert.strictEqual(gone.status, 2);
        assert.ok(gone.stderr.includes(data), `the message names ${data}: ${gone.stderr}`);
        const named = runExe(['list', '--ndjson'], { cwd: elsewhere, env: { DATA_DIR: away } });
        assert.strictEqual(named.status, 0, named.stderr);
        assert.deepStrictEqual(games(named), ['2020860', '4400'], 'DATA_DIR is still honoured');
    } finally { fs.rmSync(elsewhere, { recursive: true, force: true }); }
});

// The batch file the way a person starts it: one command line through cmd, every argument quoted.
function viaBat(bat, args, dir) {
    const { DATA_DIR, ...inherited } = process.env;
    // The Node of the bat's fallback is the one running this test, not whichever node comes first on the PATH.
    const key = Object.keys(inherited).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    const env = { ...inherited, [key]: `${path.dirname(process.execPath)}${path.delimiter}${inherited[key] ?? ''}` };
    const r = spawnSync([bat, ...args].map((a) => `"${a}"`).join(' '), { shell: true, encoding: 'utf8', env, timeout: 120000 });
    return answer(r, dir);
}

test('verify-depots.bat hands its arguments and the exit code to the exe, from out\\ and from beside it', async (t) => {
    if (!available(t)) return;
    if (process.platform !== 'win32') return t.skip('a batch file needs Windows');
    const tools = path.join(work, 'srv', 'tools');
    const bat = path.join(tools, 'verify-depots.bat');
    fs.copyFileSync(path.join(TOOLS, 'verify-depots.bat'), bat);
    const dir = await copy(path.join(work, 'bat'));
    const cases = [['list', '--data', dir], ['scan', '--data', dir], ['bogus'], []];
    const expected = cases.map((args) => answer(runExe(args), dir));
    assert.deepStrictEqual(expected.map((r) => r.status), [0, 1, 2, 2]);

    const beside = path.join(tools, 'fume-verify.exe');
    const inOut = path.join(tools, 'out', 'fume-verify.exe');
    assert.deepStrictEqual(cases.map((args) => viaBat(bat, args, dir)), expected, 'the exe beside the batch file');
    fs.mkdirSync(path.dirname(inOut));
    fs.renameSync(beside, inOut);
    try { assert.deepStrictEqual(cases.map((args) => viaBat(bat, args, dir)), expected, 'the exe in out\\'); }
    finally { fs.renameSync(inOut, beside); }
});

test('verify-depots.bat falls back to Node on the PATH and hands its arguments and the exit code on', async (t) => {
    if (process.platform !== 'win32') return t.skip('a batch file needs Windows');
    const tools = path.join(work, 'node-tools');
    fs.mkdirSync(tools);
    for (const name of ['verify-depots.bat', 'verify-depots.js']) fs.copyFileSync(path.join(TOOLS, name), path.join(tools, name));
    fs.cpSync(path.join(TOOLS, 'lib'), path.join(tools, 'lib'), { recursive: true });
    const dir = await copy(path.join(work, 'node-bat'));
    const cases = [['list', '--data', dir], ['scan', '--data', dir], ['bogus'], []];
    const got = cases.map((args) => viaBat(path.join(tools, 'verify-depots.bat'), args, dir));
    assert.deepStrictEqual(got, cases.map((args) => answer(runTool('verify-depots', args), dir)));
    assert.deepStrictEqual(got.map((r) => r.status), [0, 1, 2, 2]);
});
