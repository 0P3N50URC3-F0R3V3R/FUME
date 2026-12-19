'use strict';

// Game pictures and details from the Steam store and SteamGridDB, for the admin adding a game.

const STORE = 'https://store.steampowered.com/api';
const CDN = 'https://cdn.cloudflare.steamstatic.com/steam/apps';
const SGDB = 'https://www.steamgriddb.com/api/v2';
const HOSTS = /^([a-z0-9-]+\.)*(steamstatic\.com|steampowered\.com|steamgriddb\.com)$/i;
const TYPES = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp',
  'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico', 'image/ico': 'ico',
};
const MIMES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', ico: 'image/x-icon' };
const starts = (b, ...sig) => sig.every((v, i) => v === null || b[i] === v);
const MAX_BYTES = 20 * 1024 * 1024;
const PER_SLOT = 40;
const LANGUAGE = 'hungarian';
const SGDB_SLOTS = {
  cover: ['grids', '?dimensions=600x900,660x930,342x482'],
  icon: ['icons', '?mimes=image/png,image/vnd.microsoft.icon'],
  background: ['heroes', ''],
  logo: ['logos', ''],
  banner: ['grids', '?dimensions=460x215,920x430'],
};

const allowed = (url) => {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && HOSTS.test(u.hostname);
  } catch {
    return false;
  }
};

const request = (fetchFn, url, init = {}) => fetchFn(url, { ...init, signal: AbortSignal.timeout(20_000) });

