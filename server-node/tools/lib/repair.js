'use strict';
// What repair does about what a scan found. planRepair decides from the findings alone; applyRepair does it in an order a
// crash can be recovered from: the files, then one database transaction, then the metadata file, each step safe to run again.
// Bad data is moved to depots/<appid>/quarantine/<stamp>/, never deleted; only empty files and, with --prune, unused ones go.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { CHUNK_SIZE, OLD_LIST, sha256, chunkPath, lengthPath, metaPath } = require('./format');
const { buildMeta } = require('./meta');
const { bytes, stamp } = require('./report');
const { plainName } = require('./scan');

const LISTED = 20;
const LIST = /^build\.[0-9a-f]{64}\.json$/;
const CHUNK = /^chunks\/([0-9a-f]{2})\/([0-9a-f]{64})\.[zr]$/;
const LENGTH = /^chunks\/([0-9a-f]{2})\/([0-9a-f]{64})\.n$/;
const TMP = /\.tmp$/i;
const gone = (e) => e.code === 'ENOENT' || e.code === 'ENOTDIR';

// What a game is left with that no repair can fix and is no mere cleanup: these findings keep the exit code at 1.
const HARMLESS = new Set(['unused', 'empty', 'image-extra', 'folder-no-row']);
const isDamage = (finding) => !HARMLESS.has(finding.code);

// A depot-relative path made of plain names only, three levels at most, and never inside quarantine/ itself.
const parts = (rel) => (typeof rel === 'string' ? rel.split('/') : []);
const plainPath = (rel) => parts(rel).length >= 1 && parts(rel).length <= 3 && parts(rel).every(plainName) && parts(rel)[0].toLowerCase() !== 'quarantine';
// A hash-named file of the layout the server uses, the folder being the first two characters of the hash.
const named = (pattern, rel, hash) => {
    const m = pattern.exec(typeof rel === 'string' ? rel : '');
    return Boolean(m) && m[1] === m[2].slice(0, 2) && (hash === undefined || hash === m[2]);
};
// What the scan calls unused and a repair may delete: chunks and their length files, old build lists, and leftover temporary files.
const prunable = (rel) => {
    if (!plainPath(rel)) return false;
    const [top] = parts(rel);
    if (parts(rel).length === 3 && top === 'chunks') return CHUNK.test(rel) || LENGTH.test(rel) || TMP.test(rel);
    return parts(rel).length === 1 ? OLD_LIST.test(rel) || TMP.test(rel) : top === 'chunks' || (top === 'images' && TMP.test(rel));
};
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const RANK = { 'rewrite-n': 3, quarantine: 2, delete: 1 };
const FILE_KINDS = ['quarantine', 'rewrite-n', 'delete'];
const ROW_KINDS = ['clear-archive', 'set-sizes', 'drop-image-row'];

