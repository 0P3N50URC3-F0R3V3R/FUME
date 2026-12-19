'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'gamelist-resize.js'), 'utf8');
const KEY = 'fume.gamelistExtra';

function load({ saved, withList = true } = {}) {
  const store = new Map(saved === undefined ? [] : [[KEY, saved]]);
  const props = {};
  const added = [];
  const grip = {
    className: '', attrs: {}, listeners: {}, classes: new Set(), captured: null,
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(t, fn) { this.listeners[t] = fn; },
    setPointerCapture(id) { this.captured = id; },
    classList: { add: (c) => grip.classes.add(c), remove: (c) => grip.classes.delete(c) },
  };
  const list = { style: { setProperty: (k, v) => { props[k] = v; } }, appendChild: (c) => added.push(c) };
  vm.runInNewContext(SCRIPT, {
    window: { localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) } },
    document: { getElementById: (id) => (id === 'gamelist' && withList ? list : null), createElement: () => grip },
  });
  const ev = (clientX) => ({ clientX, pointerId: 7, preventDefault() {} });
  const drag = (from, to) => {
    grip.listeners.pointerdown(ev(from));
    grip.listeners.pointermove(ev(to));
    grip.listeners.pointerup(ev(to));
  };
  return { store, props, added, grip, drag, ev };
}

test('the column starts at its normal width and gets a handle on its edge', () => {
  const { props, added, grip } = load();
  assert.equal(props['--gl-extra'], '0px');
  assert.deepEqual(added, [grip]);
  assert.equal(grip.className, 'fume-gl-resizer');
  assert.equal(grip.attrs.role, 'separator');
});

test('dragging the handle right widens the column and the width is saved on release only', () => {
  const { props, store, grip, ev } = load();
  grip.listeners.pointerdown(ev(500));
  assert.equal(grip.captured, 7);
  grip.listeners.pointermove(ev(560));
  assert.equal(props['--gl-extra'], '60px');
  assert.equal(store.get(KEY), undefined);
  grip.listeners.pointerup(ev(560));
  assert.equal(store.get(KEY), '60');
  assert.ok(!grip.classes.has('dragging'));
});

test('the width never goes below the normal width or more than 300px above it', () => {
  const { props, store, drag } = load();
  drag(500, 1500);
  assert.equal(props['--gl-extra'], '300px');
  assert.equal(store.get(KEY), '300');
  drag(900, 100);
  assert.equal(props['--gl-extra'], '0px');
  assert.equal(store.get(KEY), '0');
});

test('a second drag continues from the width the first one left', () => {
  const { props, drag } = load();
  drag(500, 540);
  drag(540, 580);
  assert.equal(props['--gl-extra'], '80px');
});

test('a saved width is applied on load, and a junk or out-of-range one is clamped or ignored', () => {
  assert.equal(load({ saved: '120' }).props['--gl-extra'], '120px');
  assert.equal(load({ saved: '9999' }).props['--gl-extra'], '300px');
  assert.equal(load({ saved: '-40' }).props['--gl-extra'], '0px');
  assert.equal(load({ saved: 'wide' }).props['--gl-extra'], '0px');
});

test('double-clicking the handle goes back to the normal width', () => {
  const { props, store, grip } = load({ saved: '200' });
  grip.listeners.dblclick();
  assert.equal(props['--gl-extra'], '0px');
  assert.equal(store.get(KEY), '0');
});

test('a cancelled drag keeps what it had and does not stay stuck', () => {
  const { props, store, grip, ev } = load();
  grip.listeners.pointerdown(ev(500));
  grip.listeners.pointermove(ev(530));
  grip.listeners.pointercancel(ev(530));
  assert.equal(store.get(KEY), '30');
  grip.listeners.pointermove(ev(700));
  assert.equal(props['--gl-extra'], '30px');
});

test('a page without the game list is left alone', () => {
  const { added, props } = load({ withList: false });
  assert.deepEqual(added, []);
  assert.deepEqual(props, {});
});

test('both clients load it on the library and game pages, after the list itself', () => {
  const electron = require('../pages/layout').PAGE_SCRIPTS;
  if (electron) {
    for (const page of ['library', 'game']) assert.ok(electron[page].indexOf('gamelist-resize.js') > electron[page].indexOf('gamelist.js'), page);
  }
  const cs = fs.readFileSync(path.join(__dirname, '..', '..', 'client-cs', 'Pages.cs'), 'utf8');
  assert.match(cs, /\["library"\] = \["gamelist\.js", "gamelist-resize\.js"/);
  assert.match(cs, /\["game"\] = \["gamelist\.js", "gamelist-resize\.js"/);
});
