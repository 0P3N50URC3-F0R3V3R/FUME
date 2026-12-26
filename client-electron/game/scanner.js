'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { logWarn } = require('../core/functions');
const { emitPush } = require('../core/push');
const { removeTree } = require('../core/saferemove');
const { scanArchive, scanFolder } = require('./scan');
const { ARCHIVE } = require('./uploader');
const { fetchRules, sourceProblem } = require('./uploadrules');
const { compile, cleanRules } = require('./ignorerules');

// Quitting during a scan leaves its work folder behind.
function sweep(tmpDir) {
  let names = [];
  try {
    names = fs.readdirSync(tmpDir);
  } catch {}
  for (const name of names.filter((n) => n.startsWith('scan-'))) {
    try {
      removeTree(path.join(tmpDir, name));
    } catch {}
  }
}

// One scan at a time: the add-game page only ever waits for what was picked last.
function createScanner({ account, push = null, unrarPath, tmpDir, scanFn = scanArchive, folderFn = scanFolder }) {
  let current = null;
  sweep(tmpDir);

  const refuse = (error) => ({ ok: false, error });

  async function run(source, isFolder, rules, signal) {
    const onProgress = (p) => { if (!signal.aborted) emitPush(push, 'scan', p); };
    try {
      const barred = sourceProblem(source, await fetchRules(account));
      if (barred) return refuse(barred);
      if (signal.aborted) return refuse('Cancelled');
      const scan = isFolder
        ? await folderFn({ folder: source, signal, onProgress, ignore: compile(rules) })
        : await scanFn({ archive: source, unrarPath, tmpDir, signal, onProgress });
      return signal.aborted ? refuse('Cancelled') : { ok: true, scan };
    } catch (e) {
      if (signal.aborted) return refuse('Cancelled');
      logWarn(`scan ${path.basename(source)}: ${e.message}`);
      return refuse(e.message);
    }
  }

  async function start(source, { ignore } = {}) {
    const who = account.status();
    if (!who.signedIn || who.role !== 'admin') return refuse('Admin rights required');
    const wrongKind = 'Pick a folder or a .rar, .zip or .7z file';
    if (typeof source !== 'string') return refuse(wrongKind);
    const stat = fs.statSync(source, { throwIfNoEntry: false });
    if (!stat) return refuse('The folder or file cannot be read');
    const isFolder = stat.isDirectory();
    if (!isFolder && !ARCHIVE.test(path.extname(source))) return refuse(wrongKind);
    const rules = cleanRules(ignore);
    if (!rules) return refuse('Bad ignore list');
    current?.ctrl.abort();
    const job = { ctrl: new AbortController() };
    current = job;
    job.finished = run(source, isFolder, rules, job.ctrl.signal);
    return job.finished;
  }

  return {
    start,
    cancel: () => current?.ctrl.abort(),
    stop() {
      current?.ctrl.abort();
      return Promise.resolve(current?.finished);
    },
  };
}

module.exports = { createScanner };
