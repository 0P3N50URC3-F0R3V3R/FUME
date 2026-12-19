'use strict';

const { logWarn } = require('./functions');

// Once per run: when the depot server is reachable, refresh the depot list, manifests and metadata like the Sync menu does.
function createAutoSync({ remote, enabled, call }) {
  let done = false;
  let running = false;
  async function run() {
    if (done || running || !enabled()) return;
    running = true;
    try {
      const sync = await call('/api/sync_games.php');
      if (!sync.ok) return;
      done = true;
      await call('/api/cache_metadata.php');
    } catch (e) {
      logWarn('auto sync failed: ' + e.message);
    } finally {
      running = false;
    }
  }
  const off = remote.onOnline(() => { run(); });
  if (remote.snapshot().lastOnline) run();
  return { run, stop: off };
}

module.exports = { createAutoSync };
