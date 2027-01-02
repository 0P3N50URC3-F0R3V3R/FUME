'use strict';
const { after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');
const WebSocket = require('ws');
const { forEachServer } = require('./helpers/both');

// The id of the location the current withDrive server was given.
let LOCATION;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// Temp folders share the data folder's volume, so the server is told that this one is another drive.
const volume = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-drive-'));
after(() => fs.rmSync(volume, { recursive: true, force: true, maxRetries: 3 }));

// Stands in for fume-depth.exe.
const depthStub = path.join(volume, 'depth.js');
fs.writeFileSync(depthStub, `
const fs = require('fs');
const say = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
for (const job of fs.readFileSync(0, 'utf8').split('\\n').filter(Boolean).map(JSON.parse)) {
    fs.writeFileSync(job.out, 'depth of ' + job.appid);
    say({ t: 'made', appid: job.appid });
}
say({ t: 'done' });
`);

function withDrive(name, fn, env) {
    forEachServer(name, async (s, t) => {
        const E = fs.mkdtempSync(path.join(volume, 'E-'));
        LOCATION = (await ok(s, 'POST', '/storage', { path: E })).location.id;
        await fn(s, E, t);
    }, { env: { FUME_TEST_VOLUMES: `${volume}=E`, FUME_STORAGE_CHECK_MS: '100', FUME_DEPTH: depthStub, ...env } });
}

function query(s, fn) {
    const db = new Database(path.join(s.dataDir, 'fume.db'));
    try { return fn(db); } finally { db.close(); }
}
const rows = (s) => query(s, (db) => db.prepare('SELECT appid, location_id, build_id FROM depots ORDER BY appid').all());
const main = (s, ...p) => path.join(s.dataDir, 'depots', ...p);
const trash = (dir) => fs.readdirSync(dir).filter((name) => name.startsWith('.trash-'));

async function until(done) {
    for (let i = 0; i < 250 && !(await done()); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(await done());
}

async function ok(s, method, url, body) {
    const r = await s.admin(method, url, body);
    assert.strictEqual(r.status, 200, `${method} ${url}: ${JSON.stringify(r.body)}`);
    assert.strictEqual(r.body.success, true, `${method} ${url}: ${JSON.stringify(r.body)}`);
    return r.body;
}

async function send(s, method, url, body, type) {
    const r = await fetch(`${s.base}/admin/api${url}`, {
        method, body, headers: { Authorization: `Bearer ${s.token}`, ...(type && { 'Content-Type': type }) },
    });
    const text = await r.text();
    assert.strictEqual(r.status, 200, `${method} ${url}: ${text}`);
    return JSON.parse(text);
}

const add = (s, appid, extra) => ok(s, 'POST', '/depots', { appid, name: `Game ${appid}`, ...extra });

async function upload(s, appid) {
    const data = Buffer.from(`data of ${appid}`);
    const hash = sha(data);
    const list = Buffer.from(JSON.stringify({
        v: 1, chunk_size: 8 * 1024 * 1024, dirs: [], files: [{ path: 'a.bin', size: data.length, chunks: [[hash, data.length, 0]] }],
    }));
    await send(s, 'PUT', `/depots/${appid}/chunks/${hash}?zstd=0`, data, 'application/octet-stream');
    await send(s, 'POST', `/depots/${appid}/build`, list, 'application/octet-stream');
    const form = new FormData();
    form.append('image', new Blob(['COVER']), 'a.png');
    await send(s, 'POST', `/depots/${appid}/images/cover`, form);
    return { hash, data, build: sha(list), chunk: path.join('chunks', hash.slice(0, 2), `${hash}.r`) };
}

const metaOf = (root, appid) => JSON.parse(fs.readFileSync(path.join(root, appid, `depot.${appid}.json`), 'utf8'));

withDrive('a game added to a location keeps all its files there', async (s, E) => {
    await add(s, '100', { location_id: LOCATION });
    assert.ok(fs.statSync(path.join(E, '100', 'images')).isDirectory());
    const game = await upload(s, '100');
    for (const file of [game.chunk, `build.${game.build}.json`, path.join('images', 'cover.png'), 'depot.100.json'])
        assert.ok(fs.existsSync(path.join(E, '100', file)), file);
    assert.ok(!fs.existsSync(main(s, '100')));
    assert.ok(!('location_id' in metaOf(E, '100').game));

    const served = await s.raw('GET', `/api.php?action=chunk&appid=100&hash=${game.hash}`, { token: s.token });
    assert.deepStrictEqual([served.status, served.body], [200, game.data.toString()]);

    await add(s, '101');
    await add(s, '102', { location_id: 'main' });
    assert.ok(fs.existsSync(main(s, '101', 'images')));
    assert.ok(fs.existsSync(main(s, '102', 'images')));
    const { depots } = await ok(s, 'GET', '/depots');
    assert.deepStrictEqual(depots.map((d) => [d.appid, d.location_id, d.available]),
        [['100', LOCATION, true], ['101', 'main', true], ['102', 'main', true]]);
    assert.deepStrictEqual(rows(s).map((r) => r.location_id), [LOCATION, null, null]);
});

withDrive('an unknown or unavailable location takes no game', async (s, E) => {
    const unknown = await s.admin('POST', '/depots', { appid: '110', name: 'x', location_id: '000000000000' });
    assert.strictEqual(unknown.status, 400);

    await add(s, '111', { location_id: LOCATION });
    fs.rmSync(path.join(E, '.fume-depot.json'));
    const gone = await s.admin('POST', '/depots', { appid: '112', name: 'x', location_id: LOCATION });
    assert.deepStrictEqual([gone.status, gone.body], [503, { success: false, unavailable: true, error: 'Game storage is unavailable' }]);
    assert.ok(!fs.existsSync(path.join(E, '112')));
    assert.ok(!fs.existsSync(main(s, '112')));
    assert.deepStrictEqual(rows(s).map((r) => r.appid), ['111']);
    const { depots } = await ok(s, 'GET', '/depots');
    assert.deepStrictEqual(depots.map((d) => [d.location_id, d.available]), [[LOCATION, false]]);
});

withDrive('delete of that game removes its folder from the location and leaves no trash', async (s, E) => {
    await add(s, '200', { location_id: LOCATION });
    const game = await upload(s, '200');
    assert.ok(fs.existsSync(path.join(E, '200', game.chunk)));
    assert.deepStrictEqual(await ok(s, 'DELETE', '/depots/200'), { success: true });
    assert.ok(!fs.existsSync(path.join(E, '200')));
    await until(() => trash(E).length === 0);
    assert.deepStrictEqual(rows(s), []);
});

// Nothing may land in the main folder once the row that says where the game is has gone.
withDrive('a game deleted while it is edited and uploaded to leaves nothing behind', async (s, E) => {
    for (let n = 0; n < 30; n++) {
        const appid = String(1000 + n);
        await add(s, appid, { location_id: LOCATION });
        const busy = [];
        const change = (i) => {
            const data = Buffer.from(`chunk ${i} of ${appid}`);
            busy.push(request(s, 'PUT', `/admin/api/depots/${appid}/chunks/${sha(data)}?zstd=0`, data, 'application/octet-stream'),
                s.admin('PUT', `/depots/${appid}`, { name: `Name ${i}` }),
                s.admin('PUT', `/depots/${appid}/ignorelists`, { name: `list ${i}`, rules: [] }),
                // Refused for its address, but only after the image folder is made.
                s.admin('POST', `/depots/${appid}/trailer`, { url: 'https://example.com/x' }));
        };
        for (let i = 0; i < 8; i++) change(i);
        // The delete meets the changes at another point for each game.
        await new Promise((r) => setTimeout(r, n % 6));
        busy.push(ok(s, 'DELETE', `/depots/${appid}`));
        for (let i = 8; i < 12; i++) change(i);
        await Promise.all(busy);
    }
    await until(() => trash(E).length === 0);
    assert.deepStrictEqual(fs.readdirSync(main(s)), []);
    assert.deepStrictEqual(fs.readdirSync(E), ['.fume-depot.json']);
    assert.deepStrictEqual((await ok(s, 'POST', '/depots/import')).imported, []);
    assert.deepStrictEqual(rows(s), []);
});

// A folder in its place is a metadata file that no server can remove.
withDrive('a game whose metadata file cannot be removed is not deleted', async (s, E) => {
    await add(s, '230', { location_id: LOCATION });
    const game = await upload(s, '230');
    const meta = path.join(E, '230', 'depot.230.json');
    fs.rmSync(meta);
    fs.mkdirSync(meta);
    const [status, body] = await request(s, 'DELETE', '/admin/api/depots/230');
    assert.deepStrictEqual([status, body.success], [500, false]);
    assert.deepStrictEqual(rows(s).map((r) => r.appid), ['230']);
    assert.ok(fs.existsSync(path.join(E, '230', game.chunk)));
    fs.rmdirSync(meta);
    assert.deepStrictEqual(await ok(s, 'DELETE', '/depots/230'), { success: true });
    assert.ok(!fs.existsSync(path.join(E, '230')));
});

// Backups come back from a disc or another copy with the attribute set.
withDrive('a game with read-only files is deleted', async (s, E) => {
    await add(s, '240', { location_id: LOCATION });
    const game = await upload(s, '240');
    for (const file of ['depot.240.json', game.chunk, `build.${game.build}.json`]) fs.chmodSync(path.join(E, '240', file), 0o444);
    fs.chmodSync(path.join(E, '240', 'images', 'cover.png'), 0o444);
    assert.deepStrictEqual(await ok(s, 'DELETE', '/depots/240/images/cover'), { success: true });
    assert.ok(!fs.existsSync(path.join(E, '240', 'images', 'cover.png')));
    fs.chmodSync(path.join(E, '240', 'depot.240.json'), 0o444);
    assert.deepStrictEqual(await ok(s, 'DELETE', '/depots/240'), { success: true });
    assert.deepStrictEqual(rows(s), []);
    await until(() => fs.readdirSync(E).length === 1);
});

// The first removal of a read-only link fails, and the second try must not touch what is behind it.
withDrive('deleting a game folder that is a link leaves its target alone', async (s, E, t) => {
    if (process.platform !== 'win32') return t.skip('Windows attributes');
    await add(s, '245', { location_id: LOCATION });
    const dir = path.join(E, '245');
    const target = `${E}.target`;
    fs.renameSync(dir, target);
    const file = path.join(target, 'kept.bin');
    fs.writeFileSync(file, 'kept');
    fs.chmodSync(file, 0o444);
    fs.symlinkSync(target, dir, 'junction');
    assert.strictEqual(spawnSync('attrib', ['+r', dir, '/l']).status, 0);
    await ok(s, 'DELETE', '/depots/245');
    await until(() => fs.readdirSync(E).length === 1);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'kept');
    assert.strictEqual(fs.statSync(file).mode & 0o200, 0);
});

withDrive('the main folder is made again when it was deleted', async (s) => {
    await add(s, '246');
    fs.rmSync(main(s), { recursive: true });
    await ok(s, 'PUT', '/depots/246', { name: 'New name' });
    assert.strictEqual(metaOf(main(s), '246').game.name, 'New name');
    fs.rmSync(main(s), { recursive: true });
    await upload(s, '246');
});

withDrive('a video is deleted while a client is still reading it', async (s, E, t) => {
    await add(s, '270', { location_id: LOCATION });
    const form = new FormData();
    form.append('image', new Blob([Buffer.alloc(64 * 1024 * 1024)]), 'a.mp4');
    await send(s, 'POST', '/depots/270/images/trailer', form);
    const reading = new AbortController();
    t.after(() => reading.abort());
    // The body is left unread, so the server keeps the file open.
    const r = await fetch(`${s.base}/data/depots/270/images/trailer.mp4`, { headers: { Authorization: `Bearer ${s.token}` }, signal: reading.signal });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(await ok(s, 'DELETE', '/depots/270/images/trailer'), { success: true });
    assert.deepStrictEqual(metaOf(E, '270').images, []);
});

// A program working in the folder holds up its removal, which leaves time to take the drive away.
withDrive('a delete that loses the drive says the files are still there', async (s, E, t) => {
    if (process.platform !== 'win32') return t.skip('a folder in use can be renamed');
    await add(s, '250', { location_id: LOCATION });
    const dir = path.join(E, '250');
    const holder = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd: path.join(dir, 'images') });
    const ended = new Promise((resolve) => holder.once('exit', resolve));
    try {
        await new Promise((resolve) => holder.stdout.once('data', resolve));
        const reply = ok(s, 'DELETE', '/depots/250');
        while (fs.existsSync(path.join(dir, 'depot.250.json'))) await new Promise((r) => setTimeout(r, 2));
        unplug(E);
        holder.kill();
        assert.strictEqual((await reply).warning,
            `The game is removed, but its files could not be deleted (Game storage is unavailable). Delete ${dir} by hand.`);
    } finally {
        holder.kill();
        await ended;
    }
    assert.deepStrictEqual(rows(s), []);
});

