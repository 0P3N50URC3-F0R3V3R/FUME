'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { mk } = require('./helpers/harness');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', f), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));

function notifPage({ sound = 'on', hidden = false, audio = true } = {}) {
  const toasts = [];
  const notes = [];
  let push;
  class Context {
    constructor() { this.currentTime = 0; this.state = 'running'; this.destination = {}; }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
    createOscillator() {
      const osc = { frequency: {}, connect() {}, stop() {}, start() { notes.push(osc.frequency.value); } };
      return osc;
    }
    resume() {}
  }
  const window = {
    fumeToast: (m) => toasts.push(m),
    fume: { on: (t, cb) => { if (t === 'notification') push = cb; } },
    addEventListener() {},
    ...(audio ? { AudioContext: Context } : {}),
  };
  const document = {
    hidden,
    body: { dataset: sound === 'off' ? { notifSound: 'off' } : {} },
    readyState: 'complete',
    getElementById: () => null,
    addEventListener() {},
  };
  const fetch = async () => ({ ok: true, json: async () => ({ notifications: [] }) });
  new Function('window', 'document', 'fetch', 'Date', read('notifications.js'))(window, document, fetch, Date);
  return { toasts, notes, document, arrive: (id, type = 'game_launched') => push({ id, type, data: { name: 'G' } }) };
}

test('a notification plays a two-note chime', async () => {
  const p = notifPage();
  p.arrive(1);
  await tick();
  assert.deepEqual(p.notes, [880, 1318.5]);
  assert.deepEqual(p.toasts, ['Launched G']);
});

test('no chime when the setting is off, but the toast still shows', async () => {
  const p = notifPage({ sound: 'off' });
  p.arrive(1);
  await tick();
  assert.deepEqual(p.notes, []);
  assert.deepEqual(p.toasts, ['Launched G']);
});

test('a window hidden in the tray still chimes, once, and the toast waits until it is shown', async () => {
  const p = notifPage({ hidden: true });
  p.arrive(1);
  await tick();
  assert.deepEqual(p.notes, [880, 1318.5]);
  assert.deepEqual(p.toasts, []);
});

test('the same notification chimes once, and a burst of different ones chimes once', async () => {
  const p = notifPage();
  p.arrive(1);
  p.arrive(1);
  p.arrive(2, 'save_backup');
  p.arrive(3, 'save_uploaded');
  await tick();
  assert.equal(p.notes.length, 2);
});

test('a page without audio support just shows the toast', async () => {
  const p = notifPage({ audio: false });
  p.arrive(1);
  await tick();
  assert.deepEqual(p.toasts, ['Launched G']);
});

test('the sound option: on by default, saved, told to the page, and in the settings form', async () => {
  const { call } = mk();
  const page = async (name) => (await call('GET', '/?page=' + name)).text();
  assert.match(await page('settings'), /name="notif_sound" value="1" checked/);
  assert.doesNotMatch(await page('library'), /data-notif-sound/);
  assert.equal((await (await call('POST', '/api/settings_save.php', { notif_sound: '0' })).json()).success, true);
  assert.doesNotMatch(await page('settings'), /name="notif_sound" value="1" checked/);
  assert.match(await page('library'), /<body [^>]*data-notif-sound="off"/);
});
