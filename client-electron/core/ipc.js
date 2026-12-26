'use strict';

const { randomUUID } = require('node:crypto');
const path = require('node:path');
// Electron's fs shows an .asar file as a folder, and games ship them.
const fs = require('original-fs');
const { addLocation } = require('./locations');
const { settingGet } = require('./db');
const { unsafeRelative } = require('../game/overrides');

// Message types the renderer may send to main (handled by core/messages.js).
const SEND_TYPES = [
  'set_server_url',
  'set_overlay_hotkey',
  'set_close_behavior',
  'window_minimize',
  'window_maximize',
  'window_close',
  'download_attachment',
  'refresh_store',
  'refresh_news',
  'scan_cancel',
  'gbe_send_chat',
  'gbe_send_invite',
  'show_profile',
];

const ORIGIN = 'fume://app/';

const fromApp = (senderUrl) => typeof senderUrl === 'string' && senderUrl.startsWith(ORIGIN);

function isAllowedMessage(msg, senderUrl) {
  return (
    fromApp(senderUrl) &&
    msg !== null &&
    typeof msg === 'object' &&
    SEND_TYPES.includes(msg.type)
  );
}

// Either the path preload read from a picked File, or the token of a folder picked here, never both.
function isScanRequest(msg, senderUrl) {
  return fromApp(senderUrl) && (typeof msg?.path === 'string') !== (typeof msg?.token === 'string');
}

function isUploadRequest(msg, senderUrl) {
  return isScanRequest(msg, senderUrl) && typeof msg.appid === 'string';
}

// A page never names a folder: it gets a token for one the user picked in main's own dialog.
function createSourceHandlers({ services, db, showFolderDialog, showSaveDialog, showOpenDialog }) {
  const folders = new Map();
  const refuse = (error) => ({ ok: false, error });

  function withSource(allowed, msg, start) {
    if (!allowed) return refuse('Not allowed');
    const source = msg.token === undefined ? msg.path : folders.get(msg.token);
    return source === undefined ? refuse('Pick the folder again') : start(source);
  }

  // One level of a picked folder, for ticking what to leave out of an upload.
  async function listFolder(msg, senderUrl) {
    if (!fromApp(senderUrl)) return refuse('Not allowed');
    const root = folders.get(msg?.token);
    if (root === undefined) return refuse('Pick the folder again');
    const dir = typeof msg.dir === 'string' ? msg.dir : '';
    if (dir && unsafeRelative(dir)) return refuse('Not allowed');
    try {
      const found = await fs.promises.readdir(path.join(root, dir), { withFileTypes: true });
      // A link is listed but not opened.
      const entries = found.map((e) => ({ name: e.name, dir: e.isDirectory() }))
        .sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name)).slice(0, 2000);
      return { ok: true, entries };
    } catch {
      return refuse('The folder or file cannot be read');
    }
  }

  const ZIP = [{ name: 'Zip', extensions: ['zip'] }];

  // The zip is always one the user picked here. dialog() -> its path, or undefined when cancelled.
  async function withSaveZip(msg, senderUrl, { writes }, dialog, run) {
    if (!fromApp(senderUrl) || typeof msg?.appid !== 'string' || !settingGet(db, 'session_user_id', '')) return refuse('Not allowed');
    const { busyReason, gameInfo } = require('../game/saves');
    if (!gameInfo(db, msg.appid)) return refuse('Game not installed');
    // An export only reads, but a running game may have its saves half written.
    const busy = () => (writes ? busyReason(db, msg.appid, services.launcher) : services.launcher?.isRunning(msg.appid) ? 'Game is running' : null);
    try {
      if (busy()) return refuse(busy());
      const file = await dialog();
      if (!file) return refuse('Cancelled');
      // The game may have been started while the dialog was open.
      if (busy()) return refuse(busy());
      return { ok: true, ...(await run(file)) };
    } catch (e) {
      return refuse(e.message);
    }
  }

  return {
    listFolder,
    exportSaves: (msg, senderUrl) => withSaveZip(msg, senderUrl, { writes: false }, async () => {
      const { exportName } = require('../game/saves');
      const r = await showSaveDialog({ title: 'Export saves', defaultPath: exportName(db, msg.appid), filters: ZIP });
      return r.canceled ? undefined : r.filePath;
    }, (file) => require('../game/saves').exportSaves(db, msg.appid, file, services.saves)),
    importSaves: (msg, senderUrl) => withSaveZip(msg, senderUrl, { writes: true }, async () => {
      const r = await showOpenDialog({ title: 'Import saves', filters: ZIP, properties: ['openFile'] });
      return r.canceled ? undefined : r.filePaths[0];
    }, (file) => require('../game/saves').importSaves(db, msg.appid, file, services.saves)),
    async pickFolder(senderUrl) {
      if (!fromApp(senderUrl)) return refuse('Not allowed');
      const { canceled, filePaths } = await showFolderDialog();
      if (canceled || !filePaths.length) return refuse('Cancelled');
      const token = randomUUID();
      folders.set(token, filePaths[0]);
      return { ok: true, token, name: path.basename(filePaths[0]) || filePaths[0] };
    },
    async addLocation(senderUrl) {
      if (!fromApp(senderUrl)) return refuse('Not allowed');
      const { canceled, filePaths } = await showFolderDialog('Pick a folder to install games into');
      if (canceled || !filePaths.length) return refuse('Cancelled');
      try {
        return { ok: true, path: addLocation(db, filePaths[0]) };
      } catch (e) {
        return refuse(e.message);
      }
    },
    upload: (msg, senderUrl) => withSource(isUploadRequest(msg, senderUrl), msg, (source) => services.uploader.start(msg.appid, source, { mode: msg.mode, publish: msg.publish === true, ignore: msg.ignore })),
    scan: (msg, senderUrl) => withSource(isScanRequest(msg, senderUrl), msg, (source) => services.scanner.start(source, { ignore: msg.ignore })),
  };
}

module.exports = { SEND_TYPES, ORIGIN, isAllowedMessage, isUploadRequest, isScanRequest, createSourceHandlers };
