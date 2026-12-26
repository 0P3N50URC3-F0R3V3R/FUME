'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Keep in sync with core/ipc.js (a sandboxed preload cannot require local modules);
// test/preload.test.js asserts both lists match.
const SEND_TYPES = new Set([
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
]);

const listeners = new Map();

ipcRenderer.on('fume:push', (_e, msg) => {
  if (!msg || typeof msg.type !== 'string') return;
  for (const cb of listeners.get(msg.type) || []) {
    try {
      cb(msg.data);
    } catch {}
  }
});

const folderTokens = new Set();

// The path is read here from the picked File, and a folder is only a token main issued:
// a page cannot name an arbitrary file or folder to be uploaded or scanned.
function withPickedSource(file, channel, fields) {
  if (folderTokens.has(file?.token)) return ipcRenderer.invoke(channel, { ...fields, token: file.token });
  let path = '';
  try {
    path = webUtils.getPathForFile(file);
  } catch {}
  if (!path) return Promise.resolve({ ok: false, error: 'Pick a folder or a file first' });
  return ipcRenderer.invoke(channel, { ...fields, path });
}

contextBridge.exposeInMainWorld('fume', {
  async pickFolder() {
    const r = await ipcRenderer.invoke('fume:pick_folder');
    if (r.ok) folderTokens.add(r.token);
    return r;
  },
  clearCache: () => ipcRenderer.invoke('fume:clear_cache'),
  resetClient: () => ipcRenderer.invoke('fume:reset_client'),
  addLocation: () => ipcRenderer.invoke('fume:add_location'),
  exportSaves: (appid) => ipcRenderer.invoke('fume:export_saves', { appid: String(appid) }),
  importSaves: (appid) => ipcRenderer.invoke('fume:import_saves', { appid: String(appid) }),
  uploadGame: (appid, source, mode = 'resume', publish = false, ignore = []) => withPickedSource(source, 'fume:upload', {
    appid: String(appid),
    ...(ignore.length ? { ignore: ignore.map(String) } : {}),
    ...(mode === 'resume' ? {} : { mode: String(mode) }),
    ...(publish ? { publish: true } : {}),
  }),
  scanArchive: (source, ignore = []) => withPickedSource(source, 'fume:scan', ignore.length ? { ignore: ignore.map(String) } : {}),
  listFolder: (source, dir = '') => (folderTokens.has(source?.token)
    ? ipcRenderer.invoke('fume:list_folder', { token: source.token, dir: String(dir) })
    : Promise.resolve({ ok: false, error: 'Pick the folder again' })),
  send(type, payload) {
    if (typeof type !== 'string' || !SEND_TYPES.has(type)) return false;
    const fields = payload && typeof payload === 'object' ? payload : {};
    ipcRenderer.send('fume:send', { ...fields, type });
    return true;
  },
  on(type, cb) {
    if (typeof type !== 'string' || typeof cb !== 'function') return () => {};
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(cb);
    return () => listeners.get(type)?.delete(cb);
  },
});
