'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { dataDir, safeFilename, SCREENSHOTS } = require('./functions');

const ASSET_IMG_DIR = path.join(__dirname, '..', 'www', 'assets', 'img');

const BASENAMES = { cover: 'cover', icon: 'icon', bg: 'background', background: 'background', logo: 'logo', banner: 'banner', depth: 'depth', ...Object.fromEntries(SCREENSHOTS.map((s) => [s, s])) };
const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'ico'];
const CONTENT_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon' };

const empty = (status) => new Response(null, { status });

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// safeFilename keeps dots, so "." / ".." survive it; resolve symlinks and require the
// real file to live under `base`.
function contained(base, candidate) {
  if (!isFile(candidate)) return false;
  try {
    const realBase = fs.realpathSync(base);
    const realFile = fs.realpathSync(candidate);
    return realFile.startsWith(realBase + path.sep);
  } catch {
    return false;
  }
}

// The cached picture `name` of a game, or null.
function gameImage(appid, name) {
  const base = path.join(dataDir(), 'games');
  for (const ext of IMAGE_EXTS) {
    const candidate = path.join(base, safeFilename(appid), 'images', `${name}.${ext}`);
    if (contained(base, candidate)) return candidate;
  }
  return null;
}

// Port of www/data_proxy.php.
function serveData(url) {
  const type = url.searchParams.get('type') ?? '';
  let file = null;

  if (type === 'avatar') {
    const u = safeFilename(url.searchParams.get('u') ?? '');
    if (u === '') return empty(404);
    const base = path.join(dataDir(), 'users');
    const candidate = path.join(base, u, 'avatar.png');
    if (contained(base, candidate)) file = candidate;
  } else if (Object.hasOwn(BASENAMES, type)) {
    const a = safeFilename(url.searchParams.get('appid') ?? '');
    if (a === '') return empty(404);
    file = gameImage(a, BASENAMES[type]);
    if (file === null && (type === 'depth' || SCREENSHOTS.includes(type))) return empty(404);
  } else {
    return empty(400);
  }

  if (file === null) {
    const fallback = path.join(ASSET_IMG_DIR, type === 'avatar' ? 'default_avatar.png' : 'default_cover.png');
    if (isFile(fallback)) file = fallback;
  }
  if (file === null) return empty(404);

  const ext = path.extname(file).slice(1).toLowerCase();
  return new Response(fs.readFileSync(file), {
    status: 200,
    headers: {
      'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'private, max-age=300',
    },
  });
}

module.exports = { serveData, gameImage };
