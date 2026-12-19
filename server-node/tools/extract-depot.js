#!/usr/bin/env node
'use strict';
// Gets the game files back out of a depot folder without the server running; written to run as one bundled exe
// (fume-extract.exe) as well as under node.
//   node tools/extract-depot.js <depot folder> <target folder> [--build <id>] [--check] [--ndjson]
// A depot folder is data/depots/<appid>: build.<id>.json plus chunks/<xx>/<hash>.r|.z.
// Games stored as one archive (game.rar and so on) are not chunked: copy that file and unpack it yourself.
// --ndjson: one JSON object per line on stdout (start, progress, error, done) and the text on stderr, for programs.
const { createEmitter } = require('./lib/emit');
const { extractDepot } = require('./lib/extract');

const USAGE = 'usage: fume-extract <depot folder> <target folder> [--build <id>] [--check]\n  depot folder: data\\depots\\<appid> of the server\n  --check: only verify every part, write nothing';

function args() {
    const rest = process.argv.slice(2);
    const flags = { build: null, check: false, ndjson: false };
    const plain = [];
    for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--build') flags.build = rest[++i];
        else if (rest[i] === '--check') flags.check = true;
        else if (rest[i] === '--ndjson') flags.ndjson = true;
        else plain.push(rest[i]);
    }
    return { depot: plain[0], target: plain[1], ...flags };
}

function main() {
    const { depot, target, build, check, ndjson } = args();
    const base = createEmitter({ ndjson, out: process.stdout, err: process.stderr });
    let started = false;
    const emit = {
        line(type, fields) {
            started ||= type === 'start';
            base.line(type, fields);
        },
        text: (msg) => base.text(msg),
        // Failed files and fatal errors were always on stderr, with or without ndjson.
        warn: (msg) => process.stderr.write(`${msg}\n`),
    };

    let result = { files: 0, bad: 0, bytes: 0 };
    let code = 1;
    try {
        if (!depot || (!target && !check)) throw new Error(USAGE);
        result = extractDepot({ depot, target, build, check }, emit);
        code = result.bad ? 2 : 0;
    } catch (err) {
        emit.warn(`Error: ${err.message}`);
        if (!started) emit.line('start', { v: 1, tool: 'extract', total: 0 });
        emit.line('error', { message: err.message });
    }
    emit.line('done', { code, files: result.files, bad: result.bad, bytes: result.bytes });
    return code;
}

// process.exit can cut off output still queued on a pipe, so the streams drain first.
const drain = (stream) => new Promise((resolve) => stream.write('', resolve));
const exitCode = main();
Promise.all([drain(process.stdout), drain(process.stderr)]).then(() => process.exit(exitCode));
