'use strict';

// A valid asar archive holding one file: Electron's fs only treats a real one as a folder.
function asarBytes(name = 'a.txt') {
  const json = Buffer.from(JSON.stringify({ files: { [name]: { size: 1, offset: '0' } } }));
  const padded = (json.length + 3) & ~3;
  const buf = Buffer.alloc(16 + padded + 1);
  [4, 8 + padded, 4 + padded, json.length].forEach((n, i) => buf.writeUInt32LE(n, i * 4));
  json.copy(buf, 16);
  buf.write('x', 16 + padded);
  return buf;
}

module.exports = { asarBytes };
