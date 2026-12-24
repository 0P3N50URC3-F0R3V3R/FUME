'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { mk } = require('./helpers/harness');

const asset = (f) => fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', f), 'utf8');

// A page with one shared WebGL canvas; `gl: false` has no WebGL, `taint` refuses the pixels.
function load({ off = false, reduced = false, gl = true, taint = false } = {}) {
  const seen = { canvases: [], images: [], frames: [], draws: 0, deleted: 0 };
  const context = new Proxy({
    drawArrays() { seen.draws++; },
    deleteTexture() { seen.deleted++; },
    getShaderParameter: () => true,
    getProgramParameter: () => true,
  }, { get: (t, k) => (k in t ? t[k] : /^[A-Z_0-9]+$/.test(String(k)) ? 1 : () => ({})) });
  const element = () => {
    const c = {
      listeners: {},
      parent: null,
      width: 0,
      height: 0,
      addEventListener(type, fn) { c.listeners[type] = fn; },
      setAttribute() {},
      getContext: (kind) => (kind !== '2d' ? (gl ? context : null) : {
        drawImage() {},
        getImageData(x, y, w, h) {
          if (taint) throw new Error('SecurityError');
          return { data: new Uint8ClampedArray(w * h * 4) };
        },
      }),
      remove() { c.parent?.children.delete(c); c.parent = null; },
      get isConnected() { return c.parent !== null; },
    };
    seen.canvases.push(c);
    return c;
  };
  const window = { devicePixelRatio: 1, matchMedia: () => ({ matches: reduced }) };
  vm.runInNewContext(asset('cover3d.js'), {
    window,
    URL,
    location: { href: 'fume://app/?page=library', protocol: 'fume:', host: 'app' },
    document: { body: { dataset: off ? { cover3d: 'off' } : {} }, createElement: element },
    requestAnimationFrame: (fn) => seen.frames.push(fn),
    Image: class { constructor() { this.naturalWidth = 600; this.naturalHeight = 900; seen.images.push(this); } },
  });
  const run = () => { for (let i = 0; i < 200 && seen.frames.length; i++) seen.frames.shift()(); };
  return { api: window.fumeCover3d, window, seen, run };
}

function card(src = '/data_proxy.php?type=cover&appid=1') {
  const frame = { clientWidth: 200, clientHeight: 300, children: new Set(), appendChild(c) { c.parent = frame; frame.children.add(c); } };
  const img = { src, currentSrc: src, complete: true, naturalWidth: 600, naturalHeight: 900, parentNode: frame };
  return { el: { querySelector: () => img }, img, frame };
}

const POINTER = { mx: 100, my: 50 };

test('dark and dull colours are near; warm, saturated and bright ones are far', () => {
  const { window: { fumeDepth: d } } = load();
  assert.equal(d(0, 0, 0), 1);
  assert.ok(d(1, 0.8, 0.1) < 0.1);
  assert.ok(d(1, 0, 0) < d(0, 0, 1), 'cold over warm');
  assert.ok(d(0.8, 0.3, 0.3) < d(0.45, 0.45, 0.45), 'grey over saturated');
  assert.ok(d(0.9, 0.9, 0.9) < d(0.2, 0.2, 0.2), 'dark over bright');
  assert.ok(d(0.08, 0.08, 0.1) > 0.95);
  for (const c of [[1, 1, 0], [1, 1, 1], [0, 1, 1]]) assert.ok(d(...c) >= 0);
});

test('the depth map is near over dark areas, far over warm ones, and has no steps to tear at', () => {
  const { window: { fumeDepthMap } } = load();
  const w = 48, h = 8;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) rgba.set(i % w < 24 ? [255, 180, 20, 255] : [20, 22, 28, 255], i * 4);
  const map = fumeDepthMap(rgba, w, h);
  assert.equal(map.length, w * h);
  const row = [...map.slice(3 * w, 4 * w)];
  assert.ok(row[4] < 15);
  assert.ok(row[44] > 245);
  for (let x = 1; x < w; x++) assert.ok(row[x] >= row[x - 1] && row[x] - row[x - 1] < 64, `step at ${x}`);
  assert.ok(row[23] > 127, 'the near area reaches just past its edge');
});

test('the crop is the one object-fit cover makes', () => {
  const { window: { fumeCoverCrop } } = load();
  assert.deepEqual([...fumeCoverCrop(600, 900, 200, 300)], [0, 0, 600, 900]);
  assert.deepEqual([...fumeCoverCrop(900, 300, 100, 100)], [300, 0, 300, 300]);
  assert.deepEqual([...fumeCoverCrop(300, 900, 100, 100)], [0, 300, 300, 300]);
});

test('hovering lays one canvas over the cover; leaving eases back and removes it', () => {
  const { api, seen, run } = load();
  const a = card();
  assert.equal(api.state, 'idle');
  api.move(a.el, POINTER);
  assert.equal(api.state, 'active');
  assert.equal(a.frame.children.size, 1);
  run();
  const drawn = seen.draws;
  assert.ok(drawn > 5, 'eased in over several frames');
  api.leave(a.el);
  assert.equal(a.frame.children.size, 1, 'still there while easing back');
  run();
  assert.ok(seen.draws > drawn);
  assert.equal(a.frame.children.size, 0);
  assert.equal(api.state, 'idle');
});

test('all covers share one canvas', () => {
  const { api, seen } = load();
  const a = card();
  const b = card('/data_proxy.php?type=cover&appid=2');
  api.move(a.el, POINTER);
  const created = seen.canvases.length;
  api.move(b.el, POINTER);
  assert.equal(a.frame.children.size, 0);
  assert.equal(b.frame.children.size, 1);
  assert.equal([...b.frame.children][0], seen.canvases[0]);
  assert.equal(seen.canvases.length, created + 2, 'only the two 2d staging canvases are new');
  assert.equal(seen.deleted, 2);
});

