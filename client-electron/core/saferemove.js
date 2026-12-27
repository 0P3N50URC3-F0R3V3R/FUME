'use strict';

// Electron's fs shows an .asar file as a folder, and games ship them.
const fs = require('original-fs');
const path = require('node:path');

// Recursive delete that never goes through a junction or symlink.
// fs.rmSync cannot be used for this: in the Node bundled with Electron 40-45 on Windows it follows
// junctions and deletes the files they point to.
function removeTree(target) {
  let st;
  try {
    st = fs.lstatSync(target);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  if (st.isSymbolicLink()) {
    fs.unlinkSync(target);
    return;
  }
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(target)) removeTree(path.join(target, name));
    fs.rmdirSync(target);
    return;
  }
  try {
    fs.unlinkSync(target);
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    fs.chmodSync(target, 0o666);
    fs.unlinkSync(target);
  }
}

const PARALLEL = 8;

// removeTree without blocking the event loop: a game folder holds many files. Files of one folder go
// PARALLEL at a time, folders one after another.
async function removeTreeAsync(target) {
  let st;
  try {
    st = await fs.promises.lstat(target);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  if (st.isSymbolicLink()) return fs.promises.unlink(target);
  if (!st.isDirectory()) return unlinkAsync(target);
  const names = await fs.promises.readdir(target);
  const folders = [];
  for (let i = 0; i < names.length; i += PARALLEL) {
    const results = await Promise.allSettled(names.slice(i, i + PARALLEL).map(async (name) => {
      const p = path.join(target, name);
      const s = await fs.promises.lstat(p);
      if (s.isSymbolicLink()) await fs.promises.unlink(p);
      else if (s.isDirectory()) folders.push(p);
      else await unlinkAsync(p);
    }));
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }
  for (const folder of folders) await removeTreeAsync(folder);
  await fs.promises.rmdir(target);
}

async function unlinkAsync(file) {
  try {
    await fs.promises.unlink(file);
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    await fs.promises.chmod(file, 0o666);
    await fs.promises.unlink(file);
  }
}

module.exports = { removeTree, removeTreeAsync };
