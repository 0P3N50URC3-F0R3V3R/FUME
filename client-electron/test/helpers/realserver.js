'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SERVER_DIR = path.join(__dirname, '..', '..', '..', 'server-node');

// The server's native modules are built for the system Node, not for Electron, so it runs as its own process.
function startRealServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-realsrv-'));
  const env = { ...process.env, DATA_DIR: dataDir, PORT: '0', DISCOVERY_PORT: '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn('node', [path.join(SERVER_DIR, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('server did not start: ' + out)), 15000);
    const onData = (d) => {
      out += d;
      const m = /running on http:\/\/0\.0\.0\.0:(\d+)/.exec(out);
      if (!m) return;
      clearTimeout(timer);
      resolve({
        url: `http://127.0.0.1:${m[1]}`,
        dataDir,
        stop: () => new Promise((done) => {
          child.once('exit', () => {
            try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
            done();
          });
          child.kill();
        }),
      });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', reject);
  });
}

module.exports = { startRealServer };
