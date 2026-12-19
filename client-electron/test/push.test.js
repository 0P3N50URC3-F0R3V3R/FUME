'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPush } = require('../core/push');

const win = (over = {}) => {
  const sent = [];
  return { sent, isDestroyed: () => false, send: (c, p) => sent.push([c, p]), ...over };
};

test('push.emit delivers fume:push {type,data} to every window', () => {
  const a = win();
  const b = win();
  createPush({ getWindows: () => [a, b] }).emit('chat', { id: 1 });
  assert.deepEqual(a.sent, [['fume:push', { type: 'chat', data: { id: 1 } }]]);
  assert.deepEqual(b.sent, [['fume:push', { type: 'chat', data: { id: 1 } }]]);
});

test('push.emit skips destroyed windows and survives throwing ones', () => {
  const dead = win({ isDestroyed: () => true });
  const bad = win({ send: () => { throw new Error('boom'); } });
  const ok = win();
  createPush({ getWindows: () => [dead, bad, ok] }).emit('x', 1);
  assert.equal(dead.sent.length, 0);
  assert.equal(ok.sent.length, 1);
});

test('push.emit survives getWindows throwing', () => {
  createPush({ getWindows: () => { throw new Error('x'); } }).emit('x', 1);
});