test('nothing is created until a cover is hovered', () => {
  const { seen } = load();
  assert.equal(seen.canvases.length, 0);
});

test('off in settings or under reduced motion, nothing is created', () => {
  for (const options of [{ off: true }, { reduced: true }]) {
    const { api, seen } = load(options);
    const a = card();
    api.move(a.el, POINTER);
    assert.equal(api.state, 'off');
    assert.equal(seen.canvases.length, 0);
    assert.equal(a.frame.children.size, 0);
  }
});

test('without WebGL, or with refused pixels, the plain image stays', () => {
  for (const options of [{ gl: false }, { taint: true }]) {
    const { api, seen } = load(options);
    const a = card();
    api.move(a.el, POINTER);
    api.move(a.el, POINTER);
    assert.equal(api.state, 'fallback');
    assert.equal(a.frame.children.size, 0);
    assert.equal(seen.draws, 0);
  }
});

test('a lost context removes the canvas for good', () => {
  const { api, seen } = load();
  const a = card();
  api.move(a.el, POINTER);
  seen.canvases[0].listeners.webglcontextlost();
  assert.equal(a.frame.children.size, 0);
  api.move(a.el, POINTER);
  assert.equal(api.state, 'fallback');
  assert.equal(a.frame.children.size, 0);
});

test('a server cover is fetched again with CORS; the visible image is left alone', () => {
  const { api, seen } = load();
  const a = card('http://10.0.0.2:8000/data/depots/1/images/cover.png');
  api.move(a.el, POINTER);
  api.move(a.el, POINTER);
  assert.equal(seen.images.length, 1);
  assert.equal(seen.images[0].crossOrigin, 'anonymous');
  assert.equal(seen.images[0].src, a.img.src);
  assert.equal(a.img.crossOrigin, undefined);
  assert.equal(a.frame.children.size, 0);
  seen.images[0].onload();
  assert.equal(a.frame.children.size, 1);
});

test('a refused server cover is not asked for again, and a late one is dropped', () => {
  const { api, seen } = load();
  const a = card('http://old.server/cover.png');
  api.move(a.el, POINTER);
  seen.images[0].onerror();
  api.move(a.el, POINTER);
  assert.equal(api.state, 'fallback');
  assert.equal(seen.images.length, 1);

  const b = card('http://server/late.png');
  api.move(b.el, POINTER);
  api.leave(b.el);
  seen.images[1].onload();
  assert.equal(b.frame.children.size, 0);
});

test('an image that has not loaded yet is left until a later move', () => {
  const { api } = load();
  const a = card();
  a.img.complete = false;
  api.move(a.el, POINTER);
  assert.equal(a.frame.children.size, 0);
  a.img.complete = true;
  api.move(a.el, POINTER);
  assert.equal(a.frame.children.size, 1);
});

test('tilt.js drives the effect', () => {
  const calls = [];
  const listeners = {};
  const window = {
    matchMedia: () => ({ matches: false }),
    fumeCover3d: { move: (el, t) => calls.push(['move', el, t.mx, t.my]), leave: (el) => calls.push(['leave', el]) },
  };
  vm.runInNewContext(asset('tilt.js'), { window, document: { addEventListener(t, fn) { listeners[t] = fn; } } });
  const el = {
    classList: { add() {}, remove() {} },
    style: { setProperty() {}, removeProperty() {} },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 200 }),
    contains: () => false,
    closest: () => el,
  };
  listeners.pointermove({ target: el, clientX: 100, clientY: 0 });
  listeners.pointerout({ target: el, relatedTarget: null });
  assert.deepEqual(calls, [['move', el, 100, 0], ['leave', el]]);
});

test('3D cover effect: on by default, saved, and told to the page', async () => {
  const { call } = mk();
  const page = async (p) => (await call('GET', '/?page=' + p)).text();
  assert.match(await page('settings'), /name="cover_3d" value="1" checked/);
  assert.doesNotMatch(await page('library'), /data-cover3d/);
  assert.match(await page('library'), /<script src="\/assets\/js\/cover3d\.js"><\/script>/);
  assert.equal((await (await call('POST', '/api/settings_save.php', { cover_3d: '0' })).json()).success, true);
  assert.doesNotMatch(await page('settings'), /name="cover_3d" value="1" checked/);
  assert.match(await page('library'), /<body [^>]*data-cover3d="off"/);
});

test('a depth picture is read inverted: black is near, and it is smoothed', () => {
  const { window: { fumeDepthFromImage } } = load();
  const w = 20, h = 4;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) rgba.set(i % w < 10 ? [255, 255, 255, 255] : [0, 0, 0, 255], i * 4);
  const row = [...fumeDepthFromImage(rgba, w, h).slice(w, 2 * w)];
  assert.equal(row[2], 0);
  assert.equal(row[17], 255);
  assert.ok(row[9] > 0 && row[9] < 155 && row[10] > 100 && row[10] < 255);
});

test('a cover without its own depth picture takes the one the server lists', () => {
  const { api, window, seen } = load();
  window.fumeStoreCache = [{ appid: '7', depth_url: '/data_proxy.php?type=depth&appid=7' }];
  const a = card();
  a.el.closest = (selector) => (selector === '[data-appid]' ? { dataset: { appid: '7' } } : null);
  api.move(a.el, POINTER);
  assert.equal(seen.images.length, 1);
  assert.equal(seen.images[0].src, '/data_proxy.php?type=depth&appid=7');
});
