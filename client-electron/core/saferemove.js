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

module.exports = { removeTree };
