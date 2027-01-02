#!/usr/bin/env node
'use strict';
// Records tools-cs.Tests/fixtures/*.ndjson: the real fume-verify and fume-extract scripts run with --ndjson on a depot generated
// from the server's own upload code. Run it again whenever the NDJSON lines of the tools change, and commit the files.
//   node scripts/record-ndjson-fixtures.js
//
// With --folders <dir> it records nothing and builds data folders to drive FumeDepotTools.exe on (the folder must be new or empty):
//   <dir>/clean     three games, nothing wrong
//   <dir>/damaged   one byte of a chunk flipped, an old build list nothing uses, a depot folder with no game
//   <dir>/running   a copy of damaged (so there is something to repair); start "node server-node/scripts/hold-db.js <dir>/running"
//                   to make it the data folder of a server that is running
//   <dir>/big       with --big <GiB>: clean plus an archive game of that many GiB, a scan of it takes a while
//   node scripts/record-ndjson-fixtures.js --folders <dir> [--big <GiB>]
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer, makeGame, rewriteMeta, flipByte, runTool } = require('../server-node/test/helpers/depots');

const OUT = path.join(__dirname, '..', 'tools-cs.Tests', 'fixtures');
const PLACEHOLDER = 'C:\\fume-fixture\\data';
const depot = (dataDir, appid) => path.join(dataDir, 'depots', appid);
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const RUSH = [
    { path: 'game.exe', data: 'MZ-game-binary' },
    { path: 'data/level1.pak', data: Buffer.alloc(3000, 'p'), zstd: true },
    { path: 'data/level2.pak', data: Buffer.from('level two bytes') },
];
const SALVAGE = [
    { path: 'salvage.exe', data: 'MZ-salvage' },
    { path: 'maps/a.bin', data: Buffer.alloc(4000, 'a'), zstd: true },
    { path: 'maps/b.bin', data: Buffer.alloc(5000, 'b') },
    { path: 'readme.txt', data: 'read me' },
];
const ARCHIVE = Buffer.from('Rar!hello-rar');

// Two chunked games, one archive game and one row with nothing behind it, as in a real library. Returns the damaged game.
async function library(dataDir, { emptyRow = true } = {}) {
    const s = await startServer(dataDir);
    try {
        await makeGame(s, '2020860', RUSH);
        const salvage = await makeGame(s, '730', SALVAGE);
        const { db } = s.srv;
        db.prepare('UPDATE depots SET name=?, is_active=1 WHERE appid=?').run('Rush Rally 3', '2020860');
        db.prepare('UPDATE depots SET name=?, is_active=1 WHERE appid=?').run('Space Salvage', '730');
        db.prepare('INSERT INTO depots (appid,name,version,rar_filename,sha256,file_size,is_active) VALUES (?,?,?,?,?,?,?)')
            .run('4400', 'Old Game', '1', 'game.rar', sha(ARCHIVE), ARCHIVE.length, 0);
        fs.mkdirSync(depot(dataDir, '4400'), { recursive: true });
        fs.writeFileSync(path.join(depot(dataDir, '4400'), 'game.rar'), ARCHIVE);
        if (emptyRow) db.prepare("INSERT INTO depots (appid,name,version,is_active) VALUES ('9100','Empty One','1',1)").run();
        return salvage;
    } finally { await s.close(); }
}

const verify = (dataDir, ...args) => runTool('verify-depots', [...args, '--ndjson', '--data', dataDir]);

// One corrupt chunk, one missing chunk, an old build list nothing uses, a game row without a folder and a folder without a row.
function damage(dataDir, salvage) {
    const chunk = (data) => salvage.chunks.find((c) => c.hash === sha(Buffer.from(data))).file;
    flipByte(chunk(SALVAGE[1].data));
    fs.rmSync(chunk(SALVAGE[2].data));
    fs.writeFileSync(path.join(depot(dataDir, '730'), `build.${'c'.repeat(64)}.json`), '{}');
    fs.rmSync(depot(dataDir, '9100'), { recursive: true, force: true });
    fs.mkdirSync(depot(dataDir, '777'), { recursive: true });
    fs.writeFileSync(path.join(depot(dataDir, '777'), 'leftover.txt'), 'x');
}