// results are ScanResults. Per game it makes the actions the findings call for, and answers a finding it cannot act on (no path,
// or one that is no plain name inside the depot) with `skipped`. A path-less finding is only ever a database action. sizeOf(appid,
// path) is how big a file to quarantine is; planRepair itself never touches the disk. heldBy(appid) is the path of an extra
// depot location nobody allowed a repair on, or null: its games are only named, in `held`.
function planRepair(results, { prune = false, sizeOf = () => 0, heldBy = () => null } = {}) {
    const plan = { games: [], unused: [], skipped: [], held: [] };
    for (const { game, findings } of results) {
        const { appid } = game;
        const files = new Map();
        const rows = [];
        let hide = false;
        let metaBad = false;
        let noFolder = false;
        let unused = 0;
        let unusedChunks = 0;
        const skip = (f, why) => plan.skipped.push({ appid, code: f.code, path: f.path, why });
        const add = (action) => {
            const old = files.get(action.path);
            if (!old || RANK[action.kind] > RANK[old.kind]) files.set(action.path, action);
        };
        const quarantine = (f) => add({ kind: 'quarantine', path: f.path, code: f.code, bytes: sizeOf(appid, f.path) });

        for (const f of findings) {
            if (f.fix === 'none') continue;
            // Hiding is a change of the row, no path in it; the path rules below are for what is done to files.
            if (f.hides) hide = true;
            switch (f.code) {
                case 'list-bad':
                    if (!LIST.test(f.path ?? '')) skip(f, 'not the name of a build list');
                    else quarantine(f);
                    break;
                case 'list-missing':
                    if (f.path !== undefined && !LIST.test(f.path)) skip(f, 'not the name of a build list');
                    break;
                case 'chunk-missing':
                    if (!named(CHUNK, f.path, f.hash)) skip(f, 'not the name of a chunk');
                    break;
                case 'chunk-size':
                case 'chunk-corrupt':
                    if (!named(CHUNK, f.path, f.hash)) skip(f, 'not the name of a chunk');
                    else quarantine(f);
                    break;
                case 'length-bad':
                    if (f.hash === undefined || !named(LENGTH, f.path, f.hash)) skip(f, 'not the name of a length file');
                    else add({ kind: 'rewrite-n', path: f.path, hash: f.hash });
                    break;
                case 'sizes':
                    if (![f.install_size, f.file_size].every((n) => Number.isSafeInteger(n) && n >= 0)) skip(f, 'no totals from the list');
                    else rows.push({ kind: 'set-sizes', install_size: f.install_size, file_size: f.file_size });
                    break;
                case 'archive-missing':
                case 'archive-size':
                case 'archive-corrupt':
                    // No path is a name that is no file name: nothing to move, and no row to clear that a file name stands for.
                    if (f.path === undefined) break;
                    if (!plainName(f.path)) skip(f, 'not a file name');
                    else {
                        if (f.code !== 'archive-missing') quarantine(f);
                        if (!rows.some((r) => r.kind === 'clear-archive')) rows.push({ kind: 'clear-archive', file: f.path });
                    }
                    break;
                case 'image-missing':
                    if (typeof f.type !== 'string' || !f.type || (f.path !== undefined && !(f.path.startsWith('images/') && plainName(f.path.slice(7))))) skip(f, 'no image type to drop');
                    else rows.push({ kind: 'drop-image-row', type: f.type });
                    break;
                case 'meta-bad':
                    if (f.path !== `depot.${appid}.json`) skip(f, 'not the metadata file of this game');
                    else metaBad = true;
                    break;
                case 'unused':
                    unused++;
                    if (parts(f.path)[0] === 'chunks') unusedChunks++;
                    if (prune) {
                        if (prunable(f.path)) add({ kind: 'delete', path: f.path, why: 'unused' });
                        else skip(f, 'not a file that is deleted as unused');
                    }
                    break;
                case 'empty':
                    if (parts(f.path)[0] !== 'chunks' || !plainPath(f.path)) skip(f, 'not an empty file of chunks/');
                    else add({ kind: 'delete', path: f.path, why: 'empty' });
                    break;
                case 'row-no-folder':
                    noFolder = true;
                    break;
                default:
                    break;
            }
        }

        const willHide = hide && Boolean(game.is_active);
        const actions = [];
        for (const kind of FILE_KINDS) for (const action of files.values()) if (action.kind === kind) actions.push(action);
        for (const kind of ROW_KINDS) for (const action of rows) if (action.kind === kind) actions.push(action);
        // The metadata file holds the row, so any change of the row is written into it last. A game with no folder gets none: writing
        // it would make the folder.
        if ((willHide || rows.length || metaBad) && !noFolder) actions.push({ kind: 'rewrite-meta', path: `depot.${appid}.json` });
        const location = heldBy(appid);
        if (location !== null) {
            if (actions.length || willHide) plan.held.push({ appid, name: game.name, location });
            continue;
        }
        if (actions.length || willHide) {
            let quarantined = 0;
            for (const action of actions) if (action.kind === 'quarantine') quarantined += action.bytes;
            plan.games.push({ appid, name: game.name, actions, hide: willHide, bytes: quarantined });
        }
        if (unused) plan.unused.push({ appid, name: game.name, count: unused, noBuild: !game.build_id && unusedChunks > 0, prune });
    }
    return plan;
}

const LABEL = {
    'quarantine': (a) => `move to quarantine: ${a.path} (${bytes(a.bytes)})`,
    'rewrite-n': (a) => `rewrite the length file ${a.path}`,
    'delete': (a) => `delete ${a.path} (${a.why === 'empty' ? 'empty' : 'unused'})`,
    'set-sizes': (a) => `set install_size to ${a.install_size} and file_size to ${a.file_size}, as the build list says`,
    'clear-archive': () => 'clear rar_filename, sha256 and file_size',
    'drop-image-row': (a) => `drop the ${a.type} image row`,
    'rewrite-meta': (a) => `rewrite ${a.path}`,
};