// The main folder is imported first: its game appearing says that the location is next. The missing chunks make that slow.
withDrive('a drive lost during an import leaves the game to be imported later', async (s, E) => {
    const chunks = Array.from({ length: 10000 }, (_, i) => [sha(String(i)), 10, 0]);
    const list = Buffer.from(JSON.stringify({
        v: 1, chunk_size: 8 * 1024 * 1024, dirs: [], files: [{ path: 'a.bin', size: chunks.length * 8 * 1024 * 1024, chunks }],
    }));
    const copy = (root, appid, build_id) => {
        fs.mkdirSync(path.join(root, appid));
        fs.writeFileSync(path.join(root, appid, `depot.${appid}.json`),
            JSON.stringify({ v: 1, game: { appid, name: `Game ${appid}`, build_id }, images: [], files: [] }));
    };
    copy(main(s), '260', null);
    copy(E, '261', sha(list));
    fs.writeFileSync(path.join(E, '261', `build.${sha(list)}.json`), list);

    const reply = ok(s, 'POST', '/depots/import');
    while (!rows(s).length) await new Promise((r) => setTimeout(r, 2));
    unplug(E);
    const report = await reply;
    assert.deepStrictEqual(report.imported.map((g) => g.appid), ['260']);
    assert.deepStrictEqual(report.skipped, [{ folder: '261', reason: 'Game storage is unavailable' }]);
    assert.deepStrictEqual(rows(s).map((r) => r.appid), ['260']);

    replug(E);
    assert.deepStrictEqual((await ok(s, 'POST', '/depots/import')).imported.map((g) => g.appid), ['261']);
});

