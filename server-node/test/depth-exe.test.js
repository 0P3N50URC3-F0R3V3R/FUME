'use strict';

// Runs the built fume-depth.exe. Skipped until it and the model are in tools/out:
//   node tools/fetch-depth-model.js
//   dotnet publish ../depth-cs/FumeDepth.csproj -c Release -o tools/out
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const out = path.join(__dirname, '..', 'tools', 'out');
const exe = path.join(out, 'fume-depth.exe');
const ffmpeg = path.join(out, 'ffmpeg.exe');
const skip = fs.existsSync(exe) && fs.existsSync(path.join(out, 'depth-model.onnx'))
  ? false : 'fume-depth.exe or depth-model.onnx is not in tools/out';
const noFfmpeg = skip || (fs.existsSync(ffmpeg) ? false : 'tools/out/ffmpeg.exe is not there');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-depthexe-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body));
  return Buffer.concat([head, body, crc]);
}

// A gradient with a bright square, so the depth picture is not flat.
function png(width, height, alpha) {
  const channels = alpha ? 4 : 3;
  const raw = Buffer.alloc((width * channels + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = y * (width * channels + 1) + 1 + x * channels;
      const square = x > width / 4 && x < width * 3 / 4 && y > height / 4 && y < height * 3 / 4;
      raw[at] = square ? 220 : (x * 255 / width) | 0;
      raw[at + 1] = square ? 180 : (y * 255 / height) | 0;
      raw[at + 2] = 90;
      if (alpha) raw[at + 3] = alpha(x, y);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = alpha ? 6 : 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const header = (file) => {
  const b = fs.readFileSync(file);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), bits: b[24], colour: b[25] };
};

function write(name, bytes) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

function run(covers, program = exe) {
  const jobs = covers.map((cover, i) => ({ appid: String(i + 1), cover, out: `${cover}.depth.png` }));
  const r = spawnSync(program, [], { input: jobs.map((j) => JSON.stringify(j) + '\n').join(''), encoding: 'utf8', timeout: 120000 });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stderr, '');
  return { jobs, events: r.stdout.split(/\r?\n/).filter(Boolean).map(JSON.parse) };
}

const kinds = (events) => events.map((e) => e.t);

test('makes a grayscale picture per cover, events in order', { skip }, () => {
  const { jobs, events } = run([write('a.png', png(600, 900))]);
  assert.deepStrictEqual(events, [{ t: 'depot', i: 1, n: 1, appid: '1' }, { t: 'made', appid: '1' }, { t: 'done' }]);
  assert.deepStrictEqual(header(jobs[0].out), { width: 384, height: 576, bits: 8, colour: 0 });
});

