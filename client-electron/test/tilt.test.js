'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { mk } = require('./helpers/harness');

const asset = (f) => fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', f), 'utf8');

function tilt(reduced = false) {
  const listeners = {};
  const capture = {};
  const queries = [];
  const window = { matchMedia: (q) => { queries.push(q); return { matches: reduced }; } };
  vm.runInNewContext(asset('tilt.js'), { window, document: { addEventListener(t, fn, c) { listeners[t] = fn; capture[t] = c; } } });
  return { listeners, capture, queries,fumeTilt: (...args) => ({ ...window.fumeTilt(...args) }) };
}

function card() {
  const vars = new Map();
  const classes = new Set();
  const el = {
    vars,
    classes,
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
    style: { setProperty: (k, v) => vars.set(k, v), removeProperty: (k) => vars.delete(k) },
    top: 0,
    // Anything but a flat card reports a box that is not its footprint.
    getBoundingClientRect: () => (el.style.transform === 'none'
      ? { left: 0, top: el.top, width: 100, height: 200 }
      : { left: 20, top: el.top + 20, width: 60, height: 160 }),
    contains: (node) => node === el || node === el.child,
  };
  el.child = { closest: (s) => (s === '.fume-tilt' ? el : null), contains: (node) => node === el.child };
  el.parent = { closest: () => null, contains: (node) => node === el };
  return el;
}

const outside = { closest: () => null, contains: () => false };
const RECT = { left: 0, top: 0, width: 100, height: 200 };

test('the centre is neutral', () => {
  assert.deepEqual(tilt().fumeTilt(RECT, 50, 100), { rx: 0, ry: 0, mx: 50, my: 50 });
});

test('corners tilt by 10 degrees and positions outside are clamped', () => {
  const { fumeTilt } = tilt();
  assert.deepEqual(fumeTilt(RECT, 100, 0), { rx: 10, ry: 10, mx: 100, my: 0 });
  assert.deepEqual(fumeTilt(RECT, -50, 999), { rx: -10, ry: -10, mx: 0, my: 100 });
});

test('a rect without a size is neutral', () => {
  const { fumeTilt } = tilt();
  const neutral = { rx: 0, ry: 0, mx: 50, my: 50 };
  assert.deepEqual(fumeTilt({ left: 0, top: 0, width: 0, height: 200 }, 10, 10), neutral);
  assert.deepEqual(fumeTilt({ left: 0, top: 0, width: 100, height: 0 }, 10, 10), neutral);
});

test('moving over a card, or a child of it, sets the variables; leaving resets them', () => {
  const { listeners } = tilt();
  const el = card();
  listeners.pointermove({ target: el.child, clientX: 100, clientY: 0 });
  assert.ok(el.classes.has('is-tilting'));
  assert.deepEqual(Object.fromEntries(el.vars), { '--rx': '10deg', '--ry': '10deg', '--mx': '100%', '--my': '0%', '--sx': '-5px', '--sy': '5px' });
  listeners.pointerout({ target: el.child, relatedTarget: el });
  assert.ok(el.classes.has('is-tilting'));
  listeners.pointerout({ target: el.child, relatedTarget: outside });
  assert.equal(el.classes.size, 0);
  assert.equal(el.vars.size, 0);
});

test('moving straight onto another card or leaving the window resets the previous one', () => {
  const { listeners } = tilt();
  const a = card();
  const b = card();
  listeners.pointermove({ target: a.child, clientX: 10, clientY: 10 });
  listeners.pointermove({ target: b.child, clientX: 10, clientY: 10 });
  assert.equal(a.vars.size, 0);
  assert.equal(a.classes.size, 0);
  assert.ok(b.classes.has('is-tilting'));
  listeners.pointerout({ target: b.child, relatedTarget: null });
  assert.equal(b.classes.size, 0);
});

test('pointerout to the parent with the pointer still inside the entry rect keeps the tilt', () => {
  const { listeners } = tilt();
  const el = card();
  listeners.pointermove({ target: el.child, clientX: 50, clientY: 100 });
  listeners.pointerout({ target: el, relatedTarget: el.parent, clientX: 100, clientY: 0 });
  assert.ok(el.classes.has('is-tilting'));
  listeners.pointermove({ target: el.parent, clientX: 100, clientY: 0 });
  assert.ok(el.classes.has('is-tilting'));
  assert.equal(el.vars.get('--rx'), '10deg');
  assert.equal(el.vars.get('--ry'), '10deg');
  listeners.pointermove({ target: el.parent, clientX: 101, clientY: 0 });
  assert.equal(el.classes.size, 0);
});

