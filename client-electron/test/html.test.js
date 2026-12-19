'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { html, esc } = require('../core/html');

test('esc matches htmlspecialchars ENT_QUOTES', () => {
  assert.equal(esc(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#039;&amp;&#039;&lt;/a&gt;');
  assert.equal(esc(null), '');
  assert.equal(esc(5), '5');
});

test('html escapes interpolations', () => {
  const evil = '<script>alert(1)</script>';
  const out = String(html`<div>${evil}</div>`);
  assert.equal(out, '<div>&lt;script&gt;alert(1)&lt;/script&gt;</div>');
});

test('html.raw bypasses escaping; nested html is not double-escaped', () => {
  assert.equal(String(html`<b>${html.raw('<i>x</i>')}</b>`), '<b><i>x</i></b>');
  const inner = html`<li>${'a&b'}</li>`;
  assert.equal(String(html`<ul>${inner}</ul>`), '<ul><li>a&amp;b</li></ul>');
});

test('html flattens arrays and drops null/undefined/false', () => {
  const items = ['<x>', 'y'].map((v) => html`<li>${v}</li>`);
  assert.equal(String(html`<ul>${items}${null}${undefined}${false}</ul>`), '<ul><li>&lt;x&gt;</li><li>y</li></ul>');
  assert.equal(String(html`${['<', '>']}`), '&lt;&gt;');
});
