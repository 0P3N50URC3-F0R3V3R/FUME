'use strict';

// Which depth tool the server runs.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findCommand } = require('../src/depthjob.js');

delete process.env.FUME_DEPTH;

test('finds the exe that has its model beside it, in tools before tools\\out', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-depthfind-'));
    const put = (...parts) => {
        const file = path.join(dir, 'tools', ...parts);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '');
        return file;
    };
    try {
        assert.strictEqual(findCommand(dir), null);
        // What an install from before the exe leaves behind.
        put('fume-depth.py');
        put('depth', 'venv', 'Scripts', 'python.exe');
        put('depth', 'model.onnx');
        assert.strictEqual(findCommand(dir), null);
        const built = put('out', 'fume-depth.exe');
        assert.strictEqual(findCommand(dir), null);
        put('out', 'depth-model.onnx');
        assert.deepStrictEqual(findCommand(dir), [built]);
        const packaged = put('fume-depth.exe');
        assert.deepStrictEqual(findCommand(dir), [built]);
        put('depth-model.onnx');
        assert.deepStrictEqual(findCommand(dir), [packaged]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
