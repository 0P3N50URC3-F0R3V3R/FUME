'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeHtml: n } = require('./helpers/normalize-html');

const BASE = `<!DOCTYPE html>
<html lang="en"><body class="a b">
  <!-- note -->
  <div id="x" class="fume-card" data-k="v">
    <button class="fume-btn primary" disabled>Go &amp; stop</button>
    <script>
      const a = 1;

      fn('<b>');
    </script>
  </div>
</body></html>`;

test('ignores whitespace, comments, quote style, in-tag spacing', () => {
  const variant = `<!DOCTYPE   html><html lang='en'><body class = "a b"><div  id="x"
      class="fume-card"   data-k="v" ><button class="fume-btn primary" disabled >Go &amp;   stop</button><!-- other --><script>
  const a = 1;
      fn('<b>');
</script></div></body></html>`;
  assert.equal(n(variant), n(BASE));
});

test('detects a dropped class', () => {
  assert.notEqual(n(BASE.replace('fume-btn primary', 'fume-btn')), n(BASE));
  assert.notEqual(n(BASE.replace('class="a b"', 'class="a"')), n(BASE));
});

test('detects a dropped / extra element', () => {
  assert.notEqual(n(BASE.replace(/<button[\s\S]*?<\/button>/, '')), n(BASE));
  assert.notEqual(n(BASE.replace('</div>', '<span></span></div>')), n(BASE));
});

test('detects attribute value, name, order and boolean changes', () => {
  assert.notEqual(n(BASE.replace('data-k="v"', 'data-k="w"')), n(BASE));
  assert.notEqual(n(BASE.replace('data-k="v"', '')), n(BASE));
  assert.notEqual(n(BASE.replace(' disabled', '')), n(BASE));
  assert.notEqual(n(BASE.replace('id="x" class="fume-card"', 'class="fume-card" id="x"')), n(BASE));
});

test('detects text and script changes', () => {
  assert.notEqual(n(BASE.replace('Go &amp; stop', 'Go & stop')), n(BASE));
  assert.notEqual(n(BASE.replace('Go &amp;', 'Gone &amp;')), n(BASE));
  assert.notEqual(n(BASE.replace('const a = 1;', 'const a = 2;')), n(BASE));
});
