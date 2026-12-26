namespace Fume;

public static class Bridge
{
    // Injected into every document: the same window.fume the Electron preload exposed.
    public const string Preload = @"(() => {
  if (window.fume) return;
  const wv = window.chrome && window.chrome.webview;
  if (!wv) return;
  // WebView2 hands the host an empty part for a file picked from disk, so uploads are read into memory first.
  const send = window.fetch;
  window.fetch = async (input, init) => {
    const body = init && init.body;
    if (body instanceof FormData && [...body.values()].some((v) => v instanceof File)) {
      const copy = new FormData();
      for (const [k, v] of body) copy.append(k, v instanceof File ? new File([await v.arrayBuffer()], v.name, { type: v.type }) : v);
      init = { ...init, body: copy };
    }
    return send.call(window, input, init);
  };
  const SEND = new Set(['set_server_url','set_overlay_hotkey','set_close_behavior','window_minimize','window_maximize','window_close','download_attachment','refresh_store','refresh_news','scan_cancel','gbe_send_chat','gbe_send_invite','show_profile']);
  const listeners = new Map();
  wv.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || typeof m.type !== 'string') return;
    for (const cb of listeners.get(m.type) || []) { try { cb(m.data); } catch {} }
  });
  let seq = 0; const pending = new Map();
  wv.addEventListener('message', (e) => {
    const m = e.data;
    if (m && m.type === '__reply' && pending.has(m.id)) { pending.get(m.id)(m.data); pending.delete(m.id); }
  });
  const call = (type, payload) => new Promise((resolve) => {
    const id = ++seq; pending.set(id, resolve);
    wv.postMessage({ ...(payload || {}), type, id });
  });
  const folderTokens = new Set();
  const withSource = async (file, type, fields) => {
    if (file && folderTokens.has(file.token)) return call(type, { ...fields, token: file.token });
    if (typeof File !== 'undefined' && file instanceof File) {
      return new Promise((resolve) => {
        const id = ++seq; pending.set(id, resolve);
        wv.postMessageWithAdditionalObjects({ ...fields, type, id }, [file]);
      });
    }
    return { ok: false, error: 'Pick a folder or a file first' };
  };
  const api = {
    async pickFolder() { const r = await call('pick_folder'); if (r && r.ok) folderTokens.add(r.token); return r; },
    clearCache: () => call('clear_cache'),
    resetClient: () => call('reset_client'),
    addLocation: () => call('add_location'),
    exportSaves: (appid) => call('export_saves', { appid: String(appid) }),
    importSaves: (appid) => call('import_saves', { appid: String(appid) }),
    uploadGame: (appid, source, mode = 'resume', publish = false, ignore = []) => withSource(source, 'upload', { appid: String(appid), ...(mode === 'resume' ? {} : { mode: String(mode) }), ...(publish ? { publish: true } : {}), ...(ignore.length ? { ignore: ignore.map(String) } : {}) }),
    scanArchive: (source, ignore = []) => withSource(source, 'scan', ignore.length ? { ignore: ignore.map(String) } : {}),
    listFolder: (source, dir = '') => (source && folderTokens.has(source.token) ? call('list_folder', { token: source.token, dir: String(dir) }) : Promise.resolve({ ok: false, error: 'Pick the folder again' })),
    send(type, payload) {
      if (typeof type !== 'string' || !SEND.has(type)) return false;
      wv.postMessage({ ...(payload && typeof payload === 'object' ? payload : {}), type });
      return true;
    },
    on(type, cb) {
      if (typeof type !== 'string' || typeof cb !== 'function') return () => {};
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(cb);
      return () => listeners.get(type)?.delete(cb);
    },
  };
  Object.defineProperty(window, 'fume', { value: Object.freeze(api), enumerable: false });
})();";
}
