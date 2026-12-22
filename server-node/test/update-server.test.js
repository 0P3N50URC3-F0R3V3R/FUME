'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createApp } = require('../src/app');
const { createServerUpdater } = require('../src/updates');
const { updateSettings, loadConfig } = require('../src/config');
const { adminHeaders } = require('./helpers/admin');
const { fakeGithub } = require('./helpers/fake-github');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fume-upsrv-'));
const VERSION = require('../package.json').version;
const bumped = `${VERSION.split('.')[0]}.${Number(VERSION.split('.')[1]) + 1}.0`;

test('updateSettings: the environment beats config.json, defaults are ask and no pre-releases', () => {
    const dir = tmp();
    try {
        assert.deepStrictEqual(updateSettings(dir, {}), { mode: 'ask', modeSource: 'default', prerelease: false, prereleaseSource: 'default' });
        fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ update_mode: 'ignore', update_prerelease: 1 }));
        assert.deepStrictEqual(updateSettings(dir, {}), { mode: 'ignore', modeSource: 'config', prerelease: true, prereleaseSource: 'config' });
        assert.deepStrictEqual(updateSettings(dir, { FUME_UPDATE_MODE: 'off', FUME_UPDATE_PRERELEASE: '0' }),
            { mode: 'off', modeSource: 'env', prerelease: false, prereleaseSource: 'env' });
        assert.strictEqual(updateSettings(dir, { FUME_UPDATE_MODE: 'bogus' }).mode, 'ignore');
        fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ update_mode: 'bogus', update_prerelease: 'x' }));
        assert.deepStrictEqual(updateSettings(dir, {}), { mode: 'ask', modeSource: 'default', prerelease: false, prereleaseSource: 'default' });
        fs.writeFileSync(path.join(dir, 'config.json'), '{ broken');
        assert.strictEqual(updateSettings(dir, {}).mode, 'ask');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('loadConfig writes the update defaults and keeps what is set', () => {
    const dir = tmp();
    try {
        loadConfig(dir);
        const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
        assert.deepStrictEqual([cfg.update_mode, cfg.update_prerelease], ['ask', 0]);
        fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ...cfg, update_mode: 'auto', update_prerelease: 1 }));
        loadConfig(dir);
        const again = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
        assert.deepStrictEqual([again.update_mode, again.update_prerelease], ['auto', 1]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

async function withServer(fn, { mode = 'ask', env = {} } = {}) {
    const gh = await fakeGithub();
    gh.add({ tag: 'v' + bumped, products: { 'server-node': { 'server.js': 'new server', 'src/app.js': 'new app' } } });
    const dataDir = tmp();
    const appDir = tmp();
    fs.writeFileSync(path.join(appDir, 'server.js'), 'old server');
    fs.writeFileSync(path.join(appDir, 'node.exe'), 'node');
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ update_mode: mode }));
    const exits = [];
    const updater = createServerUpdater({
        dataDir, env, api: gh.api, appDir, execPath: path.join(appDir, 'node.exe'), exit: () => exits.push(1), spawnFn: () => ({ unref() {} }),
    });
    const srv = await createApp({ dataDir, updater });
    const base = `http://127.0.0.1:${srv.port}`;
    const call = async (method, url, headers = adminHeaders(srv)) => {
        const r = await fetch(base + url, { method, headers });
        return { status: r.status, body: await r.json() };
    };
    try { await fn({ srv, call, gh, exits, appDir, dataDir }); }
    finally { await srv.close(); await gh.close(); fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(appDir, { recursive: true, force: true }); }
}

test('update endpoints need an admin', () => withServer(async ({ srv, call, gh }) => {
    const player = srv.db.prepare("INSERT INTO users (username,password_hash,steam_id,register_date,role,status) VALUES ('p','x','p',0,'user','active')").run().lastInsertRowid;
    srv.db.prepare('INSERT INTO sessions (token,user_id,expires_at) VALUES (?,?,?)').run('playertoken', player, Math.floor(Date.now() / 1000) + 3600);
    for (const [method, url] of [['GET', '/admin/api/update'], ['POST', '/admin/api/update/check'], ['POST', '/admin/api/update/install']]) {
        assert.strictEqual((await call(method, url, {})).status, 401, url);
        assert.strictEqual((await call(method, url, { Authorization: 'Bearer playertoken' })).status, 403, url);
    }
    assert.strictEqual(gh.hits.length, 0);
}));

