#!/usr/bin/env node
'use strict';
// Checks the depots of a FUME server; written to run as one bundled exe (fume-verify.exe) as well as under node.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const sea = require('node:sea');
const { createEmitter } = require('./lib/emit');
const { resolveDataDir, openDb, lockForRepair, listGames, kindOf } = require('./lib/db');
const { readContext } = require('./lib/context');
const { safeAppid } = require('./lib/format');
const { loadLocations, MAIN_ID } = require('./lib/locations');
const { scanResult, scanFolders } = require('./lib/scan');
const { textReport, jsonReport, bytes, stamp } = require('./lib/report');
const { planRepair, applyRepair, describePlan, settle, isDamage } = require('./lib/repair');

const USAGE = `usage: fume-verify <command> [flags]
  list [--data <folder>] [--ndjson]    every game with its kind and size
  scan [--data <folder>] [--app <appid>...] [--quick] [--json <file>] [--workers <n>] [--ndjson]
                                       check every game and depot folder; writes nothing but the report in <data>/logs
  repair [same flags] [--allow-location <path>...] [--prune] [--yes]
                                       fix what can be fixed, move bad files to quarantine/<stamp>/ in the game's depot folder and hide
                                       the games that need a re-upload; the server must be stopped
  --data <folder>   the server's data folder (default: DATA_DIR, else the data folder next to the tools folder)
  --app <appid>     only this game, not case sensitive; may be repeated
  --quick           do not unpack and hash the chunks and archives: presence, sizes, lists and rows only
  --json <file>     also write the report as JSON to this file
  --workers <n>     chunks checked at the same time, 1 to 64 (default: the number of cores, at most 8)
  --allow-location <path>
                    repair also changes the games on this extra depot location; without it they are only checked; may be repeated
  --prune           repair also deletes what the current build does not use: chunks, old build lists, temporary files
  --yes             repair does not ask before it changes anything; --ndjson needs it
  --ndjson          one JSON object per line on stdout, text on stderr
exit code: 0 nothing wrong (or everything repaired), 1 problems found or left, 2 cannot run
`;

// The server keeps data/ beside server.js or its exe, and these tools sit in the tools/ folder of that server.
// Inside the exe __dirname is not the folder the exe sits in.
const serverDir = path.dirname(sea.isSea() ? path.dirname(process.execPath) : __dirname);

class UsageError extends Error {}

const MAX_WORKERS = 64;
const DEFAULT_WORKERS = Math.max(1, Math.min(os.cpus().length, 8));

const FLAGS = new Map([['data', 'value'], ['ndjson', 'bool'], ['quick', 'bool'], ['json', 'value'], ['workers', 'value'], ['app', 'values'], ['allow-location', 'values'], ['prune', 'bool'], ['yes', 'bool']]);

function parse(args, allowed) {
    const flags = { data: undefined, ndjson: false, quick: false, json: undefined, workers: undefined, app: [], 'allow-location': [], prune: false, yes: false };
    for (let i = 0; i < args.length; i++) {
        const name = args[i].startsWith('--') ? args[i].slice(2) : null;
        const kind = allowed.includes(name) ? FLAGS.get(name) : undefined;
        if (!kind) throw new UsageError(`unknown argument ${args[i]}`);
        if (kind === 'bool') flags[name] = true;
        else if (kind === 'values') {
            const before = i;
            while (args[i + 1] !== undefined && !args[i + 1].startsWith('--')) flags[name].push(args[++i]);
            if (i === before) throw new UsageError(`${args[i]} needs a value`);
        } else {
            const value = args[++i];
            if (value === undefined || value.startsWith('--')) throw new UsageError(`${args[i - 1]} needs a value`);
            flags[name] = value;
        }
    }
    if (flags.workers !== undefined) {
        if (!/^[1-9]\d{0,2}$/.test(flags.workers) || Number(flags.workers) > MAX_WORKERS) throw new UsageError(`--workers must be a whole number from 1 to ${MAX_WORKERS}`);
        flags.workers = Number(flags.workers);
    }
    return flags;
}