// The plan for people. A game without a build counts every chunk it holds as unused, so the line says so in words: a game
// that was only partly uploaded looks the same, and the admin client would have resumed it from those chunks.
function describePlan(plan) {
    const lines = [];
    if (plan.games.length) {
        lines.push('Repair plan:');
        let actions = 0;
        let quarantined = 0;
        for (const g of plan.games) {
            lines.push(`${g.appid}  ${g.name}${g.hide ? '   will be hidden, re-upload needed' : ''}`);
            actions += g.actions.length;
            quarantined += g.bytes;
            for (const kind of [...FILE_KINDS, ...ROW_KINDS, 'rewrite-meta']) {
                const same = g.actions.filter((a) => a.kind === kind);
                for (const a of same.slice(0, LISTED)) lines.push(`  ${LABEL[kind](a)}`);
                if (same.length > LISTED) lines.push(`  and ${same.length - LISTED} more of the same`);
            }
        }
        lines.push(`${count(actions, 'action', 'actions')} in ${count(plan.games.length, 'game', 'games')}, ${bytes(quarantined)} to quarantine.`);
    }
    for (const u of plan.unused) {
        if (u.noBuild) {
            lines.push(`${u.appid}  ${u.name}: no build, so every chunk in it counts as unused (${count(u.count, 'file', 'files')}); a game that was only partly uploaded looks like this`);
            lines.push(u.prune ? '  will be deleted (--prune); the admin client would have resumed that upload from them' : '  kept; --prune would delete them');
        } else {
            const files = count(u.count, 'unused file', 'unused files');
            lines.push(u.prune ? `${u.appid}  ${u.name}: ${files} will be deleted (--prune)` : `${u.appid}  ${u.name}: ${files} kept (--prune deletes them)`);
        }
    }
    for (const location of new Set(plan.held.map((h) => h.location))) {
        const held = plan.held.filter((h) => h.location === location);
        lines.push(`Nothing is changed on ${location} (${count(held.length, 'game', 'games')} to repair); --allow-location "${location}" repairs there too:`);
        for (const h of held.slice(0, LISTED)) lines.push(`  ${h.appid}  ${h.name}`);
        if (held.length > LISTED) lines.push(`  and ${held.length - LISTED} more`);
    }
    for (const s of plan.skipped.slice(0, LISTED)) lines.push(`cannot act on ${s.code} of ${s.appid}${s.path === undefined ? '' : ` (${s.path})`}: ${s.why}`);
    if (plan.skipped.length > LISTED) lines.push(`and ${plan.skipped.length - LISTED} more findings it cannot act on`);
    return lines;
}

function within(root, dir) {
    const rel = path.relative(root, dir);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function writeAtomic(target, data) {
    const temp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
        fs.writeFileSync(temp, data);
        fs.renameSync(temp, target);
    } catch (e) {
        fs.rmSync(temp, { force: true });
        throw e;
    }
}

