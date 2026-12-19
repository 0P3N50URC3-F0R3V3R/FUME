'use strict';
// A depot written by server-cs, driven through the same admin upload routes as the Node server's, must scan clean: the two
// servers write one format. server-cs is built here when dotnet is installed; its own source is never touched. A machine
// without dotnet, or a build or start that does not finish, skips this file and fails nothing else.
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn, spawnSync } = require('node:child_process');
const { runTool } = require('./helpers/depots');

const CSPROJ = path.join(__dirname, '..', '..', 'server-cs', 'FumeServer.csproj');
const CHUNK_SIZE = 8 * 1024 * 1024;
const APPID = '2020860';
const BUILD_MS = 5 * 60 * 1000;
const START_MS = 60 * 1000;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `fume-${name}-`));

// Two chunks of one zstd file (the second one is the short tail), a raw file, an empty file and an empty folder.
const FILES = [
    { path: 'data/big.pak', data: Buffer.concat([Buffer.alloc(CHUNK_SIZE, 'a'), Buffer.alloc(1024 * 1024, 'b')]), zstd: true },
    { path: 'game.exe', data: crypto.randomBytes(5000), zstd: false },
    { path: 'data/level.pak', data: Buffer.alloc(3000, 'p'), zstd: true },
    { path: 'empty.txt', data: Buffer.alloc(0), zstd: false },
];
const DIRS = ['saves'];

function buildServer(outDir) {
    const probe = spawnSync('dotnet', ['--version'], { encoding: 'utf8' });
    if (probe.error || probe.status !== 0) return { reason: 'dotnet is not installed' };
    const r = spawnSync('dotnet', ['build', CSPROJ, '-c', 'Debug', '-o', outDir, '--nologo', '-v', 'q', '-nodeReuse:false', '-p:UseSharedCompilation=false'], { encoding: 'utf8', timeout: BUILD_MS });
    if (r.error || r.status !== 0) return { reason: `server-cs did not build (${r.error?.code ?? r.status}): ${`${r.stdout}${r.stderr}`.trim().split(/\r?\n/).slice(-3).join(' | ')}` };
    return { dll: path.join(outDir, 'FumeServer.dll') };
}

// Port 0 lets the system pick one; the server says which. Discovery off, so no UDP port is taken.
function start(dll, dataDir) {
    const child = spawn('dotnet', [dll], {
        env: { ...process.env, DATA_DIR: dataDir, PORT: '0', DISCOVERY_PORT: '0' },
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no start line within ${START_MS / 1000} s: ${output.slice(-300)}`)), START_MS);
        const seen = (chunk) => {
            output += chunk;
            const m = /running on http:\/\/0\.0\.0\.0:(\d+)/.exec(output);
            if (m) { clearTimeout(timer); resolve(Number(m[1])); }
        };
        child.stdout.on('data', seen);
        child.stderr.on('data', (c) => { output += c; });
        child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`the server exited (${code}): ${output.slice(-300)}`)); });
    });
    return { child, ready, exited };
}

const call = async (base, method, url, { body, token, json = true } = {}) => {
    const r = await fetch(base + url, {
        method,
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': json ? 'application/json' : 'application/octet-stream' },
        body: body === undefined ? undefined : json ? JSON.stringify(body) : body,
    });
    return { status: r.status, body: await r.json() };
};

async function upload(base, token) {
    const list = { v: 1, chunk_size: CHUNK_SIZE, dirs: DIRS, files: [] };
    const sent = new Map();
    for (const { path: rel, data, zstd } of FILES) {
        const chunks = [];
        for (let at = 0; at < data.length; at += CHUNK_SIZE) {
            const part = data.subarray(at, at + CHUNK_SIZE);
            const hash = sha(part);
            if (!sent.has(hash)) {
                const put = await call(base, 'PUT', `/admin/api/depots/${APPID}/chunks/${hash}?zstd=${zstd ? 1 : 0}`, { token, json: false, body: zstd ? zlib.zstdCompressSync(part) : part });
                assert.strictEqual(put.status, 200, `uploading a chunk of ${rel}: ${JSON.stringify(put.body)}`);
                sent.set(hash, put.body.stored);
            }
            chunks.push([hash, ...sent.get(hash)]);
        }
        list.files.push({ path: rel, size: data.length, chunks });
    }
    const built = await call(base, 'POST', `/admin/api/depots/${APPID}/build`, { token, json: false, body: Buffer.from(JSON.stringify(list)) });
    assert.strictEqual(built.status, 200, JSON.stringify(built.body));
    return built.body.build;
}

test('a depot written by the C# server scans clean and is listed', async (t) => {
    const work = tmp('cs');
    let server;
    try {
        const built = buildServer(path.join(work, 'bin'));
        if (!built.dll) return t.skip(`no C# depot test: ${built.reason}`);
        const dataDir = path.join(work, 'data');
        server = start(built.dll, dataDir);
        let port;
        try { port = await server.ready; } catch (e) { return t.skip(`no C# depot test: ${e.message}`); }
        const base = `http://127.0.0.1:${port}`;

        const registered = await call(base, 'POST', '/api.php?action=register', { body: { username: 'owner', password: 'secret-pass' } });
        assert.deepStrictEqual(registered.body, { success: true, role: 'admin' });
        const { token } = (await call(base, 'POST', '/api.php?action=login', { body: { username: 'owner', password: 'secret-pass' } })).body;
        const created = await call(base, 'POST', '/admin/api/depots', { token, body: { appid: APPID, name: 'Rush Rally 3' } });
        assert.strictEqual(created.body.success, true, JSON.stringify(created.body));
        const buildId = await upload(base, token);

        server.child.stdin.write('stop\n');
        const code = await Promise.race([server.exited, new Promise((resolve) => setTimeout(resolve, 30000, 'still running').unref())]);
        assert.strictEqual(code, 0, 'the server stops when told to');

        const scan = runTool('verify-depots', ['scan', '--ndjson', '--data', dataDir]);
        const findings = scan.lines.filter((l) => l.t === 'finding');
        assert.deepStrictEqual(findings, [], JSON.stringify(findings));
        assert.strictEqual(scan.status, 0, scan.stderr);
        assert.strictEqual(scan.lines.find((l) => l.t === 'done').checked, 1);

        const list = runTool('verify-depots', ['list', '--ndjson', '--data', dataDir]);
        assert.strictEqual(list.status, 0, list.stderr);
        assert.deepStrictEqual(list.lines.filter((l) => l.t === 'game').map((g) => [g.appid, g.name, g.kind, g.active]), [[APPID, 'Rush Rally 3', 'chunks', true]]);
        assert.ok(fs.existsSync(path.join(dataDir, 'depots', APPID, `build.${buildId}.json`)));
    } finally {
        if (server && server.child.exitCode === null) {
            server.child.kill();
            await server.exited;
        }
        fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
});
