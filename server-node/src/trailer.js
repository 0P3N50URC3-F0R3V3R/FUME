'use strict';

// A Steam trailer is an HLS stream. ffmpeg copies its 720p rendition and audio into one mp4, without re-encoding.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const HOSTS = /(^|\.)steamstatic\.com$/i;
const MAX_HEIGHT = 720;
const TIMEOUT_MS = 10 * 60_000;

const fail = (status, message) => Object.assign(new Error(message), { status });

function steamUrl(value, base) {
    try {
        const u = new URL(value, base);
        if (u.protocol === 'https:' && HOSTS.test(u.hostname)) return u.href;
    } catch {}
    throw fail(400, 'Trailers come from Steam only');
}

const attr = (line, name) => new RegExp(`[:,]${name}=("([^"]*)"|[^",]*)`).exec(line)?.slice(1).reverse().find((v) => v !== undefined);

// The video playlist of the best rendition up to MAX_HEIGHT, and its separate audio playlist if it has one.
function renditions(text, master) {
    const lines = text.split(/\r?\n/);
    const variants = [];
    lines.forEach((line, i) => {
        const uri = line.startsWith('#EXT-X-STREAM-INF:') && lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
        if (uri) variants.push({ uri, height: Number(/x(\d+)/.exec(attr(line, 'RESOLUTION'))?.[1] ?? 0), audio: attr(line, 'AUDIO') });
    });
    if (!variants.length) throw fail(502, 'Steam sent no video for this trailer');
    variants.sort((a, b) => a.height - b.height);
    const picked = variants.filter((v) => v.height <= MAX_HEIGHT).pop() ?? variants[0];
    const audio = picked.audio && lines.find((l) => l.startsWith('#EXT-X-MEDIA:') && attr(l, 'TYPE') === 'AUDIO' && attr(l, 'GROUP-ID') === picked.audio);
    return [picked.uri, audio && attr(audio, 'URI')].filter(Boolean).map((uri) => steamUrl(uri, master));
}

function findFfmpeg() {
    const tools = path.join(__dirname, '..', 'tools');
    return [process.env.FUME_FFMPEG, path.join(tools, 'ffmpeg.exe'), path.join(tools, 'out', 'ffmpeg.exe')]
        .find((p) => p && fs.existsSync(p)) ?? 'ffmpeg';
}

const runFfmpeg = (file, args) => new Promise((resolve, reject) => {
    execFile(file, args, { timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        if (!err) return resolve();
        if (err.code === 'ENOENT') return reject(fail(501, 'ffmpeg is not installed on the server (tools\\ffmpeg.exe)'));
        reject(fail(502, 'The trailer could not be saved: ' + (stderr.trim().split(/\r?\n/).pop() || err.message)));
    });
});

async function saveTrailer(url, target, { fetch: fetchFn = fetch, ffmpeg = findFfmpeg(), run = runFfmpeg } = {}) {
    const master = steamUrl(url);
    const r = await fetchFn(master, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
        .catch(() => { throw fail(502, 'The server cannot reach Steam'); });
    if (!r.ok) throw fail(502, `Steam refused the trailer (${r.status})`);
    const inputs = renditions(await r.text(), master);
    await run(ffmpeg, [
        '-v', 'error', '-nostdin', '-y',
        ...inputs.flatMap((input) => ['-protocol_whitelist', 'https,tls,tcp,crypto', '-i', input]),
        '-map', '0:v:0', '-map', inputs.length > 1 ? '1:a:0' : '0:a:0?',
        '-c', 'copy', '-movflags', '+faststart', '-fs', '500M', '-f', 'mp4', target,
    ]);
}

module.exports = { saveTrailer, renditions };
