'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const artwork = require('../core/artwork');
const { mk } = require('./helpers/harness');
const { settingGet } = require('../core/db');

const json = (data) => ({ ok: true, status: 200, json: async () => data });
const missing = { ok: false, status: 404 };
const picture = (type = 'image/png', url = '', bytes = new Uint8Array(4)) => ({
  ok: true, status: 200, url, headers: new Map([['content-type', type]]), arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
});

function web(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', auth: init.headers?.Authorization });
    const hit = Object.entries(routes).find(([part]) => url.includes(part));
    return hit ? hit[1] : missing;
  };
  return Object.assign(fn, { calls });
}

const DETAILS = { 620: { success: true, data: { name: 'Portal 2', short_description: 'Cake', developers: ['Valve'], genres: [{ description: 'Puzzle' }], release_date: { date: '18 Apr, 2011' } } } };

test('search puts the App ID game first and retries a tidied name', async () => {
  assert.equal(artwork.tidy('RushRally3_v1.2 [x]'), 'Rush Rally 3');
  const fetchFn = web({
    'appdetails?appids=620': json(DETAILS),
    'term=Rush%20Rally%203': json({ items: [{ type: 'app', id: 9, name: 'Rush Rally 3' }, { type: 'app', id: 620, name: 'dup' }] }),
    'term=RushRally3': json({ items: [] }),
  });
  const matches = await artwork.search({ appid: '620', name: 'RushRally3' }, fetchFn);
  assert.deepEqual(matches.map((m) => m.steam), [620, 9]);
  assert.ok(!fetchFn.calls.some((c) => c.url.includes('steamgriddb')));
});

test('images lists what exists, and SteamGridDB only with a key and only from its own hosts', async () => {
  const fetchFn = web({
    'appdetails': json(DETAILS),
    '620/library_hero.jpg': { ok: true },
    'games/steam/620': json({ data: { id: 5 } }),
    'icons/game/5': json({ data: [{ url: 'https://cdn2.steamgriddb.com/icon/a.png', thumb: 'https://cdn2.steamgriddb.com/thumb/a.png' }, { url: 'https://evil.invalid/x.png' }] }),
  });
  const plain = await artwork.images({ steam: 620 }, fetchFn);
  assert.deepEqual([plain.background.length, plain.cover.length, plain.icon.length], [1, 0, 0]);
  const keyed = await artwork.images({ steam: 620, key: 'k' }, fetchFn);
  assert.deepEqual(keyed.icon.map((c) => c.url), ['https://cdn2.steamgriddb.com/icon/a.png']);
  assert.ok(fetchFn.calls.filter((c) => c.auth).every((c) => c.url.startsWith('https://www.steamgriddb.com/') && c.auth === 'Bearer k'));
});

test('details come out as the editor fields', async () => {
  assert.deepEqual(await artwork.details(620, web({ appdetails: json(DETAILS) })), { name: 'Portal 2', description: 'Cake', dev: 'Valve', genre: 'Puzzle', release_year: '2011' });
});

test('download takes pictures from the two sites only', async () => {
  const ok = 'https://cdn.cloudflare.steamstatic.com/steam/apps/620/logo.png';
  assert.equal((await artwork.download(ok, web({ 'logo.png': picture() }))).ext, 'png');
  for (const url of ['http://cdn.cloudflare.steamstatic.com/a.png', 'https://steamstatic.com.evil.invalid/a.png', 'file:///c:/a.png', 'junk']) {
    await assert.rejects(artwork.download(url, web({})), /Steam or SteamGridDB only/, url);
  }
  await assert.rejects(artwork.download(ok, web({ 'logo.png': picture('text/html') })), /Not a picture/);
  await assert.rejects(artwork.download(ok, web({ 'logo.png': picture('image/png', 'https://evil.invalid/a.png') })), /redirected/);
});

test('download goes by the picture\'s own bytes when the server names the type wrongly or not at all', async () => {
  const url = 'https://cdn2.steamgriddb.com/icon/a';
  const bytes = {
    png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    jpg: [0xff, 0xd8, 0xff, 0xe0],
    gif: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
    webp: [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50],
    bmp: [0x42, 0x4d, 0, 0, 0, 0],
    ico: [0, 0, 1, 0, 1, 0],
  };
  for (const [ext, b] of Object.entries(bytes)) {
    for (const type of ['application/octet-stream', 'binary/octet-stream', '', 'image/x-icon', 'image/png']) {
      const got = await artwork.download(url, web({ 'icon/a': picture(type, '', Uint8Array.from(b)) }));
      assert.equal(got.ext, ext, `${ext} as "${type}"`);
    }
  }
  await assert.rejects(artwork.download(url, web({ 'icon/a': picture('application/octet-stream', '', Uint8Array.from([0x3c, 0x68, 0x74, 0x6d, 0x6c])) })), /Not a picture/);
  assert.equal((await artwork.download(url, web({ 'icon/a': picture('image/gif') }))).ext, 'gif');
  assert.equal((await artwork.download(url, web({ 'icon/a': picture('image/bmp') }))).ext, 'bmp');
});

