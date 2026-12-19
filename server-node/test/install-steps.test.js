'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { WebSocket } = require('ws');
const { createApp } = require('../src/app');
const { adminHeaders: signedIn } = require('./helpers/admin');

let dataDir, srv, base;

before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-steps-'));
    srv = await createApp({ dataDir });
    base = `http://127.0.0.1:${srv.port}`;
    srv.db.prepare("INSERT INTO depots (appid,name) VALUES ('g','G')").run();
});

after(async () => {
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const put = async (body) => {
    const r = await fetch(`${base}/admin/api/depots/g`, {
        method: 'PUT', headers: signedIn(srv, { 'Content-Type': 'application/json' }), body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
};
const row = () => srv.db.prepare("SELECT * FROM depots WHERE appid='g'").get();
const steps = (v) => JSON.stringify(v);
const many = (n, item) => JSON.stringify(Array(n).fill(item));

test('valid install steps and save paths are stored and served', async () => {
    const s = [
        { exe: 'redist\\vc_redist.x64.exe',args: '/install /quiet /norestart', elevate: true, optional: false, when: 'after_extract' },
        { exe: 'setup/dx..cab.msi', optional: true },
        { exe: 'a.cmd', args: '' },
    ];
    const p = ['{install}\\saves', '%USERPROFILE%\\Documents\\G', "%appdata%/Sid's <G>", '%LocalAppData%\\G', '{INSTALL}/p'];
    const r = await put({ install_steps_json: steps(s), save_paths_json: steps(p) });
    assert.strictEqual(r.status, 200, r.body.error);
    const m = await (await fetch(`${base}/api.php?action=manifest&appid=g`)).json();
    assert.deepStrictEqual(m.install_steps, s);
    assert.deepStrictEqual(m.save_paths, p);
    assert.strictEqual((await put({ install_steps_json: many(50, { exe: 'a.exe' }), save_paths_json: many(50, '{install}/s') })).status, 200);
});

test('cmd metacharacters in args are only rejected for batch files', async () => {
    const s = [
        { exe: 'a.exe', args: 'a&b|c<d>e^f%g%' },
        { exe: 'a.cmd.msi', args: 'PROP="a & b"' },
        { exe: 'a.cmd', args: '/S "a b" (x) !y! ; = , $z' },
        { exe: 'a&%.bat' },
    ];
    const r = await put({ install_steps_json: steps(s) });
    assert.strictEqual(r.status, 200, r.body.error);
});

test('empty string and [] clear both fields', async () => {
    for (const empty of ['', '[]', '  ']) {
        await put({ install_steps_json: '[{"exe":"a.exe"}]', save_paths_json: '["{install}/s"]' });
        const r = await put({ install_steps_json: empty, save_paths_json: empty });
        assert.strictEqual(r.status, 200, r.body.error);
        assert.strictEqual(row().install_steps_json, '[]');
        assert.strictEqual(row().save_paths_json, '[]');
    }
});

const BAD_STEPS = [
    ['not json', /JSON/], ['{"exe":"a.exe"}', /array/], ['"a.exe"', /array/], ['null', /array/],
    [many(51, { exe: 'a.exe' }), /50/], ['[null]', /object/], ['["a.exe"]', /object/], ['[[]]', /object/],
    ['[{}]', /exe/], ['[{"exe":""}]', /exe/], ['[{"exe":"  "}]', /exe/], ['[{"exe":5}]', /exe/],
    [steps([{ exe: '..\\a.exe' }]), /exe/], [steps([{ exe: 'a/../b.exe' }]), /exe/], [steps([{ exe: 'a\\.. \\b.exe' }]), /exe/],
    [steps([{ exe: 'C:\\a.exe' }]), /exe/], [steps([{ exe: 'C:a.exe' }]), /exe/], [steps([{ exe: '\\\\srv\\s\\a.exe' }]), /exe/],
    [steps([{ exe: '\\a.exe' }]), /exe/],[steps([{ exe: '/a.exe' }]), /exe/], [steps([{ exe: 'a.txt:b.exe' }]), /exe/],
    [steps([{ exe: 'a.exe', args: ['/q'] }]), /args/], [steps([{ exe: 'a.exe', args: null }]), /args/],
    [steps([{ exe: 'a.exe', optional: 'yes' }]), /optional/], [steps([{ exe: 'a.exe', elevate: 1 }]), /elevate/],
    [steps([{ exe: 'a.exe', when: 'before_launch' }]), /when/],
    [steps([{ exe: 'a.exe' }, { exe: '../b.exe' }]), /#2/],
    [[{ exe: 'a.exe' }], /string/], [null, /string/], [5, /string/],
    ...['&', '|', '<', '>', '^', '%', '\r', '\n'].map(c => [steps([{ exe: 'a.cmd', args: `x ${c} y` }]), /\.bat\/\.cmd/]),
    ...['a.bat', 'A.CMD', 'dir/a.Bat  ', 'a.cmd. '].map(exe => [steps([{ exe, args: 'a&b', optional: true, elevate: true }]), /\.bat\/\.cmd/]),
];

const BAD_PATHS = [
    ['nope', /JSON/], ['{}', /array/], [many(51, '{install}'), /50/], ['[""]', /non-empty string/], ['[5]', /non-empty string/], ['[null]', /non-empty string/],
    [steps(['C:\\saves']), /start with/], [steps(['saves']), /start with/], [steps(['%TEMP%\\x']), /start with/], [steps([' {install}']), /start with/],
    [steps(['{install}/s', '..\\x']), /#2/], [['{install}'], /string/],
    ...['{install}saves', '%APPDATA%Game', '%USERPROFILE%.config', '{install}', '%APPDATA%', '{install}/', '%LocalAppData%\\\\x']
        .map(p => [steps([p]), /\\ or \/ right after the token.*\{install\}\/saves.*%APPDATA%\\Game/]),
];

test('invalid values: 400 naming the problem and nothing in the request is written', async () => {
    await put({ name: 'G', install_steps_json: '[{"exe":"keep.exe"}]', save_paths_json: '["{install}/keep"]' });
    const before = row();
    for (const [field, table] of [['install_steps_json', BAD_STEPS], ['save_paths_json', BAD_PATHS]]) {
        for (const [value, why] of table) {
            const r = await put({ name: 'changed', version: '9', install_steps_json: '[]', save_paths_json: '[]', [field]: value });
            const label = `${field} ${JSON.stringify(value).slice(0, 80)}`;
            assert.strictEqual(r.status, 400, label);
            assert.strictEqual(r.body.success, false, label);
            assert.ok(r.body.error.startsWith(field), `${label}: ${r.body.error}`);
            assert.match(r.body.error, why, label);
            assert.deepStrictEqual(row(), before, label);
        }
    }
});

// ---- launch_commands_json --------------------------------------------------------

test('launch commands as the admin page sends them are accepted; 0/1 primary too', async () => {
    const cmds = [
        { label: 'Play', exe_path: 'bin', exe_name: 'a.exe', command_line: '-x', primary: true },
        { exe_name: 'b.exe', primary: 0 },
        { exe_name: 'c.exe', primary: 1 },
        {},
    ];
    const r = await put({ launch_commands_json: JSON.stringify(cmds) });
    assert.strictEqual(r.status, 200, r.body.error);
    const s = await (await fetch(`${base}/api.php?action=depot_settings&appid=g`)).json();
    assert.deepStrictEqual(s.launch_commands, cmds);
    assert.strictEqual((await put({ launch_commands_json: many(50, {}) })).status, 200);
    assert.strictEqual((await put({ launch_commands_json: '' })).status, 200);
    assert.strictEqual(row().launch_commands_json, '[]');
});

test('invalid launch_commands_json: 400 and nothing in the request is written', async () => {
    const bad = ['{bad', '{"a":1}', 'null', many(51, {}), '[null]', '["a.exe"]', '[[]]',
        '[{"exe_name":5}]', '[{"exe_path":null}]', '[{"command_line":["a"]}]', '[{"primary":"yes"}]', '[{"primary":2}]',
        [{ exe_name: 'a.exe' }], null];
    const before = row();
    for (const v of bad) {
        const r = await put({ name: 'Changed', launch_commands_json: v });
        assert.strictEqual(r.status, 400, JSON.stringify(v));
        assert.match(r.body.error, /launch_commands_json/, JSON.stringify(v));
    }
    assert.deepStrictEqual(row(), before);
});

const wsPushes = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
    const got = {};
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('no push')); }, 5000);
    ws.on('error', reject);
    ws.on('message', (raw) => {
        const m = JSON.parse(raw);
        got[m.type] = m.data;
        if (got.store && got.news) { clearTimeout(timer); ws.close(); resolve(got); }
    });
});

test('an already stored bad launch_commands_json breaks neither depot_list, depot_settings nor the WS connect', async () => {
    for (const stored of ['{bad', '{"a":1}', 'null']) {
        srv.db.prepare("UPDATE depots SET launch_commands_json=? WHERE appid='g'").run(stored);
        for (const q of ['action=depot_list', 'action=depot_settings&appid=g', 'action=manifest&appid=g']) {
            const r = await fetch(`${base}/api.php?${q}`);
            assert.strictEqual(r.status, 200, `${stored} ${q}`);
            const b = await r.json();
            assert.deepStrictEqual((b.depots ? b.depots[0] : b).launch_commands, [], `${stored} ${q}`);
        }
        assert.deepStrictEqual((await wsPushes()).store[0].launch_commands, []);
    }
});

test('an error while greeting a WS client does not take the server down', async () => {
    srv.db.exec('ALTER TABLE news RENAME TO news_gone');
    const uncaught = [];
    const monitor = (e) => uncaught.push(e.message);
    process.on('uncaughtExceptionMonitor', monitor);
    try {
        await new Promise((resolve) => {
            const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
            ws.on('error', () => {});
            ws.on('open', () => setTimeout(() => { ws.terminate(); resolve(); }, 200));
        });
        assert.strictEqual((await fetch(`${base}/api.php?action=ping`)).status, 200);
        assert.deepStrictEqual(uncaught, []);
    } finally {
        process.off('uncaughtExceptionMonitor', monitor);
        srv.db.exec('ALTER TABLE news_gone RENAME TO news');
    }
});

// ---- admin chat delete -----------------------------------------------------------

test('deleting a chat message broadcasts the sender with its client_id', async () => {
    const posted = await (await fetch(`${base}/api/chat_message`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: 7, from_steam_id: '76561197960265999', message: 'hi' }),
    })).json();
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
    try {
        const got = new Promise((resolve, reject) => {
            setTimeout(() => reject(new Error('no chat_delete')), 5000).unref();
            ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.type === 'chat_delete') resolve(m.data); });
        });
        await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
        await fetch(`${base}/admin/api/messages/${posted.id}`, { method: 'DELETE', headers: signedIn(srv) });
        assert.deepStrictEqual(await got, { client_id: 7, from_steam_id: '76561197960265999' });
    } finally { ws.terminate(); }
});
