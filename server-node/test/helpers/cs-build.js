'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CSPROJ = path.join(__dirname, '..', '..', '..', 'server-cs', 'FumeServer.csproj');
const BUILD_MS = 5 * 60 * 1000;
const LOCK = path.join(os.tmpdir(), 'fume-server-cs-build.lock');

// Test files run in parallel and every build of server-cs writes its obj folder.
async function locked(work) {
    for (;;) {
        try { fs.mkdirSync(LOCK); break; } catch (e) {
            if (e.code !== 'EEXIST') throw e;
            const age = Date.now() - (fs.statSync(LOCK, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
            if (age > BUILD_MS) fs.rmSync(LOCK, { recursive: true, force: true });
            await new Promise((r) => setTimeout(r, 500));
        }
    }
    try { return work(); } finally { fs.rmSync(LOCK, { recursive: true, force: true }); }
}

function build(outDir) {
    const probe = spawnSync('dotnet', ['--version'], { encoding: 'utf8' });
    if (probe.error || probe.status !== 0) return { reason: 'dotnet is not installed' };
    const r = spawnSync('dotnet', ['build', CSPROJ, '-c', 'Debug', '-o', outDir, '--nologo', '-v', 'q', '-nodeReuse:false', '-p:UseSharedCompilation=false'], { encoding: 'utf8', timeout: BUILD_MS });
    if (r.error || r.status !== 0) return { reason: `server-cs did not build (${r.error?.code ?? r.status}): ${`${r.stdout}${r.stderr}`.trim().split(/\r?\n/).slice(-3).join(' | ')}` };
    return { dll: path.join(outDir, 'FumeServer.dll') };
}

// { dll } or { reason }. FUME_REQUIRE_CS=1 turns a reason into a failure, so C# coverage cannot vanish unnoticed.
async function buildServer(outDir) {
    const built = await locked(() => build(outDir));
    if (!built.dll && process.env.FUME_REQUIRE_CS === '1') throw new Error(built.reason);
    return built;
}

module.exports = { buildServer };