// null on any failure: one source being down must not hide the other.
async function getJson(fetchFn, url, key) {
  try {
    const r = await request(fetchFn, url, key ? { headers: { Authorization: 'Bearer ' + key } } : {});
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

async function exists(fetchFn, url) {
  try {
    return (await request(fetchFn, url, { method: 'HEAD' })).ok;
  } catch {
    return false;
  }
}

// Steam answers in English wherever a game has no text in the asked language.
async function appDetails(fetchFn, id, language = 'english') {
  const j = await getJson(fetchFn, `${STORE}/appdetails?appids=${id}&l=${language}`);
  return j?.[id]?.success ? j[id].data : null;
}

// "RushRally3_v1.2 [x]" -> "Rush Rally 3": archive names are rarely what a store calls the game.
const tidy = (name) => name
  .replace(/_/g, ' ')
  .replace(/[[(].*?[\])]/g, ' ')
  .replace(/\bv\d+(\.\d+)*\b/gi, ' ')
  .replace(/([a-z])([A-Z0-9])/g, '$1 $2')
  .replace(/[.-]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

async function storeSearch(fetchFn, term) {
  const j = await getJson(fetchFn, `${STORE}/storesearch/?term=${encodeURIComponent(term)}&l=english&cc=US`);
  return (j?.items ?? []).filter((x) => x.type === 'app').map((x) => ({ steam: x.id, sgdb: null, name: String(x.name) }));
}

// Matching games, best first: the App ID's own game, then name hits on Steam, then SteamGridDB.
async function search({ appid = '', name = '', key = '' }, fetchFn = fetch) {
  const matches = [];
  if (/^\d{1,10}$/.test(appid)) {
    const d = await appDetails(fetchFn, appid);
    if (d) matches.push({ steam: Number(appid), sgdb: null, name: String(d.name) });
  }
  const term = name.trim();
  if (term) {
    let hits = await storeSearch(fetchFn, term);
    if (!hits.length && tidy(term) !== term) hits = await storeSearch(fetchFn, tidy(term));
    matches.push(...hits.filter((h) => !matches.some((m) => m.steam === h.steam)));
    if (key) {
      const j = await getJson(fetchFn, `${SGDB}/search/autocomplete/${encodeURIComponent(tidy(term) || term)}`, key);
      matches.push(...(j?.data ?? []).slice(0, 12).map((x) => ({ steam: null, sgdb: x.id, name: x.name + ' (SteamGridDB)' })));
    }
  }
  return matches.slice(0, 25);
}

async function steamImages(fetchFn, id, out) {
  const [d, local] = await Promise.all([appDetails(fetchFn, id), appDetails(fetchFn, id, LANGUAGE)]);
  // Trailers differ by language; the highlighted one first.
  const movies = local?.movies?.length ? local.movies : d?.movies ?? [];
  for (const m of [...movies].sort((a, b) => !!b.highlight - !!a.highlight)) {
    if (allowed(m.hls_h264) && allowed(m.thumbnail)) out.trailer.push({ url: m.hls_h264, thumb: m.thumbnail, name: String(m.name ?? ''), source: 'Steam' });
  }
  const files = [
    ['cover', 'library_600x900_2x.jpg', 'library_600x900.jpg'],
    ['background', 'library_hero.jpg'],
    ['logo', 'logo.png'],
    ['banner', 'header.jpg'],
    ['banner', 'capsule_616x353.jpg'],
  ];
  const found = await Promise.all(files.map(async ([slot, full, thumb = full]) => {
    let url = `${CDN}/${id}/${full}`;
    let small = `${CDN}/${id}/${thumb}`;
    // Newer games keep their header under a hashed path only the details know.
    if (full === 'header.jpg' && d?.header_image && allowed(d.header_image)) url = small = d.header_image;
    else if (!(await exists(fetchFn, url))) return null;
    return [slot, url, small];
  }));
  const add = (slot, url, thumb = url) => {
    if (allowed(url) && allowed(thumb)) out[slot].push({ url, thumb, source: 'Steam' });
  };
  for (const hit of found) if (hit) add(...hit);
  if (d?.background_raw) add('background', d.background_raw);
  for (const shot of d?.screenshots ?? []) add('screenshot', shot.path_full, shot.path_thumbnail);
}

async function sgdbImages(fetchFn, { steam, sgdb }, key, out) {
  const id = sgdb ?? (await getJson(fetchFn, `${SGDB}/games/steam/${steam}`, key))?.data?.id;
  if (!id) return;
  await Promise.all(Object.entries(SGDB_SLOTS).map(async ([slot, [kind, query]]) => {
    const j = await getJson(fetchFn, `${SGDB}/${kind}/game/${id}${query}`, key);
    out[slot].push(...(j?.data ?? []).filter((x) => allowed(x.url) && allowed(x.thumb || x.url)).slice(0, PER_SLOT)
      .map((x) => ({ url: x.url, thumb: x.thumb || x.url, source: 'SteamGridDB' })));
  }));
}

async function images({ steam = null, sgdb = null, key = '' }, fetchFn = fetch) {
  const out = { icon: [], cover: [], background: [], logo: [], banner: [], screenshot: [], trailer: [] };
  if (steam) await steamImages(fetchFn, steam, out);
  if (key && (steam || sgdb)) await sgdbImages(fetchFn, { steam, sgdb }, key, out);
  return out;
}

// Some games' long description is only pictures, which the page does not show.
function description(d) {
  const long = String(d.about_the_game || '');
  if (!long) return String(d.detailed_description || d.short_description || '');
  return long.replace(/<[^>]*>|&nbsp;/g, '').trim() ? long : String(d.short_description || '');
}

async function details(steam, fetchFn = fetch) {
  // Genres stay English, so the store's genre filters do not split by language.
  const [d, local] = await Promise.all([appDetails(fetchFn, steam), appDetails(fetchFn, steam, LANGUAGE)]);
  if (!d) return null;
  const text = local ?? d;
  return {
    name: String(d.name ?? ''),
    // HTML; the page sanitizes it before use.
    description: description(text),
    dev: (d.developers ?? []).join(', '),
    genre: (d.genres ?? []).map((g) => g.description).join('; '),
    release_year: /\b(19|20)\d\d\b/.exec(d.release_date?.date ?? '')?.[0] ?? '',
  };
}

// The picture's own bytes say what it is; CDNs label icons and generic files as anything.
function sniff(buf) {
  const b = new Uint8Array(buf, 0, Math.min(buf.byteLength, 12));
  if (starts(b, 0x89, 0x50, 0x4e, 0x47)) return 'png';
  if (starts(b, 0xff, 0xd8, 0xff)) return 'jpg';
  if (starts(b, 0x47, 0x49, 0x46, 0x38)) return 'gif';
  if (starts(b, 0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x57, 0x45, 0x42, 0x50)) return 'webp';
  if (starts(b, 0x42, 0x4d)) return 'bmp';
  if (starts(b, 0, 0, 1, 0) && b.length >= 6 && b[4] > 0) return 'ico';
  return null;
}

async function download(url, fetchFn = fetch) {
  if (!allowed(url)) throw new Error('Pictures come from Steam or SteamGridDB only');
  const r = await request(fetchFn, url);
  if (!r.ok) throw new Error('Download failed (' + r.status + ')');
  if (r.url && !allowed(r.url)) throw new Error('The picture was redirected to another site');
  const labelled = String(r.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (Number(r.headers.get('content-length') ?? 0) > MAX_BYTES) throw new Error('Image too large (max 20 MB)');
  const bytes = await r.arrayBuffer();
  if (bytes.byteLength > MAX_BYTES) throw new Error('Image too large (max 20 MB)');
  const ext = sniff(bytes) ?? TYPES[labelled];
  if (!ext) throw new Error('Not a picture');
  return { bytes, type: MIMES[ext], ext };
}

module.exports = { search, images, details, download, tidy, allowed };