withDrive('a location that cannot be listed does not stop the server from starting', async (s, E, t) => {
    if (process.platform !== 'win32') return t.skip('Windows permissions');
    const everyone = '*S-1-1-0';
    assert.strictEqual(spawnSync('icacls', [E, '/deny', `${everyone}:(RD)`]).status, 0);
    try {
        // Git Bash starts an admin's programs with the backup privilege on, which reads any folder.
        try { fs.readdirSync(E); return t.skip('this process may list any folder'); } catch {}
        await s.restart();
        const { skipped } = await ok(s, 'POST', '/depots/import');
        assert.deepStrictEqual(skipped.map((x) => x.folder), [E]);
        assert.match(skipped[0].reason, /^cannot be read \((EPERM|EACCES)\)$/);
    } finally {
        spawnSync('icacls', [E, '/remove:d', everyone]);
    }
});

withDrive('a depot folder copied into a location is imported there', async (s, E) => {
    await add(s, '300');
    const game = await upload(s, '300');
    fs.cpSync(main(s, '300'), path.join(E, '300'), { recursive: true });
    await ok(s, 'DELETE', '/depots/300');

    const report = await ok(s, 'POST', '/depots/import');
    assert.deepStrictEqual(report.imported.map((g) => [g.appid, g.notes]), [['300', []]]);
    assert.deepStrictEqual(rows(s), [{ appid: '300', location_id: LOCATION, build_id: game.build }]);
    assert.ok(!fs.existsSync(main(s, '300')));
    assert.ok(!('location_id' in metaOf(E, '300').game));
});

withDrive('of two folders with one App ID the recorded one wins', async (s, E) => {
    await add(s, '400', { location_id: LOCATION });
    await upload(s, '400');
    await add(s, '401');
    await upload(s, '401');
    fs.cpSync(path.join(E, '400'), main(s, '400'), { recursive: true });
    fs.cpSync(main(s, '401'), path.join(E, '401'), { recursive: true });
    const before = rows(s);

    const report = await ok(s, 'POST', '/depots/import');
    assert.deepStrictEqual(report.imported, []);
    assert.deepStrictEqual(report.skipped.map((x) => x.folder).sort(), ['400', '401']);
    assert.deepStrictEqual(rows(s), before);
    assert.deepStrictEqual(before.map((r) => r.location_id), [LOCATION, null]);
});

