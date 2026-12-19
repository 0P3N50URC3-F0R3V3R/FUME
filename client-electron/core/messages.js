'use strict';

// Actions for the renderer -> main messages (core/ipc.js decides which senders and types are allowed).
function createMessageHandler({ services, getWindow, hotkey, closing, download, open }) {
  const handlers = {
    set_server_url(m) {
      if (m.url) services.remote.setUrl(String(m.url));
    },
    set_overlay_hotkey: (m) => hotkey.register(String(m.hotkey || '').trim()),
    set_close_behavior: (m) => closing.set(m.behavior),
    window_minimize: () => getWindow()?.minimize(),
    window_maximize() {
      const win = getWindow();
      if (!win) return;
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    },
    window_close: () => closing.requestClose(getWindow()),
    download_attachment(m) {
      if (m.url && m.filename) download(String(m.url), String(m.filename));
    },
    // From the friends window: a profile, or the friends page, in the main window.
    show_profile(m) {
      const sid = String(m.steam_id ?? '');
      if (sid === '') open('friends');
      else if (/^\d{1,20}$/.test(sid)) open('player&sid=' + sid);
    },
    refresh_store: () => services.remote.refreshStore(),
    refresh_news: () => services.remote.refreshNews(),
    scan_cancel: () => services.scanner.cancel(),
    gbe_send_chat(m) {
      if (m.to_steam_id && m.message && m.to_ip) services.gbe.sendChat(m.to_steam_id, m.message, m.to_ip);
    },
    gbe_send_invite(m) {
      if (m.to_steam_id && m.lobby_id && m.to_ip) services.gbe.sendInvite(m.to_steam_id, m.lobby_id, m.to_ip);
    },
  };
  return (msg) => {
    if (Object.hasOwn(handlers, msg.type)) handlers[msg.type](msg);
  };
}

module.exports = { createMessageHandler };