test('leaving to the parent outside the rect, or to something on top of the card, resets', () => {
  const { listeners } = tilt();
  const el = card();
  for (const [relatedTarget, clientX] of [[el.parent, 150], [outside, 50]]) {
    listeners.pointermove({ target: el.child, clientX: 50, clientY: 100 });
    listeners.pointerout({ target: el, relatedTarget, clientX, clientY: 100 });
    assert.equal(el.classes.size, 0);
  }
  listeners.pointermove({ target: el.child, clientX: 50, clientY: 100 });
  listeners.pointermove({ target: outside, clientX: 50, clientY: 100 });
  assert.equal(el.classes.size, 0);
});

test('the rect is measured flat, once, and again after a scroll', () => {
  const { listeners, capture } = tilt();
  const el = card();
  let reads = 0;
  const measure = el.getBoundingClientRect;
  el.getBoundingClientRect = () => { if (el.style.transform === 'none') reads++; return measure(); };
  listeners.pointermove({ target: el.child, clientX: 100, clientY: 0 });
  listeners.pointermove({ target: el.child, clientX: 100, clientY: 0 });
  assert.equal(reads, 1);
  assert.equal(el.vars.get('--ry'), '10deg');
  el.top = -100;
  assert.equal(capture.scroll, true);
  listeners.scroll();
  listeners.pointermove({ target: el.child, clientX: 50, clientY: 0 });
  assert.equal(reads, 2);
  assert.equal(el.vars.get('--rx'), '0deg');
  assert.equal(el.style.transform, '');
  assert.equal(el.style.transition, '');
});

test('after a scroll the parent only keeps the tilt if the card is still under the pointer', () => {
  const { listeners } = tilt();
  const el = card();
  const leave = () => listeners.pointerout({ target: el, relatedTarget: el.parent, clientX: 50, clientY: 150 });
  listeners.pointermove({ target: el.child, clientX: 50, clientY: 150 });
  listeners.scroll();
  leave();
  assert.ok(el.classes.has('is-tilting'));
  el.top = -100;
  listeners.scroll();
  leave();
  assert.equal(el.classes.size, 0);
});

test('with reduced motion nothing listens for the pointer', () => {
  const { listeners, queries } = tilt(true);
  assert.deepEqual(queries, ['(prefers-reduced-motion: reduce)']);
  assert.equal(listeners.pointermove, undefined);
});

test('the frame loads tilt.js before app.js', async () => {
  const text = await (await mk().call('GET', '/?page=library')).text();
  const at = text.indexOf('/assets/js/tilt.js');
  assert.ok(at > 0 && at < text.indexOf('/assets/js/app.js'));
});

function backdrop() {
  const images = [];
  const classes = new Set();
  const el = { style: {}, classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) } };
  const window = {};
  const timers = [];
  vm.runInNewContext(asset('app.js'), {
    window,
    document: { readyState: 'loading', addEventListener() {}, getElementById: (id) => (id === 'fume-backdrop' ? el : null) },
    Image: class { constructor() { images.push(this); } },
    setTimeout: (fn) => timers.push(fn),
  });
  return { show: window.fumeBackdrop, images, el, classes, timers };
}

test('a later backdrop wins over an earlier one that loads afterwards', () => {
  const { show, images, el, classes } = backdrop();
  show('a.jpg');
  show('b "2").jpg');
  assert.equal(classes.has('on'), false);
  images[1].onload();
  images[0].onload();
  assert.equal(el.style.backgroundImage, 'url("b \\"2\\").jpg")');
  assert.ok(classes.has('on'));
  images[0].onerror();
  assert.ok(classes.has('on'));
});

test('changing the backdrop fades out, swaps, then fades in', () => {
  const { show, images, el, classes, timers } = backdrop();
  show('a.jpg');
  images[0].onload();
  assert.ok(classes.has('on'));
  show('b.jpg');
  images[1].onload();
  assert.equal(classes.has('on'), false);
  assert.equal(el.style.backgroundImage, 'url("a.jpg")');
  timers.shift()();
  assert.equal(el.style.backgroundImage, 'url("b.jpg")');
  assert.ok(classes.has('on'));
});

test('a failing or empty backdrop source turns the backdrop off', () => {
  const { show, images, classes } = backdrop();
  show('a.jpg');
  images[0].onload();
  show('missing.jpg');
  images[1].onerror();
  assert.equal(classes.has('on'), false);
  show('a.jpg');
  images[2].onload();
  show('');
  assert.equal(classes.has('on'), false);
  show('c.jpg');
  show('');
  images[3].onload();
  assert.equal(classes.has('on'), false);
});
