'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const { SEND_TYPES, isAllowedMessage, isUploadRequest, isScanRequest, createSourceHandlers } = require('../core/ipc');

function loadPreload(answers = {}) {
  const sent = [];
  const handlers = {};
  let api = null;
  const electron = {
    contextBridge: { exposeInMainWorld: (name, a) => { api = { name, a }; } },
    ipcRenderer: {
      send: (ch, m) => sent.push([ch, m]),
      on: (ch, fn) => { handlers[ch] = fn; },
      invoke: async (ch, m) => { sent.push([ch, m]); return answers[ch] ?? { ok: true }; },
    },
    // Like Electron: only a File the user picked has a path.
    webUtils: { getPathForFile: (f) => { if (!f || f.picked === undefined) throw new TypeError('not a File'); return f.picked; } },
  };
  const orig = Module._load;
  Module._load = function (req, ...rest) {
    return req === 'electron' ? electron : orig.call(this, req, ...rest);
  };
  const file = path.join(__dirname, '..', 'preload.js');
  delete require.cache[file];
  try {
    require(file);
  } finally {
    Module._load = orig;
    delete require.cache[file];
  }
  return { api, sent, handlers };
}

test('preload exposes window.fume with whitelisted send only', () => {
  const { api, sent } = loadPreload();
  assert.equal(api.name, 'fume');
  assert.deepEqual(Object.keys(api.a).sort(), ['addLocation', 'clearCache', 'exportSaves', 'importSaves', 'listFolder', 'on', 'pickFolder', 'resetClient', 'scanArchive', 'send', 'uploadGame']);
  assert.equal(api.a.send('set_server_url', { url: 'http://x' }), true);
  assert.equal(api.a.send('rm_rf', {}), false);
  assert.equal(api.a.send('__proto__', {}), false);
  assert.deepEqual(sent, [['fume:send', { url: 'http://x', type: 'set_server_url' }]]);
  api.a.send('window_close', { type: 'evil' });
  assert.equal(sent[1][1].type, 'window_close');
});

test('preload whitelist equals core/ipc SEND_TYPES', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  const block = /new Set\(\[([\s\S]*?)\]\)/.exec(src)[1];
  const types = [...block.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual(types.sort(), [...SEND_TYPES].sort());
});

test('preload on() receives pushes by type and can unsubscribe', () => {
  const { api, handlers } = loadPreload();
  const got = [];
  const off = api.a.on('status', (d) => got.push(d));
  handlers['fume:push']({}, { type: 'status', data: { online: true } });
  handlers['fume:push']({}, { type: 'other', data: 1 });
  off();
  handlers['fume:push']({}, { type: 'status', data: { online: false } });
  assert.deepEqual(got, [{ online: true }]);
});

test('uploadGame passes only the path of a file the user picked', async () => {
  const { api, sent } = loadPreload();
  for (const forged of ['C:/secret.rar', { path: 'C:/secret.rar' }, { picked: '' }, null]) {
    assert.equal((await api.a.uploadGame('1', forged)).ok, false);
  }
  assert.deepEqual(sent, []);
  await api.a.uploadGame(7, { picked: 'D:/g.rar' });
  assert.deepEqual(sent, [['fume:upload', { appid: '7', path: 'D:/g.rar' }]]);
});

test('uploads are accepted only from the app itself', () => {
  const msg = { appid: '1', path: 'D:/g.rar' };
  assert.equal(isUploadRequest(msg, 'fume://app/?page=admin'), true);
  assert.equal(isUploadRequest(msg, 'https://evil.example/'), false);
  assert.equal(isUploadRequest(msg, undefined), false);
  assert.equal(isUploadRequest({ appid: 1, path: 'D:/g.rar' }, 'fume://app/'), false);
  assert.equal(isUploadRequest(null, 'fume://app/'), false);
});

test('scanArchive passes only the path of a file the user picked', async () => {
  const { api, sent } = loadPreload();
  for (const forged of ['C:/secret.rar', { path: 'C:/secret.rar' }, { picked: '' }, null]) {
    assert.equal((await api.a.scanArchive(forged)).ok, false);
  }
  assert.deepEqual(sent, []);
  await api.a.scanArchive({ picked: 'D:/g.rar' });
  assert.deepEqual(sent, [['fume:scan', { path: 'D:/g.rar' }]]);
});

