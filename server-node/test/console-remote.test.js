'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { forEachServer } = require('./helpers/both');
const { createCommands } = require('../src/commands');
const WebSocket = require('ws');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { fakeGithub } = require('./helpers/fake-github');

forEachServer('endpoint runs a command for an admin only', async (s) => {
    assert.match(await s.line('status'), /Port +\d+/);
    assert.strictEqual((await s.raw('POST', '/admin/api/console', { body: { line: 'status' } })).status, 401);
    const player = await s.player('bob');
    assert.strictEqual((await s.raw('POST', '/admin/api/console', { token: player, body: { line: 'status' } })).status, 403);
});

forEachServer('a line must be one string', async (s) => {
    for (const line of [undefined, 5, ['status'], 'say a\nstop yes', 'a\rb']) {
        const r = await s.admin('POST', '/console', { line });
        assert.strictEqual(r.status, 400, JSON.stringify(line));
        assert.strictEqual(r.body.success, false);
    }
});

forEachServer('remote stop needs yes and answers before closing', async (s) => {
    assert.match(await s.line('stop'), /stop yes/);
    assert.match(await s.line('exit'), /exit yes/);
    assert.strictEqual(await s.line('stop yes'), 'Server is stopping.');
    assert.strictEqual(await s.exited, 0);
});

forEachServer('the log names the admin, the command and one argument, never a password', async (s) => {
    await s.line('admin carol hunter2hunter2');
    assert.match(s.output(), /Console: owner ran admin carol/);
    assert.doesNotMatch(s.output(), /hunter2/);
});

test('a command that throws does not block the next one', async () => {
    const run = createCommands({ db: { prepare() { throw new Error('boom'); } }, users: {} }, { stop() {} });
    const failed = run('games');
    const next = run('help');
    await assert.rejects(failed, /boom/);
    assert.match(await next, /Commands:/);
});

const addGame = async (s, appid, name) => {
    const r = await s.admin('POST', '/depots', { appid, name, version: '1.1' });
    assert.strictEqual(r.body.success, true, JSON.stringify(r.body));
};
const stored = async (s) => (await s.raw('GET', '/api.php?action=store')).body.games.map((g) => g.appid);

forEachServer('list is the plain command under one word', async (s) => {
    await addGame(s, '70', 'Half-Life');
    assert.strictEqual(await s.line('list games'), await s.line('games'));
    assert.strictEqual(await s.line('list users'), await s.line('users'));
    assert.strictEqual(await s.line('list players'), 'No players.');
    for (const line of ['list', 'list x']) assert.strictEqual(await s.line(line), 'Usage: list games|users|players');
});

forEachServer('depots, info, hide and show', async (s) => {
    assert.strictEqual(await s.line('depots'), 'No games.');
    await addGame(s, '70', 'Half-Life');
    assert.match(await s.line('depots'), /^70 +game +\S.* +active$/);
    const info = await s.line('info 70');
    for (const row of [/App ID +70/, /Name +Half-Life/, /Version +1\.1/, /Kind +game/, /Size +\S/, /State +active/]) assert.match(info, row);
    assert.strictEqual(await s.line('hide 70'), 'Half-Life is hidden.');
    assert.match(await s.line('depots'), /hidden$/);
    assert.deepStrictEqual(await stored(s), []);
    assert.strictEqual(await s.line('show 70'), 'Half-Life is shown.');
    assert.deepStrictEqual(await stored(s), ['70']);
    for (const word of ['info', 'hide', 'show']) {
        assert.strictEqual(await s.line(`${word} 999`), 'No such game: 999');
        assert.strictEqual(await s.line(word), `Usage: ${word} <appid>`);
    }
});

forEachServer('passwd sets a password, ends the sessions and leaves the role', async (s) => {
    const old = await s.player('bob');
    assert.strictEqual(await s.line('passwd bob new pass phrase'), 'bob has a new password.');
    assert.strictEqual((await s.raw('GET', '/api/users', { token: old })).status, 401);
    const login = await s.raw('POST', '/api.php?action=login', { body: { username: 'bob', password: 'new pass phrase' } });
    assert.strictEqual(login.body.user.role, 'user');
    assert.strictEqual(await s.line('passwd bob short'), 'Password must be at least 8 characters');
    assert.strictEqual(await s.line('passwd nobody x1234567'), 'No such user: nobody');
    assert.strictEqual(await s.line('passwd bob'), 'Usage: passwd <name> <password>');
    assert.doesNotMatch(s.output(), /new pass phrase/);
});

const NEW_COMMANDS = ['list', 'depots', 'info', 'hide', 'show', 'passwd', 'news', 'update', 'netdiag', 'players', 'kick', 'maintenance', 'verify'];
let nodeHelp = null;
forEachServer('help names the new commands, the same on both servers', async (s, t) => {
    const help = await s.line('help');
    for (const name of NEW_COMMANDS) assert.match(help, new RegExp(`^\\s*${name}\\b`, 'm'));
    if (t.name.includes('[node]')) nodeHelp = help;
    else assert.strictEqual(help, nodeHelp);
});

