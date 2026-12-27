'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isSemver, setVersion } = require('../set-version.js');

const repo = path.resolve(__dirname, '..', '..');
const FILES = ['VERSION', 'client-electron/package.json', 'client-electron/package-lock.json', 'server-node/package.json',
  'server-node/package-lock.json', 'client-cs/FumeClient.csproj', 'server-cs/FumeServer.csproj', 'tools-cs/FumeDepotTools.csproj', 'depth-cs/FumeDepth.csproj'];

function tempCopy() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-setver-'));
  for (const rel of FILES) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.copyFileSync(path.join(repo, rel), path.join(root, rel));
  }
  return root;
}

test('semver validation', () => {
  for (const ok of ['0.1.0', '1.2.3', '0.2.0-rc.1', '1.0.0-alpha', '1.0.0-0.3.7', '1.0.0+build.5']) assert.ok(isSemver(ok), ok);
  for (const bad of ['1', '1.2', '01.2.3', '1.2.3-', '1.2.3-01', 'v1.2.3', '1.2.3-rc..1', ' 1.2.3', '']) assert.ok(!isSemver(bad), bad);
});

test('writes every version field and is idempotent', () => {
  const root = tempCopy();
  try {
    const changed = setVersion(root, '0.2.0-rc.1');
    assert.ok(changed.length >= 7);
    const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
    for (const dir of ['client-electron', 'server-node']) {
      assert.strictEqual(JSON.parse(read(`${dir}/package.json`)).version, '0.2.0-rc.1');
      const lock = JSON.parse(read(`${dir}/package-lock.json`));
      assert.strictEqual(lock.version, '0.2.0-rc.1');
      assert.strictEqual(lock.packages[''].version, '0.2.0-rc.1');
    }
    for (const rel of ['client-cs/FumeClient.csproj', 'server-cs/FumeServer.csproj', 'tools-cs/FumeDepotTools.csproj', 'depth-cs/FumeDepth.csproj']) {
      const text = read(rel);
      assert.strictEqual(text.match(/<Version>0\.2\.0-rc\.1<\/Version>/g).length, 1);
      assert.strictEqual(text.match(/<InformationalVersion>0\.2\.0-rc\.1<\/InformationalVersion>/g).length, 1);
      assert.strictEqual(text.match(/<IncludeSourceRevisionInInformationalVersion>false</g).length, 1);
    }
    assert.strictEqual(read('VERSION'), '0.2.0-rc.1\n');
    assert.deepStrictEqual(setVersion(root, '0.2.0-rc.1'), []);
    setVersion(root, '0.3.0');
    assert.strictEqual(read('server-cs/FumeServer.csproj').match(/<Version>/g).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects an invalid version without touching files', () => {
  const root = tempCopy();
  try {
    assert.throws(() => setVersion(root, '1.2'), /semver/);
    assert.strictEqual(fs.readFileSync(path.join(root, 'VERSION'), 'utf8'), fs.readFileSync(path.join(repo, 'VERSION'), 'utf8'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cli reads VERSION by default', () => {
  const root = tempCopy();
  try {
    fs.writeFileSync(path.join(root, 'VERSION'), '0.4.0\n');
    const out = execFileSync(process.execPath, [path.join(repo, 'scripts', 'set-version.js'), '--root', root], { encoding: 'utf8' });
    assert.match(out, /version 0\.4\.0/);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(root, 'server-node/package.json'), 'utf8')).version, '0.4.0');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