withDrive('what an interrupted delete left in a location is removed at start', async (s, E) => {
    const left = path.join(E, '.trash-9-abc');
    fs.mkdirSync(path.join(left, 'chunks'), { recursive: true });
    fs.writeFileSync(path.join(left, 'chunks', 'x'), 'x');
    await s.restart();
    await until(() => !fs.existsSync(left));
});

const GONE = { success: false, unavailable: true, error: 'Game storage is unavailable' };
const unplug = (E) => fs.rmSync(path.join(E, '.fume-depot.json'));
const replug = (E) => fs.writeFileSync(path.join(E, '.fume-depot.json'), JSON.stringify({ id: LOCATION }));
const list = async (s) => {
    const { body } = await s.raw('GET', '/api.php?action=depot_list', { token: s.token });
    assert.deepStrictEqual(body.games, body.depots);
    return [body.games.map((g) => g.appid), body.unavailable];
};

async function request(s, method, url, body, type) {
    const r = await fetch(s.base + url, {
        method, body, headers: { Authorization: `Bearer ${s.token}`, ...(type && { 'Content-Type': type }) },
    });
    const text = await r.text();
    try { return [r.status, JSON.parse(text)]; } catch { return [r.status, text]; }
}

withDrive('a server started without the drive serves the rest and catches up when it returns', async (s, E) => {
    await add(s, '100', { location_id: LOCATION });
    await upload(s, '100');
    await add(s, '101');
    const main101 = await upload(s, '101');
    const before = rows(s);
    const away = `${E}.away`;
    await s.stop();
    fs.renameSync(E, away);
    await s.restart();

    assert.deepStrictEqual(await list(s), [['101'], ['100']]);
    const served = await s.raw('GET', `/api.php?action=chunk&appid=101&hash=${main101.hash}`, { token: s.token });
    assert.deepStrictEqual([served.status, served.body], [200, main101.data.toString()]);
    await ok(s, 'PUT', '/depots/100', { name: 'Renamed offline' });
    assert.ok(!fs.existsSync(E));
    assert.deepStrictEqual(rows(s), before);

    fs.mkdirSync(path.join(away, '.trash-9-abc'));
    fs.renameSync(away, E);
    await until(() => metaOf(E, '100').game.name === 'Renamed offline');
    await until(() => trash(E).length === 0);
    assert.deepStrictEqual(await list(s), [['101', '100'], []]);
});

withDrive('an unavailable game leaves the store and clients are told', async (s, E, t) => {
    await add(s, '100', { location_id: LOCATION });
    await upload(s, '100');
    await add(s, '101');

    const pushes = [];
    const ws = new WebSocket(`${s.base.replace('http', 'ws')}/ws`);
    t.after(() => ws.terminate());
    ws.on('message', (data) => {
        const message = JSON.parse(data);
        if (message.type === 'store') pushes.push([message.data.map((g) => g.appid), message.unavailable]);
    });
    const pushed = (games, unavailable) => until(() => JSON.stringify(pushes.at(-1)) === JSON.stringify([games, unavailable]));
    await pushed(['100', '101'], []);

    unplug(E);
    await pushed(['101'], ['100']);
    assert.deepStrictEqual(await list(s), [['101'], ['100']]);
    assert.strictEqual((await s.raw('GET', '/api.php?action=manifest&appid=100', { token: s.token })).status, 200);

    const late = new WebSocket(`${s.base.replace('http', 'ws')}/ws`);
    t.after(() => late.terminate());
    let greeting;
    late.on('message', (data) => { greeting ??= JSON.parse(data); });
    await until(() => greeting);
    assert.deepStrictEqual([greeting.type, greeting.data.map((g) => g.appid), greeting.unavailable], ['store', ['101'], ['100']]);

    replug(E);
    await pushed(['100', '101'], []);
});

withDrive('every file operation on an unavailable game is refused', async (s, E) => {
    await add(s, '100', { location_id: LOCATION });
    const game = await upload(s, '100');
    await ok(s, 'PUT', '/depots/100/ignorelists', { name: 'mine', rules: ['a'] });
    await add(s, '102', { location_id: LOCATION });
    fs.writeFileSync(path.join(E, '102', 'old.rar'), 'archive');
    query(s, (db) => db.prepare("UPDATE depots SET rar_filename='old.rar' WHERE appid='102'").run());
    const filesBefore = fs.readdirSync(path.join(E, '100'), { recursive: true }).sort();
    const before = rows(s);
    unplug(E);

    const chunk = Buffer.from('another chunk');
    const fileList = fs.readFileSync(path.join(E, '100', `build.${game.build}.json`));
    const form = new FormData();
    form.append('image', new Blob(['COVER']), 'a.png');
    const json = (value) => [JSON.stringify(value), 'application/json'];
    const binary = 'application/octet-stream';
    for (const [method, url, body, type] of [
        ['GET', '/api.php?action=filelist&appid=100'],
        ['GET', `/api.php?action=chunk&appid=100&hash=${game.hash}`],
        ['GET', '/api.php?action=download&appid=102'],
        ['GET', '/api.php?action=download&appid=100'],
        ['GET', '/api.php?action=filelist&appid=102'],
        ['GET', '/data/depots/100/images/cover.png'],
        ['GET', '/admin/api/depots/100/images/cover'],
        ['DELETE', '/admin/api/depots/100/images/cover'],
        ['POST', '/admin/api/depots/100/images/cover', form],
        ['POST', '/admin/api/depots/100/chunks/missing', ...json({ hashes: [game.hash] })],
        ['PUT', `/admin/api/depots/100/chunks/${sha(chunk)}?zstd=0`, chunk, binary],
        ['POST', '/admin/api/depots/100/build', fileList, binary],
        ['POST', '/admin/api/depots/102/build', fileList, binary],
        ['GET', '/admin/api/depots/100/ignorelists'],
        ['PUT', '/admin/api/depots/100/ignorelists', ...json({ name: 'new', rules: [] })],
        ['PUT', '/admin/api/depots/100/ignorelists', ...json({ name: 'a/b', rules: [] })],
        ['DELETE', '/admin/api/depots/100/ignorelists', ...json({ name: 'mine' })],
        ['POST', '/admin/api/depots/100/trailer', ...json({ url: 'https://video.akamai.steamstatic.com/1.m3u8' })],
        ['DELETE', '/admin/api/depots/100'],
    ]) assert.deepStrictEqual(await request(s, method, url, body, type), [503, GONE], `${method} ${url}`);

    // What is wrong with or without the drive is said first.
    const wrong = new FormData();
    wrong.append('image', new Blob(['COVER']), 'a.txt');
    for (const [status, method, url, body, type] of [
        [404, 'GET', '/api.php?action=download&appid=999'],
        [404, 'GET', '/api.php?action=filelist&appid=999'],
        [404, 'GET', '/admin/api/depots/100/images/logo'],
        [400, 'POST', '/admin/api/depots/100/images/cover', wrong],
        [422, 'PUT', `/admin/api/depots/100/chunks/${sha(chunk)}?zstd=0`, Buffer.from('other'), binary],
        [400, 'POST', '/admin/api/depots/100/build', Buffer.from('{}'), binary],
        [404, 'PUT', '/admin/api/depots/999/ignorelists', ...json({ name: 'a/b', rules: [] })],
        [400, 'POST', '/admin/api/depots/100/trailer', ...json({ slot: 'cover' })],
    ]) assert.strictEqual((await request(s, method, url, body, type))[0], status, `${method} ${url}`);

    assert.deepStrictEqual(rows(s), before);
    assert.deepStrictEqual(fs.readdirSync(path.join(E, '100'), { recursive: true }).sort(), filesBefore);
});