forEachServer('news add, list and delete', async (s) => {
    await s.line('news del 1');
    assert.strictEqual(await s.line('news'), 'No news.');
    for (const line of ['news add', 'news add Title only', 'news add  | text', 'news add t |'])
        assert.strictEqual(await s.line(line), 'Usage: news add <title> | <text>');
    const added = /^Added news (\d+)\.$/.exec(await s.line('news add LAN night | Friday at 8 | bring snacks'));
    const news = (await s.raw('GET', '/api.php?action=news')).body.news;
    assert.deepStrictEqual([news[0].title, news[0].body], ['LAN night', 'Friday at 8 | bring snacks']);
    assert.match(await s.line('news'), new RegExp(`^${added[1]} +\\d{4}-\\d\\d-\\d\\d +LAN night +published$`));
    assert.strictEqual(await s.line(`news del ${added[1]}`), 'Deleted.');
    assert.strictEqual(await s.line('news del 999'), 'No such news: 999');
    assert.strictEqual(await s.line('news x'), 'Usage: news | news add <title> | <text> | news del <id>');
});

const githubEnv = {};
let github;
before(async () => {
    github = await fakeGithub();
    github.add({ tag: 'v99.0.0', products: { 'server-node': { 'server.js': '' }, 'server-dotnet': { 'FumeServer.exe': '' } } });
    githubEnv.FUME_UPDATE_API = github.api;
});
after(() => github.close());

forEachServer('update shows, checks and refuses in a checkout', async (s) => {
    assert.match(await s.line('update'), /^Version \S+\. Available: none\.$/);
    assert.match(await s.line('update check'), /^Version \S+\. Available: 99\.0\.0\.$/);
    assert.match(await s.line('update install'), /update install yes/);
    assert.match(await s.line('update install yes'), /development checkout/);
    assert.strictEqual(await s.line('update x'), 'Usage: update [check|install]');
}, { env: githubEnv });

forEachServer('netdiag lists what the server listens on', async (s) => {
    const out = await s.line('netdiag');
    assert.match(out, new RegExp(`HTTP +0\\.0\\.0\\.0:${new URL(s.base).port}`));
    assert.match(out, /Addresses +\S/);
    assert.match(out, /Discovery +off/);
    assert.match(out, /Connected +0/);
});