// The file operations on one depot folder. Nothing is done to a name that is not a plain file, and nothing in or out of a
// folder whose real place is outside the depot (a link): the real path is looked at on both sides, with the same function.
function depotFiles(depotDir, when) {
    const real = new Map();
    const realOf = (dir) => {
        if (!real.has(dir)) real.set(dir, fs.realpathSync(dir));
        return real.get(dir);
    };
    const inDepot = (dir) => within(realOf(depotDir), realOf(dir));
    const at = (rel) => path.join(depotDir, ...rel.split('/'));
    // null when there is nothing there (a rerun finds it done); a link is a file here, as moving it moves the link and not what it points to.
    const entry = (file, rel) => {
        let st;
        try { st = fs.lstatSync(file); } catch (e) { if (gone(e)) return null; throw e; }
        if (!st.isFile() && !st.isSymbolicLink()) throw new Error(`${rel} is not a file`);
        return st;
    };
    const present = (file) => {
        try { fs.lstatSync(file); return true; } catch (e) { if (gone(e)) return false; throw e; }
    };
    // Rename replaces an existing file on Windows, so a name taken by an earlier run of the same second gets a number.
    const free = (file) => {
        for (let n = 0; n < 1000; n++) if (!present(n ? `${file}.${n}` : file)) return n ? `${file}.${n}` : file;
        throw new Error(`no free name beside ${file}`);
    };

    return {
        isThere: (rel) => present(at(rel)),

        quarantine(rel) {
            const from = at(rel);
            const st = entry(from, rel);
            if (!st) return null;
            if (!inDepot(path.dirname(from))) throw new Error(`${rel} is in a folder that leads out of the depot`);
            const base = path.join(depotDir, 'quarantine');
            let q = null;
            try { q = fs.lstatSync(base); } catch (e) { if (!gone(e)) throw e; }
            if (q && (q.isSymbolicLink() || !q.isDirectory())) throw new Error('the quarantine folder is not a plain folder, so nothing is moved into it');
            const to = free(path.join(base, when, ...rel.split('/')));
            // A link in quarantine/<stamp> or below it would have mkdir make folders behind it, so the deepest folder that exists is looked at first.
            let top = path.dirname(to);
            while (!present(top)) top = path.dirname(top);
            if (!inDepot(top)) throw new Error('the quarantine folder leads out of the depot');
            fs.mkdirSync(path.dirname(to), { recursive: true });
            fs.renameSync(from, to);
            if (!entry(to, rel) || present(from)) throw new Error(`${rel} could not be moved: the move did not leave it where it should be`);
            return { size: st.size, to: path.relative(depotDir, to).split(path.sep).join('/') };
        },

        remove(rel, onlyEmpty) {
            const file = at(rel);
            const st = entry(file, rel);
            if (!st || (onlyEmpty && !(st.isFile() && st.size === 0))) return false;
            if (!inDepot(path.dirname(file))) throw new Error(`${rel} is in a folder that leads out of the depot`);
            fs.unlinkSync(file);
            return true;
        },

        // Only from a chunk that unpacks to what its name says: a length file beside a bad chunk would make the server call it present.
        rewriteLength(rel, hash) {
            const chunk = chunkPath(depotDir, hash, 1);
            const st = entry(chunk, rel);
            if (!st) return false;
            if (!inDepot(path.dirname(chunk))) throw new Error(`${rel} is in a folder that leads out of the depot`);
            let plain;
            try { plain = zlib.zstdDecompressSync(fs.readFileSync(chunk), { maxOutputLength: CHUNK_SIZE }); } catch { plain = null; }
            if (!plain || sha256(plain) !== hash) throw new Error('the chunk does not match its name, so the length file was not written (a full repair quarantines the chunk)');
            const text = String(plain.length);
            const target = lengthPath(depotDir, hash);
            let now = null;
            try { now = fs.readFileSync(target, 'utf8'); } catch (e) { if (!gone(e)) throw e; }
            if (now === text) return false;
            writeAtomic(target, text);
            return true;
        },

        rewriteMeta(db, appid) {
            if (!fs.statSync(depotDir, { throwIfNoEntry: false })?.isDirectory()) return false;
            const text = buildMeta(db, appid);
            const target = metaPath(depotDir, appid);
            let same = false;
            try { same = fs.readFileSync(target, 'utf8') === text; } catch { same = false; }
            if (same) return false;
            writeAtomic(target, text);
            return true;
        },
    };
}