withDrive('a drive pulled just before an upload is not written to', async (s, E) => {
    await add(s, '100', { location_id: LOCATION });
    fs.renameSync(E, `${E}.away`);
    const chunk = Buffer.from('a chunk');
    assert.deepStrictEqual(await request(s, 'PUT', `/admin/api/depots/100/chunks/${sha(chunk)}?zstd=0`, chunk, 'application/octet-stream'), [503, GONE]);
    assert.ok(!fs.existsSync(E));
}, { FUME_STORAGE_CHECK_MS: '600000' });

withDrive('a name changed while the drive is away is written when it returns', async (s, E) => {
    await add(s, '100', { location_id: LOCATION });
    unplug(E);
    await ok(s, 'PUT', '/depots/100', { name: 'New name' });
    assert.strictEqual(metaOf(E, '100').game.name, 'Game 100');
    // Back at once: the periodic check need not have seen it gone.
    replug(E);
    await until(() => metaOf(E, '100').game.name === 'New name');
});

withDrive('depth skips an unavailable game and handles the rest', async (s, E) => {
    await add(s, '100', { location_id: LOCATION });
    await upload(s, '100');
    await add(s, '101');
    await upload(s, '101');
    unplug(E);

    assert.strictEqual(await s.line('depth 100'), 'Game 100: Game storage is unavailable.');
    assert.strictEqual(await s.line('depth all'), 'Depth started: 1 game.');
    await until(async () => (await s.line('depth status')) === 'Done: 1 depth picture.');
    assert.strictEqual(fs.readFileSync(main(s, '101', 'images', 'depth.png'), 'utf8'), 'depth of 101');
    assert.ok(!fs.existsSync(path.join(E, '100', 'images', 'depth.png')));
});

const SAME = 'There is already a depot location on that drive';
const SYSTEM = 'System folders cannot hold depots';
const NETWORK = 'Network drives cannot hold depots';
const NO_DRIVE = 'That drive does not exist';

// Two more drives; every other temp folder, the data folder included, is on the drive of main.
const [eDrive, fDrive] = ['E', 'F'].map((name) => {
    const dir = path.join(volume, name);
    fs.mkdirSync(dir);
    return dir;
});

function withDrives(name, fn, env) {
    forEachServer(name, async (s, t) => {
        const [E, F] = [eDrive, fDrive].map((dir) => fs.mkdtempSync(path.join(dir, 'run-')));
        await fn(s, E, F, t);
    }, { env: { FUME_TEST_VOLUMES: `${eDrive}=E;${fDrive}=F;${os.tmpdir()}=C`, FUME_STORAGE_CHECK_MS: '100', ...env } });
}

const byUpperCase = (a, b) => {
    const [x, y] = [a.toUpperCase(), b.toUpperCase()];
    return x < y ? -1 : x > y ? 1 : 0;
};
const freeLetters = () => [...'ZYXWVUTSRQPONMLKJIHGFED'].filter((l) => !fs.existsSync(`${l}:\\`));
const storageAdd = async (s, p) => {
    const r = await s.admin('POST', '/storage', { path: p });
    assert.strictEqual(r.status, 200, `${p}: ${JSON.stringify(r.body)}`);
    return r.body;
};
const added = async (s, p) => {
    const body = await storageAdd(s, p);
    assert.strictEqual(body.success, true, `${p}: ${body.error}`);
    return body.location;
};
const refused = async (s, p, error) => assert.deepStrictEqual(await storageAdd(s, p), { success: false, error }, p);
const locations = async (s) => (await ok(s, 'GET', '/storage')).locations;
const browse = async (s, p) => (await s.admin('POST', '/storage/browse', { path: p })).body;

