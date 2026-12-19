#!/usr/bin/env node
'use strict';
// Holds <dataDir>/fume.db open the way a running server does (WAL mode, a connection that has read from it) until it is killed,
// so fume-verify repair finds the database busy and says that the server is running. scan and list still work against it.
//   node server-node/scripts/hold-db.js <dataDir>
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const dataDir = process.argv[2];
if (!dataDir) {
    process.stderr.write('usage: hold-db.js <dataDir>\n');
    process.exit(2);
}

if (!require('node:fs').existsSync(path.join(path.resolve(dataDir), 'fume.db'))) {
    process.stderr.write('no fume.db in that folder\n');
    process.exit(2);
}

const db = new DatabaseSync(path.join(path.resolve(dataDir), 'fume.db'));
db.exec('PRAGMA journal_mode=WAL');
db.prepare('SELECT count(*) FROM depots').get();
process.stdout.write(`holding ${path.resolve(dataDir)}\n`);
setInterval(() => {}, 1 << 30);
