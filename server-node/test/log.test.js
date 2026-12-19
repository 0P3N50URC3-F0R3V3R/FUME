'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const log = require('../src/log');
const { loadConfig, logLevelSetting } = require('../src/config');

function setup(t, options) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-log-'));
    const file = path.join(dir, 'logs', 'server.log');
    const lines = { log: [], warn: [], error: [] };
    for (const k of Object.keys(lines)) t.mock.method(console, k, (text) => lines[k].push(text));
    log.configure({ file, ...options });
    t.after(() => {
        log.configure({ level: 'warn', file: null });
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return { dir, file, lines, text: () => fs.readFileSync(file, 'utf8') };
}

test('lines at or above the level go to the window and the file, with time and level', (t) => {
    const s = setup(t, { level: 'info' });
    log.error('boom', 5);
    log.warn('careful');
    log.info('hello');
    log.debug('noise');
    assert.match(s.lines.error[0], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d ERROR boom 5$/);
    assert.match(s.lines.warn[0], /WARN  careful$/);
    assert.match(s.lines.log[0], /INFO  hello$/);
    assert.strictEqual(s.lines.log.length, 1);
    assert.strictEqual(s.text(), [s.lines.error[0], s.lines.warn[0], s.lines.log[0], ''].join('\n'));
});

test('the level can be changed while running; an unknown level is refused', (t) => {
    const s = setup(t, { level: 'error' });
    log.info('no');
    assert.strictEqual(log.setLevel('debug'), true);
    log.debug('yes');
    assert.strictEqual(log.setLevel('loud'), false);
    assert.strictEqual(log.level(), 'debug');
    assert.match(s.text(), /^.* DEBUG yes\n$/);
});

test('a full log file is moved aside once and a new one started', (t) => {
    const s = setup(t, { level: 'info', maxBytes: 100 });
    for (let i = 0; i < 5; i++) log.info('x'.repeat(40) + i);
    assert.match(s.text(), /x4\n$/);
    assert.ok(fs.statSync(s.file).size <= 100);
    assert.match(fs.readFileSync(s.file + '.1', 'utf8'), /x3\n$/);
});

test('a log file that cannot be written does not stop the caller', (t) => {
    const s = setup(t, { level: 'info' });
    fs.mkdirSync(s.file, { recursive: true });
    log.info('still here');
    assert.match(s.lines.log[0], /still here$/);
});

test('config: log_level defaults to info and is written; a bad value falls back and is left in the file', (t) => {
    t.mock.method(console, 'warn', () => {});
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-loglevel-'));
    t.after(() => fs.rmSync(d, { recursive: true, force: true }));
    const file = path.join(d, 'config.json');
    assert.strictEqual(logLevelSetting(d), 'info');
    assert.ok(!fs.existsSync(file));
    assert.strictEqual(loadConfig(d).log_level, 'info');
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).log_level, 'info');
    fs.writeFileSync(file, JSON.stringify({ log_level: 'debug' }));
    assert.strictEqual(logLevelSetting(d), 'debug');
    fs.writeFileSync(file, JSON.stringify({ log_level: 'loud' }));
    assert.strictEqual(loadConfig(d).log_level, 'info');
    assert.strictEqual(logLevelSetting(d), 'info');
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).log_level, 'loud');
});
