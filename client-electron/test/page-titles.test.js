'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mk } = require('./helpers/harness');
const { pageRenderers, TITLES } = require('../core/routes');

test('every page with a renderer has a title, or its link falls back to the library', () => {
  const skip = ['login', 'register'];
  assert.deepEqual(Object.keys(pageRenderers).filter((p) => !skip.includes(p) && !Object.hasOwn(TITLES, p)), []);
});

test('a profile address opens the profile in the main window', async () => {
  const text = await (await mk().call('GET', '/?page=player&sid=76561202181155309')).text();
  assert.match(text, /data-page="player"/);
  assert.match(text, /Unknown player\./);
});
