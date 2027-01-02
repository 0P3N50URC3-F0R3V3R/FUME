'use strict';
// A drive that goes away, or cannot be listed, in the middle of an operation. Node only: fs is mocked.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const log = require('../src/log');
const { adminHeaders } = require('./helpers/admin');

const LOCATION = 'aabbccddeeff';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-lost-'));
const E = path.join(temp, 'E');
const away = path.join(temp, 'unplugged');
const dataDir = path.join(temp, 'data');
let srv;
const MASTER = 'https://video.akamai.steamstatic.com/store_trailers/1/hls_264_master.m3u8';
const trailer = {
    fetch: async () => new Response('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nv.m3u8\n'),
    run: async (file, args) => {
        fs.writeFileSync(args.at(-1), 'half');
        throw Object.assign(new Error('broke'), { status: 502 });
    },
};

before(async () => {
    log.setLevel('error');
    process.env.FUME_TEST_VOLUMES = `${temp}=E`;
    fs.mkdirSync(E);
    fs.writeFileSync(path.join(E, '.fume-depot.json'), JSON.stringify({ id: LOCATION }));
    srv = await createApp({ dataDir, trailer });
    srv.db.prepare('INSERT INTO depot_locations (id, path) VALUES (?, ?)').run(LOCATION, E);
});

after(async () => {
    log.setLevel('warn');
    delete process.env.FUME_TEST_VOLUMES;
    await srv.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
});

const unplug = () => fs.renameSync(E, away);
const replug = () => fs.renameSync(away, E);
const count = (appid) => srv.db.prepare('SELECT COUNT(*) AS n FROM depots WHERE appid=?').get(appid).n;

async function admin(method, tail, body) {
    const r = await fetch(`http://127.0.0.1:${srv.port}/admin/api/${tail}`, {
        method,
        headers: adminHeaders(srv, body ? { 'Content-Type': 'application/json' } : {}),
        body: body && JSON.stringify(body),
    });
    return r.json();
}

test('a delete that loses the drive says the files are still there', async (t) => {
    await admin('POST', 'depots', { appid: '10', name: 'Ten', location_id: LOCATION });
    const dir = path.join(E, '10');
    const rename = fs.renameSync;
    const mock = t.mock.method(fs, 'renameSync', (from, to) => {
        if (from === dir) { mock.mock.restore(); unplug(); }
        return rename(from, to);
    });
    t.after(() => { replug(); fs.rmSync(dir, { recursive: true, force: true }); });
    const reply = await admin('DELETE', 'depots/10');
    assert.strictEqual(reply.success, true);
    assert.match(reply.warning, /could not be deleted.*E[\\/]10 by hand/);
    assert.strictEqual(count('10'), 0);
});

test('a drive lost during an import leaves the game to be imported later', async (t) => {
    await admin('POST', 'depots', { appid: '20', name: 'Twenty', location_id: LOCATION });
    const meta = path.join(E, '20', 'depot.20.json');
    const saved = JSON.parse(fs.readFileSync(meta, 'utf8'));
    saved.images = [{ type: 'cover', filename: 'cover.png' }];
    fs.writeFileSync(meta, JSON.stringify(saved));
    fs.writeFileSync(path.join(E, '20', 'images', 'cover.png'), 'png');
    srv.db.prepare('DELETE FROM depots WHERE appid=?').run('20');

    const read = fs.readFileSync;
    const mock = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
        const data = read(file, ...rest);
        if (file === meta) { mock.mock.restore(); unplug(); }
        return data;
    });
    const report = await admin('POST', 'depots/import');
    replug();
    assert.deepStrictEqual(report.imported, []);
    assert.deepStrictEqual(report.skipped, [{ folder: '20', reason: 'Game storage is unavailable' }]);
    assert.strictEqual(count('20'), 0);
    assert.deepStrictEqual((await admin('POST', 'depots/import')).imported.map((g) => [g.appid, g.notes]), [['20', []]]);
});

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const GONE = { success: false, unavailable: true, error: 'Game storage is unavailable' };
const DATA = Buffer.from('chunk data');
const HASH = sha(DATA);
const LIST = Buffer.from(JSON.stringify({
    v: 1, chunk_size: 8 * 1024 * 1024, dirs: [], files: [{ path: 'a.bin', size: DATA.length, chunks: [[HASH, DATA.length, 0]] }],
}));