function list({ data }, e) {
    const dataDir = resolveDataDir(data, process.env, serverDir);
    const db = openDb(dataDir, { write: false });
    let games;
    let locations;
    try {
        games = listGames(db);
        locations = loadLocations(db, dataDir);
    } finally { db.close(); }

    const rows = games.map((g) => {
        const root = locations.rootOf(g.appid);
        const folder = safeAppid(g.appid) && root !== null ? path.join(root, g.appid) : null;
        const available = locations.isAvailable(g.appid);
        const kind = folder && available ? kindOf(g, folder) : 'none';
        const size = (kind === 'chunks' ? g.install_size : kind === 'archive' ? g.file_size : 0) || 0;
        return { appid: g.appid, name: g.name, kind, active: Boolean(g.is_active), size, folder, location: locations.idOf(g.appid), available };
    });

    e.line('start', { v: 1, tool: 'verify', total: rows.length, locations: locations.roots });
    const sizes = rows.map((r) => bytes(r.size));
    const idWidth = Math.max(5, ...rows.map((r) => r.appid.length));
    const sizeWidth = Math.max(4, ...sizes.map((s) => s.length));
    e.text(`${'APPID'.padEnd(idWidth)}  ${'KIND'.padEnd(7)}  ${'STATE'.padEnd(6)}  ${'SIZE'.padStart(sizeWidth)}  NAME`);
    rows.forEach((r, i) => {
        e.line('game', r);
        const where = r.location === MAIN_ID ? '' : `  (${locations.rootOf(r.appid) ?? 'unknown location'}${r.available ? '' : ', unavailable'})`;
        e.text(`${r.appid.padEnd(idWidth)}  ${r.kind.padEnd(7)}  ${(r.active ? 'active' : 'hidden').padEnd(6)}  ${sizes[i].padStart(sizeWidth)}  ${r.name}${where}`);
    });
    e.text(`${rows.length} ${rows.length === 1 ? 'game' : 'games'}`);
    e.line('done', { code: 0 });
    return 0;
}

// The games on an extra location are scanned on their own, so one that cannot be listed stops nothing.
function depotNames(location, e) {
    const unseen = (why) => { e.text(`Stray folders on ${location.path} were not looked for: ${why}`); return []; };
    if (!location.available) return unseen('not available');
    try { return fs.readdirSync(location.path); }
    catch (err) {
        if (location.id !== MAIN_ID) return unseen(err.code);
        if (err.code === 'ENOENT') return [];
        throw err;
    }
}

// A folder with no game row is listed beside the games, as one more depot to look at.
const strayGame = (appid) => ({ appid, name: '(no game in the database)', is_active: 0, build_id: null, rar_filename: '', sha256: null, file_size: 0, install_size: 0 });

// Everything a scan needs from the open database, and the folders of every location that no game owns,
// by name. What is in the wrong location is in there under the game's App ID.
function load(db, dataDir, app, e) {
    const { ctx, games } = readContext(db, dataDir, app);
    const strays = new Map();
    for (const location of app.length ? [] : ctx.locations.roots) {
        for (const f of scanFolders(ctx, ctx.all, depotNames(location, e), location)) strays.set(f.appid, [...strays.get(f.appid) ?? [], f]);
    }
    return { ctx, games, strays };
}

async function runScan({ ctx, games, strays }, { quick, workers }, e) {
    const known = new Set(games.map((g) => g.appid));
    const folders = [...strays].filter(([appid]) => !known.has(appid));
    const count = games.length + folders.length;
    e.line('start', { v: 1, tool: 'verify', total: count, locations: ctx.locations.roots });
    const results = [];
    const note = (i, game, result, what) => {
        results.push(result);
        for (const f of result.findings) e.line('finding', f);
        const n = result.findings.length;
        e.text(`${i}/${count}  ${game.appid}  ${game.name}  ${what}  ${n ? `${n} ${n === 1 ? 'finding' : 'findings'}` : 'ok'}`);
    };
    for (const [i, game] of games.entries()) {
        e.line('depot', { i: i + 1, n: count, appid: game.appid, name: game.name });
        let last = 0;
        const onProgress = (done, total) => {
            if (done < total && Date.now() - last < 100) return;
            last = Date.now();
            e.line('progress', { appid: game.appid, done, total });
        };
        const result = await scanResult(ctx, game, { quick, workers, onProgress });
        result.findings.push(...strays.get(game.appid) ?? []);
        const unavailable = result.findings.some((f) => f.code === 'storage-unavailable');
        note(i + 1, game, result, unavailable ? 'unavailable' : game.build_id ? `${result.chunks} chunks` : game.rar_filename ? 'archive' : 'no files');
    }
    for (const [i, [appid, findings]] of folders.entries()) {
        const game = strayGame(appid);
        e.line('depot', { i: games.length + i + 1, n: count, appid: game.appid, name: game.name });
        note(games.length + i + 1, game, { game, findings, chunks: 0, badChunks: 0, badBytes: 0, affected: [] }, 'folder');
    }
    return results;
}

