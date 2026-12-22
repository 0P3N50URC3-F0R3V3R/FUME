'use strict';
const path = require('path');
const log = require('./log');
const { updateSettings } = require('./config');
const { createUpdater } = require('./updater');

// The mode and the pre-release switch come from the environment or config.json when the server starts.
function createServerUpdater({ dataDir, exit, env = process.env, ...rest }) {
    const settings = updateSettings(dataDir, env);
    const updater = createUpdater({
        product: 'server-node', version: require('../package.json').version, appDir: path.join(__dirname, '..'),
        settings: () => settings, exit, relaunchArgs: () => process.argv.slice(2), log: (level, message) => log[level](message), ...rest,
    });
    return {
        ...updater,
        startup: () => updater.startup({ ask: async () => log.info('Install the update from the Server page of the FUME client.') }),
        status: () => ({ ...updater.status(), modeSource: settings.modeSource, prereleaseSource: settings.prereleaseSource }),
    };
}

module.exports = { createServerUpdater };