test('scans are accepted only from the app itself', () => {
  const msg = { path: 'D:/g.rar' };
  assert.equal(isScanRequest(msg, 'fume://app/?page=admin'), true);
  assert.equal(isScanRequest(msg, 'https://evil.example/'), false);
  assert.equal(isScanRequest(msg, undefined), false);
  assert.equal(isScanRequest({ path: 1 }, 'fume://app/'), false);
  assert.equal(isScanRequest(null, 'fume://app/'), false);
});

test('main-side check only accepts fume://app senders and whitelisted types', () => {
  assert.equal(isAllowedMessage({ type: 'window_close' }, 'fume://app/?page=library'), true);
  assert.equal(isAllowedMessage({ type: 'window_close' }, 'https://evil.example/'), false);
  assert.equal(isAllowedMessage({ type: 'nope' }, 'fume://app/'), false);
  assert.equal(isAllowedMessage(null, 'fume://app/'), false);
});

test('a folder token works only after this page was given it, and carries no path', async () => {
  const picked = { ok: true, token: 't-1', name: 'Cool' };
  const { api, sent } = loadPreload({ 'fume:pick_folder': picked });
  for (const forged of [{ token: 't-1' }, 'C:/secret', { token: 1 }]) {
    assert.equal((await api.a.uploadGame('1', forged)).ok, false);
    assert.equal((await api.a.scanArchive(forged)).ok, false);
  }
  assert.deepEqual(sent, []);
  assert.deepEqual(await api.a.pickFolder(), picked);
  await api.a.uploadGame(7, { token: 't-1', path: 'C:/secret' });
  await api.a.scanArchive({ token: 't-1' });
  assert.equal((await api.a.scanArchive({ token: 't-2' })).ok, false);
  assert.deepEqual(sent, [['fume:pick_folder', undefined], ['fume:upload', { appid: '7', token: 't-1' }], ['fume:scan', { token: 't-1' }]]);
});

function mainSide(dialogAnswers) {
  const started = [];
  const handlers = createSourceHandlers({
    services: {
      uploader: { start: (appid, source) => { started.push(['upload', appid, source]); return { ok: true }; } },
      scanner: { start: (source) => { started.push(['scan', source]); return { ok: true }; } },
    },
    showFolderDialog: async () => dialogAnswers.shift(),
  });
  return { handlers, started };
}
const APP = 'fume://app/?page=admin';

test('main starts only the folder it picked itself behind a token it issued', async () => {
  const folder = path.join('D:', 'Games', 'Cool.Game');
  const { handlers, started } = mainSide([{ canceled: false, filePaths: [folder] }, { canceled: true, filePaths: [] }]);
  const r = await handlers.pickFolder(APP);
  assert.deepEqual([r.ok, r.name, typeof r.token], [true, 'Cool.Game', 'string']);
  assert.doesNotMatch(JSON.stringify(r), /Games/, 'the page gets no path');
  assert.deepEqual(await handlers.pickFolder(APP), { ok: false, error: 'Cancelled' });

  for (const forged of [{ token: 'nope' }, { token: folder }, { token: 'nope', path: folder }, { token: r.token, path: folder }, folder, null, {}]) {
    assert.equal(handlers.scan(forged, APP).ok, false, JSON.stringify(forged));
    assert.equal(handlers.upload({ appid: '1', ...(typeof forged === 'object' ? forged : { path: undefined }) }, APP).ok, false);
  }
  assert.deepEqual(started, []);

  handlers.scan({ token: r.token }, APP);
  handlers.upload({ appid: '1', token: r.token }, APP);
  handlers.upload({ appid: '2', path: 'D:/g.rar' }, APP);
  assert.deepEqual(started, [['scan', folder], ['upload', '1', folder], ['upload', '2', 'D:/g.rar']]);
});

test('main opens no dialog and starts nothing for another origin', async () => {
  const { handlers, started } = mainSide([]);
  assert.deepEqual(await handlers.pickFolder('https://evil.example/'), { ok: false, error: 'Not allowed' });
  assert.equal(handlers.scan({ path: 'D:/g.rar' }, 'https://evil.example/').ok, false);
  assert.equal(handlers.upload({ appid: '1', path: 'D:/g.rar' }, undefined).ok, false);
  assert.deepEqual(started, []);
});

test('a token of another run is unknown', async () => {
  const first = mainSide([{ canceled: false, filePaths: ['D:/a'] }]);
  const { token } = await first.handlers.pickFolder(APP);
  assert.deepEqual(mainSide([]).handlers.scan({ token }, APP), { ok: false, error: 'Pick the folder again' });
});
