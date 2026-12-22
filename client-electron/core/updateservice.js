'use strict';

const { settingGet } = require('./db');
const { pushNotification } = require('./gbe_events');
const { emitPush } = require('./push');
const { logInfo, logWarn } = require('./functions');
const { createUpdater, normalizeMode, normalizePrerelease } = require('./updater');

const SEEN = "SELECT 1 FROM notifications WHERE type = 'update_available' AND json_extract(data_json, '$.version') = ?";

// `confirm(available)` shows the Install / Later prompt and resolves to true for Install.
function createUpdateService({ db, push, appDir, packaged, quit, confirm, version = require('../package.json').version, ...rest }) {
  const updater = createUpdater({
    product: 'client-electron', version, appDir, packaged, exit: quit,
    settings: () => ({ mode: normalizeMode(settingGet(db, 'update_mode', 'ask')), prerelease: normalizePrerelease(settingGet(db, 'update_prerelease', '0')) }),
    log: (level, message) => (level === 'warn' ? logWarn : logInfo)(message),
    onProgress: (p) => emitPush(push, 'update', p),
    ...rest,
  });

  async function ask(available) {
    if (!db.prepare(SEEN).get(available.version)) {
      pushNotification(db, push, 'update_available', { version: available.version, prerelease: available.prerelease }, Math.floor(Date.now() / 1000));
    }
    if (await confirm(available)) await updater.install();
  }

  // main.js calls it early for `auto` and at the end of the start for the other modes; it runs once.
  return { ...updater, startup: () => updater.startup({ ask }) };
}

module.exports = { createUpdateService };