test('GET /admin/api/update is the last result without any network access', () => withServer(async ({ call, gh }) => {
    const { status, body } = await call('GET', '/admin/api/update');
    assert.strictEqual(status, 200);
    assert.deepStrictEqual([body.success, body.current, body.available, body.checkedAt, body.mode, body.modeSource], [true, VERSION, null, null, 'ask', 'config']);
    assert.strictEqual(gh.hits.length, 0);
}));

test('check finds the update; install stages it, applies it and asks the server to exit', () => withServer(async ({ call, exits, appDir, gh }) => {
    const checked = (await call('POST', '/admin/api/update/check')).body;
    assert.strictEqual(checked.available.version, bumped);
    assert.strictEqual(checked.installable, null);
    assert.strictEqual((await call('GET', '/admin/api/update')).body.available.version, bumped);
    const install = await call('POST', '/admin/api/update/install');
    assert.deepStrictEqual([install.status, install.body], [200, { success: true }]);
    for (let i = 0; i < 100 && !exits.length; i++) await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(exits.length, 1);
    assert.strictEqual(fs.readFileSync(path.join(appDir, 'update', bumped, 'staged', 'server.js'), 'utf8'), 'new server');
    assert.match(fs.readFileSync(path.join(appDir, 'update', 'apply.cmd'), 'utf8'), /start "FUME Server" "%APP%\\start\.bat"/);
    assert.strictEqual((await call('GET', '/admin/api/update')).body.install.state, 'applying');
    assert.ok(gh.hits.length > 0);
}));

test('install without a check, twice and from a development checkout is refused with a message', () => withServer(async ({ call, srv }) => {
    const first = await call('POST', '/admin/api/update/install');
    assert.strictEqual(first.status, 400);
    assert.match(first.body.error, /check first/);
    const dev = createServerUpdater({ dataDir: srv.dataDir, env: {}, exit() {} });
    assert.match(dev.status().installable, /development checkout/);
    await assert.rejects(Promise.resolve().then(() => dev.install()), /check first|development checkout/);
}));

test('a rate limited check is reported, not retried', () => withServer(async ({ call, gh }) => {
    gh.listStatus = 429;
    const { body } = await call('POST', '/admin/api/update/check');
    assert.deepStrictEqual([body.success, body.error, body.available], [true, 'rate limited, try later', null]);
    assert.strictEqual(gh.hits.length, 1);
}));

function runServer(env, until) {
    const dataDir = tmp();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
        env: { ...process.env, DATA_DIR: dataDir, PORT: '0', DISCOVERY_PORT: '0', ...env }, stdio: 'ignore', windowsHide: true,
    });
    const logFile = path.join(dataDir, 'logs', 'server.log');
    const read = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '');
    return (async () => {
        try {
            for (let i = 0; i < 200 && !until(read()); i++) await new Promise((r) => setTimeout(r, 50));
            await new Promise((r) => setTimeout(r, 300));
            return read();
        } finally {
            child.kill();
            await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    })();
}

test('server startup per mode: off checks nothing, ignore and ask log one line, auto refuses a development checkout and still serves', async () => {
    const gh = await fakeGithub();
    gh.add({ tag: 'v' + bumped, products: { 'server-node': { 'server.js': 'x' } } });
    const started = (log) => /Server started/.test(log);
    const line = new RegExp(`Update ${bumped.replaceAll('.', '\\.')} is available`);
    try {
        let log = await runServer({ FUME_UPDATE_API: gh.api, FUME_UPDATE_MODE: 'off' }, started);
        assert.match(log, /Server started/);
        assert.strictEqual(gh.hits.length, 0);
        assert.doesNotMatch(log, /Update/);

        log = await runServer({ FUME_UPDATE_API: gh.api, FUME_UPDATE_MODE: 'ignore' }, (l) => line.test(l));
        assert.match(log, line);
        assert.match(log, /updates: ignore/);
        assert.doesNotMatch(log, /Install the update/);

        log = await runServer({ FUME_UPDATE_API: gh.api, FUME_UPDATE_MODE: 'ask' }, (l) => /Install the update/.test(l));
        assert.match(log, /updates: ask/);
        assert.match(log, /Install the update from the Server page/);
        assert.strictEqual((log.match(new RegExp(line, 'g')) || []).length, 1);

        log = await runServer({ FUME_UPDATE_API: gh.api, FUME_UPDATE_MODE: 'auto' }, (l) => started(l) && /not installed/.test(l));
        assert.match(log, /Update not installed: .*development checkout/);
        assert.match(log, /Server started/);
    } finally { await gh.close(); }
});
