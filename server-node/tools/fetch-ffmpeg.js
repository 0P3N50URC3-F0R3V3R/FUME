'use strict';
// Downloads tools/out/ffmpeg.exe (GPL build, its LICENSE beside it), which the server uses to save game trailers.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const NAME = 'ffmpeg-9.1-essentials_build';
const URL_ZIP = `https://www.gyan.dev/ffmpeg/builds/packages/${NAME}.zip`;
const SHA256 = 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd';

async function main() {
  const out = path.join(__dirname, 'out');
  fs.mkdirSync(out, { recursive: true });
  const zip = path.join(out, NAME + '.zip');
  const r = await fetch(URL_ZIP);
  if (!r.ok) throw new Error(`${URL_ZIP}: HTTP ${r.status}`);
  const bytes = Buffer.from(await r.arrayBuffer());
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  if (hash !== SHA256) throw new Error('Checksum mismatch: ' + hash);
  fs.writeFileSync(zip, bytes);
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  execFileSync(tar, ['-xf', zip, '-C', out, `${NAME}/bin/ffmpeg.exe`, `${NAME}/LICENSE`], { stdio: 'inherit' });
  fs.renameSync(path.join(out, NAME, 'bin', 'ffmpeg.exe'), path.join(out, 'ffmpeg.exe'));
  fs.renameSync(path.join(out, NAME, 'LICENSE'), path.join(out, 'ffmpeg-LICENSE.txt'));
  fs.rmSync(path.join(out, NAME), { recursive: true, force: true });
  fs.rmSync(zip, { force: true });
  console.log('Saved ' + path.join(out, 'ffmpeg.exe'));
}

main().catch((e) => { console.error(e.message); process.exit(1); });