async function request(method, url, body, type = 'application/octet-stream') {
    const r = await fetch(`http://127.0.0.1:${srv.port}${url}`, {
        method, body, headers: adminHeaders(srv, body ? { 'Content-Type': type } : {}),
    });
    const text = await r.text();
    try { return [r.status, JSON.parse(text)]; } catch { return [r.status, text]; }
}

// The marker is still there when the request resolves the drive, and gone at the first use of \`file\`.
async function losing(t, method, file, send) {
    const real = fs[method];
    const mock = t.mock.method(fs, method, (target, ...rest) => {
        if (String(target).includes(file)) { mock.mock.restore(); unplug(); }
        return real(target, ...rest);
    });
    try { assert.deepStrictEqual(await send(), [503, GONE]); }
    finally { mock.mock.restore(); if (fs.existsSync(away)) replug(); }
}

test('a drive lost after it was looked up answers unavailable, not missing', async (t) => {
    await admin('POST', 'depots', { appid: '30', name: 'Thirty', location_id: LOCATION });
    const admin30 = '/admin/api/depots/30';
    assert.strictEqual((await request('PUT', `${admin30}/chunks/${HASH}?zstd=0`, DATA))[0], 200);
    assert.strictEqual((await request('POST', `${admin30}/build`, LIST))[0], 200);
    const form = new FormData();
    form.append('image', new Blob(['COVER']), 'a.png');
    await fetch(`http://127.0.0.1:${srv.port}${admin30}/images/cover`, { method: 'POST', headers: adminHeaders(srv), body: form });

    const hashes = () => request('POST', `${admin30}/chunks/missing`, JSON.stringify({ hashes: [HASH] }), 'application/json');
    await losing(t, 'statSync', `${HASH}.z`, () => request('GET', `/api.php?action=chunk&appid=30&hash=${HASH}`));
    await losing(t, 'readFileSync', `build.${sha(LIST)}.json`, () => request('GET', '/api.php?action=filelist&appid=30'));
    await losing(t, 'statSync', `${HASH}.z`, hashes);
    await losing(t, 'statSync', `${HASH}.z`, () => request('POST', `${admin30}/build`, LIST));
    await losing(t, 'stat', 'cover.png', () => request('GET', '/data/depots/30/images/cover.png'));
    await losing(t, 'stat', 'cover.png', () => request('GET', `${admin30}/images/cover`));
    srv.db.prepare("UPDATE depots SET rar_filename='old.rar' WHERE appid='30'").run();
    await losing(t, 'statSync', 'old.rar', () => request('GET', '/api.php?action=download&appid=30'));
});

test('a write that fails on a lost drive answers unavailable', async (t) => {
    await admin('POST', 'depots', { appid: '40', name: 'Forty', location_id: LOCATION });
    const write = fs.writeFileSync;
    const mock = t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
        if (!String(file).includes(HASH)) return write(file, ...rest);
        mock.mock.restore();
        unplug();
        throw Object.assign(new Error('io'), { code: 'EIO', syscall: 'write' });
    });
    const reply = await request('PUT', `/admin/api/depots/40/chunks/${HASH}?zstd=0`, DATA);
    replug();
    assert.deepStrictEqual(reply, [503, GONE]);
});

test('a drive lost just before a write is not made anew', async (t) => {
    await admin('POST', 'depots', { appid: '45', name: 'Forty-five', location_id: LOCATION });
    const put = () => request('PUT', `/admin/api/depots/45/chunks/${HASH}?zstd=0`, DATA);
    // replug() in losing() fails if the folder is there again.
    await losing(t, 'statSync', `${HASH}.z`, put);
    assert.strictEqual((await put())[0], 200);

    // Gone once the chunk has been found, so only the list is left to write.
    const stat = fs.statSync;
    const mock = t.mock.method(fs, 'statSync', (file, ...rest) => {
        const found = stat(file, ...rest);
        if (String(file).includes(`${HASH}.r`)) { mock.mock.restore(); unplug(); }
        return found;
    });
    const reply = await request('POST', '/admin/api/depots/45/build', LIST);
    assert.ok(!fs.existsSync(E));
    replug();
    assert.deepStrictEqual(reply, [503, GONE]);
    assert.strictEqual(srv.db.prepare("SELECT build_id FROM depots WHERE appid='45'").get().build_id ?? null, null);
});