test('the endpoint keeps the key to itself and uploads a picked picture to the server', async () => {
  const sent = [];
  const account = { status: () => ({ signedIn: true }), call: async (p, o) => { sent.push([p, o.method, o.body.get('image').name]); return { status: 200, data: { success: true } }; } };
  const { db, call } = mk({ services: { account, artworkFetch: web({ 'logo.png': picture() }) } });
  const post = async (body) => (await call('POST', '/api/admin_artwork.php', body)).json();
  assert.deepEqual(await post({ action: 'status' }), { success: true, hasKey: false });
  assert.deepEqual(await post({ action: 'key', key: ' abc ' }), { success: true, hasKey: true });
  assert.equal(settingGet(db, 'sgdb_key', ''), 'abc');
  assert.equal((await post({ action: 'use', appid: '620', type: 'logo', url: 'https://cdn.cloudflare.steamstatic.com/steam/apps/620/logo.png' })).success, true);
  assert.deepEqual(sent, [['/admin/api/depots/620/images/logo', 'POST', 'logo.png']]);
  assert.equal((await post({ action: 'use', appid: '../x', type: 'logo', url: 'x' })).success, false);
  assert.equal((await post({ action: 'use', appid: '620', type: 'logo', url: 'https://evil.invalid/a.png' })).success, false);
  assert.equal((await mk({ services: { account: { status: () => ({ signedIn: false }) } } }).call('POST', '/api/admin_artwork.php', { action: 'status' })).status, 401);
});

test('every Steam genre is filled in, separated by semicolons', async () => {
  const genres = ['Action', 'RPG', 'Indie', 'Strategy', 'Racing'].map((description) => ({ description }));
  const d = await artwork.details(1, web({ appdetails: json({ 1: { success: true, data: { name: 'G', genres } } }) }));
  assert.equal(d.genre, 'Action; RPG; Indie; Strategy; Racing');
});

test('the description is Steam\'s long HTML text when there is one', async () => {
  const data = { name: 'G', about_the_game: '<p>Long</p>', detailed_description: 'Detail', short_description: 'Short' };
  const of = async (d) => (await artwork.details(1, web({ appdetails: json({ 1: { success: true, data: d } }) }))).description;
  assert.equal(await of(data), '<p>Long</p>');
  assert.equal(await of({ ...data, about_the_game: '' }), 'Detail');
});

test('screenshots and extra pictures come from Steam, from its own hosts only', async () => {
  const shot = (host, n) => ({ path_thumbnail: `https://${host}/t${n}.jpg`, path_full: `https://${host}/f${n}.jpg` });
  const screenshots = [...Array.from({ length: 12 }, (_, n) => shot('shared.akamai.steamstatic.com', n)), shot('evil.invalid', 99)];
  const fetchFn = web({
    appdetails: json({ 620: { success: true, data: { name: 'G', screenshots, background_raw: 'https://store.akamai.steamstatic.com/bg.jpg' } } }),
    'capsule_616x353.jpg': { ok: true },
  });
  const out = await artwork.images({ steam: 620 }, fetchFn);
  assert.equal(out.screenshot.length, 12);
  assert.deepEqual(out.screenshot[0], { url: 'https://shared.akamai.steamstatic.com/f0.jpg', thumb: 'https://shared.akamai.steamstatic.com/t0.jpg', source: 'Steam' });
  assert.deepEqual(out.background.map((c) => c.url), ['https://store.akamai.steamstatic.com/bg.jpg']);
  assert.deepEqual(out.banner.map((c) => c.url), ['https://cdn.cloudflare.steamstatic.com/steam/apps/620/capsule_616x353.jpg']);
});

test('SteamGridDB gives up to 40 pictures a slot and ico icons too', async () => {
  const data = Array.from({ length: 50 }, (_, n) => ({ url: `https://cdn2.steamgriddb.com/i/${n}.png` }));
  const fetchFn = web({ 'games/steam/620': json({ data: { id: 5 } }), '/game/5': json({ data }) });
  const out = await artwork.images({ steam: 620, key: 'k' }, fetchFn);
  assert.equal(out.icon.length, 40);
  assert.ok(fetchFn.calls.some((c) => c.url.includes('icons/game/5?mimes=image/png,image/vnd.microsoft.icon')));
});

test('trailers are the Hungarian ones, highlighted first, from Steam hosts only', async () => {
  const movie = (name, highlight, host = 'video.akamai.steamstatic.com') => ({ name, highlight, thumbnail: `https://${host}/t.jpg`, hls_h264: `https://${host}/${name}.m3u8` });
  const data = (movies) => json({ 620: { success: true, data: { name: 'G', movies } } });
  const fetchFn = web({ 'l=hungarian': data([movie('b', false), movie('a', true), movie('x', false, 'evil.invalid')]), 'l=english': data([movie('en', true)]) });
  assert.deepEqual((await artwork.images({ steam: 620 }, fetchFn)).trailer.map((c) => c.name), ['a', 'b']);
});

test('the description is Hungarian, the genre stays English', async () => {
  const data = (about_the_game, genre) => json({ 620: { success: true, data: { name: 'G', about_the_game, genres: [{ description: genre }] } } });
  const d = await artwork.details(620, web({ 'l=hungarian': data('Szia', 'Kaland'), 'l=english': data('Hello', 'Adventure') }));
  assert.equal(d.description, 'Szia');
  assert.equal(d.genre, 'Adventure');
});

test('a description of pictures only gives way to the short one', async () => {
  const data = { name: 'G', about_the_game: '<p><span><img src="a.jpg"></span>&nbsp;</p>', detailed_description: 'Ad', short_description: 'Short' };
  assert.equal((await artwork.details(1, web({ appdetails: json({ 1: { success: true, data } }) }))).description, 'Short');
});
