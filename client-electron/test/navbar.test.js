'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { mk } = require('./helpers/harness');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'navbar.js'), 'utf8');

function load() {
  const window = {};
  vm.runInNewContext(SRC, { window, document: { getElementById: () => null }, URLSearchParams });
  return window.fumeAddress;
}

test('addresses read like fume://page and lead back to the same page', () => {
  const { format, parse } = load();
  assert.equal(format(''), 'fume://library');
  assert.equal(format('?page=store'), 'fume://store');
  assert.equal(format('?page=game&appid=2020860'), 'fume://game/2020860');
  assert.equal(format('?page=chat&with=7656&name=Bo'), 'fume://chat?with=7656&name=Bo');
  for (const search of ['?page=library', '?page=game&appid=a%20b%2Fc', '?page=chat&with=1&name=B%26o']) {
    assert.equal(parse(format(search)), '/' + search.replace('%20', '+'));
  }
});

test('typed text is accepted in short forms and nothing leaves the app', () => {
  const { parse } = load();
  assert.equal(parse('Black Market'), '/?page=store');
  assert.equal(parse('  settings/ '), '/?page=settings');
  assert.equal(parse('fume://app/game/480'), '/?page=game&appid=480');
  assert.equal(parse(''), '/?page=library');
  assert.equal(parse('library?page=logout'), '/?page=library');
  for (const bad of ['https://example.invalid', 'logout', 'javascript:alert(1)', '//evil', 'settings/x']) {
    assert.equal(parse(bad), null, bad);
  }
});

test('the frame has the navigation row; popups do not', async () => {
  const { call } = mk();
  const text = async (q) => (await call('GET', '/?' + q)).text();
  const framed = await text('page=library');
  for (const id of ['nav-back', 'nav-forward', 'nav-reload', 'nav-address']) assert.ok(framed.includes(`id="${id}"`), id);
  assert.ok(framed.includes('/assets/js/navbar.js'));
  assert.ok(!(await text('page=chat&popup=1')).includes('nav-address'));
});

function pressBackspace(target, mods = {}) {
  let back = 0;
  let prevented = 0;
  let onKey;
  const el = () => ({ disabled: false, value: '', addEventListener() {}, select() {}, blur() {}, focus() {} });
  vm.runInNewContext(SRC, {
    window: { navigation: { canGoBack: true, canGoForward: true }, addEventListener() {}, history: { back: () => back++, forward() {} }, location: { search: '', reload() {}, href: '' }, fumeToast() {} },
    document: { getElementById: el, addEventListener: (type, fn) => { if (type === 'keydown') onKey = fn; }, querySelector: () => null },
    fetch: async () => ({ json: async () => ({ servers: [] }) }),
    URLSearchParams,
  });
  onKey({ key: 'Backspace', target, preventDefault: () => prevented++, ...mods });
  return { back, prevented };
}

test('Backspace goes back like the back button, anywhere but where text is typed', () => {
  for (const target of [{ tagName: 'BODY' }, { tagName: 'DIV' }, { tagName: 'BUTTON' }, { tagName: 'SELECT' }, { tagName: 'INPUT', type: 'checkbox' }, { tagName: 'INPUT', type: 'radio' }]) {
    assert.deepEqual(pressBackspace(target), { back: 1, prevented: 1 }, target.tagName + (target.type || ''));
  }
  for (const target of [{ tagName: 'INPUT', type: 'text' }, { tagName: 'INPUT' }, { tagName: 'INPUT', type: 'password' }, { tagName: 'INPUT', type: 'search' }, { tagName: 'INPUT', type: 'number' }, { tagName: 'TEXTAREA' }, { tagName: 'DIV', isContentEditable: true }]) {
    assert.deepEqual(pressBackspace(target), { back: 0, prevented: 0 }, target.tagName + (target.type || ''));
  }
});

test('Backspace with a modifier, or one that something else already handled, does not go back', () => {
  for (const mods of [{ ctrlKey: true }, { altKey: true }, { shiftKey: true }, { metaKey: true }, { defaultPrevented: true }]) {
    assert.deepEqual(pressBackspace({ tagName: 'BODY' }, mods), { back: 0, prevented: 0 }, Object.keys(mods)[0]);
  }
});
