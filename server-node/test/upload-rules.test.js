'use strict';
const assert = require('node:assert');
const { forEachServer } = require('./helpers/both');

forEachServer('upload rules: defaults, saved list, reset, admins only', async (s) => {
    const first = (await s.admin('GET', '/uploadrules')).body;
    assert.ok(first.folders.includes('%SystemRoot%'));
    assert.ok(first.only.includes('%ProgramFiles%'));
    assert.ok(first.files.includes('pagefile.sys'));

    const rules = { folders: [' D:\\Private ', ''], only: [], files: ['*.key'] };
    const saved = (await s.admin('PUT', '/uploadrules', rules)).body;
    assert.deepStrictEqual([saved.folders, saved.only, saved.files], [['D:\\Private'], [], ['*.key']]);
    await s.restart();
    assert.deepStrictEqual((await s.admin('GET', '/uploadrules')).body.files, ['*.key']);
    assert.deepStrictEqual((await s.admin('PUT', '/uploadrules', { reset: true })).body.folders, first.folders);

    for (const bad of [{}, { folders: 'x', only: [], files: [] }, { folders: [5], only: [], files: [] }, { folders: ['a'.repeat(600)], only: [], files: [] }])
        assert.strictEqual((await s.admin('PUT', '/uploadrules', bad)).status, 400, JSON.stringify(bad));
    const player = await s.player('bob');
    assert.strictEqual((await s.raw('GET', '/admin/api/uploadrules', { token: player })).status, 403);
});
