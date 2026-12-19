'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');

test('multer is a 2.x release; malformed multipart is refused and the server stays up', async () => {
    assert.match(require('multer/package.json').version, /^2\./);
    assert.match(require('../package.json').dependencies.multer, /^\^2\./);

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-multer-'));
    const srv = await createApp({ dataDir });
    const base = `http://127.0.0.1:${srv.port}`;
    try {
        const part = (disposition) => `--B\r\nContent-Disposition: ${disposition}\r\n\r\nv\r\n--B--\r\n`;
        for (const body of [part('form-data; name=""'), part('form-data'), part('form-data; name="file"; filename="a"').slice(0, -9)]) {
            const r = await fetch(`${base}/api/attachment`, {
                method: 'POST', headers: { 'Content-Type': 'multipart/form-data; boundary=B' }, body,
            });
            assert.strictEqual((await r.json()).success, false, body);
        }
        assert.strictEqual((await fetch(`${base}/api.php?action=ping`)).status, 200);
        assert.deepStrictEqual(fs.readdirSync(path.join(dataDir, 'attachments')), []);
    } finally {
        await srv.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
