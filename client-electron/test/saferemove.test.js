'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const originalFs = require('original-fs');

const { removeTree } = require('../core/saferemove');
const { asarBytes } = require('./helpers/asar');

// Never link to anything but a throwaway folder inside the sandbox: a runtime whose delete follows
// links must only ever be able to destroy test data.
function sandbox(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-rm-'));
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'x');
  const links = [];
  const link = (at, target = outside) => {
    fs.symlinkSync(target, at, 'junction');
    links.push(at);
  };
  t.after(() => {
    for (const l of links) {
      try {
        fs.unlinkSync(l);
      } catch {}
    }
    removeTree(base);
  });
  return { base, outside, link, intact: () => fs.existsSync(path.join(outside, 'keep.txt')) };
}

test('removes a tree without following a junction inside it', (t) => {
  const s = sandbox(t);
  const game = path.join(s.base, 'game');
  fs.mkdirSync(path.join(game, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(game, 'a', 'b', 'f.bin'), '1');
  s.link(path.join(game, 'a', 'link'));
  removeTree(game);
  assert.equal(fs.existsSync(game), false);
  assert.equal(s.intact(), true, 'files behind the junction must survive');
});

test('a junction given as the target is unlinked, not emptied', (t) => {
  const s = sandbox(t);
  const top = path.join(s.base, 'top');
  s.link(top);
  removeTree(top);
  assert.equal(fs.existsSync(top), false);
  assert.equal(s.intact(), true);
});

test('removes read-only files and tolerates a missing path', (t) => {
  const s = sandbox(t);
  const dir = path.join(s.base, 'ro');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'f'), '1');
  fs.chmodSync(path.join(dir, 'f'), 0o444);
  removeTree(dir);
  assert.equal(fs.existsSync(dir), false);
  removeTree(dir);
});

test('removes a folder holding an .asar archive', (t) => {
  const s = sandbox(t);
  const dir = path.join(s.base, 'game');
  fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
  originalFs.writeFileSync(path.join(dir, 'resources', 'app.asar'), asarBytes());
  removeTree(dir);
  assert.equal(originalFs.existsSync(dir), false);
});
