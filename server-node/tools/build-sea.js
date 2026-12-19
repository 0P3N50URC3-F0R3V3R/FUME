'use strict';
// The one recipe for a tool as a single exe that needs no Node install: the entry and the files it requires become one script
// (bundle.js), that becomes a SEA blob, and the blob is injected into a copy of the Node that runs this.
// Needs: npm i --no-save postject   (run once).
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { bundle } = require('./bundle');

const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

// Why no exe can be built on this machine, or null. A build that fails although this says null is a failure, not a skip.
function seaUnavailable() {
    try { require.resolve('postject/dist/cli.js'); } catch { return 'postject is not installed (npm i --no-save postject)'; }
    try { require('node:sea'); } catch { return `this Node (${process.version}) has no single executable support`; }
    return null;
}

// Builds <outDir>/<exe> from the entry script and returns its path. The files made on the way are named after the exe, so two
// builds into one folder do not meet. quiet keeps what the tools print out of the caller's output (it is in the error instead).
function buildSeaExe({ entry, exe, outDir = path.join(__dirname, 'out'), quiet = false }) {
    const name = path.basename(exe, '.exe');
    const stdio = quiet ? 'pipe' : 'inherit';
    const script = path.join(outDir, `${name}.bundle.js`);
    const config = path.join(outDir, `${name}.sea-config.json`);
    const blob = path.join(outDir, `${name}.blob`);
    const target = path.join(outDir, exe);

    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(script, bundle(entry));
    fs.writeFileSync(config, JSON.stringify({ main: script, output: blob, disableExperimentalSEAWarning: true }));
    execFileSync(process.execPath, ['--experimental-sea-config', config], { stdio });
    // Injected under another name and renamed: a postject failure must not leave a bare node.exe where the bat looks for the tool.
    const partial = `${target}.tmp`;
    fs.copyFileSync(process.execPath, partial);
    try {
        execFileSync(process.execPath, [require.resolve('postject/dist/cli.js'), partial, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', FUSE], { stdio });
        fs.renameSync(partial, target);
    } catch (err) {
        fs.rmSync(partial, { force: true });
        throw err;
    }
    return target;
}

module.exports = { buildSeaExe, seaUnavailable };
