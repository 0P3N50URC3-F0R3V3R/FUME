'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTrayStatus, textBar } = require('../core/traystatus');

const dl = (id, status, extra) => ({ id, appid: String(id), name: 'Quake', status, total: 100, done: 62, pct: null, ...extra });
const up = (appid, status, extra) => ({ appid, name: 'Doom', status, total: 100, sent: 18, check: false, ...extra });
const snap = (extra) => ({ downloads: [], uploads: [], connection: 'ok', unread: 0, focused: false, ...extra });

function clock(t) {
  const c = { at: 0 };
  c.status = createTrayStatus({ now: () => c.at, t });
  return c;
}
const started = () => {
  const { status } = clock();
  status.tick(snap());
  return status;
};

test('traystatus: idle', () => {
  const r = createTrayStatus().tick(snap());
  assert.deepEqual(r, { color: 'blue', dot: false, tooltip: 'FUME', notices: [] });
});

test('traystatus: old error, complete and paused rows at start stay quiet', () => {
  const status = createTrayStatus();
  const first = status.tick(snap({ downloads: [dl(1, 'error'), dl(2, 'complete'), dl(3, 'paused')] }));
  assert.equal(first.color, 'blue');
  assert.deepEqual(first.notices, []);
});

test('traystatus: busy is orange, paused is not busy', () => {
  assert.equal(started().tick(snap({ downloads: [dl(1, 'downloading'), dl(2, 'queued')], uploads: [up('9', 'retrying')] })).color, 'orange');
  assert.equal(started().tick(snap({ downloads: [dl(1, 'paused')] })).color, 'blue');
});

test('traystatus: a finished download flashes until the window is seen', () => {
  const status = started();
  status.tick(snap({ downloads: [dl(1, 'downloading')] }));
  const done = status.tick(snap({ downloads: [dl(1, 'complete')] }));
  assert.equal(done.color, 'flash');
  assert.deepEqual(done.notices, [{ text: 'Quake: download finished', page: 'downloads' }]);
  assert.deepEqual(status.tick(snap({ downloads: [dl(1, 'complete')] })).notices, []);
  status.seen('window');
  assert.equal(status.tick(snap({ downloads: [dl(1, 'complete')] })).color, 'blue');
});

test('traystatus: a job first seen already complete counts', () => {
  assert.equal(started().tick(snap({ downloads: [dl(5, 'complete')] })).color, 'flash');
});

test('traystatus: nothing is announced while the window is focused', () => {
  const status = started();
  status.tick(snap({ downloads: [dl(1, 'downloading')] }));
  const done = status.tick(snap({ downloads: [dl(1, 'complete')], focused: true }));
  assert.equal(done.color, 'blue');
  assert.deepEqual(done.notices, []);
});

test('traystatus: uploads finish; a check does not', () => {
  const status = started();
  status.tick(snap({ uploads: [up('9', 'uploading')] }));
  const done = status.tick(snap({ uploads: [up('9', 'done')] }));
  assert.equal(done.color, 'flash');
  assert.deepEqual(done.notices, [{ text: 'Doom: upload finished', page: 'uploads' }]);

  const other = started();
  other.tick(snap({ uploads: [up('9', 'uploading', { check: true })] }));
  const checked = other.tick(snap({ uploads: [up('9', 'checked', { check: true })] }));
  assert.equal(checked.color, 'blue');
  assert.deepEqual(checked.notices, []);
});

test('traystatus: a failure stays red until its page is seen', () => {
  const status = started();
  status.tick(snap({ downloads: [dl(1, 'downloading')] }));
  const failed = status.tick(snap({ downloads: [dl(1, 'error')] }));
  assert.equal(failed.color, 'red');
  assert.deepEqual(failed.notices, [{ text: 'Quake: download failed', page: 'downloads' }]);
  status.seen('uploads');
  status.seen('window');
  assert.equal(status.tick(snap({ downloads: [dl(1, 'error')] })).color, 'red');
  status.seen('downloads');
  assert.equal(status.tick(snap({ downloads: [dl(1, 'error')] })).color, 'blue');
});

test('traystatus: a retried or removed failure is no longer red', () => {
  const status = started();
  status.tick(snap({ downloads: [dl(1, 'error')], uploads: [up('9', 'error')] }));
  assert.equal(status.tick(snap({ downloads: [dl(1, 'queued')] })).color, 'orange');
  assert.equal(status.tick(snap()).color, 'blue');
});

test('traystatus: red beats flash beats orange', () => {
  const status = started();
  const jobs = { downloads: [dl(1, 'error'), dl(2, 'complete'), dl(3, 'downloading')] };
  assert.equal(status.tick(snap(jobs)).color, 'red');
  status.seen('downloads');
  assert.equal(status.tick(snap(jobs)).color, 'flash');
  status.seen('window');
  assert.equal(status.tick(snap(jobs)).color, 'orange');
});

