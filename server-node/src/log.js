'use strict';
const fs = require('fs');
const path = require('path');
const { format } = require('util');

const LEVELS = ['error', 'warn', 'info', 'debug'];
const MAX_BYTES = 10 * 1024 * 1024;

// Quiet until server.js configures it, so tests and --make-admin print only what matters.
const state = { level: 'warn', file: null, maxBytes: MAX_BYTES, maxFiles: 5 };

const pad = (n) => String(n).padStart(2, '0');
const stamp = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

// server.log -> .1 -> .2 ...; maxFiles counts the current file too.
function rotate() {
    const last = state.maxFiles - 1;
    for (let i = last + 1; fs.existsSync(`${state.file}.${i}`); i++) fs.rmSync(`${state.file}.${i}`, { force: true });
    if (!last) return fs.rmSync(state.file, { force: true });
    fs.rmSync(`${state.file}.${last}`, { force: true });
    for (let i = last - 1; i > 0; i--) {
        if (fs.existsSync(`${state.file}.${i}`)) fs.renameSync(`${state.file}.${i}`, `${state.file}.${i + 1}`);
    }
    fs.renameSync(state.file, state.file + '.1');
}

function append(line) {
    if (!state.file) return;
    // A full or locked disk must not take the server down with it.
    try {
        fs.mkdirSync(path.dirname(state.file), { recursive: true });
        const size = fs.statSync(state.file, { throwIfNoEntry: false })?.size ?? 0;
        if (size && size + line.length > state.maxBytes) rotate();
        fs.appendFileSync(state.file, line + '\n');
    } catch {}
}

function write(level, args) {
    if (LEVELS.indexOf(level) > LEVELS.indexOf(state.level)) return;
    const line = `${stamp(new Date())} ${level.toUpperCase().padEnd(5)} ${format(...args)}`;
    console[level === 'error' || level === 'warn' ? level : 'log'](line);
    append(line);
}

function setLevel(level) {
    if (!LEVELS.includes(level)) return false;
    state.level = level;
    return true;
}

function configure({ level, file, maxBytes = MAX_BYTES, maxFiles = 5 }) {
    state.maxFiles = maxFiles;
    if (level !== undefined) setLevel(level);
    if (file !== undefined) state.file = file;
    state.maxBytes = maxBytes;
}

module.exports = {
    LEVELS, configure, setLevel,
    level: () => state.level,
    ...Object.fromEntries(LEVELS.map((level) => [level, (...args) => write(level, args)])),
};
