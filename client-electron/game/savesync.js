'use strict';

// Keeping saves on the FUME server, for the signed-in server account. What the server sends back is applied
// through the same checks as a zip the player imports.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { settingGet, settingSet } = require('../core/db');
const { dataDir: defaultDataDir, logError, logWarn, phpString } = require('../core/functions');
const { pushNotification } = require('../core/gbe_events');
const saves = require('./saves');
const { readOnly } = require('../core/readonly');

const MODES = ['local', 'server', 'both'];
const TRANSFER_MS = 10 * 60_000;
const KEEP = 5;

const fail = (message, status) => Object.assign(new Error(message), status ? { status } : {});
const apiPath = (appid) => '/api/saves/' + encodeURIComponent(appid);

function createSaveSync({ db, account, push = null, dataDir = defaultDataDir(), env, folders, unrarPath, now = Date.now }) {
  const options = { dataDir, env, folders, unrarPath, now };

  const mode = () => {
    if (readOnly(db)) return 'local';
    const m = settingGet(db, 'save_sync', 'local');
    return MODES.includes(m) ? m : 'local';
  };

  const notify = (type, data) => pushNotification(db, push, type, data, Math.floor(now() / 1000));

  function signedIn() {
    const s = account.status();
    if (!s.signedIn) throw fail('Sign in to your server account to keep saves on the server', 401);
    return s;
  }

  const errorOf = (r) => (!r ? 'Server is not reachable' : phpString(r.data.error) || `Server error ${r.status}`);

  async function remoteInfo(appid) {
    const r = await account.call(apiPath(appid));
    if (!r || r.status !== 200 || r.data.success !== true) throw fail(errorOf(r), 502);
    return { current: r.data.current ?? null, previous: r.data.previous ?? null };
  }

  // What this PC last sent or fetched: the server's id of it and the content, per server and account.
  const seenKey = (appid) => 'save_server_' + appid;
  function seen(appid, who) {
    try {
      const v = JSON.parse(settingGet(db, seenKey(appid), '') || 'null');
      return v && v.url === who.url && v.username === who.username ? v : null;
    } catch {
      return null;
    }
  }
  const remember = (appid, who, id, content) => settingSet(db, seenKey(appid), JSON.stringify({ url: who.url, username: who.username, id, content }));

  const contentOf = async (file) => crypto.createHash('sha256').update(await saves.signature(file)).digest('hex');

  // -> true when sent, false when the server already holds this. Without `force` a save the server got from
  // somewhere else is not replaced.
  async function upload(appid, file, { force = false } = {}) {
    const who = signedIn();
    const { current } = await remoteInfo(appid);
    const content = await contentOf(file);
    const known = seen(appid, who);
    if (current && known?.id === current.id && known.content === content) return false;
    if (current && !force && known?.id !== current.id) {
      throw fail(`The server holds a save this PC has not seen (${new Date(current.created_at * 1000).toLocaleString()}). `
        + 'Restore it on the game page, or press Upload now to replace it.', 409);
    }
    const r = await account.call(apiPath(appid), {
      method: 'PUT', body: await fs.openAsBlob(file), headers: { 'Content-Type': 'application/octet-stream' }, timeout: TRANSFER_MS,
    });
    if (!r || r.data.success !== true) throw fail(errorOf(r), 502);
    remember(appid, who, r.data.save.id, content);
    return true;
  }

  // A backup holding the current saves, or null when there are none. `created`: made by this call.
  async function snapshot(appid) {
    const info = saves.gameInfo(db, appid);
    if (!info || !(await saves.saveFiles(info.installPath, info.savePaths, options)).length) return null;
    const created = await saves.backupSaves(db, appid, { ...options, keep: Infinity });
    const name = created ?? saves.listBackups(appid, options).find((b) => !b.name.endsWith('-prerestore.zip'))?.name;
    return name ? { name, created: !!created, file: path.join(saves.backupDir(appid, dataDir), name), game: info.game.name } : null;
  }

  // In server mode the backup made only to be sent goes again once the server has it. When sending fails it
  // stays as an ordinary local backup.
  async function send(appid, shot, opts) {
    const dir = saves.backupDir(appid, dataDir);
    const keep = async () => {
      if (shot.created) await saves.prune(dir, false, KEEP, shot.name);
    };
    let sent;
    try {
      sent = await upload(appid, shot.file, opts);
    } catch (e) {
      await keep();
      throw e;
    }
    if (mode() === 'server' && shot.created) await fsp.rm(shot.file, { force: true });
    else await keep();
    return sent;
  }

  // After a play session. Never throws and shows a failure.
  async function afterExit(appid) {
    let name = String(appid);
    try {
      const shot = await snapshot(appid);
      if (!shot) return;
      name = shot.game;
      const sent = await send(appid, shot);
      if (shot.created && mode() !== 'server') notify('save_backup', { name, appid: String(appid), file: shot.name });
      if (sent) notify('save_uploaded', { name, appid: String(appid) });
    } catch (e) {
      logWarn(`saves: upload of ${appid} failed: ${e.message}`);
      try {
        notify('save_upload_failed', { name, appid: String(appid), error: e.message });
      } catch (err) {
        logError('saves: ' + err.message);
      }
    }
  }

  // The "Upload now" button: replaces whatever the server holds.
  async function uploadNow(appid) {
    signedIn();
    const shot = await snapshot(appid);
    if (!shot) throw fail('There are no save files to upload', 404);
    return send(appid, shot, { force: true });
  }

  async function status(appid) {
    const base = { mode: mode(), signedIn: account.status().signedIn, current: null, previous: null };
    if (!base.signedIn) return base;
    try {
      return { ...base, ...(await remoteInfo(appid)) };
    } catch (e) {
      return { ...base, error: e.message };
    }
  }

  async function restore(appid, which) {
    const who = signedIn();
    const info = await remoteInfo(appid);
    if (!info[which]) throw fail('No save on the server', 404);
    const limit = AbortSignal.timeout(TRANSFER_MS);
    const res = await account.download(`${apiPath(appid)}/data?which=${which}`, { signal: limit });
    if (!res || res.status !== 200) {
      res?.body?.cancel().catch(() => {});
      throw fail(res ? `Server error ${res.status}` : 'Server is not reachable', 502);
    }
    const tmpDir = path.join(dataDir, 'tmp');
    await fsp.mkdir(tmpDir, { recursive: true });
    const file = path.join(tmpDir, `server-save-${crypto.randomBytes(8).toString('hex')}.zip`);
    let size = 0;
    const cap = new Transform({
      transform(chunk, _enc, done) {
        size += chunk.length;
        done(size > saves.MAX_BYTES ? fail('Backup is too large') : null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(res.body), cap, fs.createWriteStream(file, { flags: 'wx' }), { signal: limit });
      const done = await saves.importSaves(db, appid, file, options);
      // Having chosen the previous one, the player's next upload may replace the current one.
      remember(appid, who, info.current.id, which === 'current' ? await contentOf(file).catch(() => '') : '');
      return done;
    } finally {
      await fsp.rm(file, { force: true });
    }
  }

  return { mode, afterExit, uploadNow, status, restore };
}

module.exports = { createSaveSync };
