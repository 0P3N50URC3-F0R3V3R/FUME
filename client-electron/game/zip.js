'use strict';

// Minimal ZIP writer/reader for save backups: store or deflate, CRC32 verified on read, UTF-8 names,
// no zip64, no encryption. One entry is held in memory at a time.

const fsp = require('node:fs/promises');
const zlib = require('node:zlib');
const { promisify } = require('node:util');

const deflate = promisify(zlib.deflateRaw);
const inflate = promisify(zlib.inflateRaw);

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const UTF8_FLAG = 0x0800;
const MAX_32 = 0xffffffff;
const MAX_CENTRAL_BYTES = 32 * 1024 * 1024;

const bad = (why) => new Error('Invalid zip: ' + why);

function dosTime(date) {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

async function createZipWriter(file) {
  const handle = await fsp.open(file, 'wx');
  const central = [];
  let offset = 0;

  async function put(buf) {
    if (offset + buf.length >= MAX_32) throw bad('archive exceeds 4 GiB');
    let done = 0;
    while (done < buf.length) done += (await handle.write(buf, done, buf.length - done, offset + done)).bytesWritten;
    offset += buf.length;
  }

  async function add(name, data, mtime = new Date()) {
    const nameBuf = Buffer.from(name, 'utf8');
    const packed = data.length ? await deflate(data) : data;
    const method = data.length && packed.length < data.length ? 8 : 0;
    const body = method === 8 ? packed : data;
    const crc = zlib.crc32(data);
    const t = dosTime(mtime);
    const at = offset;

    // version needed .. extra length: identical in the local and central headers
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(UTF8_FLAG, 2);
    common.writeUInt16LE(method, 4);
    common.writeUInt16LE(t.time, 6);
    common.writeUInt16LE(t.date, 8);
    common.writeUInt32LE(crc, 10);
    common.writeUInt32LE(body.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(nameBuf.length, 22);

    const local = Buffer.alloc(4);
    local.writeUInt32LE(LOCAL, 0);
    await put(Buffer.concat([local, common, nameBuf]));
    await put(body);

    const head = Buffer.alloc(6);
    head.writeUInt32LE(CENTRAL, 0);
    head.writeUInt16LE(20, 4);
    const tail = Buffer.alloc(14); // comment length, disk, attributes, local header offset
    tail.writeUInt32LE(at, 10);
    central.push(Buffer.concat([head, common, tail, nameBuf]));
  }

  async function finish() {
    const dir = Buffer.concat(central);
    const at = offset;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(END, 0);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(dir.length, 12);
    end.writeUInt32LE(at, 16);
    await put(dir);
    await put(end);
    await handle.sync();
    await handle.close();
  }

  return { add, finish, abort: () => handle.close().catch(() => {}) };
}

async function readAt(handle, position, length) {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buf, done, length - done, position + done);
    if (bytesRead === 0) throw bad('truncated');
    done += bytesRead;
  }
  return buf;
}

// -> { entries: [{name, method, crc, csize, size, offset}], read(entry) -> Promise<Buffer>, close() }
// maxEntries/maxBytes bound the declared totals; read() never inflates past an entry's declared size.
async function openZip(file, { maxEntries = 65534, maxBytes = MAX_32 - 1 } = {}) {
  const handle = await fsp.open(file, 'r');
  try {
    const fileSize = (await handle.stat()).size;
    if (fileSize < 22) throw bad('too short');
    const tailLength = Math.min(fileSize, 22 + 0xffff);
    const tail = await readAt(handle, fileSize - tailLength, tailLength);
    let i = tail.length - 22;
    while (i >= 0 && !(tail.readUInt32LE(i) === END && i + 22 + tail.readUInt16LE(i + 20) === tail.length)) i--;
    if (i < 0) throw bad('no end of central directory');
    const endAt = fileSize - tailLength + i;
    const count = tail.readUInt16LE(i + 10);
    const dirSize = tail.readUInt32LE(i + 12);
    const dirAt = tail.readUInt32LE(i + 16);
    if (tail.readUInt16LE(i + 4) !== 0 || tail.readUInt16LE(i + 6) !== 0 || tail.readUInt16LE(i + 8) !== count) throw bad('multi-disk');
    if (count === 0xffff || dirSize === MAX_32 || dirAt === MAX_32) throw bad('zip64 is not supported');
    if (count > maxEntries) throw new Error('Backup has too many files');
    if (dirAt + dirSize > endAt || dirSize > MAX_CENTRAL_BYTES) throw bad('central directory out of range');

    const dir = await readAt(handle, dirAt, dirSize);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const entries = [];
    let p = 0;
    let total = 0;
    for (let n = 0; n < count; n++) {
      if (p + 46 > dir.length || dir.readUInt32LE(p) !== CENTRAL) throw bad('bad central directory entry');
      const nameLength = dir.readUInt16LE(p + 28);
      const next = p + 46 + nameLength + dir.readUInt16LE(p + 30) + dir.readUInt16LE(p + 32);
      if (next > dir.length) throw bad('bad central directory entry');
      const e = {
        method: dir.readUInt16LE(p + 10),
        crc: dir.readUInt32LE(p + 16),
        csize: dir.readUInt32LE(p + 20),
        size: dir.readUInt32LE(p + 24),
        offset: dir.readUInt32LE(p + 42),
        nameBytes: Buffer.from(dir.subarray(p + 46, p + 46 + nameLength)),
      };
      if (dir.readUInt16LE(p + 8) & 1) throw bad('encrypted entry');
      if (e.method !== 0 && e.method !== 8) throw bad('unsupported compression');
      if (e.csize === MAX_32 || e.size === MAX_32 || e.offset === MAX_32) throw bad('zip64 is not supported');
      total += e.size;
      if (total > maxBytes) throw new Error('Backup is too large');
      if (e.offset + 30 + e.csize > dirAt || (e.method === 0 && e.csize !== e.size)) throw bad('entry size out of range');
      try {
        e.name = decoder.decode(e.nameBytes);
      } catch {
        throw bad('entry name is not UTF-8');
      }
      entries.push(e);
      p = next;
    }

    async function read(e) {
      const head = await readAt(handle, e.offset, 30);
      if (head.readUInt32LE(0) !== LOCAL) throw bad('bad local header');
      const nameLength = head.readUInt16LE(26);
      const dataAt = e.offset + 30 + nameLength + head.readUInt16LE(28);
      if (!(await readAt(handle, e.offset + 30, nameLength)).equals(e.nameBytes)) throw bad('local header name differs');
      if (dataAt + e.csize > dirAt) throw bad('entry data out of range');
      let data = await readAt(handle, dataAt, e.csize);
      if (e.method === 8) {
        try {
          data = await inflate(data, { maxOutputLength: Math.max(1, e.size) });
        } catch (err) {
          throw bad(err.code === 'ERR_BUFFER_TOO_LARGE' ? 'entry is larger than its declared size' : 'corrupt data: ' + err.message);
        }
      }
      if (data.length !== e.size) throw bad('entry size mismatch');
      if (zlib.crc32(data) !== e.crc) throw bad('CRC mismatch');
      return data;
    }

    return { entries, read, close: () => handle.close() };
  } catch (e) {
    await handle.close().catch(() => {});
    throw e;
  }
}

module.exports = { createZipWriter, openZip };