// Prints the report, saves it under <data>/logs (and as JSON when asked) and returns where the text went, or null.
function finish(dataDir, results, summary, json, e) {
    const text = textReport(results, summary);
    e.text(text.trimEnd());

    // Never over a report that is there: a repair is followed by a quick scan within the same second, and the repair's is the one to keep.
    const base = path.join(dataDir, 'logs', `verify-${stamp(new Date())}`);
    let report = `${base}.txt`;
    try {
        fs.mkdirSync(path.dirname(report), { recursive: true });
        for (let n = 1; ; n++) {
            try { fs.writeFileSync(report, text, { flag: 'wx' }); break; } catch (err) {
                if (err.code !== 'EEXIST') throw err;
                report = `${base}-${n}.txt`;
            }
        }
        e.text(`Report: ${report}`);
    } catch (err) {
        process.stderr.write(`Could not write the report ${report} (${err.code ?? err.message})\n`);
        report = null;
    }
    if (json) fs.writeFileSync(path.resolve(json), jsonReport(results, summary));
    return report;
}

async function scan({ data, app, quick, json, workers = DEFAULT_WORKERS }, e) {
    const dataDir = resolveDataDir(data, process.env, serverDir);
    const db = openDb(dataDir, { write: false });
    let loaded;
    // Closed before the long part, so a scan next to a running server holds nothing of it.
    try { loaded = load(db, dataDir, app, e); } finally { db.close(); }

    const results = await runScan(loaded, { quick, workers }, e);
    const problems = results.filter((r) => r.findings.length).length;
    const summary = { checked: results.length, clean: results.length - problems, problems, quarantinedBytes: 0 };
    const report = finish(dataDir, results, summary, json, e);

    const code = problems ? 1 : 0;
    e.line('done', { code, checked: summary.checked, clean: summary.clean, problems, report });
    return code;
}

function ask(question) {
    return new Promise((resolve) => {
        const lines = readline.createInterface({ input: process.stdin });
        let answer = '';
        lines.once('line', (line) => { answer = line; lines.close(); });
        lines.once('close', () => resolve(answer));
        process.stdout.write(question);
    });
}

