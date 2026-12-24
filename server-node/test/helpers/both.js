'use strict';
// One black-box test, run against the Node server and the C# server.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { buildServer } = require('./cs-build');

const SERVER_JS = path.join(__dirname, '..', '..', 'server.js');
const START_MS = 60 * 1000;
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `fume-${name}-`));

let csBuild = null;
let csDir = null;
const csharp = () => (csBuild ??= (csDir = tmp('both-cs'), buildServer(csDir)));
after(() => { if (csDir) try { fs.rmSync(csDir, { recursive: true, force: true }); } catch {} });

function launch(command, dataDir, env) {
    const child = spawn(command[0], command.slice(1), {
        env: { ...process.env, DATA_DIR: dataDir, PORT: '0', DISCOVERY_PORT: '0', FUME_UPDATE_MODE: 'off', ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no start line: ${output.slice(-300)}`)), START_MS);
        const seen = (chunk) => {
            output += chunk;
            const m = /running on http:\/\/0\.0\.0\.0:(\d+)/.exec(output);
            if (m) { clearTimeout(timer); resolve(Number(m[1])); }
        };
        child.stdout.on('data', seen);
        child.stderr.on('data', (c) => { output += c; });
        child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`the server exited (${code}): ${output.slice(-300)}`)); });
    });
    return { child, ready, exited, output: () => output };
}

async function start(command, env, { config, owner = true } = {}) {
    const dataDir = tmp('both');
    if (config) fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(config));
    const s = { dataDir };
    let proc;
    const boot = async () => {
        proc = launch(command, dataDir, env);
        s.base = `http://127.0.0.1:${await proc.ready}`;
        s.exited = proc.exited;
    };
    // A proxy header makes a request count as coming from the internet.
    s.raw = async (method, url, { token, body, internet, headers = {} } = {}) => {
        const r = await fetch(s.base + url, {
            method,
            headers: { ...headers, ...(internet ? { 'X-Forwarded-For': '203.0.113.9' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await r.text();
        let parsed = text;
        try { parsed = JSON.parse(text); } catch {}
        return { status: r.status, body: parsed };
    };
    s.player = async (username, password = 'password1') => {
        await s.raw('POST', '/api.php?action=register', { body: { username, password } });
        const { body } = await s.raw('POST', '/api.php?action=login', { body: { username, password } });
        assert.ok(body.token, `sign-in of ${username}: ${JSON.stringify(body)}`);
        return body.token;
    };
    s.admin = (method, url, body) => s.raw(method, '/admin/api' + url, { token: s.token, body });
    s.line = async (line) => {
        const r = await s.admin('POST', '/console', { line });
        assert.strictEqual(r.status, 200, `${line}: ${JSON.stringify(r.body)}`);
        assert.strictEqual(r.body.success, true, `${line}: ${JSON.stringify(r.body)}`);
        return r.body.output;
    };
    s.output = () => {
        let log = '';
        try { log = fs.readFileSync(path.join(dataDir, 'logs', 'server.log'), 'utf8'); } catch {}
        return proc.output() + log;
    };
    s.stop = async () => {
        proc.child.kill();
        await proc.exited;
    };
    s.restart = async () => {
        await s.stop();
        await boot();
    };
    s.cleanup = async () => {
        await s.stop();
        try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
    };
    await boot();
    if (owner) s.token = await s.player('owner', 'secret-pass');
    return s;
}

function forEachServer(name, fn, { env, config, owner } = {}) {
    const run = async (t, command) => {
        const s = await start(command, env, { config, owner });
        try { await fn(s, t); } finally { await s.cleanup(); }
    };
    test(`${name} [node]`, (t) => run(t, [process.execPath, SERVER_JS]));
    test(`${name} [cs]`, async (t) => {
        const built = await csharp();
        if (!built.dll) return t.skip(built.reason);
        await run(t, ['dotnet', built.dll]);
    });
}

module.exports = { forEachServer };
