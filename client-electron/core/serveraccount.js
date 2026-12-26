'use strict';

const { settingGet, settingSet } = require('./db');
const { pinnedId, pinServer } = require('./serveridentity');
const { phpString, logWarn } = require('./functions');

const SETTING = 'server_account';
const KNOWN = 'server_accounts';
const TIMEOUT_MS = 15_000;

// The signed-in account on the FUME server. A session belongs to one local user, one server URL and one
// server identity: the token is never sent anywhere else. `secrets` encrypts it for storage (DPAPI via
// Electron's safeStorage); without it the sign-in lasts until FUME closes.
function createServerAccount({ db, remote, secrets = null }) {
  let session = load();
  // One sign-in per server URL, so the user can switch between them.
  const known = loadKnown();
  if (session && !known.has(session.url)) known.set(session.url, session);

  function loadKnown() {
    const out = new Map();
    if (!secrets) return out;
    try {
      for (const s of JSON.parse(settingGet(db, KNOWN, '') || '[]')) out.set(s.url, opened(s));
    } catch (e) {
      logWarn('server account: stored server list unreadable: ' + e.message);
    }
    return out;
  }

  function sealed({ token, secret, password, pass, ...rest }) {
    return { ...rest, secret: secrets.encrypt(token), ...(password ? { pass: secrets.encrypt(password) } : {}) };
  }

  function opened(s) {
    return { ...s, token: secrets.decrypt(s.secret), ...(s.pass ? { password: secrets.decrypt(s.pass) } : {}) };
  }

  function load() {
    if (!secrets) return null;
    try {
      const saved = JSON.parse(settingGet(db, SETTING, '') || 'null');
      return saved ? opened(saved) : null;
    } catch (e) {
      logWarn('server account: stored sign-in unreadable: ' + e.message);
      return null;
    }
  }

  function save(next) {
    if (next) known.set(next.url, next);
    else if (session) known.delete(session.url);
    const changed = session?.token !== next?.token;
    session = next;
    settingSet(db, SETTING, next && secrets ? JSON.stringify(sealed(next)) : '');
    if (secrets) settingSet(db, KNOWN, JSON.stringify([...known.values()].map(sealed)));
    if (changed) remote.reconnect?.();
  }

  const localUserId = () => String(settingGet(db, 'session_user_id', ''));

  function current() {
    const url = remote.url();
    if (session?.url !== url && known.has(url)) session = known.get(url);
    if (!session) return null;
    const same = session.localUser === localUserId() && session.url === url && session.serverId === (pinnedId(db, url) || '');
    return same ? session : null;
  }

  const authHeaders = () => {
    const s = current();
    return s ? { Authorization: `Bearer ${s.token}` } : {};
  };

  // -> {status, data} or null when the server cannot be reached.
  async function call(path, options = {}) {
    const { method = 'GET', json, body, headers = {}, signal, timeout = TIMEOUT_MS, fresh, retried = false } = options;
    const auth = authHeaders();
    // The request's own timeout ends with the headers; this one also covers a body that stalls.
    const limit = AbortSignal.timeout(timeout);
    const r = await remote.request(path, {
      method,
      headers: { ...headers, ...auth, ...(json === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: json === undefined ? body : JSON.stringify(json),
      signal: signal ? AbortSignal.any([limit, signal]) : limit,
      timeout_ms: timeout,
      fresh,
    });
    if (!r) return null;
    let data = null;
    try {
      data = await r.json();
    } catch {
      if (limit.aborted) return null;
    }
    if (r.status === 401 && auth.Authorization && current() && !path.startsWith('/api.php?action=login')) {
      const { username, password } = current();
      // A session ends after some days: a remembered password starts the next one. It is forgotten only when the
      // server refuses it, not when the server cannot answer.
      const again = password && !retried ? await signIn(username, password, { remember: true }) : null;
      if (!again || again.error === 'Invalid credentials' || again.error === 'Banned') save(null);
      // A stream is already used up.
      else if (again.ok && typeof body?.pipe !== 'function') return call(path, { ...options, retried: true });
    }
    return { status: r.status, data: data && typeof data === 'object' ? data : {} };
  }

  // Any signed call finds out the session has ended, and call() then signs in again.
  let renewing = null;
  const renew = () => (renewing ??= call('/api.php?action=session').finally(() => { renewing = null; }));

  // The raw response of a signed-in request, for bodies too large for call(). null when unreachable.
  const download = (path, { signal } = {}) => remote.request(path, { headers: authHeaders(), signal, timeout_ms: TIMEOUT_MS });

  const failure = (r) => ({ ok: false, error: !r ? 'Server is not reachable' : phpString(r.data.error) || `Server error ${r.status}` });

  // Names this player has made or used on a server: their own account is never reported as taken,
  // also while it waits for approval or after signing out.
  const mineSetting = () => new Set(JSON.parse(settingGet(db, 'server_names', '') || '[]'));
  function markMine(url, ...usernames) {
    const names = mineSetting();
    const local = db.prepare('SELECT username FROM users WHERE id = ?').get(localUserId())?.username;
    for (const n of [...usernames, local]) if (n) names.add(`${url}|${n}`);
    settingSet(db, 'server_names', JSON.stringify([...names]));
  }

  async function signIn(username, password, { remember = false } = {}) {
    const localUser = localUserId();
    const url = remote.url();
    const r = await call('/api.php?action=login', { method: 'POST', json: { username, password }, fresh: true });
    if (!r || r.data.success !== true) return failure(r);
    // The server or the local user changed while the answer was on its way: that token is not ours to keep.
    if (url !== remote.url() || localUser !== localUserId()) return { ok: false, error: 'The server address changed. Try again.' };
    markMine(url, username);
    save({ localUser, url, serverId: pinnedId(db, url) || '', token: phpString(r.data.token), username: phpString(r.data.user?.username), role: phpString(r.data.user?.role), ...(remember ? { password } : {}) });
    return { ok: true };
  }

  async function register(username, password, options) {
    const r = await call('/api.php?action=register', { method: 'POST', json: { username, password }, fresh: true });
    if (!r || r.data.success !== true) return failure(r);
    if (r.data.pending) {
      markMine(remote.url(), username);
      return { ok: true, pending: true };
    }
    return signIn(username, password, options);
  }

  // Only a clear yes counts: an unreachable or older server says nothing about the name.
  // Answers are kept a while: a caller from outside the LAN may only ask a few times an hour.
  const answers = new Map();
  async function nameTaken(username, { cached = false } = {}) {
    const key = `${remote.url()}|${username}`;
    const known = answers.get(key);
    if (cached && known && Date.now() - known.at < 10 * 60_000) return known.taken;
    const r = await call('/api.php?action=username_check', { method: 'POST', json: { username }, fresh: true, timeout: 4000 });
    if (r?.data.success !== true) return false;
    answers.set(key, { taken: r.data.taken === true, at: Date.now() });
    return r.data.taken === true;
  }

  const isMine = (username) => mineSetting().has(`${remote.url()}|${username}`);

  async function signOut() {
    if (!current()) return;
    await call('/api.php?action=logout', { method: 'POST', json: {} });
    save(null);
  }

  // Asks the server what the account may do now.
  async function refresh() {
    if (!current()) return;
    const r = await call('/api.php?action=session', { timeout: 4000 });
    const s = current();
    if (r && r.status === 200 && s && s.role !== r.data.user?.role) save({ ...s, role: phpString(r.data.user?.role) });
  }

  function status() {
    const s = current();
    return { url: remote.url(), signedIn: !!s, username: s?.username ?? null, role: s?.role ?? null };
  }

  const mine = () => [...known.values()].filter((s) => s.localUser === localUserId());

  const list = () => mine().map((s) => ({ url: s.url, username: s.username, active: s.url === remote.url() }));

  function switchTo(url) {
    const s = mine().find((x) => x.url === url);
    if (!s) return false;
    settingSet(db, 'server_url', url);
    remote.setUrl(url);
    // The identity this sign-in was made with: a different server at that address is reported, not trusted.
    if (s.serverId) pinServer(db, url, s.serverId);
    return true;
  }

  remote.setAuth?.(authHeaders, renew);

  return { call, download, authHeaders, renew, signIn, register, nameTaken, isMine, signOut, refresh, status, list, switchTo };
}

module.exports = { createServerAccount };
