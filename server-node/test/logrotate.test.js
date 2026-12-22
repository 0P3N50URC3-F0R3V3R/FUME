'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const log = require('../src/log');

test('server.log rotation keeps at most maxFiles files', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-log-'));
    const quiet = console.error;
    console.error = () => {};
    t.after(() => {
        console.error = quiet;
        log.configure({ level: 'warn', file: null });
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const file = path.join(dir, 'server.log');
    fs.writeFileSync(file + '.7', 'left over from a higher limit');
    for (const maxFiles of [3, 1]) {
        log.configure({ level: 'error', file, maxBytes: 10, maxFiles });
        for (let i = 0; i < 8; i++) log.error('line ' + i);
        assert.equal(fs.readdirSync(dir).filter((n) => n !== 'server.log.7').length, maxFiles);
        assert.match(fs.readFileSync(file, 'utf8'), /line 7/);
    }
});