// What repair makes of the scan: the same scan, then the plan, then (after a yes) the changes, with the server stopped. The lock
// is taken first and held to the end, so nothing starts up between the scan and the changes. Exit 1 while any game still has
// damage that no repair fixes (a bad chunk stays missing until it is uploaded again); cleanup alone does not count. The paths of extra
// locations are absolute, so a copied data folder still names the live drives: nothing there is changed unless the path is given.
async function repair({ data, app, quick, json, workers = DEFAULT_WORKERS, 'allow-location': allow, prune, yes }, e) {
    const dataDir = resolveDataDir(data, process.env, serverDir);
    const db = openDb(dataDir, { write: true });
    let started = false;
    try {
        lockForRepair(db);
        const loaded = load(db, dataDir, app, e);
        const { locations } = loaded.ctx;
        const allowed = new Set([MAIN_ID]);
        for (const typed of allow) {
            const location = locations.byPath(typed);
            if (!location) throw new Error(`no depot location has the path ${typed}`);
            allowed.add(location.id);
        }
        const results = await runScan(loaded, { quick, workers }, e);
        const sizeOf = (appid, rel) => {
            try { return fs.lstatSync(path.join(loaded.ctx.depotDir(appid), ...rel.split('/'))).size; } catch { return 0; }
        };
        const plan = planRepair(results, { prune, sizeOf, heldBy: (appid) => (allowed.has(locations.idOf(appid)) ? null : locations.rootOf(appid)) });
        for (const line of describePlan(plan)) e.text(line);
        for (const g of plan.games) e.line('plan', { appid: g.appid, name: g.name, actions: g.actions.length, bytes: g.bytes, hide: g.hide });

        let applied = { moved: 0, bytes: 0, deleted: 0, hidden: [], failed: [], touched: [] };
        if (!plan.games.length) e.text(plan.held.length ? 'Nothing was changed.' : 'Nothing to repair.');
        else if (!yes && !/^y(es)?$/i.test((await ask('Apply this plan? [y/N] ')).trim())) e.text('Nothing was changed.');
        else {
            started = true;
            applied = await applyRepair(loaded.ctx, db, plan, e);
        }

        // What the games are now: the touched ones looked at again, without hashing what was hashed a moment ago.
        const touched = new Set(applied.touched);
        const final = [];
        let repaired = 0;
        if (touched.size) {
            const { ctx, games } = readContext(db, dataDir, app);
            const rows = new Map(games.map((g) => [g.appid, g]));
            for (const before of results) {
                if (!touched.has(before.game.appid)) { final.push(before); continue; }
                const after = settle(before, await scanResult(ctx, rows.get(before.game.appid), { quick: true, workers }));
                if (!after.findings.length) repaired++;
                final.push(after);
            }
        } else {
            for (const before of results) final.push(before);
        }

        const problems = final.filter((r) => r.findings.length).length;
        const summary = { checked: final.length, clean: final.length - problems - repaired, repaired, problems, quarantinedBytes: applied.bytes };
        const report = finish(dataDir, final, summary, json, e);

        const code = applied.failed.length || final.some((r) => r.findings.some(isDamage)) ? 1 : 0;
        e.line('done', { code, checked: summary.checked, clean: summary.clean, repaired, problems, report, moved: applied.moved, bytes: applied.bytes, deleted: applied.deleted, hidden: applied.hidden });
        return code;
    } catch (err) {
        // Once the apply has started the files may be moved, so this is no "cannot run" (2): damage is left, and a rerun finishes.
        if (!started) throw err;
        const message = `${err.message.replace(/\.+$/, '')}. The repair had started, so some changes are made already: run it again to check the result and finish what is left.`;
        process.stderr.write(`Error: ${message}\n`);
        e.line('error', { message });
        e.line('done', { code: 1 });
        return 1;
    } finally { db.close(); }
}

const COMMANDS = new Map([
    ['list', { run: list, flags: ['data', 'ndjson'] }],
    ['scan', { run: scan, flags: ['data', 'ndjson', 'app', 'quick', 'json', 'workers'] }],
    ['repair', {
        run: repair,
        flags: ['data', 'ndjson', 'app', 'quick', 'json', 'workers', 'allow-location', 'prune', 'yes'],
        check: (flags) => { if (flags.ndjson && !flags.yes) throw new UsageError('--ndjson needs --yes: nobody can answer the question on the screen'); },
    }],
]);

async function main(argv) {
    const [command, ...rest] = argv;
    const entry = COMMANDS.get(command);
    let flags;
    try {
        if (!entry) throw new UsageError(command === undefined ? 'no command given' : `unknown command ${command}`);
        flags = parse(rest, entry.flags);
        entry.check?.(flags);
    } catch (err) {
        if (!(err instanceof UsageError)) throw err;
        process.stderr.write(`${err.message}\n${USAGE}`);
        return 2;
    }

    const e = createEmitter({ ndjson: flags.ndjson, out: process.stdout, err: process.stderr });
    try {
        return await entry.run(flags, e);
    } catch (err) {
        process.stderr.write(`Error: ${err.message}\n`);
        e.line('error', { message: err.message });
        e.line('done', { code: 2 });
        return 2;
    }
}

// process.exit can cut off output still queued on a pipe, so the streams drain first.
const drain = (stream) => new Promise((resolve) => stream.write('', resolve));

main(process.argv.slice(2)).then(async (code) => {
    await Promise.all([drain(process.stdout), drain(process.stderr)]);
    process.exit(code);
});
