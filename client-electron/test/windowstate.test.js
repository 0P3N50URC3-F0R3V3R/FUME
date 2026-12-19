'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { isVisible, fitBounds, restore, track, popupKey } = require('../core/windowstate');

const primary = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
const second  = { workArea: { x: 1920, y: 0, width: 1920, height: 1040 } };
const screenOf = (displays) => Object.assign(new EventEmitter(), {
  getAllDisplays: () => displays, getPrimaryDisplay: () => displays[0],
});

test('bounds on a connected display stay as saved', () => {
  const s = screenOf([primary, second]);
  const b = { x: 2000, y: 100, width: 1280, height: 800 };
  assert.deepEqual(fitBounds(b, s), b);
});

test('bounds on a disconnected display move to the centre of the primary', () => {
  const s = screenOf([primary]);
  assert.deepEqual(fitBounds({ x: 2000, y: 100, width: 1280, height: 800 }, s), { x: 320, y: 120, width: 1280, height: 800 });
});

test('oversized window is clamped to the work area', () => {
  const s = screenOf([primary]);
  const r = fitBounds({ x: 5000, y: 0, width: 4000, height: 3000 }, s);
  assert.equal(r.width, 1920);
  assert.equal(r.height, 1040);
});

test('a window with only a sliver visible counts as lost', () => {
  assert.equal(isVisible({ x: 1900, y: 100, width: 800, height: 600 }, [primary]), false);
  assert.equal(isVisible({ x: 1500, y: 100, width: 800, height: 600 }, [primary]), true);
});

test('restore ignores garbage and keeps maximized', () => {
  const s = screenOf([primary]);
  assert.equal(restore('', s), null);
  assert.equal(restore('{"width":0,"height":5}', s), null);
  assert.deepEqual(restore('{"x":10,"y":20,"width":900,"height":700,"maximized":true}', s),
    { x: 10, y: 20, width: 900, height: 700, maximized: true });
});

test('popup state is keyed by page', () => {
  assert.equal(popupKey('fume://app/?page=settings&popup=1'), 'window_state_popup_settings');
  assert.equal(popupKey('fume://app/'), 'window_state_popup_default');
});

function fakeWindow(bounds) {
  const w = Object.assign(new EventEmitter(), {
    b: { ...bounds }, max: false,
    isDestroyed: () => false, isMinimized: () => false, isFullScreen: () => false,
    isMaximized() { return this.max; }, getBounds() { return this.b; }, getNormalBounds() { return this.b; },
    setBounds(b) { this.b = b; }, unmaximize() { this.max = false; }, maximize() { this.max = true; },
  });
  return w;
}

test('track saves on close and rescues when the display is removed', () => {
  const displays = [primary, second];
  const s = screenOf(displays);
  const win = fakeWindow({ x: 2000, y: 100, width: 1280, height: 800 });
  win.max = true;
  const saved = [];
  track(win, { screen: s, save: (raw) => saved.push(JSON.parse(raw)), enabled: () => true });
  win.emit('close');
  assert.deepEqual(saved.at(-1), { x: 2000, y: 100, width: 1280, height: 800, maximized: true });
  displays.pop();
  s.emit('display-removed');
  assert.deepEqual(win.b, { x: 320, y: 120, width: 1280, height: 800 });
  assert.equal(win.max, true);
});

test('track saves nothing when disabled', () => {
  const win = fakeWindow({ x: 0, y: 0, width: 900, height: 700 });
  const saved = [];
  track(win, { screen: screenOf([primary]), save: (r) => saved.push(r), enabled: () => false });
  win.emit('close');
  assert.equal(saved.length, 0);
});
