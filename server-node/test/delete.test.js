'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const { adminHeaders } = require('./helpers/admin');

let dataDir, srv, base;

before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-delete-'));
    srv = await createApp({ dataDir });
    base = `http://127.0.0.1:${srv.port}`;
});

after(async () => {
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const depotDir = (...p) => path.join(dataDir, 'depots', ...p);
const row = (appid) => srv.db.prepare('INSERT INTO depots (appid,name) VALUES (?,?)').run(appid, appid);
const remove = async (appid) => (await fetch(`${base}/admin/api/depots/${appid}`, { method: 'DELETE', headers: adminHeaders(srv) })).json();
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const HASH_A = 'a'.repeat(64), HASH_B = 'b'.repeat(64);
const chunk = (appid, hash) => depotDir(appid, 'chunks', hash.slice(0, 2), `${hash}.r`);

test('deleting a game removes its folder and leaves other games alone', async () => {
    row('10'); row('20');
    for (const appid of ['10', '20']) {
        write(depotDir(appid, 'images', 'cover.png'), 'png');
        write(chunk(appid, HASH_A), 'data');
        write(depotDir(appid, 'game.rar'), 'rar');
    }
    assert.deepStrictEqual(await remove('10'), { success: true });
    assert.ok(!fs.existsSync(depotDir('10')));
    assert.ok(fs.existsSync(chunk('20', HASH_A)));
    assert.ok(fs.existsSync(depotDir('20', 'game.rar')));
});

test('a game that was never uploaded to is deleted without complaint', async () => {
    row('30');
    assert.deepStrictEqual(await remove('30'), { success: true });
});

test('a folder shared with an appid differing only in case keeps what that game uses', async () => {
    const list = JSON.stringify({ files: [{ chunks: [[HASH_B, 4, 0]] }] });
    const build = crypto.createHash('sha256').update(list).digest('hex');
    row('shared');
    srv.db.prepare('INSERT INTO depots (appid,name,build_id) VALUES (?,?,?)').run('SHARED', 'other', build);
    write(depotDir('SHARED', `build.${build}.json`), list);
    write(chunk('shared', HASH_A), 'data');
    write(chunk('shared', HASH_B), 'data');
    write(depotDir('shared', 'images', 'cover.png'), 'png');
    assert.deepStrictEqual(await remove('shared'), { success: true });
    assert.ok(!fs.existsSync(chunk('shared', HASH_A)));
    assert.ok(fs.existsSync(chunk('SHARED', HASH_B)));
    assert.ok(fs.existsSync(depotDir('SHARED', `build.${build}.json`)));
    assert.ok(fs.existsSync(depotDir('SHARED', 'images', 'cover.png')));
});

function locked(t, dir, ...methods) {
    for (const method of methods) {
        const real = fs[method];
        t.mock.method(fs, method, (target, ...rest) => {
            if (target === dir) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
            return real(target, ...rest);
        });
    }
}

const trash = () => fs.readdirSync(depotDir()).filter((name) => name.startsWith('.trash-'));
const until = async (done) => {
    for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(done());
};

test('the folder is moved aside at once and emptied afterwards', async (t) => {
    await until(() => trash().length === 0);
    row('50');
    write(chunk('50', HASH_A), 'data');
    const rm = t.mock.method(fs.promises, 'rm', () => new Promise(() => {}));
    assert.deepStrictEqual(await remove('50'), { success: true });
    assert.ok(!fs.existsSync(depotDir('50')));
    assert.strictEqual(trash().length, 1);
    assert.strictEqual(rm.mock.callCount(), 1);
    rm.mock.restore();
});

test('a folder that cannot be moved is deleted in place', async (t) => {
    row('60');
    write(chunk('60', HASH_A), 'data');
    locked(t, depotDir('60'), 'renameSync');
    assert.deepStrictEqual(await remove('60'), { success: true });
    assert.ok(!fs.existsSync(depotDir('60')));
});

test('what an interrupted delete left behind is removed at start', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-trash-'));
    const left = path.join(dir, 'depots', '.trash-9-abc');
    write(path.join(left, 'chunks', 'x'), 'x');
    const other = await createApp({ dataDir: dir });
    try { await until(() => !fs.existsSync(left)); }
    finally {
        await other.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('files that cannot be removed are reported; the game is still gone', async (t) => {
    row('40');
    write(depotDir('40', 'x.bin'), 'x');
    t.mock.method(console, 'error', () => {});
    locked(t, depotDir('40'), 'renameSync');
    t.mock.method(fs.promises, 'rm', async () => { throw Object.assign(new Error('locked'), { code: 'EBUSY' }); });
    const reply = await remove('40');
    assert.strictEqual(reply.success, true);
    assert.match(reply.warning, /could not be deleted \(EBUSY\).*depots[\\/]40/);
    assert.ok(!srv.db.prepare("SELECT 1 FROM depots WHERE appid='40'").get());
});
