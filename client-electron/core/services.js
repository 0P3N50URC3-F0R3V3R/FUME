'use strict';

// Long-running services of the main process. startServices fills `services` one by one so that
// stopServices can clean up after a start that failed half way.
const fs = require('node:fs');
const path = require('node:path');

async function startServices(services, { db, push, dataDir, rootDir, convertAvatar, secrets = null, folders }) {
  services.push = push;
  services.remote = require('../net/remote').createRemote({ db, push });
  services.account = require('./serveraccount').createServerAccount({ db, remote: services.remote, secrets });
  services.profile = require('./profilesync').createProfileSync({ db, account: services.account });
  const unrarPath = path.join(rootDir, 'tools', 'UnRAR.exe');
  const saveOptions = { dataDir, folders, unrarPath };
  const sync = require('../game/savesync').createSaveSync({ db, account: services.account, push, ...saveOptions });
  services.saves = { ...saveOptions, sync };
  services.uploader = require('../game/uploader').createUploader({
    account: services.account, push, unrarPath, tmpDir: path.join(dataDir, 'tmp', 'build'),
  });
  services.scanner = require('../game/scanner').createScanner({
    account: services.account, push, unrarPath, tmpDir: path.join(dataDir, 'tmp', 'scan'),
  });
  services.beacon = require('../net/beacon').startBeacon({ db, push });
  services.gbe = await require('../net/gbe').startGbe({ db, push });
  services.downloader = require('../game/downloader').createDownloader({
    db,
    remote: services.remote,
    push,
    tmpDir: path.join(dataDir, 'tmp'),
    dataDir,
    unrarPath,
    saves: saveOptions,
    isRunning: (appid) => !!services.launcher?.isRunning(appid),
    onInstalled: (appid) => services.desktop?.afterInstall?.(appid),
  });
  services.launcher = require('../game/launcher').createLauncher({
    db,
    push,
    beacon: services.beacon,
    dataDir,
    convertAvatar,
    hooks: {
      onGameExit: ((saveHook) => async (appid) => {
        await saveHook(appid);
        await services.profile.sync();
      })(require('../game/saves').createExitHook({ db, push, dataDir, folders, sync })),
    },
    gbeDir: path.join(rootDir, 'gbe'),
  });
  // Games installed by the PHP build have no cached launch manifest: fill them in the background
  // now and whenever the server comes back. Never awaited.
  services.manifestBackfill = require('../game/manifests').createManifestBackfill({ db, remote: services.remote });
}

function stopServices(services) {
  const stops = [
    () => services.console?.stop(),
    () => services.autoSync?.stop(),
    () => services.manifestBackfill?.stop(),
    () => services.uploader?.stop(),
    () => services.scanner?.stop(),
    () => services.remote?.stop(),
    () => services.beacon?.stop(),
    () => services.gbe?.stop(),
    () => services.downloader?.stop(),
    () => services.launcher?.stop({ account: true }),
  ];
  for (const stop of stops) {
    try {
      stop();
    } catch {}
  }
}

// GBE wants a 184x184 JPEG avatar.
function avatarConverter(nativeImage) {
  return (src, dst) => {
    const img = nativeImage.createFromPath(src);
    if (img.isEmpty()) return false;
    fs.writeFileSync(dst, img.resize({ width: 184, height: 184, quality: 'good' }).toJPEG(90));
    return true;
  };
}

module.exports = { startServices, stopServices, avatarConverter };
