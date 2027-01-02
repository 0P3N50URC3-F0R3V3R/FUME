'use strict';

// Depot folders on other drives. The main folder, <data>/depots, is location "main" and has no row.

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');

const MARKER = '.fume-depot.json';
const WIN = process.platform === 'win32';
const MAIN_ID = 'main';

const SYSTEM_NAMES = /^[a-z]:\\(windows|program files|program files \(x86\)|programdata|users|\$recycle\.bin|system volume information)(\\|$)/i;
const LINUX_SYSTEM = /^\/(bin|boot|dev|etc|lib[^/]*|proc|root|sbin|sys|usr|var|home)(\/|$)|^\/$/;

const NETWORK  = 'Network drives cannot hold depots';
const SYSTEM   = 'System folders cannot hold depots';
const NO_DRIVE = 'That drive does not exist';
const SAME     = 'There is already a depot location on that drive';

class StorageUnavailable extends Error {
    constructor() {
        super('Game storage is unavailable');
        this.status = 503;
    }
}

function depotPathIn(root, ...parts) {
    const base = path.resolve(root);
    const p = path.resolve(base, ...parts);
    if (p !== base && !p.startsWith(base + path.sep)) throw new Error('Path escapes depots dir');
    return p;
}

const fail = (error) => ({ success: false, error });
const fold = (p) => (WIN ? p.toLowerCase() : p);
const isUnc = (p) => WIN && /^[\\/]{2}/.test(p);
const isRoot = (p) => p === path.parse(p).root;
// Node makes a literal "Windows." folder that other Windows programs read as "Windows".
const dotted = (p) => WIN && p.split(path.sep).some((part) => /[. ]$/.test(part));
// A colon past the drive letter is stream syntax: "Windows.::$INDEX_ALLOCATION" makes another such folder.
const streamed = (p) => WIN && p.includes(':', 2);
// Code units of the upper-cased names: culture order differs between the two servers' runtimes.
const byName = (a, b) => {
    const [x, y] = [a.name.toUpperCase(), b.name.toUpperCase()];
    return x < y ? -1 : x > y ? 1 : 0;
};
const under = (p, dir) => fold(p) === fold(dir) || fold(p).startsWith(fold(dir.endsWith(path.sep) ? dir : dir + path.sep));

// The real path of p, following junctions and subst through its nearest existing folder; base is null when
// not even the drive exists.
function resolveReal(p) {
    const rest = [];
    for (let cur = p; ; cur = path.dirname(cur)) {
        try {
            const base = fs.realpathSync.native(cur);
            return { real: path.join(base, ...rest), base };
        } catch {
            if (path.dirname(cur) === cur) return { real: p, base: null };
            rest.unshift(path.basename(cur));
        }
    }
}

const unquote = (input) => String(input ?? '').trim().replace(/^"(.*)"$/, '$1');

// Typed text to an absolute path, or '' when it is not one.
function normalize(input) {
    let p = unquote(input);
    if (WIN && /^[a-z]:$/i.test(p)) p += path.sep;
    // Windows counts \games as absolute, on whatever drive the server runs from.
    const full = WIN ? /^([a-z]:|[\\/])[\\/]/i.test(p) : path.isAbsolute(p);
    return full ? path.resolve(p) : '';
}

function readMarker(dir) {
    try {
        const { id } = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8'));
        return typeof id === 'string' ? id : null;
    } catch {
        return null;
    }
}

function space(dir) {
    try {
        const s = fs.statfsSync(dir);
        return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    } catch {
        return { free: null, total: null };
    }
}

function isDirectory(p) {
    try { return fs.statSync(p).isDirectory(); }
    catch { return false; }
}

