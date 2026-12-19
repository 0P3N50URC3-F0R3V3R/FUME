'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { logError } = require('./functions');

// fume.log -> fume_<timestamp>.log at each start, so the log viewer only shows the current run.
function rotateLog(dataDir, now = new Date()) {
  const current = path.join(dataDir, 'fume.log');
  if (!fs.existsSync(current)) return;
  const ts = now.toISOString().replace(/[T:]/g, '-').slice(0, 19);
  try {
    fs.renameSync(current, path.join(dataDir, `fume_${ts}.log`));
  } catch {} // another process still holds the file: keep appending to it
}

// A failed start must be visible: log it, show it, quit.
async function guardStartup(start, { showError, quit }) {
  try {
    await start();
  } catch (e) {
    logError('startup failed: ' + (e && e.stack ? e.stack : e));
    showError('FUME could not start', String((e && e.message) || e));
    quit();
  }
}

module.exports = { rotateLog, guardStartup };
