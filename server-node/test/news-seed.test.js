'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');

test('welcome news is seeded on first start only, deleting it sticks', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-news-'));
    const count = (srv) => srv.db.prepare('SELECT COUNT(*) AS n FROM news').get().n;
    let srv;
    try {
        srv = await createApp({ dataDir });
        assert.strictEqual(count(srv), 1);
        srv.db.prepare('DELETE FROM news').run();
        await srv.close();
        srv = await createApp({ dataDir });
        assert.strictEqual(count(srv), 0);
    } finally {
        await srv.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