withDrives('the storage routes list, browse, add and remove', async (s, E, F) => {
    const [first, ...others] = await locations(s);
    assert.deepStrictEqual(others, []);
    assert.deepStrictEqual(Object.keys(first).sort(), ['available', 'free', 'games', 'id', 'path', 'total']);
    assert.deepStrictEqual([first.id, first.path, first.available, first.games], ['main', path.join(s.dataDir, 'depots'), true, 0]);

    const dir = path.join(E, 'new', 'games');
    const report = await storageAdd(s, dir);
    assert.deepStrictEqual(Object.keys(report).sort(), ['imported', 'location', 'skipped', 'success']);
    assert.deepStrictEqual([report.success, report.imported, report.skipped], [true, [], []]);
    const { id } = report.location;
    assert.match(id, /^[0-9a-f]{12}$/);
    assert.deepStrictEqual([report.location.path, report.location.available, report.location.games], [dir, true, 0]);
    assert.ok(report.location.free > 0 && report.location.total >= report.location.free);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.fume-depot.json'), 'utf8')).id, id);

    assert.deepStrictEqual(await browse(s, path.dirname(E)), {
        success: true,
        path: path.dirname(E),
        entries: fs.readdirSync(path.dirname(E)).sort(byUpperCase)
            .map((name) => ({ name, path: path.join(path.dirname(E), name), blocked: false, taken: true })),
    });
    const parent = await browse(s, path.dirname(F));
    assert.deepStrictEqual(parent.entries.map((x) => x.taken), parent.entries.map(() => false));
    const drives = await browse(s, '');
    assert.deepStrictEqual([drives.success, drives.path], [true, '']);
    assert.ok(drives.entries.some((x) => x.path === path.parse(os.tmpdir()).root));
    assert.strictEqual((await browse(s, path.join(E, 'nope'))).success, false);
    // Upper-cased code units: '_' after the letters, an accented letter last. Culture order differs.
    const sorted = path.join(F, 'sorted');
    for (const name of ['\u00e4', '_x', 'b', 'Z', 'a']) fs.mkdirSync(path.join(sorted, name), { recursive: true });
    assert.deepStrictEqual((await browse(s, sorted)).entries.map((x) => x.name), ['a', 'b', 'Z', '_x', '\u00e4']);

    await add(s, '100', { location_id: id });
    assert.deepStrictEqual((await s.admin('DELETE', `/storage/${id}`)).body, { success: false, error: 'Games still use this location' });
    assert.deepStrictEqual((await s.admin('DELETE', '/storage/main')).body, { success: false, error: 'The main depot folder cannot be removed' });
    await ok(s, 'DELETE', '/depots/100');
    assert.deepStrictEqual(await ok(s, 'DELETE', `/storage/${id}`), { success: true });
    assert.deepStrictEqual(await ok(s, 'DELETE', `/storage/${id}`), { success: true });
    assert.ok(!fs.existsSync(path.join(dir, '.fume-depot.json')));
    assert.strictEqual((await locations(s)).length, 1);
    await until(() => s.output().includes(`Depot location removed: ${id} ${JSON.stringify(dir)}`));
    assert.ok(s.output().includes(`Depot location set: ${id} ${JSON.stringify(dir)}`));
    assert.strictEqual(s.output().split('Depot location removed:').length, s.output().split(`Depot location removed: ${id}`).length);

    const token = await s.player('bob');
    for (const [method, url, body] of [['GET', ''], ['POST', '/browse', { path: '' }], ['POST', '', { path: path.join(F, 'x') }], ['DELETE', '/main']])
        assert.strictEqual((await s.raw(method, `/admin/api/storage${url}`, { token, body })).status, 403, `${method} ${url}`);
    assert.ok(!fs.existsSync(path.join(F, 'x')));
});

withDrives('POST storage takes one location per drive', async (s, E) => {
    const first = path.join(E, 'one');
    const second = path.join(E, 'two');
    await added(s, first);
    for (const p of [second, `"${second.toUpperCase()}${path.sep}"`, first, `"${first}${path.sep}"`]) await refused(s, p, SAME);
    const onMain = [path.join(volume, 'other'), path.join(s.dataDir, 'other')];
    for (const p of onMain) await refused(s, p, SAME);
    for (const p of [second, ...onMain]) assert.ok(!fs.existsSync(p), p);
    assert.strictEqual((await locations(s)).length, 2);
});

// The server cannot be stubbed, so every input here is one that could not be created if it got through.
withDrives('POST storage refuses paths that cannot hold depots', async (s, E, F, t) => {
    if (process.platform !== 'win32') return t.skip('Windows paths');
    const drive = process.env.SystemDrive;
    const [letter] = freeLetters();

    // The '|' keeps a wrong answer from creating anything where a share name is missing.
    for (const p of ['\\\\fume-server\\share\\x', '"//fume-server/share/x"', '\\\\fume|server', '\\\\fume|server\\', '"//fume|server"']) {
        await refused(s, p, NETWORK);
        assert.deepStrictEqual(await browse(s, p), { success: false, error: NETWORK }, p);
    }
    for (const p of [
        `${process.env.SystemRoot}\\fume|x`, `${process.env.ProgramFiles}\\fume|x`, `${process.env.ProgramData}\\fume|x`,
        `${drive}\\Users\\fume|x`, `${drive}\\$Recycle.Bin\\fume|x`, `${drive}\\System Volume Information\\fume|x`,
        `${letter}:\\Program Files\\x`, `${letter}:\\Windows`, `${letter}:\\Windows.\\x`,
        path.join(E, 'games.', 'x'), path.join(E, 'games ', 'x'),
    ]) await refused(s, p, SYSTEM);
    for (const p of [`${letter}:\\Windows.::$INDEX_ALLOCATION\\x`, path.join(E, 'x:y'), path.join(E, 'a::$INDEX_ALLOCATION', 'x')]) {
        await refused(s, p, SYSTEM);
        assert.deepStrictEqual(await browse(s, p), { success: false, error: SYSTEM }, p);
    }
    for (const p of [`${letter}:\\games`, `${letter}:\\`, `${letter}:`, '', '  ', 'fume|relative', '\\fume|rooted', '/fume|rooted'])
        await refused(s, p, NO_DRIVE);
    assert.deepStrictEqual(fs.readdirSync(E), []);
});

