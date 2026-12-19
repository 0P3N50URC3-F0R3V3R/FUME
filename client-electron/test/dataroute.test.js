'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-data-'));
process.env.FUME_DATA_DIR = DATA;

const { mk } = require('./helpers/harness');

const ASSETS = path.join(__dirname, '..', 'www', 'assets', 'img');
const AVATAR_PH = fs.readFileSync(path.join(ASSETS, 'default_avatar.png'));
const COVER_PH = fs.readFileSync(path.join(ASSETS, 'default_cover.png'));

function put(rel, content) {
  const f = path.join(DATA, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
}

put('users/alice/avatar.png', 'ALICE-AVATAR');
put('games/1001/images/cover.jpg', 'COVER-JPG');
put('games/1001/images/cover.png', 'COVER-PNG');
put('games/1001/images/background.webp', 'BG-WEBP');
put('games/1001/images/icon.png', 'ICON-PNG');
put('games/1001/images/logo.jpeg', 'LOGO-JPEG');
put('games/1001/images/banner.png', 'BANNER-PNG');
put('games/1002/images/icon.ico', 'ICON-ICO');
put('games/1003/images/icon.bmp', 'ICON-BMP');
// Files just outside the intended directories; a traversal bug would serve these.
put('avatar.png', 'SECRET-OUTSIDE-USERS');
put('images/cover.jpg', 'SECRET-OUTSIDE-GAMES');
put('secret.png', 'SECRET-ROOT');

const { call } = mk({ seed: false, session: false });

async function get(q) {
  const res = await call('GET', '/data_proxy.php' + q);
  return { res, buf: Buffer.from(await res.arrayBuffer()) };
}

test('avatar: serves user file with PNG type and cache header', async () => {
  const { res, buf } = await get('?type=avatar&u=alice');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('cache-control'), 'private, max-age=300');
  assert.equal(buf.toString(), 'ALICE-AVATAR');
});

test('avatar: unknown user falls back to placeholder; empty u -> 404', async () => {
  let r = await get('?type=avatar&u=bob');
  assert.equal(r.res.status, 200);
  assert.deepEqual(r.buf, AVATAR_PH);
  assert.equal((await get('?type=avatar')).res.status, 404);
  assert.equal((await get('?type=avatar&u=')).res.status, 404);
});

test('game images: lookup order jpg, jpeg, png, webp and type aliases', async () => {
  const body = async (q) => (await get(q)).buf.toString();
  assert.equal(await body('?type=cover&appid=1001'), 'COVER-JPG');
  assert.equal(await body('?type=icon&appid=1001'), 'ICON-PNG');
  assert.equal(await body('?type=bg&appid=1001'), 'BG-WEBP');
  assert.equal(await body('?type=background&appid=1001'), 'BG-WEBP');
  assert.equal(await body('?type=logo&appid=1001'), 'LOGO-JPEG');
  assert.equal(await body('?type=banner&appid=1001'), 'BANNER-PNG');
});

test('game images: content types by extension', async () => {
  const ct = async (q) => (await get(q)).res.headers.get('content-type');
  assert.equal(await ct('?type=cover&appid=1001'), 'image/jpeg');
  assert.equal(await ct('?type=logo&appid=1001'), 'image/jpeg');
  assert.equal(await ct('?type=icon&appid=1001'), 'image/png');
  assert.equal(await ct('?type=bg&appid=1001'), 'image/webp');
  assert.equal(await ct('?type=icon&appid=1002'), 'image/x-icon');
  assert.equal(await ct('?type=icon&appid=1003'), 'image/bmp');
});

test('game images: an .ico icon from SteamGridDB is served, not swapped for the default cover', async () => {
  assert.equal((await get('?type=icon&appid=1002')).buf.toString(), 'ICON-ICO');
});

test('game images: missing -> default_cover placeholder; empty appid -> 404; bad type -> 400', async () => {
  const r = await get('?type=cover&appid=9999');
  assert.equal(r.res.status, 200);
  assert.equal(r.res.headers.get('content-type'), 'image/png');
  assert.deepEqual(r.buf, COVER_PH);
  assert.equal((await get('?type=cover')).res.status, 404);
  assert.equal((await get('?type=cover&appid=')).res.status, 404);
  assert.equal((await get('')).res.status, 400);
  assert.equal((await get('?type=nope&appid=1001')).res.status, 400);
  assert.equal((await get('?type=constructor&appid=1001')).res.status, 400);
});

test('traversal attempts never leak files outside data/users and data/games', async () => {
  const attempts = [
    ['?type=avatar&u=..', AVATAR_PH],
    ['?type=avatar&u=.', AVATAR_PH],
    ['?type=avatar&u=../alice', AVATAR_PH],
    ['?type=avatar&u=..%2Falice', AVATAR_PH],
    ['?type=avatar&u=..%5Cusers%5Calice', AVATAR_PH],
    ['?type=avatar&u=....//', AVATAR_PH],
    ['?type=cover&appid=..', COVER_PH],
    ['?type=cover&appid=..%2f', COVER_PH],
    ['?type=cover&appid=../1001', COVER_PH],
    ['?type=cover&appid=..%2f..%2fsecret', COVER_PH],
    ['?type=bg&appid=1001%00', COVER_PH],
  ];
  for (const [q, expected] of attempts) {
    const { res, buf } = await get(q);
    assert.equal(res.status, 200, q);
    assert.deepEqual(buf, expected, q);
    assert.ok(!buf.toString().includes('SECRET'), q);
  }
});

test('symlinked image escaping the data dir is not served', { skip: process.platform === 'win32' && !process.env.FUME_TEST_SYMLINKS }, async () => {
  const outside = path.join(DATA, 'outside.png');
  fs.writeFileSync(outside, 'OUTSIDE');
  const dir = path.join(DATA, 'games', 'linked', 'images');
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(outside, path.join(dir, 'cover.png'));
  const { buf } = await get('?type=cover&appid=linked');
  assert.deepEqual(buf, COVER_PH);
});

test('screenshots are served when cached and are not found otherwise', async () => {
  put('games/1001/images/screenshot1.png', 'SHOT-1');
  put('games/1001/images/screenshot5.gif', 'SHOT-5');
  assert.equal((await get('?type=screenshot1&appid=1001')).buf.toString(), 'SHOT-1');
  assert.equal((await get('?type=screenshot5&appid=1001')).res.headers.get('content-type'), 'image/gif');
  assert.equal((await get('?type=screenshot2&appid=1001')).res.status, 404);
  assert.equal((await get('?type=screenshot7&appid=1001')).res.status, 400);
});
