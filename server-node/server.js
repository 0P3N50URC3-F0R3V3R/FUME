'use strict';
// Builds need Node's zstd, and the modules use it as they load: check before requiring them.
if (typeof require('zlib').zstdDecompress !== 'function') {
    console.error(`Server error: Node.js ${process.versions.node} cannot run the FUME server: it needs Node.js 22.15 or later (23.8 or later on 23.x). Install it from https://nodejs.org/`);
    process.exit(1);
}
const path = require('path');
const readline = require('readline');
const { createApp, initSchema } = require('./src/app');
const { discoveryPortSetting, logLevelSetting, logFilesSetting } = require('./src/config');
const { createServerUpdater } = require('./src/updates');
const { createCommands } = require('./src/commands');
const log = require('./src/log');

const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
const args = process.argv.slice(2);

// Safe next to a running server: only the database is touched.
async function makeAdmin(username, password) {
    const Database = require('better-sqlite3');
    const { createUsers } = require('./src/users');
    const { runMigrations } = require('./src/migrations');
    const db = new Database(path.join(dataDir, 'fume.db'), { fileMustExist: true });
    db.pragma('busy_timeout = 5000');
    // The database may be from a release the new server has not started on yet.
    initSchema(db);
    runMigrations(db);
    const result = await createUsers({ db, settings: {} }).makeAdmin(username, password);
    db.close();
    if (!result.success) throw new Error(result.error);
    const day = (ts) => (ts ? new Date(ts * 1000).toISOString().slice(0, 10) : 'never');
    // The dates let the operator notice a player who took the name before they did.
    console.log(result.created
        ? `Created account ${username}.`
        : `Account ${username}: registered ${day(result.registered)}, last sign-in ${day(result.lastLogin)}.`);
    console.log(`${username} is now an admin${password === undefined ? '' : ' with the new password'}.`);
}

async function serve() {
    const port = parseInt(process.env.PORT || args[0] || '7070', 10);
    const discoveryPort = discoveryPortSetting(dataDir, process.env.DISCOVERY_PORT);
    log.configure({ level: logLevelSetting(dataDir), file: path.join(dataDir, 'logs', 'server.log'), maxFiles: logFilesSetting(dataDir) });
    process.on('uncaughtException', (err) => {
        log.error('Server crashed:', err);
        process.exit(1);
    });
    let stopServer = () => process.exit(0);
    const updater = createServerUpdater({ dataDir, exit: () => stopServer() });
    // An automatic update replaces the files before anything listens.
    if (updater.status().mode === 'auto' && await updater.startup()) return;
    let app;
    try {
        app = await createApp({ dataDir, port, discoveryPort, updater });
    } catch (err) {
        if (err.code === 'EADDRINUSE') throw Object.assign(new Error(`Port ${port} in use. Try another one: start.bat ${port + 1} (portable) or node server.js ${port + 1} (development)`), { expected: true });
        if (err.code === 'CONFIG_INVALID') err.expected = true;
        throw err;
    }
    console.log(`FUME Server running on http://0.0.0.0:${app.port}`);
    console.log(`WebSocket:  ws://0.0.0.0:${app.port}/ws`);
    console.log(app.needsConsoleAdmin
        ? 'Admin:      NONE. Run in the server folder: node server.js --make-admin <username> <password>'
        : 'Admin:      use the Server page of the FUME client; on a new server the first account created is the admin');
    if (app.discoveryPort) console.log(`Discovery:  UDP ${app.discoveryPort}`);
    console.log(`Data dir:   ${dataDir}`);
    log.info(`Server started on port ${app.port}`);
    stopServer = listen(app);
    updater.startup().catch((err) => log.warn('Update check failed:', err.message));
}

// Closing the database removes its -wal and -shm files, so every way out goes through close().
// Returns the function that stops the server.
function listen(app) {
    let stopping;
    const stop = () => {
        // A second Ctrl+C gets out of a shutdown that hangs.
        if (stopping) process.exit(1);
        stopping = app.close().then(() => {
            log.info('Server stopped');
            process.exit(0);
        }, (err) => {
            log.error('Shutdown failed:', err);
            process.exit(1);
        });
    };
    // SIGHUP is the console window being closed.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(signal, stop);

    const run = createCommands(app, { stop });
    const input = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '' });
    // In a terminal readline takes Ctrl+C for itself.
    input.on('SIGINT', stop);
    let queue = Promise.resolve();
    input.on('line', (line) => {
        queue = queue.then(async () => {
            const reply = stopping ? '' : await run(line);
            if (reply) console.log(reply);
        }).catch((err) => log.error('Command failed:', err));
    });
    console.log('Type "help" for the console commands.');
    return stop;
}

async function main() {
    if (args[0] !== '--make-admin') return serve();
    if (!args[1]) throw Object.assign(new Error('Usage: --make-admin <username> [new-password]'), { expected: true });
    return makeAdmin(args[1], args[2]).catch((err) => { throw Object.assign(err, { expected: true }); });
}

main().catch(err => {
    if (err.expected) log.error(`Server error: ${err.message}`);
    else log.error('Server error:', err);
    process.exit(1);
});
