'use strict';

const { settingGet } = require('../core/db');

// ctx.services.remote contract (provided by Task 8):
//   url() -> string, online() -> boolean
//   get(path, {timeout}) -> Promise<json|null>
//   getBuffer(absoluteUrl, {timeout_ms, maxBytes}) -> Promise<Buffer|null>   (binary downloads, e.g. images;
//       only from url()'s origin, no redirects, at most maxBytes = 20 MB by default)
//
// Task 6 additions (all optional: an absent method behaves like an unreachable server):
//   remote.postJson(path, body, {timeout}) -> Promise<json|null>
//       POST `body` as application/json to url()+path; timeout in ms; null on network/HTTP/parse failure.
//       Used for the non-fatal chat mirror (POST /api/chat_message, timeout 3000). TLS verification is
//       off in PHP (CURLOPT_SSL_VERIFYPEER=false); Task 8 decides whether to keep that.
//   remote.upload(path, {fields, file:{name, type, data:Buffer}}, {timeout}) -> Promise<json|null>
//       POST multipart/form-data to url()+path with text `fields` plus one file part named "file";
//       timeout in ms; null on failure. Used for chat attachments (POST /api/attachment, timeout 30000,
//       fields {uploader: steam_id}); the response must be {success:true, url:'/...'}.
//
// Task 8a (net/remote.js) also provides: setUrl(u) (trims trailing slash; reconnects /ws; the settings_save handler calls it),
//   snapshot() -> {remoteUrl, storeCache, newsCache, lastOnline}, refreshStore({force}?), refreshNews({force}?), stop().
//   Empty server_url = offline: get/postJson/upload resolve null with no network attempt. TLS verification stays ON.
//
// Task 9 addition: remote.request(path, {method='GET', headers, signal, timeout_ms}) -> Promise<Response|null>
//   Raw fetch Response for streaming (the downloader's action=download). Body is NOT consumed and non-2xx
//   Responses (206/416/404...) are returned as-is; null when offline/empty URL or the connection fails.
//   Only the connect/headers phase times out (timeout_ms, default 8000); the caller's `signal` alone cancels
//   the body, and setUrl()/stop() do not abort it (the downloader aborts via its own controller).
// Task 10 addition (optional): remote.onOnline(cb) -> unsubscribe()
//   cb() runs on every offline -> online status transition (store fetch, WS connect or WS status message).
//   Used by game/manifests.js to backfill launch manifests once the server is reachable.
// ctx.services.downloader (Task 9, game/downloader.js): enqueue(appid) -> Promise<{id}> (throws errors that carry
//   .status for the HTTP mapping), pause(id), resume(id), cancel(id), resumePending(), onIdle(), stop() (aborts at once; the promise resolves when the jobs have unwound).
//
// Other ctx.services entries introduced by Task 6 (all null-safe; absent = no-op):
//   push.emit(type, data)            core/push.js createPush({getWindows}) - delivers ('fume:push',{type,data}).
//       Types emitted: chat (chat_stream-shaped row), chat_delete {id}, notification {id,type,data,timestamp},
//       gbe_chat {from_steam_id,message,timestamp,db_id}, gbe_invite {from,from_steam_id,type,lobby_id,
//       connect_str,timestamp}, gbe_peer_update {steam_id,appid,ip}. net/gbe.js (Task 7) must NOT also
//       broadcast gbe_chat/gbe_invite/gbe_peer_update for events it routes through gbeEvent().
//   beacon.sendChat({port, targets:string[], payload:object})
//       Send JSON.stringify(payload) (no escaped slashes) as one UDP datagram to each target IP on `port`
//       with SO_BROADCAST enabled; fire-and-forget. targets contains '255.255.255.255' for broadcast.
//   app.quit()                       Called ~100 ms after /api/exit.php responds.
//   desktop.{hotkey, closing}        core/desktop.js objects; settings_save applies the saved values to them.
//   discover({targets}) -> Promise<{url,name}[]>   Optional override of net/discover.js (api/discover.js).

const NOT_AUTH = () => ({ status: 401, json: { success: false, error: 'Not authenticated' } });
const err = (status, error) => ({ status, json: { success: false, error } });

// remote.get -> json|null; a missing service or a throwing one counts as "server unreachable".
async function remoteGet(ctx, path, timeout) {
  const remote = ctx.services && ctx.services.remote;
  if (!remote) return null;
  try {
    const r = await remote.get(path, { timeout: timeout * 1000 });
    return r === undefined ? null : r;
  } catch {
    return null;
  }
}

function serverUrl(ctx) {
  const remote = ctx.services && ctx.services.remote;
  const u = remote && typeof remote.url === 'function' ? remote.url() : settingGet(ctx.db, 'server_url', '');
  return String(u || '').replace(/\/+$/, '');
}

module.exports = { NOT_AUTH, err, remoteGet, serverUrl };
