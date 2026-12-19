'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { mk } = require('./helpers/harness');

test('login and register have a drag strip with working window buttons', async () => {
  const { call } = mk({ session: false });
  for (const slug of ['login', 'register']) {
    const page = await (await call('GET', '/?page=' + slug)).text();
    assert.ok(page.includes('class="fume-auth-titlebar"'), slug);
    assert.ok(page.includes('bootstrap-icons.min.css'), slug);
    const sent = [];
    const buttons = {};
    const document = {
      getElementById: (id) => {
        assert.ok(page.includes(`id="${id}"`), id);
        return { addEventListener: (_t, fn) => { buttons[id] = fn; } };
      },
    };
    vm.runInNewContext(/<script[^>]*>([\s\S]*?)<\/script>/.exec(page)[1], { document, window: { fume: { send: (t) => sent.push(t) } } });
    for (const id of ['wc-min', 'wc-max', 'wc-close']) buttons[id]();
    assert.deepEqual(sent, ['window_minimize', 'window_maximize', 'window_close'], slug);
  }
  const css = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'css', 'style.css'), 'utf8');
  assert.match(css, /\.fume-auth-titlebar \{[^}]*-webkit-app-region: drag/);
});

test('the default images are real pictures, not 1x1 placeholders', () => {
  for (const [file, w, h] of [['default_avatar.png', 128, 128], ['default_cover.png', 300, 450]]) {
    const b = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'img', file));
    assert.equal(b.toString('latin1', 1, 4), 'PNG', file);
    assert.deepEqual([b.readUInt32BE(16), b.readUInt32BE(20)], [w, h], file);
  }
});
