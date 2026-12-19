'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-prof-'));

const { openDb } = require('../core/db');
const { saveProfile, loadProfile, MAX_BIO } = require('../core/playerprofile');
const player = require('../pages/player');

const SID = '76561198000000001';

test('a peer profile is clipped to the known fields and survives for later', () => {
  const db = openDb(':memory:');
  saveProfile(db, SID, 'Bob', { bio: 'x'.repeat(MAX_BIO + 10), games: [{ name: 'G', minutes: -5 }, 'junk'], total: '9', extra: 1 }, 100);
  const p = loadProfile(db, SID);
  assert.equal(p.bio.length <= MAX_BIO, true);
  assert.deepEqual(p.games, [{ name: 'G', minutes: 0 }]);
  assert.deepEqual([p.total, p.name, 'extra' in p], [9, 'Bob', false]);
  saveProfile(db, SID, 'Bob', 'not an object', 200);
  assert.equal(loadProfile(db, SID).seen, 100);
});

test('the player page escapes what the peer sent and says when nobody is known', () => {
  const db = openDb(':memory:');
  saveProfile(db, SID, '<img src=x>', { bio: '"><script>1</script>' }, 100);
  const page = String(player.render({ db, user: null, query: { sid: SID } }).body);
  assert.ok(!page.includes('<img src=x>') && !page.includes('<script>1'));
  assert.match(String(player.render({ db, user: null, query: { sid: 'nobody' } }).body), /Unknown player/);
});
