'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { renditions } = require('../src/trailer');
const { adminHeaders } = require('./helpers/admin');

const MASTER = 'https://video.akamai.steamstatic.com/store_trailers/1/hls_264_master.m3u8?t=1';
const PLAYLIST = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Default",URI="a.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=5800000,CODECS="avc1.640029,mp4a.40.2",RESOLUTION=1920x1080,AUDIO="audio"
v1080.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2600000,CODECS="avc1.640029,mp4a.40.2",RESOLUTION=1280x720,AUDIO="audio"
v720.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=854x480,AUDIO="audio"
v480.m3u8
`;
const DIR = 'https://video.akamai.steamstatic.com/store_trailers/1/';

let dataDir, srv, base, args;
const trailer = {
    fetch: async () => new Response(PLAYLIST),
    run: async (file, a) => { args = a; fs.writeFileSync(a.at(-1), 'MP4-BYTES'); },
};

before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-trailer-'));
    srv = await createApp({ dataDir, trailer });
    base = `http://127.0.0.1:${srv.port}`;
    srv.db.prepare('INSERT INTO depots (appid,name) VALUES (?,?)').run('10', 'Ten');
});

after(async () => {
    await srv.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const call = async (method, url, body, headers = adminHeaders(srv)) => {
    const r = await fetch(base + '/admin/api/depots/' + url, { method, headers: { ...headers, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
};
const info = async () => (await (await fetch(`${base}/api.php?action=depot_info&appid=10`)).json()).depot;
const images = () => path.join(dataDir, 'depots', '10', 'images');

test('the 720p video and its audio are picked, else the closest smaller or the smallest', () => {
    assert.deepStrictEqual(renditions(PLAYLIST, MASTER), [DIR + 'v720.m3u8', DIR + 'a.m3u8']);
    const only = (h) => `#EXT-X-STREAM-INF:RESOLUTION=1x${h}\n${h}.m3u8\n`;
    assert.deepStrictEqual(renditions(only(480) + only(360) + only(1080), MASTER), [DIR + '480.m3u8']);
    assert.deepStrictEqual(renditions(only(1440) + only(1080), MASTER), [DIR + '1080.m3u8']);
    assert.throws(() => renditions('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1x1\nhttp://evil.invalid/v.m3u8', MASTER), /Steam only/);
});

test('a trailer is saved on the server, listed, and served in ranges', async () => {
    assert.strictEqual((await call('POST', '10/trailer', { url: MASTER })).success, true);
    assert.deepStrictEqual(args.filter((a, i) => args[i - 1] === '-i'), [DIR + 'v720.m3u8', DIR + 'a.m3u8']);
    assert.deepStrictEqual(fs.readdirSync(images()), ['trailer.mp4']);
    const d = await info();
    assert.strictEqual(d.trailer_url, '/data/depots/10/images/trailer.mp4');
    const part = await fetch(base + d.trailer_url, { headers: { Range: 'bytes=4-8' } });
    assert.strictEqual(part.status, 206);
    assert.strictEqual(part.headers.get('content-type'), 'video/mp4');
    assert.strictEqual(await part.text(), 'BYTES');
});

test('the trailer survives a backup import', async () => {
    srv.db.prepare('DELETE FROM depot_images').run();
    srv.db.prepare('DELETE FROM depots').run();
    assert.deepStrictEqual(srv.importDepots().imported, [{ appid: '10', name: 'Ten', notes: [] }]);
    assert.strictEqual((await info()).trailer_url, '/data/depots/10/images/trailer.mp4');
});

test('only an admin, only Steam, only a known game, never through the image upload', async () => {
    assert.strictEqual((await call('POST', '10/trailer', { url: MASTER }, {})).status, 401);
    for (const url of ['http://video.akamai.steamstatic.com/a.m3u8', 'https://evil.invalid/a.m3u8', 'file:///c:/a', '']) {
        assert.strictEqual((await call('POST', '10/trailer', { url })).status, 400, url);
    }
    assert.strictEqual((await call('POST', '99/trailer', { url: MASTER })).status, 404);
    const form = new FormData();
    form.append('image', new Blob(['x']), 'a.png');
    const r = await fetch(`${base}/admin/api/depots/10/images/trailer`, { method: 'POST', body: form, headers: adminHeaders(srv) });
    assert.strictEqual(r.status, 400);
});

test('a video file is uploaded over the trailer and read back by an admin only', async () => {
    const form = new FormData();
    form.append('image', new Blob(['UPLOADED']), 'mine.MP4');
    const url = `${base}/admin/api/depots/10/images/trailer`;
    const r = await fetch(url, { method: 'POST', body: form, headers: adminHeaders(srv) });
    assert.strictEqual((await r.json()).url, '/data/depots/10/images/trailer.mp4');
    assert.strictEqual(await (await fetch(url, { headers: adminHeaders(srv) })).text(), 'UPLOADED');
    assert.strictEqual((await fetch(url)).status, 401);
    fs.writeFileSync(path.join(images(), 'trailer.mp4'), 'MP4-BYTES');
});

test('a failed download keeps the old trailer and leaves no temp file', async () => {
    const run = trailer.run;
    trailer.run = async (file, a) => { fs.writeFileSync(a.at(-1), 'half'); throw Object.assign(new Error('broke'), { status: 502 }); };
    assert.deepStrictEqual(await call('POST', '10/trailer', { url: MASTER }), { status: 502, success: false, error: 'broke' });
    trailer.run = run;
    assert.deepStrictEqual(fs.readdirSync(images()), ['trailer.mp4']);
    assert.strictEqual(fs.readFileSync(path.join(images(), 'trailer.mp4'), 'utf8'), 'MP4-BYTES');
});

test('a missing ffmpeg is reported', async () => {
    const { run } = trailer;
    delete trailer.run;
    trailer.ffmpeg = path.join(dataDir, 'no-ffmpeg.exe');
    const r = await call('POST', '10/trailer', { url: MASTER });
    trailer.run = run;
    delete trailer.ffmpeg;
    assert.strictEqual(r.status, 501);
    assert.match(r.error, /ffmpeg/);
});

test('removing the trailer deletes its file', async () => {
    assert.strictEqual((await call('DELETE', '10/images/trailer')).success, true);
    assert.deepStrictEqual(fs.readdirSync(images()), []);
    assert.strictEqual((await info()).trailer_url, undefined);
});

test('five videos at most, each in its own place', async () => {
    const first = (await info()).trailer_url;
    const saved = await call('POST', '10/trailer', { url: MASTER, slot: 'trailer5' });
    assert.strictEqual(saved.url, '/data/depots/10/images/trailer5.mp4');
    const d = await info();
    assert.strictEqual(d.trailer5_url, '/data/depots/10/images/trailer5.mp4');
    assert.strictEqual(d.trailer_url, first);
    assert.strictEqual((await fetch(base + d.trailer5_url)).status, 200);
    for (const slot of ['trailer6', 'cover']) assert.strictEqual((await call('POST', '10/trailer', { url: MASTER, slot })).status, 400, slot);
    const form = new FormData();
    form.append('image', new Blob(['x']), 'a.mp4');
    const r = await fetch(`${base}/admin/api/depots/10/images/trailer6`, { method: 'POST', body: form, headers: adminHeaders(srv) });
    assert.strictEqual(r.status, 400);
    assert.strictEqual((await call('DELETE', '10/images/trailer5')).success, true);
    assert.strictEqual((await info()).trailer5_url, undefined);
});
