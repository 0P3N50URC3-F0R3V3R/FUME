'use strict';
// Downloads tools/out/depth-model.onnx (Depth Anything V2 Small, Apache-2.0), packaged beside fume-depth.exe.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const URL_MODEL = 'https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/4472b7362082ad9968fee890ca0f1e5aca36b93d/onnx/model.onnx';
const SHA256 = 'afb6a5c28f3b6bf1618c6e43f02073ef9dfdc70e937502d51603e57b0a1df10c';

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

async function main() {
  const out = path.join(__dirname, 'out');
  const model = path.join(out, 'depth-model.onnx');
  if (fs.existsSync(model) && sha256(fs.readFileSync(model)) === SHA256) return console.log('Already there: ' + model);
  fs.mkdirSync(out, { recursive: true });
  const r = await fetch(URL_MODEL);
  if (!r.ok) throw new Error(`${URL_MODEL}: HTTP ${r.status}`);
  const bytes = Buffer.from(await r.arrayBuffer());
  const hash = sha256(bytes);
  if (hash !== SHA256) throw new Error('Checksum mismatch: ' + hash);
  fs.writeFileSync(model + '.part', bytes);
  fs.renameSync(model + '.part', model);
  console.log('Saved ' + model);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
