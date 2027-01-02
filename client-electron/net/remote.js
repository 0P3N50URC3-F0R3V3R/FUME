'use strict';

const { settingGet } = require('../core/db');
const { phpInt, logWarn } = require('../core/functions');
const { emitPush } = require('../core/push');
const { rememberUnavailable } = require('../core/unavailable');
const { deleteOwnChatMessage } = require('../core/chat');
const { isServerUrl, tidyUrl } = require('../core/serverurl');
const { isServerId, pinnedId, pinServer, clearPin } = require('../core/serveridentity');

// identity: how long a successful server_id check covers further API calls.
const DEFAULT_INTERVALS = { reconnect: 5000, handshake: 5000, store: 30_000, news: 180_000, identity: 10_000, heartbeat: 20_000 };
const DEFAULT_TIMEOUT = 8000;
// A request that carries a sign-in never follows a redirect.
const redirectRule = (headers) => (headers?.Authorization ? { redirect: 'error' } : {});
const MAX_BUFFER_BYTES = 20 * 1024 * 1024;

// Reads the body, giving up as soon as it exceeds maxBytes (the declared length is not trusted).
async function readCapped(r, maxBytes) {
  const tooLarge = () => new Error('response too large');
  if (Number(r.headers.get('content-length')) > maxBytes) {
    await r.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  const chunks = [];
  let n = 0;
  for await (const chunk of r.body ?? []) {
    n += chunk.length;
    if (n > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Link to the FUME server: HTTP helpers for the API handlers plus the /ws push client with
// reconnect and HTTP polling fallback. Empty server_url = offline with zero network activity.
function createRemote({ db, push, fetchImpl, WebSocketImpl, intervals } = {}) {
  const doFetch = fetchImpl || ((...a) => globalThis.fetch(...a));
  const WS = WebSocketImpl || require('ws');
  const iv = { ...DEFAULT_INTERVALS, ...(intervals || {}) };

  let baseUrl = clean(settingGet(db, 'server_url', ''));
  let storeCache = [];
  let newsCache = [];
  let lastOnline = false;
  let wsConnected = false;
  let ws = null;
  let reconnectTimer = null;
  // Who the socket is for: set by the server account. `attempt` drops a connect that was overtaken.
  let auth = () => ({});
  // Signs in again when the server has ended the session; `renewing` is shared by everyone who noticed.
  let renew = () => {};
  let renewing = null;
  let attempt = 0;
  let storeTimer = null;
  let newsTimer = null;
  let stopped = false;
  let gen = 0;
  const inflight = new Set();

  function clean(u) {
    return isServerUrl(u) ? tidyUrl(u) : '';
  }

  // onOnline(cb): cb() on every offline -> online status transition (store fetch, WS connect or WS status).
  const onlineListeners = new Set();
  let wasOnline = false;
  function emit(type, data) {
    if (type === 'status' && data && typeof data === 'object') {
      if (data.online === false && needsSignIn()) data = { ...data, sign_in: true };
      const on = !!(data.online ?? true);
      if (on && !wasOnline) {
        for (const cb of [...onlineListeners]) {
          try {
            cb();
          } catch {}
        }
      }
      wasOnline = on;
    }
    emitPush(push, type, data);
  }

  let checkedAt = 0;
  let chatOpen = true;
  // The server says so to callers it does not take to be on the LAN.
  let signInNeeded = false;
  let checking = null;
  let mismatch = null; // { url, pinned, seen } while the server at this URL is not the pinned one

  function setMismatch(next) {
    const had = mismatch;
    mismatch = next;
    if (next && (!had || had.seen !== next.seen)) {
      logWarn(`server identity changed at ${next.url}: pinned ${next.pinned}, got ${next.seen || 'none'}`);
      storeCache = [];
      newsCache = [];
      lastOnline = false;
      emit('remote_url', '');
      emit('store', storeCache);
      emit('news', newsCache);
      emit('status', { online: false });
      emit('server_identity', { mismatch: true, ...next });
    } else if (had && !next) {
      emit('server_identity', { mismatch: false });
    }
  }

  // true when the server may be used: it is the pinned one, or nothing is pinned yet.
  async function checkIdentity() {
    const g = gen;
    const url = baseUrl;
    const ping = await request(url + '/api.php?action=ping', {}, DEFAULT_TIMEOUT, parseJson, { trusted: true });
    if (stopped || g !== gen) return false;
    const pinned = pinnedId(db, url);
    // No usable answer proves nothing: allowed only while there is no pin to protect.
    if (!ping || ping.success !== true) return !pinned;
    checkedAt = Date.now();
    chatOpen = ping.lan_chat !== false;
    signInNeeded = ping.sign_in === true;
    const seen = isServerId(ping.server_id) ? ping.server_id : '';
    if (pinned && seen !== pinned) {
      setMismatch({ url, pinned, seen });
      return false;
    }
    if (!pinned && seen) pinServer(db, url, seen);
    setMismatch(null);
    return true;
  }

  function verify({ fresh } = {}) {
    if (!fresh && checkedAt && Date.now() - checkedAt < iv.identity) return Promise.resolve(!mismatch);
    if (!checking) {
      const run = checkIdentity().finally(() => {
        if (checking === run) checking = null;
      });
      checking = run;
    }
    return checking;
  }

  async function request(url, init, timeoutMs, parse, { trusted } = {}) {
    if (stopped) return null;
    if (!trusted && !(await verify())) return null;
    if (stopped) return null;
    const ctrl = new AbortController();
    inflight.add(ctrl);
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const send = () => {
        const sent = trusted ? init : signed(url, init);
        return doFetch(url, { ...sent, signal: ctrl.signal }).then((r) => ({ r, added: sent !== init }));
      };
      let { r, added } = await send();
      if (r.status === 401 && added) {
        await renewSession();
        ({ r } = await send());
      }
      if (!r.ok) return null;
      return await parse(r);
    } catch {
      checkedAt = 0;
      return null;
    } finally {
      clearTimeout(timer);
      inflight.delete(ctrl);
    }
  }

  function needsSignIn() {
    return signInNeeded && !auth().Authorization;
  }

  function renewSession() {
    renewing ??= Promise.resolve()
      .then(renew)
      .catch(() => {})
      .finally(() => {
        renewing = null;
      });
    return renewing;
  }

  // Sent only when the server demands it, and only to the server. A caller with its own sign-in handles its own 401.
  function signed(url, init) {
    const headers = signInNeeded && !init.headers?.Authorization && originOf(url) === originOf(baseUrl) ? auth() : {};
    return headers.Authorization ? { ...init, headers: { ...headers, ...init.headers }, redirect: 'error' } : init;
  }

  const parseJson = async (r) => {
    const v = await r.json();
    return v !== null && typeof v === 'object' ? v : null;
  };

  function get(path, { timeout } = {}) {
    if (!baseUrl) return Promise.resolve(null);
    return request(baseUrl + path, {}, timeout || DEFAULT_TIMEOUT, parseJson);
  }

  const originOf = (u) => {
    try {
      return new URL(u).origin;
    } catch {
      return '';
    }
  };

  // The URL may come from the server, so only the server itself is ever fetched.
  function getBuffer(absoluteUrl, { timeout_ms, maxBytes = MAX_BUFFER_BYTES } = {}) {
    if (!baseUrl || typeof absoluteUrl !== 'string' || !/^https?:\/\//i.test(absoluteUrl) || originOf(absoluteUrl) !== originOf(baseUrl)) {
      return Promise.resolve(null);
    }
    return request(absoluteUrl, { redirect: 'error' }, timeout_ms || 15_000, (r) => readCapped(r, maxBytes));
  }

  // Raw fetch Response (body not consumed, non-2xx returned as-is) for streaming downloads. Only
  // the connect/headers phase is time-limited; the caller's signal is the only way to cancel the body.
  async function requestRaw(path, { method = 'GET', headers, body, signal, timeout_ms, fresh } = {}) {
    if (stopped || !baseUrl) return null;
    const url = baseUrl;
    if (!(await verify({ fresh })) || stopped || url !== baseUrl) return null;
    const connectCtrl = new AbortController();
    const timer = setTimeout(() => connectCtrl.abort(), timeout_ms || DEFAULT_TIMEOUT);
    const sig = signal ? AbortSignal.any([signal, connectCtrl.signal]) : connectCtrl.signal;
    try {
      const init = { method, headers, body, signal: sig, ...redirectRule(headers) };
      const sent = signed(baseUrl + path, init);
      const r = await doFetch(baseUrl + path, sent);
      // A stream is used up by the first try.
      if (r.status !== 401 || sent === init || typeof body?.pipe === 'function') return r;
      await renewSession();
      return await doFetch(baseUrl + path, signed(baseUrl + path, init));
    } catch {
      checkedAt = 0;
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function postJson(path, body, { timeout, headers = {} } = {}) {
    if (!baseUrl) return Promise.resolve(null);
    return request(
      baseUrl + path,
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), ...redirectRule(headers) },
      timeout || DEFAULT_TIMEOUT,
      parseJson
    );
  }

  function upload(path, { fields, file } = {}, { timeout, headers = {} } = {}) {
    if (!baseUrl) return Promise.resolve(null);
    let form;
    try {
      form = new FormData();
      for (const [k, v] of Object.entries(fields || {})) form.append(k, String(v));
      form.append('file', new Blob([file.data], { type: file.type || 'application/octet-stream' }), file.name);
    } catch {
      return Promise.resolve(null);
    }
    return request(baseUrl + path, { method: 'POST', body: form, headers, ...redirectRule(headers) }, timeout || 30_000, parseJson);
  }

  async function fetchStore() {
    const g = gen;
    const data = await get('/api.php?action=depot_list');
    if (stopped || g !== gen) return;
    if (data && data.success) {
      rememberUnavailable(db, data.unavailable);
      storeCache = data.games || data.depots || [];
      lastOnline = true;
      emit('remote_url', baseUrl);
      emit('store', storeCache);
      emit('status', { online: true });
    } else {
      lastOnline = false;
      emit('status', { online: false });
    }
  }

  async function fetchNews() {
    const g = gen;
    const data = await get('/api.php?action=news&limit=20');
    if (stopped || g !== gen) return;
    if (data && data.success) {
      newsCache = data.news || [];
      emit('news', newsCache);
    }
  }

  function onMessage(raw) {
    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!m || typeof m !== 'object') return;
    if (m.type === 'store') {
      rememberUnavailable(db, m.unavailable);
      storeCache = Array.isArray(m.data) ? m.data : [];
      emit('remote_url', baseUrl);
      emit('store', storeCache);
    } else if (m.type === 'news') {
      newsCache = Array.isArray(m.data) ? m.data : [];
      emit('news', newsCache);
    } else if (m.type === 'status') {
      lastOnline = (m.data && m.data.online) ?? true;
      emit('status', m.data);
    } else if (m.type === 'server_broadcast') {
      emit('server_broadcast', m.data);
    } else if (m.type === 'chat_delete' && m.data && m.data.client_id) {
      const id = phpInt(m.data.client_id);
      if (id > 0) {
        try {
          deleteOwnChatMessage(db, id, m.data.from_steam_id, { push });
        } catch {}
      }
    }
  }

  function wsUrl() {
    return baseUrl.replace(/^http/i, 'ws') + '/ws';
  }

  function disconnect() {
    attempt++;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const old = ws;
    ws = null;
    wsConnected = false;
    if (old) {
      try {
        old.terminate();
      } catch {}
    }
  }

  function reconnect() {
    if (!stopped && baseUrl) connect();
  }

  function connect() {
    disconnect();
    if (stopped || !baseUrl) return;
    if (!auth().Authorization) return open({});
    // The sign-in leaves with the handshake, so the server has to prove who it is first.
    const mine = attempt;
    verify({ fresh: true }).then((ok) => {
      if (mine !== attempt || stopped) return;
      if (ok) open(auth());
      else scheduleReconnect();
    }).catch(() => {
      if (mine === attempt) scheduleReconnect();
    });
  }

  function open(headers) {
    let sock;
    try {
      sock = new WS(wsUrl(), { handshakeTimeout: iv.handshake, headers });
    } catch {
      scheduleReconnect();
      return;
    }
    ws = sock;
    // Nothing the socket says counts until the server behind it passed the identity check.
    let admitted = null;
    // A server that vanishes without closing the connection (cable, power) is only found by asking.
    let alive = true;
    let beat = null;
    sock.on('pong', () => { alive = true; });
    sock.on('open', () => {
      if (ws !== sock) return;
      beat = setInterval(() => {
        if (settingGet(db, 'keepalive', '1') !== '1') return;
        if (!alive) return sock.terminate();
        alive = false;
        sock.ping();
      }, iv.heartbeat);
      beat.unref?.();
      admitted = verify({ fresh: true }).then((ok) => {
        if (ws !== sock) return false;
        if (!ok) {
          sock.terminate();
          return false;
        }
        wsConnected = true;
        lastOnline = true;
        emit('status', { online: true });
        return true;
      });
    });
    sock.on('message', (raw) => {
      if (ws !== sock || !admitted) return;
      admitted.then((ok) => {
        if (ok && ws === sock) onMessage(raw);
      }).catch(() => {});
    });
    sock.on('close', () => {
      clearInterval(beat);
      if (ws !== sock) return;
      ws = null;
      wsConnected = false;
      lastOnline = false;
      checkedAt = 0;
      emit('status', { online: false });
      scheduleReconnect();
    });
    sock.on('error', (e) => {
      if (!/response: 401/.test(e?.message)) return;
      if (headers.Authorization) return renewSession();
      // A server that wants a sign-in refuses the socket: the ping says whether that is why.
      const mine = attempt;
      verify({ fresh: true }).then(() => {
        if (mine === attempt && !stopped && needsSignIn()) emit('status', { online: false });
      }).catch(() => {});
    });
  }

  function scheduleReconnect() {
    if (stopped || !baseUrl || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, iv.reconnect);
    if (reconnectTimer.unref) reconnectTimer.unref();
  }

  function stopPolling() {
    clearInterval(storeTimer);
    clearInterval(newsTimer);
    storeTimer = newsTimer = null;
  }

  function startPolling() {
    stopPolling();
    if (stopped || !baseUrl) return;
    storeTimer = setInterval(() => { if (!wsConnected) fetchStore(); }, iv.store);
    newsTimer = setInterval(() => { if (!wsConnected) fetchNews(); }, iv.news);
    storeTimer.unref();
    newsTimer.unref();
  }

  function setUrl(u) {
    if (!isServerUrl(u)) return false;
    if (stopped) return;
    const next = clean(u);
    if (next === baseUrl) return;
    baseUrl = next;
    clearPin(db);
    rememberUnavailable(db, []);
    restart();
  }

  // Drops everything learned from the previous server and connects again.
  function restart() {
    gen++;
    checkedAt = 0;
    chatOpen = true;
    signInNeeded = false;
    checking = null;
    setMismatch(null);
    disconnect();
    stopPolling();
    for (const c of inflight) c.abort();
    inflight.clear();
    storeCache = [];
    newsCache = [];
    lastOnline = false;
    emit('store', storeCache);
    emit('news', newsCache);
    emit('status', { online: false });
    emit('remote_url', baseUrl);
    if (!baseUrl) return;
    connect();
    startPolling();
    fetchStore();
    fetchNews();
  }

  // The user's decision to accept the server that is there now; only the id they were shown gets pinned.
  function trustIdentity(seen) {
    if (stopped || !mismatch || mismatch.seen !== seen) return false;
    if (seen) pinServer(db, baseUrl, seen);
    else clearPin(db);
    restart();
    return true;
  }

  async function refreshStore({ force } = {}) {
    if (!baseUrl || (wsConnected && !force)) return;
    await fetchStore();
  }

  async function refreshNews({ force } = {}) {
    if (!baseUrl || (wsConnected && !force)) return;
    await fetchNews();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    disconnect();
    stopPolling();
    lastOnline = false;
    for (const c of inflight) c.abort();
    inflight.clear();
  }

  if (baseUrl) {
    connect();
    startPolling();
  }

  return {
    get,
    getBuffer,
    request: requestRaw,
    postJson,
    upload,
    url: () => baseUrl,
    setUrl,
    setAuth(fn, again) {
      auth = fn;
      if (again) renew = again;
      if (auth().Authorization) reconnect();
    },
    reconnect,
    online: () => lastOnline,
    identity: () => mismatch,
    needsSignIn,
    // Asks the server now whether it wants callers from here to sign in.
    demandsSignIn: async () => (await verify({ fresh: true })) && signInNeeded,
    // True when the (verified) server takes chat only from signed-in players.
    chatNeedsSignIn: async () => !!baseUrl && (await verify()) && !chatOpen,
    trustIdentity,
    onOnline(cb) {
      onlineListeners.add(cb);
      return () => onlineListeners.delete(cb);
    },
    snapshot: () => ({ remoteUrl: baseUrl, storeCache, newsCache, lastOnline }),
    refreshStore,
    refreshNews,
    stop,
  };
}

module.exports = { createRemote };
