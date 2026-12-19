'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const archive = require('../game/archive');

const UNRAR = path.join(__dirname, '..', 'tools', 'UnRAR.exe');
const SEVEN = path.join(__dirname, '..', 'tools', '7za.exe');
const skip = !fs.existsSync(SEVEN) && '7za.exe is not in tools';

function pack(kind) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-arc-'));
  const src = path.join(dir, 'src');
  fs.mkdirSync(path.join(src, 'Game', 'steam_settings'), { recursive: true });
  fs.writeFileSync(path.join(src, 'Game', 'ga me [x].exe'), 'xxxxxxxxxx');
  fs.writeFileSync(path.join(src, 'Game', 'steam_settings', 'steam_appid.txt'), '480');
  fs.writeFileSync(path.join(src, 'Game', 'ünï.ini'), 'a=1');
  const file = path.join(dir, 'game.part');
  execFileSync(SEVEN, ['a', `-t${kind}`, file, 'Game'], { cwd: src, stdio: 'ignore' });
  return { dir, file };
}

for (const kind of ['zip', '7z']) {
  test(`${kind}: recognised by content, listed, partly and fully extracted`, { skip }, async () => {
    const { dir, file } = pack(kind);
    try {
      assert.equal(archive.archiveKind(file), kind);
      const entries = await archive.listEntries(UNRAR, file);
      assert.deepEqual(entries.filter((e) => !e.dir).map((e) => [e.path, e.size]).sort(), [
        ['Game/ga me [x].exe', 10], ['Game/steam_settings/steam_appid.txt', 3], ['Game/ünï.ini', 3],
      ]);
      assert.ok(entries.some((e) => e.dir && e.path === 'Game/steam_settings'));
      const some = path.join(dir, 'some');
      await archive.extractFiles(UNRAR, file, ['Game/ga me [x].exe', 'Game/ünï.ini'], some);
      assert.deepEqual(fs.readdirSync(path.join(some, 'Game')).sort(), ['ga me [x].exe', 'ünï.ini']);
      const all = path.join(dir, 'all dir');
      const seen = [];
      await archive.extract(UNRAR, file, all, (p) => seen.push(p));
      assert.equal(fs.readFileSync(path.join(all, 'Game', 'steam_settings', 'steam_appid.txt'), 'utf8'), '480');
      assert.equal(seen.at(-1), 100);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('links and names that leave the folder are refused', () => {
  const listing = (block) => `Path = a.zip\r\n\r\n----------\r\n${block}\r\n`;
  assert.deepEqual(archive.parseSlt(listing('Path = a\\b.txt\r\nSize = 2\r\nAttributes = A -rw-r--r--')), [{ path: 'a/b.txt', size: 2, dir: false }]);
  for (const bad of ['Path = ..\\up.txt', 'Path = \\abs', 'Path = C:\\c', 'Path = ok\\.. \\t', 'Path = s:ads',
    'Path = l\r\nAttributes =  lrwxrwxrwx', 'Path = l\r\nAttributes = AL', 'Path = l\r\nSymbolic Link = ..\\x', 'Path = l\r\nHard Link = x']) {
    assert.throws(() => archive.parseSlt(listing(bad)), /Archive refused/, bad);
  }
  assert.throws(() => archive.parseSlt('garbage'), /could not be verified/);
});