test('reads jpg, webp, gif, bmp and ico covers, keeps a small cover at its own width', { skip: noFfmpeg }, () => {
  const source = write('small.png', png(200, 300));
  const icon = write('icon-source.png', png(64, 64));
  const convert = (from, name) => {
    const to = path.join(dir, name);
    const r = spawnSync(ffmpeg, ['-y', '-loglevel', 'error', '-i', from, to], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return to;
  };
  const covers = ['c.jpg', 'c.webp', 'c.gif', 'c.bmp'].map((name) => convert(source, name));
  covers.push(convert(icon, 'c.ico'));
  const { jobs, events } = run(covers);
  assert.strictEqual(events.filter((e) => e.t === 'made').length, 5, JSON.stringify(events));
  for (const job of jobs.slice(0, 4)) assert.deepStrictEqual(header(job.out), { width: 200, height: 300, bits: 8, colour: 0 });
  assert.deepStrictEqual(header(jobs[4].out), { width: 64, height: 64, bits: 8, colour: 0 });
});

test('works with a non-ASCII folder and file name', { skip }, () => {
  const { jobs, events } = run([write('Játék őű/borító.png', png(200, 300))]);
  assert.deepStrictEqual(kinds(events), ['depot', 'made', 'done']);
  assert.ok(fs.existsSync(jobs[0].out));
});

test('ignores transparency', { skip }, () => {
  const { jobs, events } = run([
    write('opaque.png', png(200, 300, () => 255)),
    write('clear.png', png(200, 300, (x) => (x < 100 ? 0 : 255))),
  ]);
  assert.strictEqual(events.filter((e) => e.t === 'made').length, 2, JSON.stringify(events));
  assert.ok(fs.readFileSync(jobs[0].out).equals(fs.readFileSync(jobs[1].out)));
});

test('survives odd covers', { skip }, () => {
  const { events } = run([
    write('one.png', png(1, 1)), write('wide.png', png(1000, 10)), write('text.png', 'not a picture'),
    path.join(dir, 'missing.png'), write('good.png', png(200, 300)),
  ]);
  const result = (appid) => events.find((e) => e.appid === appid && e.t !== 'depot').t;
  for (const appid of ['1', '2']) assert.ok(['made', 'failed'].includes(result(appid)));
  assert.strictEqual(result('3'), 'failed');
  assert.strictEqual(result('4'), 'failed');
  assert.strictEqual(result('5'), 'made');
  assert.strictEqual(events.at(-1).t, 'done');
});

test('reports a missing model as an error event', { skip }, () => {
  const alone = path.join(dir, 'alone');
  fs.mkdirSync(alone);
  for (const name of fs.readdirSync(out)) {
    if (name === 'fume-depth.exe' || /^(onnxruntime|libSkiaSharp|msvcp140|vcruntime140).*\.dll$/i.test(name)) {
      fs.copyFileSync(path.join(out, name), path.join(alone, name));
    }
  }
  const { events } = run([write('b.png', png(200, 300))], path.join(alone, 'fume-depth.exe'));
  assert.deepStrictEqual(kinds(events), ['error']);
  assert.match(events[0].message, /depth-model\.onnx|model/i);
});

// A 256 colour GIF with a bright square in palette colour 220; `clear` marks that colour transparent.
function gif(width, height, clear) {
  const word = (n) => [n & 255, n >> 8];
  const palette = [];
  for (let i = 0; i < 256; i++) palette.push(i, (i * 3) & 255, 90);
  // Uncompressed LZW: a clear code often enough that codes stay 9 bits wide.
  const data = [];
  let bits = 0;
  let count = 0;
  const code = (c) => {
    bits |= c << count;
    for (count += 9; count >= 8; count -= 8, bits >>= 8) data.push(bits & 255);
  };
  for (let i = 0; i < width * height; i++) {
    if (i % 250 === 0) code(256);
    const x = i % width;
    const y = (i / width) | 0;
    const square = x > width / 4 && x < width * 3 / 4 && y > height / 4 && y < height * 3 / 4;
    code(square ? 220 : (x * 200 / width) | 0);
  }
  code(257);
  if (count) data.push(bits & 255);
  const blocks = [];
  for (let i = 0; i < data.length; i += 255) {
    const block = data.slice(i, i + 255);
    blocks.push(block.length, ...block);
  }
  return Buffer.from([...Buffer.from('GIF89a'), ...word(width), ...word(height), 0xf7, 0, 0, ...palette,
    0x21, 0xf9, 4, clear ? 1 : 0, 0, 0, 220, 0,
    0x2c, 0, 0, 0, 0, ...word(width), ...word(height), 0,
    8, ...blocks, 0, 0x3b]);
}

test('ignores transparency in a gif', { skip }, () => {
  const { jobs, events } = run([write('opaque.gif', gif(200, 300, false)), write('clear.gif', gif(200, 300, true))]);
  assert.strictEqual(events.filter((e) => e.t === 'made').length, 2, JSON.stringify(events));
  assert.ok(fs.readFileSync(jobs[0].out).equals(fs.readFileSync(jobs[1].out)));
});