// How many progress lines a run writes depends on the clock; only the last of each run of them is kept, so recording twice
// gives the same files. Paths of this machine and the time of the report become fixed text.
function normalise(stdout, scrub) {
    const out = [];
    for (const row of stdout.split('\n').filter(Boolean)) {
        const line = JSON.parse(row);
        if (typeof line.report === 'string') {
            line.report = scrub(line.report).replace(/verify-\d{8}-\d{6}(-\d+)?\.txt$/, 'verify-20000101-000000.txt');
        }
        if (line.folder) line.folder = scrub(line.folder);
        for (const location of line.locations ?? []) location.path = scrub(location.path);
        if (line.t === 'progress' && out.at(-1)?.t === 'progress') out.pop();
        out.push(line);
    }
    return out.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

// Nothing of this machine or of the moment of recording may be left in a committed fixture.
function assertPortable(name, text, dataDir) {
    const escaped = (s) => JSON.stringify(s).slice(1, -1);
    const found = [os.tmpdir(), dataDir, process.cwd(), os.userInfo().username].filter((s) => text.includes(s) || text.includes(escaped(s)));
    const rest = text.replaceAll(escaped(PLACEHOLDER), '').replaceAll('20000101-000000', '');
    if (/[A-Za-z]:[\\/]|\d{8}-\d{6}/.test(rest)) found.push('a drive path or a timestamp');
    if (found.length) throw new Error(`${name} still holds ${found.join(', ')}`);
}

function save(name, result, expected, scrub, dataDir) {
    if (result.status !== expected) throw new Error(`${name}: exit ${result.status}, expected ${expected}\n${result.stderr}`);
    if (!result.lines.length) throw new Error(`${name}: stdout is no NDJSON:\n${result.stdout}`);
    const text = normalise(result.stdout, scrub);
    assertPortable(name, text, dataDir);
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, `${name}.ndjson`), text);
    console.log(`${name}.ndjson: ${text.split('\n').length - 1} lines, exit ${expected}`);
}

// Nothing is ever built into a folder that holds something, or into or under a data folder (one that holds a fume.db).
function assertNew(dir) {
    for (let at = dir; ; at = path.dirname(at)) {
        if (fs.existsSync(path.join(at, 'fume.db'))) throw new Error(`${dir} is in the data folder ${at}`);
        if (path.dirname(at) === at) break;
    }
    if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} is not empty`);
}

// A file made longer reads back as zeros without anything being written, so a big archive costs the hashing of it and no writing.
function zeroFile(file, size) {
    const fd = fs.openSync(file, 'w');
    try { fs.ftruncateSync(fd, size); } finally { fs.closeSync(fd); }
}

function zeroHash(size) {
    const hash = crypto.createHash('sha256');
    const zeros = Buffer.alloc(1024 * 1024);
    for (let done = 0; done < size; done += zeros.length) hash.update(zeros);
    return hash.digest('hex');
}

async function folders(dir, gib) {
    assertNew(dir);
    const make = async (name, change) => {
        const dataDir = path.join(dir, name);
        const salvage = await library(dataDir, { emptyRow: false });
        await rewriteMeta(dataDir);
        await change?.(dataDir, salvage);
        console.log(`${name}: ${dataDir}`);
    };
    await make('clean');
    await make('damaged', (dataDir, salvage) => {
        flipByte(salvage.chunks.find((c) => c.hash === sha(Buffer.from(SALVAGE[1].data))).file);
        fs.writeFileSync(path.join(depot(dataDir, '2020860'), `build.${'c'.repeat(64)}.json`), '{}');
        fs.mkdirSync(depot(dataDir, '777'), { recursive: true });
        fs.writeFileSync(path.join(depot(dataDir, '777'), 'leftover.txt'), 'x');
    });
    fs.cpSync(path.join(dir, 'damaged'), path.join(dir, 'running'), { recursive: true });
    console.log(`running: ${path.join(dir, 'running')} (hold its database with: node server-node/scripts/hold-db.js ${path.join(dir, 'running')})`);
    if (gib) {
        await make('big', async (dataDir) => {
            const size = Math.max(1, Math.round(gib * 1024)) * 1024 ** 2;
            const s = await startServer(dataDir);
            try {
                s.srv.db.prepare('INSERT INTO depots (appid,name,version,rar_filename,sha256,file_size,is_active) VALUES (?,?,?,?,?,?,?)')
                    .run('8000', 'Big Archive', '1', 'big.rar', zeroHash(size), size, 1);
            } finally { await s.close(); }
            fs.mkdirSync(depot(dataDir, '8000'), { recursive: true });
            zeroFile(path.join(depot(dataDir, '8000'), 'big.rar'), size);
            await rewriteMeta(dataDir);
        });
    }
}

async function main() {
    const args = process.argv.slice(2);
    const at = args.indexOf('--folders');
    if (at >= 0) {
        const dir = args[at + 1];
        if (!dir || dir.startsWith('--')) throw new Error('--folders needs a folder');
        const big = args.indexOf('--big');
        const gib = big >= 0 ? Number(args[big + 1]) : 0;
        if (big >= 0 && !(gib > 0)) throw new Error('--big needs a number of GiB');
        return folders(path.resolve(dir), gib);
    }
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-fixtures-'));
    try {
        const dataDir = path.join(work, 'data');
        const salvage = await library(dataDir);
        await rewriteMeta(dataDir);
        const scrub = (text) => text.split(dataDir).join(PLACEHOLDER).replaceAll('/', '\\');
        const record = (name, result, expected) => save(name, result, expected, scrub, dataDir);

        record('list', verify(dataDir, 'list'), 0);
        record('scan-clean', verify(dataDir, 'scan', '--app', '2020860', '4400'), 0);
        damage(dataDir, salvage);
        record('scan-damaged', verify(dataDir, 'scan'), 1);
        record('extract', runTool('extract-depot', [depot(dataDir, '730'), '--check', '--ndjson']), 2);
        record('repair', verify(dataDir, 'repair', '--yes'), 1);
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
