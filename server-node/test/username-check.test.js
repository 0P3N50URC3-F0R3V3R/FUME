'use strict';
const assert = require('node:assert');
const { forEachServer } = require('./helpers/both');

forEachServer('username check: says whether a name is in use, without a sign-in', async (s) => {
    await s.player('bob');
    const ask = (username, opts = {}) => s.raw('POST', '/api.php?action=username_check', { body: { username }, ...opts });
    assert.deepStrictEqual((await ask(' bob ')).body, { success: true, taken: true });
    assert.deepStrictEqual((await ask('nobody')).body, { success: true, taken: false });
    assert.strictEqual((await s.raw('GET', '/api.php?action=username_check')).status, 405);
    await s.admin('PUT', '/settings', { registration: 'closed' });
    assert.strictEqual((await ask('bob', { internet: true })).body.success, false);
    assert.strictEqual((await ask('bob')).body.taken, true);
});
