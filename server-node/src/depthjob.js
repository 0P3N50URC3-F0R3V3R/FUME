'use strict';
// `depth`: tools/fume-depth.exe as a background child of the server. It reads covers and writes pictures;
// the database is the server's, so each picture is stored here.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');

const MISSING = 'Depth files are missing on this server: tools\\fume-depth.exe and tools\\depth-model.onnx.';

// FUME_DEPTH names another tool. The shipped exe needs its model beside it; a checkout builds both into tools\out.
function findCommand(serverDir) {
    const named = process.env.FUME_DEPTH;
    if (named) {
        if (!fs.existsSync(named)) return null;
        return named.endsWith('.js') ? [process.execPath, named] : [named];
    }
    for (const dir of [path.join(serverDir, 'tools'), path.join(serverDir, 'tools', 'out')]) {
        const exe = path.join(dir, 'fume-depth.exe');
        if (fs.existsSync(exe) && fs.existsSync(path.join(dir, 'depth-model.onnx'))) return [exe];
    }
    return null;
}

// Names come from admins and messages from the tool: they must not steer the terminal.
const plain = (text) => String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
const many = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function createDepthJob({ serverDir, print, store, finished }) {
    let child = null;
    let jobs = null;
    let at = '';
    let made = 0;
    let last = 'No depth run yet.';

    // A stopped or dead tool leaves pictures that no one will store. One may still be open for a moment.
    const drop = (list) => { for (const job of list.values()) try { fs.rmSync(job.out, { force: true }); } catch {} };

    function start(list) {
        const command = findCommand(serverDir);
        const own = spawn(command[0], command.slice(1), { windowsHide: true });
        child = own;
        jobs = new Map(list.map((job) => [job.appid, job]));
        at = '';
        made = 0;
        const failed = [];
        let done = false;
        let failure = null;
        let complaint = '';
        const end = (text) => {
            if (child !== own) return;
            child = null;
            drop(jobs);
            if (made) finished();
            last = text;
            print(text);
        };
        readline.createInterface({ input: own.stdout }).on('line', (line) => {
            if (child !== own) return;
            let e;
            try { e = JSON.parse(line); } catch { return; }
            const job = jobs.get(e.appid);
            if (e.t === 'depot' && job) at = `Depth ${e.i}/${e.n}: ${job.name}`;
            else if (e.t === 'made' && job) {
                try { if (store(job)) made++; }
                catch (err) { failed.push(job.appid); print(plain(`Depth: ${job.name}: ${err.message}`)); }
            } else if (e.t === 'failed' && job) {
                failed.push(job.appid);
                print(plain(`Depth: ${job.name}: ${e.message}`));
            } else if (e.t === 'error') failure = e.message;
            else if (e.t === 'done') done = true;
        });
        own.stderr.on('data', (chunk) => { complaint = (complaint + chunk).slice(-2000); });
        own.stdin.on('error', () => {});
        own.on('error', (err) => end(`Depth failed: ${err.message}`));
        // 'close', not 'exit': the last lines are still being read at 'exit'.
        own.on('close', (code) => end(failure || !done
            ? `Depth failed: ${failure ?? (complaint.trim().split(/\r?\n/).pop() || `the tool ended with code ${code}`)}`
            : `Done: ${many(made, 'depth picture')}${failed.length ? `, ${failed.length} failed (${failed.join(', ')})` : ''}.`));
        own.stdin.end(list.map(({ appid, cover, out }) => JSON.stringify({ appid, cover, out }) + '\n').join(''));
        return `Depth started: ${many(list.length, 'game')}.`;
    }

    function kill() {
        const running = child;
        child = null;
        if (!running) return false;
        running.kill();
        const theirs = jobs;
        running.once('close', () => drop(theirs));
        drop(theirs);
        if (made) finished();
        return true;
    }

    return {
        start,
        missing: () => (findCommand(serverDir) ? null : MISSING),
        running: () => !!child,
        status: () => (child ? at || 'Depth is starting.' : last),
        stop: () => {
            if (!kill()) return 'No depth run is running.';
            last = 'Depth stopped.';
            return last;
        },
        kill,
    };
}

module.exports = { createDepthJob, findCommand };
