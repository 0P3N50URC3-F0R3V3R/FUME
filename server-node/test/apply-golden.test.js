'use strict';

// The C# updater (client-cs/Updater.cs) must write the same apply.cmd. tools-cs.Tests compares it with these files.
// FUME_WRITE_GOLDEN=1 rewrites them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const u = require('../src/updater');

const DIR = path.join(__dirname, 'fixtures');
const APP = 'C:\\Fume Test (x86)\\100%';

function script(product, relaunch) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-golden-'));
  try {
    const appDir = path.join(tmp, 'app');
    fs.mkdirSync(appDir);
    const file = u.writeApplyScript({ product, appDir, version: '0.9.1', relaunch });
    return fs.readFileSync(file, 'utf8').replaceAll(path.resolve(appDir).replaceAll('%', '%%'), APP);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const CASES = {
  'apply-client.cmd': () => script('client-electron'),
  'apply-server-node.cmd': () => script('server-node', u.relaunchLine('server-node', ['7071', '--x&y', '8080'])),
};

for (const [name, make] of Object.entries(CASES)) {
  test(`apply script ${name} is the golden file`, () => {
    const got = make();
    const file = path.join(DIR, name);
    if (process.env.FUME_WRITE_GOLDEN === '1') fs.writeFileSync(file, got);
    assert.equal(got, fs.readFileSync(file, 'utf8'));
  });
}