withDrives('POST storage judges junctions and subst drives by their target', async (s, E, F, t) => {
    if (process.platform !== 'win32') return t.skip('Windows paths');
    const link = path.join(F, 'link');
    fs.symlinkSync(process.env.SystemRoot, link, 'junction');
    try {
        await refused(s, path.join(link, 'fume|x'), SYSTEM);
        assert.strictEqual((await browse(s, F)).entries.find((x) => x.name === 'link').blocked, true);
    } finally {
        fs.unlinkSync(link);
    }

    const used = path.join(E, 'one');
    await added(s, used);
    const withSubst = async (target, check) => {
        const letter = freeLetters()[0];
        assert.strictEqual(spawnSync('subst', [`${letter}:`, target]).status, 0);
        try { await check(letter); } finally { spawnSync('subst', [`${letter}:`, '/d']); }
    };
    await withSubst(fs.mkdtempSync(path.join(F, 'root-')), async (l) => {
        const location = await added(s, `${l}:\\`);
        assert.strictEqual(location.path, `${l}:\\FUME-depots`);
        assert.ok(fs.existsSync(path.join(location.path, '.fume-depot.json')));
        await ok(s, 'DELETE', `/storage/${location.id}`);
    });
    await withSubst(used, async (l) => {
        await refused(s, `${l}:\\`, SAME);
        await refused(s, `${l}:`, SAME);
    });
    // Not the bare letter: a wrong answer would put FUME-depots in the Windows folder.
    await withSubst(process.env.SystemRoot, (l) => refused(s, `${l}:\\fume|x`, SYSTEM));
    assert.strictEqual((await locations(s)).length, 2);
});

withDrives('POST storage repoints a location and reclaims one that lost its marker', async (s, E, F) => {
    const dir = path.join(E, 'one');
    const copy = path.join(F, 'copy');
    const moved = path.join(F, 'moved');
    const { id } = await added(s, dir);
    await add(s, '100', { location_id: id });
    fs.cpSync(dir, copy, { recursive: true });
    await refused(s, copy, `This location is still available at ${dir}`);

    fs.rmSync(dir, { recursive: true });
    let loc = await added(s, copy);
    assert.deepStrictEqual([loc.id, loc.path, loc.available, loc.games], [id, copy, true, 1]);

    fs.renameSync(copy, moved);
    loc = await added(s, moved);
    assert.deepStrictEqual([loc.id, loc.path], [id, moved]);

    const marker = path.join(moved, '.fume-depot.json');
    for (const lose of [() => fs.rmSync(marker), () => fs.writeFileSync(marker, '{"id":""}'), () => fs.writeFileSync(marker, '{"id":"000000000000"}')]) {
        lose();
        loc = await added(s, `"${moved}${path.sep}"`);
        assert.deepStrictEqual([loc.id, loc.path, loc.available, loc.games], [id, moved, true, 1]);
    }
    assert.strictEqual((await locations(s)).length, 2);
});

// What a location at E: and one at F: look like after Windows gave their disks other letters.
async function twoDisks(s, E, F) {
    const disks = [path.join(E, 'depots'), path.join(F, 'depots')];
    const ids = [];
    for (const [i, dir] of disks.entries()) {
        ids.push((await added(s, dir)).id);
        await add(s, String(100 + i), { location_id: ids[i] });
    }
    return [...disks, ...ids];
}
const placed = async (s) => (await locations(s)).slice(1).map((l) => [l.id, l.path, l.available, l.games]);

withDrives('a disk that took the letter of a missing one can be added again, and so can the missing one', async (s, E, F) => {
    const [e, f, first, second] = await twoDisks(s, E, F);
    const away = path.join(volume, `${path.basename(E)}.away`);
    fs.renameSync(e, away);
    await refused(s, path.join(E, 'new'), SAME);
    assert.ok(!fs.existsSync(path.join(E, 'new')));

    fs.renameSync(f, e);
    assert.strictEqual((await added(s, e)).id, second);
    assert.deepStrictEqual(await placed(s), [[first, e, false, 1], [second, e, true, 1]]);

    fs.renameSync(away, f);
    assert.strictEqual((await added(s, f)).id, first);
    assert.deepStrictEqual(await placed(s), [[first, f, true, 1], [second, e, true, 1]]);
});

withDrives('two disks that swapped letters can both be added again', async (s, E, F) => {
    const [e, f, first, second] = await twoDisks(s, E, F);
    fs.renameSync(e, `${e}.swap`);
    fs.renameSync(f, e);
    fs.renameSync(`${e}.swap`, f);
    assert.strictEqual((await added(s, e)).id, second);
    assert.strictEqual((await added(s, f)).id, first);
    assert.deepStrictEqual(await placed(s), [[first, f, true, 1], [second, e, true, 1]]);
});

// Nothing tells whose folder it was, and the wrong location would take over the other one's games.
withDrives('a folder without a marker that two locations recorded is reclaimed for neither', async (s, E, F) => {
    const [e, f, first, second] = await twoDisks(s, E, F);
    fs.rmSync(e, { recursive: true });
    fs.renameSync(f, e);
    await added(s, e);
    fs.rmSync(path.join(e, '.fume-depot.json'));
    await refused(s, e, SAME);
    assert.ok(!fs.existsSync(path.join(e, '.fume-depot.json')));
    assert.deepStrictEqual(await placed(s), [[first, e, false, 1], [second, e, false, 1]]);
});

