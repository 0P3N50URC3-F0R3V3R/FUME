'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'settings-tabs.js'), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 5));

function load() {
  const listeners = {};
  const submitted = [];
  const reloads = [];
  const page = { dataset: { active: 'general' }, querySelectorAll: () => [], addEventListener: (t, fn) => { listeners[t] = fn; } };
  const window = { history: { replaceState() {} }, location: { reload: () => reloads.push(1) } };
  const document = { getElementById: (id) => (id === 'fume-settings' ? page : { requestSubmit: () => submitted.push(id) }) };
  vm.runInNewContext(SOURCE, { window, document, setTimeout: (fn, ms) => setTimeout(fn, ms ? 0 : 0) });
  return { listeners, page, window, submitted, reloads };
}

// Like the browser: reportValidity() raises `invalid` again.
function field(pane, listeners, counts) {
  const el = { closest: () => ({ dataset: { pane } }) };
  el.reportValidity = () => { counts.push(pane); listeners.invalid({ target: el }); };
  return el;
}

test('invalid fields open the first one\'s tab once, without looping', async () => {
  const { listeners, page } = load();
  const counts = [];
  listeners.invalid({ target: field('network', listeners, counts) });
  listeners.invalid({ target: field('emulator', listeners, counts) });
  await tick();
  await tick();
  assert.equal(page.dataset.active, 'network');
  assert.deepEqual(counts, ['network']);
});

test('saving one form saves the other when it was changed, then reloads for the profile', async () => {
  const { listeners, window, submitted, reloads } = load();
  listeners.input({ target: { form: { id: 'settings-form' } } });
  listeners.input({ target: { form: { id: 'profile-form' } } });
  window.fumeSettingsSaved('profile-form');
  assert.deepEqual(submitted, ['settings-form']);
  await tick();
  assert.equal(reloads.length, 0);
  window.fumeSettingsSaved('settings-form');
  await tick();
  assert.deepEqual(submitted, ['settings-form']);
  assert.equal(reloads.length, 1);
});

test('saving settings alone neither submits the profile nor reloads', async () => {
  const { listeners, window, submitted, reloads } = load();
  listeners.change({ target: { form: { id: 'settings-form' } } });
  window.fumeSettingsSaved('settings-form');
  await tick();
  assert.deepEqual(submitted, []);
  assert.equal(reloads.length, 0);
});