// Resolves the socket with its first message, which must be the store.
const connect = (s, token) => new Promise((resolve, reject) => {
    const ws = new WebSocket(s.base.replace('http', 'ws') + '/ws', { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    ws.closed = new Promise((r) => ws.once('close', r));
    ws.once('message', (m) => resolve(Object.assign(ws, { first: JSON.parse(m).type })));
    ws.once('error', reject);
});

forEachServer('players names signed-in sockets and kick ends one account', async (s) => {
    assert.strictEqual(await s.line('players'), 'No players.');
    const token = await s.player('bob');
    const bob = await connect(s, token);
    const anonymous = await connect(s);
    const bogus = await connect(s, 'f'.repeat(64));
    assert.strictEqual(bogus.first, 'store');
    const rows = (await s.line('players')).split('\n');
    assert.strictEqual(rows.length, 3);
    assert.strictEqual(rows.filter((r) => /^127\.0\.0\.1 +bob +\d\d:\d\d$/.test(r)).length, 1);
    assert.strictEqual(rows.filter((r) => /^127\.0\.0\.1 +- +\d\d:\d\d$/.test(r)).length, 2);
    assert.strictEqual(await s.line('list players'), rows.join('\n'));

    assert.strictEqual(await s.line('kick bob'), 'Kicked bob (1 connections).');
    await bob.closed;
    assert.strictEqual((await s.raw('GET', '/api/users', { token })).status, 401);
    assert.strictEqual(anonymous.readyState, WebSocket.OPEN);
    assert.strictEqual(await s.line('kick nobody'), 'No such user: nobody');
    assert.strictEqual(await s.line('kick'), 'Usage: kick <name>');
    anonymous.close();
    bogus.close();
});

const DOWNLOADS = ['manifest&appid=70', 'filelist&appid=70', `chunk&appid=70&hash=${'a'.repeat(64)}`, 'download&appid=70'];
const get = (s, action) => s.raw('GET', `/api.php?action=${action}`);

forEachServer('maintenance pauses game downloads and survives a restart', async (s) => {
    await addGame(s, '70', 'Half-Life');
    assert.strictEqual(await s.line('maintenance'), 'Maintenance is off.');
    assert.match(await s.line('status'), /Maintenance +off/);
    assert.strictEqual(await s.line('maintenance on Back at 8'), 'Maintenance is on: Back at 8');
    for (const action of DOWNLOADS)
        assert.deepStrictEqual(await get(s, action), { status: 503, body: { success: false, maintenance: true, error: 'Back at 8' } });
    assert.deepStrictEqual(await stored(s), ['70']);
    const data = Buffer.from('chunk');
    const put = await fetch(`${s.base}/admin/api/depots/70/chunks/${crypto.createHash('sha256').update(data).digest('hex')}?zstd=0`,
        { method: 'PUT', headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/octet-stream' }, body: data });
    assert.strictEqual(put.status, 200);
    await s.restart();
    assert.strictEqual(await s.line('maintenance'), 'Maintenance is on: Back at 8');
    assert.match(await s.line('status'), /Maintenance +on/);
    assert.strictEqual(await s.line('maintenance off'), 'Maintenance is off.');
    assert.strictEqual((await get(s, 'manifest&appid=70')).status, 200);
    assert.strictEqual(await s.line('maintenance on'), 'Maintenance is on: Downloads are paused for maintenance.');
    assert.strictEqual(await s.line('maintenance maybe'), 'Usage: maintenance [on [message]|off]');
});

forEachServer('maintenance cuts an archive that is being sent', async (s) => {
    await addGame(s, '70', 'Half-Life');
    const size = 64 * 1024 * 1024;
    fs.mkdirSync(path.join(s.dataDir, 'depots', '70'), { recursive: true });
    fs.writeFileSync(path.join(s.dataDir, 'depots', '70', 'g.rar'), Buffer.alloc(size));
    const db = new Database(path.join(s.dataDir, 'fume.db'));
    db.prepare("UPDATE depots SET rar_filename='g.rar', file_size=? WHERE appid='70'").run(size);
    db.close();
    const reader = (await fetch(`${s.base}/api.php?action=download&appid=70`)).body.getReader();
    let got = (await reader.read()).value.length;
    await s.line('maintenance on');
    try {
        for (let part = await reader.read(); !part.done; part = await reader.read()) got += part.value.length;
    } catch {}
    assert.ok(got < size, `the whole archive arrived (${got} bytes)`);
});

const verifyDone = async (s) => {
    for (let i = 0; i < 300; i++) {
        const out = await s.line('verify status');
        if (!/^(Checking|Verify is starting)/.test(out)) return out;
        await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('verify did not end');
};

forEachServer('verify scans the depots in the background', async (s) => {
    assert.strictEqual(await s.line('verify status'), 'No verify has run.');
    for (const line of ['verify', 'verify all slow']) assert.strictEqual(await s.line(line), 'Usage: verify <appid|all> [quick] | status | stop');
    assert.strictEqual(await s.line('verify 999'), 'No such game: 999');
    assert.strictEqual(await s.line('verify all'), 'Verify started.');
    assert.match(await verifyDone(s), /^Done: 0 of 0 clean, 0 problems\. Report: \S/);
    await addGame(s, '70', 'Half-Life');
    fs.rmSync(path.join(s.dataDir, 'depots', '70'), { recursive: true, force: true });
    assert.strictEqual(await s.line('verify 70 quick'), 'Verify started.');
    assert.match(await verifyDone(s), /^Done: 0 of 1 clean, 1 problems\./);
    assert.match(s.output(), /Done: 0 of 1 clean/);
}, { env: { FUME_VERIFY: path.join(__dirname, '..', 'tools', 'verify-depots.js') } });

const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-verify-stub-'));
const pidFile = path.join(stubDir, 'pid');
fs.writeFileSync(path.join(stubDir, 'slow.js'), `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
after(() => fs.rmSync(stubDir, { recursive: true, force: true }));
const childPid = async () => {
    for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    fs.rmSync(pidFile);
    return pid;
};
const gone = async (pid) => {
    for (let i = 0; i < 100; i++) {
        try { process.kill(pid, 0); } catch { return true; }
        await new Promise((r) => setTimeout(r, 50));
    }
    return false;
};

forEachServer('one verify at a time; stop and shutdown end it', async (s) => {
    assert.strictEqual(await s.line('verify all'), 'Verify started.');
    assert.strictEqual(await s.line('verify all'), 'A verify is already running.');
    const first = await childPid();
    assert.strictEqual(await s.line('verify stop'), 'Verify stopped.');
    assert.ok(await gone(first));
    assert.strictEqual(await s.line('verify status'), 'Verify stopped.');
    assert.strictEqual(await s.line('verify stop'), 'No verify is running.');
    assert.strictEqual(await s.line('verify all'), 'Verify started.');
    const second = await childPid();
    await s.line('stop yes');
    await s.exited;
    assert.ok(await gone(second), 'the scan outlived the server');
}, { env: { FUME_VERIFY: path.join(stubDir, 'slow.js') } });

forEachServer('verify says when the tool is missing', async (s) => {
    assert.strictEqual(await s.line('verify all'), 'Verify is not installed on this server.');
}, { env: { FUME_VERIFY: path.join(stubDir, 'no-such-tool.exe') } });