withDrives('a repointed location is caught up at once', async (s, E, F) => {
    const dir = path.join(E, 'one');
    const moved = path.join(F, 'moved');
    const { id } = await added(s, dir);
    await add(s, '100', { location_id: id });
    fs.renameSync(dir, moved);
    await ok(s, 'PUT', '/depots/100', { name: 'New name' });
    await added(s, moved);
    assert.strictEqual(metaOf(moved, '100').game.name, 'New name');
}, { FUME_STORAGE_CHECK_MS: '600000' });

// Nothing asked for a game between the old folder going and the new one coming.
withDrives('a repointed location gets current backups even if it was never seen gone', async (s, E, F) => {
    const dir = path.join(E, 'one');
    const copy = path.join(F, 'copy');
    const { id } = await added(s, dir);
    await add(s, '100', { location_id: id });
    fs.cpSync(dir, copy, { recursive: true });
    await ok(s, 'PUT', '/depots/100', { name: 'New name' });
    fs.rmSync(dir, { recursive: true });
    await added(s, copy);
    assert.strictEqual(metaOf(copy, '100').game.name, 'New name');
}, { FUME_STORAGE_CHECK_MS: '600000' });

withDrives('POST storage imports the depots already in the folder', async (s, E) => {
    const dir = path.join(E, 'one');
    await add(s, '100');
    const game = await upload(s, '100');
    fs.cpSync(main(s, '100'), path.join(dir, '100'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'junk'));
    await ok(s, 'DELETE', '/depots/100');

    const report = await storageAdd(s, dir);
    assert.deepStrictEqual(report.imported, [{ appid: '100', name: 'Game 100', notes: [] }]);
    assert.deepStrictEqual(report.skipped.map((x) => x.folder), ['junk']);
    assert.strictEqual(report.location.games, 1);
    assert.deepStrictEqual(rows(s), [{ appid: '100', location_id: report.location.id, build_id: game.build }]);
});

const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FREE = '\\d+\\.\\d\\d [KMGT]B free';

withDrives('the storage console commands', async (s, E) => {
    const dir = path.join(E, 'my games');
    await add(s, '100');
    await upload(s, '100');
    fs.cpSync(main(s, '100'), path.join(dir, '100'), { recursive: true });
    await ok(s, 'DELETE', '/depots/100');

    const help = await s.line('help');
    for (const line of ['storage ', 'storage add <path>', 'storage remove <id>', 'storage check']) assert.match(help, new RegExp(`^  ${literal(line)}`, 'm'), line);

    const report = (await s.line(`storage add "${dir}"`)).split('\n');
    const [, id] = new RegExp(`^Added ${literal(dir)} \\(([0-9a-f]{12})\\)\\.$`).exec(report[0]) ?? [];
    assert.ok(id, report[0]);
    assert.deepStrictEqual(report.slice(1), ['Imported 100 (Game 100)']);
    assert.strictEqual(await s.line(`storage add ${dir}`), SAME);

    const listed = (await s.line('storage')).split('\n');
    assert.strictEqual(listed.length, 2);
    assert.match(listed[0], new RegExp(`^main +${literal(main(s))} +${FREE} +available +0 games$`));
    assert.match(listed[1], new RegExp(`^${id} +${literal(dir)} +${FREE} +available +1 game$`));

    await add(s, '101');
    assert.match(await s.line('depots'), new RegExp(`^100 +game +\\S+ B +${literal(dir)} +active\\n101 +game +0 B +${literal(main(s))} +active$`));
    assert.match(await s.line('info 100'), new RegExp(`^Location +${literal(dir)}$`, 'm'));
    assert.match(await s.line('info 100'), /^State +active$/m);

    assert.strictEqual(await s.line(`storage remove ${id}`), 'Games still use this location');
    assert.strictEqual(await s.line('storage remove main'), 'The main depot folder cannot be removed');
    assert.strictEqual(await s.line('storage remove 000000000000'), 'No such location: 000000000000');
    for (const line of ['storage add', 'storage remove', 'storage check now', 'storage drop'])
        assert.strictEqual(await s.line(line), 'Usage: storage [add <path> | remove <id> | check]', line);
    await ok(s, 'DELETE', '/depots/100');
    assert.strictEqual(await s.line(`storage remove ${id}`), `Removed ${id}.`);
    assert.strictEqual((await s.line('storage')).split('\n').length, 1);
});

withDrives('the console on a missing drive', async (s, E) => {
    const dir = path.join(E, 'one');
    const marker = path.join(dir, '.fume-depot.json');
    const { id } = await added(s, dir);
    await add(s, '100', { location_id: id });
    const saved = fs.readFileSync(marker);
    fs.rmSync(marker);

    assert.match((await s.line('storage check')).split('\n')[1], new RegExp(`^${id} +${literal(dir)} +- +unavailable +1 game$`));
    assert.match(await s.line('depots'), new RegExp(`^100 +game +0 B +${literal(dir)} +active +unavailable$`));
    assert.match(await s.line('info 100'), /^State +active, unavailable$/m);
    assert.strictEqual(await s.line('delete 100 yes'), 'Game storage is unavailable');
    assert.deepStrictEqual(rows(s).map((r) => r.appid), ['100']);

    // No timer to help: the command itself has to rewrite the backup.
    await ok(s, 'PUT', '/depots/100', { name: 'New name' });
    fs.writeFileSync(marker, saved);
    assert.match((await s.line('storage check')).split('\n')[1], / available +1 game$/);
    assert.strictEqual(metaOf(dir, '100').game.name, 'New name');
}, { FUME_STORAGE_CHECK_MS: '600000' });
