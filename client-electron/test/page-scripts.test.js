'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { mk } = require('./helpers/harness');

const tick = () => new Promise((r) => setImmediate(r));

// Runs the page's own inline script (the one mentioning `marker`) against stub elements.
async function runPageScript(slug, marker, fetch) {
  const page = await (await mk().call('GET', '/?page=' + slug)).text();
  const code = [...page.matchAll(/<script nonce="[^"]*">([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes(marker));
  const element = () => {
    const el = {
      children: [], listeners: {}, value: '', innerHTML: '', textContent: '',
      addEventListener: (t, fn) => { el.listeners[t] = fn; },
      appendChild: (c) => el.children.push(c),
      replaceChildren: () => { el.children = []; el.innerHTML = ''; },
    };
    return el;
  };
  const byId = new Map();
  const get = (id) => byId.get(id) ?? byId.set(id, element()).get(id);
  vm.runInNewContext(code, {
    document: { getElementById: get, createElement: element, querySelectorAll: () => [] },
    window: { addEventListener() {} },
    fetch,
    setInterval: () => 1,
    clearInterval() {},
    FormData: class {},
  });
  return get;
}

test('logs: Clear empties the pane even while paused', async () => {
  const get = await runPageScript('logs', 'logs-pane', async () => ({ json: async () => ({ success: true, lines: ['old line'] }) }));
  await tick();
  assert.ok(get('logs-pane').innerHTML.includes('old line'));
  get('logs-pause').listeners.click({ currentTarget: {} });
  await get('logs-clear').listeners.click();
  assert.equal(get('logs-pane').innerHTML, '');
});

test("console: `server <url>` shows the server's error message", async () => {
  const get = await runPageScript('console', 'console-in', async () => ({ json: async () => ({ success: false, error: 'Server URL must start with http:// or https://' }) }));
  const input = get('console-in');
  input.value = 'server nonsense';
  input.listeners.keydown({ key: 'Enter' });
  await tick();
  await tick();
  assert.match(get('console-out').children.at(-1).textContent, /Save failed: Server URL must start with http/);
});