test('traystatus: offline turns red after 10 seconds, without a notice', () => {
  const c = clock();
  c.status.tick(snap({ connection: 'offline' }));
  c.at = 9000;
  assert.equal(c.status.tick(snap({ connection: 'offline' })).color, 'blue');
  c.at = 10000;
  const red = c.status.tick(snap({ connection: 'offline' }));
  assert.equal(red.color, 'red');
  assert.equal(red.tooltip, 'No connection to server');
  assert.deepEqual(red.notices, []);
  assert.equal(c.status.tick(snap()).color, 'blue');
});

test('traystatus: no server and waiting for a sign-in are never red', () => {
  for (const connection of ['none', 'signin']) {
    const c = clock();
    c.status.tick(snap({ connection }));
    c.at = 60000;
    assert.equal(c.status.tick(snap({ connection })).color, 'blue');
  }
});

test('traystatus: unread sets the dot on any colour', () => {
  assert.equal(started().tick(snap({ unread: 1 })).dot, true);
  const red = started().tick(snap({ unread: 1, downloads: [dl(1, 'error')] }));
  assert.deepEqual([red.color, red.dot], ['red', true]);
});

test('traystatus: tooltip lines', () => {
  const status = started();
  status.tick(snap({ downloads: [dl(4, 'downloading')] }));
  const r = status.tick(snap({
    downloads: [dl(1, 'downloading'), dl(2, 'queued'), dl(3, 'queued'), dl(4, 'error')],
    uploads: [up('9', 'uploading')],
  }));
  assert.equal(r.tooltip, '↓ Quake 62% · 2 queued\n↑ Doom 18%\n1 failed');
});

test('traystatus: tooltip never exceeds 127 characters', () => {
  const name = 'Q'.repeat(300);
  const status = createTrayStatus({ t: (s) => s.repeat(3) });
  status.tick(snap());
  const r = status.tick(snap({
    downloads: [dl(1, 'downloading', { name }), dl(2, 'queued'), dl(3, 'error')],
    uploads: [up('9', 'uploading', { name })],
    connection: 'offline',
  }));
  assert.ok(r.tooltip.length <= 127, String(r.tooltip.length));
  assert.match(r.tooltip, /↓ Q+… 62%/);
});

test('traystatus: unknown size shows no percentage', () => {
  for (const total of [0, null]) {
    const status = started();
    const r = status.tick(snap({ downloads: [dl(1, 'downloading', { total })] }));
    assert.equal(r.tooltip, '↓ Quake');
    assert.equal(status.menu().rows[0].pct, null);
  }
});

test('traystatus: menu holds five rows, running first', () => {
  const status = started();
  status.tick(snap({
    downloads: [dl(1, 'queued'), dl(2, 'queued'), dl(3, 'queued'), dl(4, 'queued'), dl(5, 'queued'), dl(6, 'verifying', { pct: 40 })],
    uploads: [up('9', 'uploading')],
  }));
  const { rows, more } = status.menu();
  assert.equal(rows.length, 5);
  assert.equal(more, 2);
  assert.deepEqual(rows.slice(0, 3), [
    { kind: 'down', name: 'Quake', pct: 40, label: 'Verifying' },
    { kind: 'up', name: 'Doom', pct: 18, label: null },
    { kind: 'down', name: 'Quake', pct: null, label: 'queued' },
  ]);
});

test('traystatus: text bar', () => {
  assert.equal(textBar(62), '██████░░░░');
  assert.equal(textBar(null), '░░░░░░░░░░');
  assert.equal(textBar(100), '██████████');
});

test('traystatus: a running row is labelled by its phase, not the row status', () => {
  const status = createTrayStatus();
  const label = (phase) => {
    status.tick(snap({ downloads: [dl(1, 'downloading', { phase, pct: 40 })] }));
    return status.menu().rows[0].label;
  };
  assert.equal(label('verifying'), 'Verifying');
  assert.equal(label('checking'), 'Verifying');
  assert.equal(label('extracting'), 'Unpacking');
  assert.equal(label('downloading'), null);
});

test('traystatus: a newer download of the same game clears the failure', () => {
  const status = started();
  const old = dl(1, 'error', { appid: '7' });
  status.tick(snap({ downloads: [dl(1, 'downloading', { appid: '7' })] }));
  assert.equal(status.tick(snap({ downloads: [old] })).color, 'red');
  assert.equal(status.tick(snap({ downloads: [old, dl(2, 'downloading', { appid: '8' })] })).color, 'red');
  const again = status.tick(snap({ downloads: [old, dl(3, 'downloading', { appid: '7' })] }));
  assert.equal(again.color, 'orange');
  assert.doesNotMatch(again.tooltip, /failed/);
});
