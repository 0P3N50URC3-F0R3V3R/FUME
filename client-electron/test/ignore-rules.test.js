'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { compile, cleanRules } = require('../game/ignorerules');
const cases = require('./fixtures/ignore-cases.json');

test('ignore rules match the shared cases', () => {
  for (const { rules, match, keep } of cases) {
    const ignored = compile(rules);
    for (const [rel, dir] of match) assert.equal(ignored(rel, dir), true, `${rules} should ignore ${rel}`);
    for (const [rel, dir] of keep) assert.equal(ignored(rel, dir), false, `${rules} should keep ${rel}`);
  }
});

test('rule lists from the page are cleaned or refused', () => {
  assert.deepEqual(cleanRules(undefined), []);
  assert.deepEqual(cleanRules([' a ', '']), ['a']);
  for (const bad of ['a', [1], ['x'.repeat(501)], Array(2001).fill('a')]) assert.equal(cleanRules(bad), null);
});