// Changes what the plan says to; the server is not running (the caller holds the lock). Failures of one file are reported and
// the rest goes on: a game whose bad file could not be moved is still hidden, but keeps the archive fields that name that file.
async function applyRepair(ctx, db, plan, emit) {
    const when = ctx.stamp ?? stamp(new Date());
    const out = { moved: 0, bytes: 0, deleted: 0, hidden: [], failed: [], touched: [], stamp: when };
    for (const game of plan.games) {
        const { appid } = game;
        out.touched.push(appid);
        const files = depotFiles(ctx.depotDir(appid), when);
        const fixed = (kind, file) => emit.line('fixed', { appid, kind, ...(file !== undefined && { path: file }) });
        const failedMoves = new Set();
        const notThere = [];
        const didHere = { moved: 0, bytes: 0, deleted: 0 };
        const attempt = (action, what) => {
            try { return what(); } catch (e) {
                out.failed.push({ appid, kind: action.kind, path: action.path, message: e.message });
                if (action.kind === 'quarantine') failedMoves.add(action.path);
                emit.line('error', { appid, kind: action.kind, path: action.path, message: e.message });
                emit.text(`${appid}: could not ${action.kind === 'quarantine' ? 'move' : action.kind === 'delete' ? 'delete' : 'rewrite'} ${action.path}: ${e.message}`);
                return undefined;
            }
        };
        // On a drive that is gone every file looks moved already, and the row would be changed for a game nothing is wrong with.
        const lost = () => {
            if (ctx.locations.isAvailable(appid)) return false;
            const message = 'the depot location is no longer available, so the repair of this game was stopped and its row is as it was';
            out.failed.push({ appid, kind: 'storage', message });
            emit.line('error', { appid, message });
            emit.text(`${appid}: ${message}`);
            return true;
        };
        if (lost()) continue;

        for (const action of game.actions) {
            if (action.kind === 'quarantine') {
                const moved = attempt(action, () => files.quarantine(action.path));
                if (moved === null) notThere.push(action);
                if (!moved) continue;
                didHere.moved++;
                didHere.bytes += moved.size;
                fixed('quarantine', action.path);
            } else if (action.kind === 'rewrite-n') {
                if (attempt(action, () => files.rewriteLength(action.path, action.hash))) fixed('rewrite-n', action.path);
            } else if (action.kind === 'delete') {
                if (attempt(action, () => files.remove(action.path, action.why === 'empty'))) {
                    didHere.deleted++;
                    fixed('delete', action.path);
                }
            }
        }
        out.moved += didHere.moved;
        out.bytes += didHere.bytes;
        out.deleted += didHere.deleted;

        // Test seam: stops the run where a crash or Ctrl+C would leave it, after the files and before the database.
        if (process.env.FUME_VERIFY_CRASH_AFTER === 'move') process.exit(9);

        if (lost()) continue;
        // Not there is a move done before, by an earlier run or by a game sharing the folder, unless the drive only dropped out.
        for (const action of notThere) {
            attempt(action, () => { if (files.isThere(action.path)) throw new Error('it was not there at first and is now, so it was not moved: run the repair again'); });
        }
        const rows = game.actions.filter((a) => ROW_KINDS.includes(a.kind));
        const changed = [];
        if (rows.length || game.hide) {
            db.exec('BEGIN IMMEDIATE');
            try {
                for (const kind of ROW_KINDS) {
                    for (const a of rows.filter((r) => r.kind === kind)) {
                        if (kind === 'clear-archive') {
                            if (failedMoves.has(a.file)) emit.text(`${appid}: the archive fields stay as they are, as ${a.file} could not be moved`);
                            else if (db.prepare("UPDATE depots SET rar_filename='', sha256=NULL, file_size=0 WHERE appid=? AND (rar_filename IS NOT '' OR sha256 IS NOT NULL OR file_size IS NOT 0)").run(appid).changes) changed.push(kind);
                        } else if (kind === 'set-sizes') {
                            if (db.prepare('UPDATE depots SET install_size=?, file_size=? WHERE appid=? AND (install_size IS NOT ? OR file_size IS NOT ?)').run(a.install_size, a.file_size, appid, a.install_size, a.file_size).changes) changed.push(kind);
                        } else if (db.prepare('DELETE FROM depot_images WHERE appid=? AND type=?').run(appid, a.type).changes) changed.push(kind);
                    }
                }
                if (game.hide && db.prepare('UPDATE depots SET is_active=0 WHERE appid=? AND is_active IS NOT 0').run(appid).changes) {
                    changed.push('hide');
                    out.hidden.push(appid);
                }
                db.exec('COMMIT');
            } catch (e) {
                try { db.exec('ROLLBACK'); } catch { /* the transaction is already gone */ }
                throw e;
            }
            for (const kind of changed) fixed(kind);
        }

        const meta = game.actions.find((a) => a.kind === 'rewrite-meta');
        if (meta && attempt(meta, () => files.rewriteMeta(db, appid))) fixed('rewrite-meta', meta.path);

        const said = [];
        if (didHere.moved) said.push(`moved ${count(didHere.moved, 'file', 'files')} (${bytes(didHere.bytes)}) to quarantine/${when}`);
        if (didHere.deleted) said.push(`deleted ${count(didHere.deleted, 'file', 'files')}`);
        if (changed.includes('hide')) said.push('hidden');
        if (said.length) emit.text(`${appid}  ${game.name}: ${said.join(', ')}`);
    }
    return out;
}

// After a repair a game is what the re-check says, plus what the re-check cannot see again. It does not hash, so a chunk or an
// archive that is bad by its content or cannot be read is no longer found by it, and a file that was moved away is gone from it;
// the game still needs a re-upload, or still has damage no repair fixes, and a folder in the wrong
// location is not looked for again. What the repair fixed (a length file, the totals) is not kept.
const sameFinding = (f) => (f.hides ? `hide ${f.hash ?? f.path ?? f.code}` : `${f.code} ${f.hash ?? ''} ${f.path ?? ''}`);
function settle(before, after) {
    const seen = new Set(after.findings.map(sameFinding));
    const kept = before.findings.filter((f) => (f.hides || (f.fix === 'none' && isDamage(f)) || f.code === 'folder-no-row') && !seen.has(sameFinding(f)));
    if (!kept.length) return after;
    return { ...after, findings: [...kept, ...after.findings], chunks: before.chunks, badChunks: before.badChunks, badBytes: before.badBytes, affected: before.affected };
}

module.exports = { planRepair, applyRepair, describePlan, settle, isDamage };
