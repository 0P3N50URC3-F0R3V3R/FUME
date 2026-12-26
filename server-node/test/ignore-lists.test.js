'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { forEachServer } = require('./helpers/both');

forEachServer('ignore lists: stored per game in its depot folder, admins only', async (s) => {
    await s.admin('POST', '/depots', { appid: '10', name: 'Ten' });
    const url = '/depots/10/ignorelists';
    const lists = async () => (await s.admin('GET', url)).body.lists;
    assert.deepStrictEqual(await lists(), []);

    const name = 'Saját mentések';
    assert.strictEqual((await s.admin('PUT', url, { name, rules: ['saves/', '*.log'] })).status, 200);
    const file = path.join(s.dataDir, 'depots', '10', 'ignorelist', `${name}_ignore_filelist.json`);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 1, rules: ['saves/', '*.log'] });
    await s.admin('PUT', url, { name: name.toUpperCase(), rules: ['a'] });
    await s.restart();
    assert.deepStrictEqual(await lists(), [{ name: name.toUpperCase(), rules: ['a'] }]);

    for (const bad of [{}, { name: '..\\x', rules: [] }, { name: 'con', rules: [] }, { name: 'a.', rules: [] }, { name: 'x'.repeat(65), rules: [] },
        { name: 'ok', rules: 'a' }, { name: 'ok', rules: [5] }, { name: 'ok', rules: ['a'.repeat(501)] }])
        assert.strictEqual((await s.admin('PUT', url, bad)).status, 400, JSON.stringify(bad));
    assert.strictEqual((await s.admin('PUT', '/depots/11/ignorelists', { name: 'a', rules: [] })).status, 404);
    assert.strictEqual((await s.raw('GET', '/admin/api' + url, { token: await s.player('bob') })).status, 403);

    fs.writeFileSync(path.join(path.dirname(file), 'broken_ignore_filelist.json'), '{');
    assert.strictEqual((await lists()).length, 1);
    assert.strictEqual((await s.admin('DELETE', url, { name })).status, 200);
    assert.deepStrictEqual(await lists(), []);

    await s.admin('PUT', url, { name: 'gone', rules: ['a'] });
    assert.strictEqual((await s.admin('DELETE', '/depots/10')).status, 200);
    assert.ok(!fs.existsSync(path.dirname(file)));
});