function createStorage({ db, dataDir, env = process.env }) {
    const mainDir = path.join(path.resolve(dataDir), 'depots');

    const testVolumes = (env.FUME_TEST_VOLUMES || '').split(';').filter(Boolean).map((pair) => {
        const at = pair.lastIndexOf('=');
        return { dir: resolveReal(path.resolve(pair.slice(0, at))).real, volume: `test:${pair.slice(at + 1)}` };
    });
    const testVolume = (real) => testVolumes.find((v) => under(real, v.dir))?.volume;

    // Not from USERPROFILE: under a service account it is not where the users are.
    const systemDirs = WIN
        ? [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData,
            process.env.SystemDrive && `${process.env.SystemDrive}\\Users`]
            .filter(Boolean).map((d) => resolveReal(d).real)
        : [];

    const volumeOf = ({ real, base }) => testVolume(real) ?? (base === null ? null : fs.statSync(base).dev);

    function knownVolume(resolved) {
        try { return volumeOf(resolved); }
        catch { return null; }
    }

    function blocked(p, real) {
        if (isUnc(real)) return NETWORK;
        if (dotted(p) || dotted(real)) return SYSTEM;
        if (testVolume(real) !== undefined) return null;
        const system = WIN ? SYSTEM_NAMES.test(real) || systemDirs.some((d) => under(real, d)) : LINUX_SYSTEM.test(real);
        return system ? SYSTEM : null;
    }

    const rows = () => db.prepare('SELECT id, path FROM depot_locations ORDER BY rowid').all();
    const row = (id) => db.prepare('SELECT id, path FROM depot_locations WHERE id=?').get(id);
    const all = () => [{ id: MAIN_ID, path: mainDir }, ...rows()];

    const usedVolumes = (locations) =>
        new Set(locations.map((l) => knownVolume(resolveReal(l.path))).filter((v) => v !== null));

    function isAvailable(id) {
        if (id === MAIN_ID) return true;
        const location = row(id);
        return !!location && readMarker(location.path) === id;
    }

    const seen = new Map(rows().map((l) => [l.id, isAvailable(l.id)]));
    // Refused or listed as unavailable since the last check: a drive can go and return between two of them.
    const missed = new Set();

    function describe(location) {
        const available = isAvailable(location.id);
        const { games } = db.prepare('SELECT COUNT(*) AS games FROM depots WHERE COALESCE(location_id, ?)=?')
            .get(MAIN_ID, location.id);
        return {
            id: location.id,
            path: location.path,
            available,
            ...(available ? space(location.path) : { free: null, total: null }),
            games,
        };
    }

    const list = () => all().map(describe);

    function locationOf(appid) {
        const game = db.prepare('SELECT location_id FROM depots WHERE appid=?').get(appid)
            ?? db.prepare('SELECT location_id FROM depots WHERE appid=? COLLATE NOCASE').get(appid);
        return game?.location_id ?? MAIN_ID;
    }

    function rootFor(id) {
        if (!isAvailable(id)) {
            missed.add(id);
            throw new StorageUnavailable();
        }
        return id === MAIN_ID ? mainDir : row(id).path;
    }

    const rootOf = (appid) => rootFor(locationOf(appid));
    const availableRoots = () => all().filter((l) => isAvailable(l.id));

    function unavailableAppids() {
        const up = new Set(availableRoots().map((l) => l.id));
        const off = db.prepare('SELECT appid, location_id FROM depots WHERE location_id IS NOT NULL ORDER BY appid').all()
            .filter((g) => !up.has(g.location_id));
        for (const g of off) missed.add(g.location_id);
        return off.map((g) => g.appid);
    }

    function add(input) {
        // Checked as typed: resolving turns \\server into a folder on the current drive.
        if (isUnc(unquote(input))) return fail(NETWORK);
        let target = normalize(input);
        if (!target) return fail(NO_DRIVE);
        if (streamed(target)) return fail(SYSTEM);
        let resolved = resolveReal(target);
        if (WIN && (isRoot(target) || isRoot(resolved.real))) {
            target = path.join(target, 'FUME-depots');
            resolved = resolveReal(target);
        }

        const refusal = blocked(target, resolved.real);
        if (refusal) return fail(refusal);
        if (resolved.base === null) return fail(NO_DRIVE);
        let volume;
        try { volume = volumeOf(resolved); }
        catch (e) { return fail(e.message); }

        const markerId = readMarker(target);
        const known = markerId ? row(markerId) : undefined;
        const moved = !!known && !isAvailable(known.id);
        // A replaced disk: the recorded folder has no marker to recognise it by, or one from another server.
        const lost = known ? undefined
            : rows().find((l) => fold(resolveReal(l.path).real) === fold(resolved.real));
        const own = moved ? known : lost;
        // Windows may have given this disk the letter of a missing one, whose recorded path then points here.
        const others = moved ? availableRoots() : all().filter((l) => l.id !== lost?.id);
        if (usedVolumes(others).has(volume)) return fail(SAME);
        if (known && !moved) return fail(`This location is still available at ${known.path}`);

        const id = own?.id ?? crypto.randomBytes(6).toString('hex');
        if (!moved) {
            try {
                fs.mkdirSync(target, { recursive: true });
                fs.writeFileSync(path.join(target, MARKER), JSON.stringify({ id }));
            } catch (e) {
                return fail(e.message);
            }
        }
        if (own) {
            db.prepare('UPDATE depot_locations SET path=? WHERE id=?').run(target, id);
        } else {
            db.prepare('INSERT INTO depot_locations (id, path) VALUES (?, ?)').run(id, target);
            seen.set(id, true);
        }
        return { success: true, location: describe({ id, path: target }) };
    }

    function remove(id) {
        if (id === MAIN_ID) return fail('The main depot folder cannot be removed');
        if (db.prepare('SELECT 1 FROM depots WHERE location_id=?').get(id)) return fail('Games still use this location');
        if (isAvailable(id)) {
            try { fs.rmSync(path.join(row(id).path, MARKER), { force: true }); }
            catch (e) { return fail(e.message); }
        }
        db.prepare('DELETE FROM depot_locations WHERE id=?').run(id);
        seen.delete(id);
        return { success: true };
    }

    function drives() {
        if (!WIN) return ['/'];
        return [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((l) => `${l}:\\`).filter((d) => fs.existsSync(d));
    }

    function browse(input) {
        let dir = '';
        let found;
        if (String(input ?? '').trim() === '') {
            found = drives().map((d) => ({ name: d, path: d }));
        } else {
            if (isUnc(unquote(input))) return fail(NETWORK);
            dir = normalize(input);
            if (!dir) return fail(NO_DRIVE);
            if (streamed(dir)) return fail(SYSTEM);
            if (isUnc(resolveReal(dir).real)) return fail(NETWORK);
            try {
                found = fs.readdirSync(dir, { withFileTypes: true })
                    .map((e) => ({ e, name: e.name, path: path.join(dir, e.name) }))
                    .filter(({ e, path: p }) => e.isDirectory() || (e.isSymbolicLink() && isDirectory(p)))
                    .sort(byName);
            } catch (e) {
                return fail(e.message);
            }
        }
        const used = usedVolumes(all());
        const entries = found.map(({ name, path: p }) => {
            const resolved = resolveReal(p);
            return { name, path: p, blocked: blocked(p, resolved.real) !== null, taken: used.has(knownVolume(resolved)) };
        });
        return { success: true, path: dir, entries };
    }

    function check() {
        const gone = [];
        const back = [];
        for (const { id } of rows()) {
            const now = isAvailable(id);
            const was = seen.get(id) ?? true;
            if (!now) {
                if (was) gone.push(id);
            } else if (missed.delete(id) || !was) back.push(id);
            seen.set(id, now);
        }
        return { gone, back };
    }

    return { list, locationOf, rootFor, rootOf, isAvailable, availableRoots, unavailableAppids, add, remove, browse, check };
}

module.exports = { createStorage, depotPathIn, StorageUnavailable, MAIN_ID, MARKER };
