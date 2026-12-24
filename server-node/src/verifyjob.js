'use strict';
// `verify`: fume-verify scan as a background child of the server. It only reads; repair needs the server stopped.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');

function findTool(serverDir) {
    const named = process.env.FUME_VERIFY;
    const candidates = named ? [named] : [path.join(serverDir, 'tools', 'fume-verify.exe'), path.join(serverDir, 'tools', 'verify-depots.js')];
    return candidates.find((file) => fs.existsSync(file));
}

function createVerifyJob({ dataDir, serverDir, print }) {
    let child = null;
    let at = null;
    let last = 'No verify has run.';

    function start(appid, quick) {
        if (child) return 'A verify is already running.';
        const tool = findTool(serverDir);
        if (!tool) return 'Verify is not installed on this server.';
        const args = ['scan', '--ndjson', '--data', dataDir, ...(appid ? ['--app', appid] : []), ...(quick ? ['--quick'] : [])];
        const own = tool.endsWith('.js') ? spawn(process.execPath, [tool, ...args], { windowsHide: true }) : spawn(tool, args, { windowsHide: true });
        child = own;
        at = { n: 0 };
        let result = null;
        let failure = null;
        const end = (text) => {
            if (child !== own) return;
            child = null;
            last = text;
            print(text);
        };
        readline.createInterface({ input: own.stdout }).on('line', (line) => {
            let e;
            try { e = JSON.parse(line); } catch { return; }
            if (e.t === 'start') at.n = e.total;
            else if (e.t === 'depot') at = { i: e.i, n: e.n, name: e.name, pct: 0 };
            else if (e.t === 'progress' && e.total) at.pct = Math.floor((e.done * 100) / e.total);
            else if (e.t === 'error') failure = e.message;
            else if (e.t === 'done') result = e;
        });
        own.stderr.resume();
        own.on('error', (err) => end(`Verify failed: ${err.message}`));
        // 'close', not 'exit': the last lines are still being read at 'exit'.
        own.on('close', (code) => end(failure || !result || result.code === 2
            ? `Verify failed: ${failure ?? `the tool ended with code ${code}`}`
            : `Done: ${result.clean} of ${result.checked} clean, ${result.problems} problems. Report: ${result.report}`));
        return 'Verify started.';
    }

    function kill() {
        const running = child;
        child = null;
        running?.kill();
        return !!running;
    }

    return {
        start,
        status: () => {
            if (!child) return last;
            return at.name ? `Checking ${at.i}/${at.n}: ${at.name} (${at.pct}%)` : 'Verify is starting.';
        },
        stop: () => {
            if (!kill()) return 'No verify is running.';
            last = 'Verify stopped.';
            return last;
        },
        kill,
    };
}

module.exports = { createVerifyJob };
