'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const log = require('../src/log');
const { createApp } = require('../src/app');
const { createCommands } = require('../src/commands');
const { adminHeaders } = require('./helpers/admin');

let dataDir, srv, base, run, stopped = 0;

before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-console-'));
    srv = await createApp({ dataDir });
    base = `http://127.0.0.1:${srv.port}`;
    run = createCommands(srv, { stop: () => { stopped++; } });
});

after(async () => {
    log.setLevel('warn');
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const register = async (username) => (await fetch(`${base}/api.php?action=register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: 'password1' }),
})).json();
const user = (username) => srv.db.prepare('SELECT role,status,is_banned FROM users WHERE username=?').get(username);

test('help lists every command; an unknown command points at help; an empty line says nothing', async () => {
    const help = await run('help');
    for (const name of ['status', 'games', 'users', 'approve', 'reject', 'ban', 'unban', 'admin', 'delete', 'say', 'loglevel', 'stop'])
        assert.match(help, new RegExp(`^\\s*${name}\\b`, 'm'));
    assert.match(await run('frobnicate'), /Unknown command "frobnicate".*help/);
    assert.strictEqual(await run('   '), '');
});

test('status, games and users describe the server', async () => {
    await register('alice');
    srv.db.prepare("INSERT INTO depots (appid,name,version) VALUES ('70','Half-Life','1.1')").run();
    const status = await run('status');
    assert.match(status, new RegExp(`Port +${srv.port}`));
    assert.match(status, /Games +1/);
    assert.match(status, /Users +1/);
    assert.match(status, /Connected +0/);
    assert.match(await run('games'), /70 +Half-Life +1\.1/);
    assert.match(await run('users'), /alice +admin +active/);
});

test('accounts: ban, unban, approve, reject and admin', async () => {
    await register('bob');
    assert.match(await run('ban bob'), /bob is banned/);
    assert.strictEqual(user('bob').is_banned, 1);
    assert.match(await run('unban bob'), /bob is unbanned/);
    assert.strictEqual(user('bob').is_banned, 0);
    assert.match(await run('ban alice'), /at least one active admin/);
    assert.match(await run('ban nobody'), /No such user: nobody/);
    assert.match(await run('approve bob'), /bob is not pending/);

    srv.db.prepare("UPDATE users SET status='pending' WHERE username='bob'").run();
    assert.match(await run('approve bob'), /bob is approved/);
    assert.strictEqual(user('bob').status, 'active');
    srv.db.prepare("UPDATE users SET status='pending' WHERE username='bob'").run();
    assert.match(await run('reject bob'), /bob is rejected/);
    assert.strictEqual(user('bob'), undefined);

    assert.match(await run('admin carol'), /Give a password/);
    assert.match(await run('admin carol password1'), /carol is now an admin/);
    assert.strictEqual(user('carol').role, 'admin');
});

test('delete asks for confirmation, then removes the game and its files', async () => {
    const dir = path.join(dataDir, 'depots', '80');
    srv.db.prepare("INSERT INTO depots (appid,name) VALUES ('80','Portal')").run();
    fs.mkdirSync(dir, { recursive: true });
    assert.match(await run('delete 80'), /Portal.*delete 80 yes/s);
    assert.ok(fs.existsSync(dir));
    assert.match(await run('delete 80 yes'), /Deleted Portal/);
    assert.ok(!fs.existsSync(dir));
    assert.match(await run('delete 80 yes'), /No such game: 80/);
});

test('say reaches connected clients', async () => {
    const { WebSocket } = require('ws');
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
    const received = new Promise((resolve) => ws.on('message', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.type === 'server_broadcast') resolve(msg.data.message);
    }));
    await new Promise((resolve) => ws.once('open', resolve));
    assert.match(await run('say server restarts  at 5'), /Sent to 1 client\b/);
    assert.strictEqual(await received, 'server restarts  at 5');
    ws.terminate();
});

test('loglevel shows, changes and saves the level', async () => {
    assert.match(await run('loglevel'), /Log level: warn/);
    assert.match(await run('loglevel debug'), /Log level: debug/);
    assert.strictEqual(log.level(), 'debug');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).log_level, 'debug');
    assert.match(await run('loglevel loud'), /error, warn, info, debug/);
    log.setLevel('warn');
});

test('stop calls the shutdown', async () => {
    await run('stop');
    assert.strictEqual(stopped, 1);
});

test('requests are logged at debug level only', async (t) => {
    const lines = [];
    t.mock.method(console, 'log', (text) => lines.push(text));
    await fetch(`${base}/api.php?action=ping`);
    assert.strictEqual(lines.length, 0);
    log.setLevel('debug');
    await fetch(`${base}/api.php?action=ping`, { headers: adminHeaders(srv) });
    await new Promise((resolve) => setTimeout(resolve, 50));
    log.setLevel('warn');
    assert.ok(lines.some((l) => /GET \/api\.php\?action=ping 200/.test(l)));
    assert.ok(!lines.some((l) => /Bearer/.test(l)));
});

function launch(t, nodeArgs = []) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-run-'));
    const child = spawn(process.execPath, [...nodeArgs, path.join(__dirname, '..', 'server.js'), '0'], {
        env: { ...process.env, DATA_DIR: dir, DISCOVERY_PORT: '0' },
    });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    t.after(async () => {
        child.kill();
        await exited;
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const waitFor = async (pattern) => {
        for (let i = 0; i < 200 && !pattern.test(output); i++) await new Promise((r) => setTimeout(r, 50));
        assert.match(output, pattern);
    };
    return { dir, child, exited, waitFor };
}

test('typing stop ends the server cleanly: log file written, no -wal or -shm left', async (t) => {
    const s = launch(t);
    await s.waitFor(/Type "help"/);
    s.child.stdin.write('status\nstop\n');
    assert.strictEqual(await s.exited, 0);
    assert.deepStrictEqual(fs.readdirSync(s.dir).filter((f) => f.startsWith('fume.db')), ['fume.db']);
    const text = fs.readFileSync(path.join(s.dir, 'logs', 'server.log'), 'utf8');
    assert.match(text, /INFO  Server started/);
    assert.match(text, /INFO  Server stopped/);
});

test('a crash is written to the log file', async (t) => {
    const preload = path.join(os.tmpdir(), `fume-crash-${process.pid}.js`);
    fs.writeFileSync(preload, "setTimeout(() => Promise.reject(new Error('kaboom')), 1500);\n");
    t.after(() => fs.rmSync(preload, { force: true }));
    const s = launch(t, ['-r', preload]);
    assert.strictEqual(await s.exited, 1);
    assert.match(fs.readFileSync(path.join(s.dir, 'logs', 'server.log'), 'utf8'), /ERROR Server crashed: Error: kaboom/);
});

test('a server without input keeps running', async (t) => {
    const s = launch(t);
    await s.waitFor(/Type "help"/);
    s.child.stdin.end();
    await new Promise((r) => setTimeout(r, 500));
    assert.strictEqual(s.child.exitCode, null);
});
