'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.FUME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-auth-'));

const { openDb, settingGet, settingSet } = require('../core/db');
const auth = require('../core/auth');
const bcrypt = require('../core/bcrypt');
const { seedDb } = require('./helpers/seed');

// Produced by the repo's php.exe: password_hash('test1234', PASSWORD_DEFAULT)
const PHP_HASH = '$2y$10$ZLXxPTmnqztPfLgjPaq3x.0hnx0xQZgXheiwynbPS9azPcru4WcbG';
// password_hash('pässwörd', PASSWORD_DEFAULT) (non-ASCII, UTF-8 bytes)
const PHP_HASH_UTF8 = '$2y$10$gY4mp5A4CRC.zrfUE3jCUuVDiPE4cMFIEMux/JCyEkS8zeZrBohHW';

test('bcrypt verifies hashes produced by PHP password_hash', () => {
  assert.equal(bcrypt.verify('test1234', PHP_HASH), true);
  assert.equal(bcrypt.verify('test1235', PHP_HASH), false);
  assert.equal(bcrypt.verify('pässwörd', PHP_HASH_UTF8), true);
  assert.equal(bcrypt.verify('x', 'x-not-a-real-hash'), false);
  assert.equal(bcrypt.verify('x', ''), false);
});

test('bcrypt.hash produces a $2y$10$ hash that verifies', () => {
  const h = bcrypt.hash('hunter22');
  assert.match(h, /^\$2y\$10\$[./A-Za-z0-9]{53}$/);
  assert.equal(bcrypt.verify('hunter22', h), true);
  assert.equal(bcrypt.verify('hunter23', h), false);
});

test('register then login; wrong password rejected', () => {
  const db = openDb(':memory:');
  assert.equal(auth.anyUserExists(db), false);
  const res = auth.register(db, { username: '  alice ', password: 'secret1', email: null });
  assert.equal(res.ok, true);
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(res.user_id);
  assert.equal(row.username, 'alice');
  assert.equal(row.persona_name, 'alice');
  assert.equal(row.status, 'online');
  assert.match(row.steam_id, /^\d{17}$/);
  assert.ok(BigInt(row.steam_id) > 76561197960265728n);
  assert.ok(BigInt(row.steam_id) <= 76561197960265728n + 2n ** 32n);
  assert.match(row.password_hash, /^\$2y\$10\$/);
  assert.ok(fs.existsSync(path.join(process.env.FUME_DATA_DIR, 'users', 'alice')));

  assert.equal(auth.login(db, 'alice', 'wrong'), false);
  assert.equal(auth.currentUser(db), undefined);
  assert.equal(auth.login(db, 'nobody', 'secret1'), false);
  assert.equal(auth.login(db, 'alice', 'secret1'), true);
  assert.equal(auth.currentUser(db).id, res.user_id);
  assert.equal(db.prepare('SELECT is_active FROM users WHERE id = ?').get(res.user_id).is_active, 1);
  db.close();
});

test('login accepts a PHP-created hash and keeps a single active user', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO users (id, username, password_hash, steam_id, is_active) VALUES (1,'a',?, '1', 1)").run(PHP_HASH);
  db.prepare("INSERT INTO users (id, username, password_hash, steam_id, is_active) VALUES (2,'b',?, '2', 0)").run(bcrypt.hash('pw12'));
  assert.equal(auth.login(db, 'b', 'pw12'), true);
  assert.deepEqual(db.prepare('SELECT id FROM users WHERE is_active = 1').all(), [{ id: 2 }]);
  assert.equal(auth.login(db, 'a', 'test1234'), true);
  assert.deepEqual(db.prepare('SELECT id FROM users WHERE is_active = 1').all(), [{ id: 1 }]);
  assert.equal(auth.currentUser(db).username, 'a');
  auth.logout(db);
  assert.equal(auth.currentUser(db), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM users WHERE is_active = 1').get().c, 0);
  db.close();
});

test('register validation messages match PHP', () => {
  const db = openDb(':memory:');
  assert.deepEqual(auth.register(db, { username: 'ab', password: 'long-enough' }), { ok: false, error: 'Username must be at least 3 characters.' });
  assert.deepEqual(auth.register(db, { username: 'abc', password: '123' }), { ok: false, error: 'Password must be at least 4 characters.' });
  assert.equal(auth.register(db, { username: 'abc', password: '1234' }).ok, true);
  assert.deepEqual(auth.register(db, { username: 'abc', password: '1234' }), { ok: false, error: 'Username already exists.' });
  db.close();
});

test('currentUser: no session -> undefined; session set -> that user', () => {
  const db = openDb(':memory:');
  seedDb(db);
  assert.equal(auth.currentUser(db), undefined);
  settingSet(db, 'session_user_id', '1');
  assert.equal(auth.currentUser(db).username, 'testuser');
  settingSet(db, 'session_user_id', '999');
  assert.equal(auth.currentUser(db), undefined);
  assert.equal(settingGet(db, 'session_user_id'), '999');
  db.close();
});