// A game in the location with a cover and an archive.
async function withCover(appid) {
    await admin('POST', 'depots', { appid, name: `Game ${appid}`, location_id: LOCATION });
    const form = new FormData();
    form.append('image', new Blob(['COVER']), 'a.png');
    await fetch(`http://127.0.0.1:${srv.port}/admin/api/depots/${appid}/images/cover`, { method: 'POST', headers: adminHeaders(srv), body: form });
    fs.writeFileSync(path.join(E, appid, 'old.rar'), 'archive');
    srv.db.prepare("UPDATE depots SET rar_filename='old.rar', sha256='feed' WHERE appid=?").run(appid);
}

test('an image delete that loses the drive keeps the row', async (t) => {
    await withCover('50');
    await losing(t, 'rmSync', 'cover.png', () => request('DELETE', '/admin/api/depots/50/images/cover'));
    assert.ok(srv.db.prepare("SELECT 1 FROM depot_images WHERE appid='50' AND type='cover'").get());
    assert.ok(fs.existsSync(path.join(E, '50', 'images', 'cover.png')));
});

test('an archive that cannot be opened on a lost drive answers unavailable', async (t) => {
    await withCover('60');
    await losing(t, 'createReadStream', 'old.rar', async () => {
        const r = await fetch(`http://127.0.0.1:${srv.port}/api.php?action=download&appid=60`, {
            headers: adminHeaders(srv, { Range: 'bytes=1-3' }),
        });
        for (const name of ['accept-ranges', 'content-disposition', 'content-range']) assert.strictEqual(r.headers.get(name), null, name);
        assert.match(r.headers.get('content-type'), /^application\/json/);
        assert.notStrictEqual(r.headers.get('etag'), '"feed"');
        return [r.status, await r.json()];
    });
});

test('a drive lost during a depth run skips its games', async (t) => {
    await withCover('70');
    process.env.FUME_DEPTH = __filename;
    t.after(() => { delete process.env.FUME_DEPTH; });
    // The drive goes right after the list of unavailable games was made.
    const dropped = (run) => {
        const read = fs.readFileSync;
        const mock = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
            const data = read(file, ...rest);
            if (String(file).endsWith('.fume-depot.json')) { mock.mock.restore(); unplug(); }
            return data;
        });
        try { return run(); } finally { mock.mock.restore(); if (fs.existsSync(away)) replug(); }
    };
    assert.strictEqual(dropped(() => srv.makeDepth(null, false)), 'Nothing to do.');
    assert.strictEqual(dropped(() => srv.makeDepth('70', false)), 'Game 70: Game storage is unavailable.');
});

test('a trailer file that cannot be removed does not leave the game busy', async (t) => {
    await admin('POST', 'depots', { appid: '80', name: 'Eighty', location_id: LOCATION });
    const rm = fs.rmSync;
    t.mock.method(fs, 'rmSync', (file, ...rest) => {
        if (String(file).endsWith('.tmp')) throw Object.assign(new Error('io'), { code: 'EIO', syscall: 'unlink' });
        return rm(file, ...rest);
    });
    const send = () => request('POST', '/admin/api/depots/80/trailer', JSON.stringify({ url: MASTER }), 'application/json');
    for (let i = 0; i < 2; i++) assert.deepStrictEqual(await send(), [502, { success: false, error: 'broke' }]);
});

test('a location that cannot be listed does not stop the server from starting', async (t) => {
    // adminHeaders signs in anew for the restarted server.
    srv.db.prepare("DELETE FROM users WHERE username='_testadmin'").run();
    await srv.close();
    const list = fs.readdirSync;
    t.mock.method(fs, 'readdirSync', (dir, ...rest) => {
        if (dir === E) throw Object.assign(new Error('denied'), { code: 'EPERM', syscall: 'scandir' });
        return list(dir, ...rest);
    });
    srv = await createApp({ dataDir });
    const report = await admin('POST', 'depots/import');
    assert.deepStrictEqual(report.skipped, [{ folder: E, reason: 'cannot be read (EPERM)' }]);
});
