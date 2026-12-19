'use strict';

// Measures how fast the real app opens its pages, against a throwaway server and data dir:
//   node scripts/perf-app.js [games=60]
// Needs system Node (the server) and Electron. Nothing touches the real data folder.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');

const REMOTE = process.argv[2] && /^https?:/.test(process.argv[2]) ? process.argv[2] : null; // a real server: read only
let GAMES = REMOTE ? 0 : Number(process.argv[2]) || 60;
const root = path.join(__dirname, '..');
const serverDir = path.join(root, '..', 'server-node');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-perf-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function png(w, h) {
  const crc = (buf) => {
    let c, crcv = 0xffffffff;
    for (const b of buf) { c = (crcv ^ b) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcv = (crcv >>> 8) ^ c; }
    return (crcv ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) crypto.randomFillSync(raw.subarray(y * (w * 3 + 1) + 1, (y + 1) * (w * 3 + 1)));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}

function startServer() {
  const dataDir = path.join(tmp, 'server');
  const env = { ...process.env, DATA_DIR: dataDir, PORT: '0', DISCOVERY_PORT: '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn('node', [path.join(serverDir, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('server: ' + out)), 20000);
    child.stdout.on('data', (d) => {
      out += d;
      const m = /running on http:\/\/0\.0\.0\.0:(\d+)/.exec(out);
      if (m) { clearTimeout(timer); resolve({ child, dataDir, url: `http://127.0.0.1:${m[1]}` }); }
    });
  });
}

function seed(dataDir) {
  const Database = require(path.join(serverDir, 'node_modules', 'better-sqlite3'));
  const db = new Database(path.join(dataDir, 'fume.db'));
  const cover = png(300, 450), bg = png(640, 360);
  for (let i = 1; i <= GAMES; i++) {
    const appid = String(1000 + i);
    db.prepare('INSERT INTO depots (appid,name,version,description,genre,upload_date,is_active) VALUES (?,?,?,?,?,?,1)')
      .run(appid, 'Perf Game ' + i, '1.0', '<p>' + 'Lorem ipsum dolor sit amet. '.repeat(20) + '</p>', ['Action', 'RPG', 'Racing'][i % 3], Date.now() / 1000 | 0);
    const dir = path.join(dataDir, 'depots', appid, 'images');
    fs.mkdirSync(dir, { recursive: true });
    for (const [type, buf] of [['cover', cover], ['background', bg]]) {
      fs.writeFileSync(path.join(dir, type + '.png'), buf);
      db.prepare('INSERT INTO depot_images (appid,type,filename) VALUES (?,?,?)').run(appid, type, type + '.png');
    }
  }
  db.close();
}

async function cdp(port) {
  let list;
  for (let i = 0; i < 100; i++) {
    try { list = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); if (list.some((t) => t.type === 'page' && /^fume:/.test(t.url))) break; } catch {}
    await sleep(300);
  }
  const target = list.find((t) => t.type === 'page' && /^fume:/.test(t.url));
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.once('open', r));
  let id = 0;
  const waiting = new Map();
  const events = [];
  ws.on('message', (m) => {
    const d = JSON.parse(m);
    if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } else events.push(d);
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;
  return { send, evaluate, events, close: () => ws.close() };
}

async function main() {
  if (REMOTE) {
    GAMES = (await (await fetch(REMOTE + '/api.php?action=depot_list')).json()).games.length;
  }
  const server = REMOTE ? { url: REMOTE, child: { kill() {} } } : await startServer();
  if (!REMOTE) seed(server.dataDir);
  console.log(`server ${server.url}, ${GAMES} games`);
  const port = 9300 + Math.floor(Math.random() * 500);
  const electron = require('electron');
  const env = { ...process.env, FUME_DATA_DIR: path.join(tmp, 'client') };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = spawn(electron, ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(tmp, 'ud')}`], {
    cwd: root, stdio: 'ignore', env,
  });
  const page = await cdp(port);
  try {
    await page.send('Page.enable');
    await page.send('Performance.enable');
    await sleep(1500);
    await page.evaluate(`fetch('/?page=register', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: 'perf', password: 'perf1234', confirm: 'perf1234', server_url: ${JSON.stringify(server.url)}, language: 'english' }) }).then(r => r.status)`);
    let last = {};
    const go = async (name, url, waitFor) => {
      const t0 = Date.now();
      page.events.length = 0;
      await page.send('Page.navigate', { url });
      for (let i = 0; i < 200 && !page.events.some((e) => e.method === 'Page.loadEventFired'); i++) await sleep(25);
      const loadMs = Date.now() - t0;
      const ready = waitFor ? await page.evaluate(`new Promise(res => { const t = performance.now(); const tick = () => { if (${waitFor}) res(Math.round(performance.now() - t)); else if (performance.now() - t > 15000) res(-1); else setTimeout(tick, 20); }; tick(); })`) : 0;
      const all = Object.fromEntries((await page.send('Performance.getMetrics')).result.metrics.map((x) => [x.name, x.value]));
      const m = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, /Duration$/.test(k) ? v - (last[k] || 0) : v]));
      last = all;
      const fcp = await page.evaluate(`Math.round((performance.getEntriesByName('first-contentful-paint')[0] || {}).startTime || -1)`);
      const jsHeap = Math.round(m.JSHeapUsedSize / 1048576);
      console.log(`${name.padEnd(22)} load ${String(loadMs).padStart(5)} ms  fcp ${String(fcp).padStart(5)}  ready-after-load ${String(ready).padStart(5)}  script ${Math.round(m.ScriptDuration * 1000)} ms  layout ${Math.round(m.LayoutDuration * 1000)} ms  style ${Math.round(m.RecalcStyleDuration * 1000)} ms  nodes ${m.Nodes}  heap ${jsHeap} MB`);
    };
    const base = 'fume://app/?page=';
    const cards = `document.querySelectorAll('#store-grid .fume-game-card').length >= ${GAMES}`;
    const imgs = `(() => { const i = [...document.querySelectorAll('#store-grid img')].filter(x => { const r = x.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; }); return i.length > 0 && i.every(x => x.complete); })()`;
    await go('library (empty)', base + 'library');
    await sleep(6000); // let the store push arrive
    await go('store, cards', base + 'store', cards);
    await go('store, all images', base + 'store', imgs);
    await go('store (2nd, cached)', base + 'store', imgs);
    // Frame times while the pointer sweeps over the cards and the page scrolls.
    const frames = async (name, run) => {
      await page.evaluate(`window.__f = []; window.__run = (window.__run || 0) + 1; ((mine) => { (function loop(t) { if (window.__run !== mine) return; window.__f.push(t); requestAnimationFrame(loop); })(performance.now()); })(window.__run); 0`);
      await run();
      const f = await page.evaluate('window.__run++; window.__f');
      const d = f.slice(1).map((t, i) => t - f[i]).sort((a, b) => a - b);
      const avg = d.reduce((a, b) => a + b, 0) / Math.max(1, d.length);
      console.log(`${name.padEnd(22)} frames ${d.length}  avg ${avg.toFixed(1)} ms (${(1000 / avg).toFixed(0)} fps)  p95 ${d[Math.floor(d.length * 0.95)]?.toFixed(1)} ms  worst ${d.at(-1)?.toFixed(1)} ms`);
    };
    await go('store (for frames)', base + 'store', imgs);
    await frames('pointer over cards', async () => {
      for (let i = 0; i < 240; i++) {
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 200 + (i % 8) * 180, y: 300 + Math.round(40 * Math.sin(i / 5)) });
        await sleep(8);
      }
    });
    await frames('scroll store', async () => {
      for (let i = 0; i < 30; i++) { await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 600, y: 400, deltaX: 0, deltaY: 120 }); await sleep(30); }
      for (let i = 0; i < 30; i++) { await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 600, y: 400, deltaX: 0, deltaY: -120 }); await sleep(30); }
    });
    // What the heavy effects cost: the same scroll with each switched off.
    for (const [label, css] of [['no backdrop blur', '#fume-backdrop{filter:none!important}'], ['no backdrop-filter', '*{backdrop-filter:none!important}'], ['neither', '#fume-backdrop{filter:none!important}*{backdrop-filter:none!important}']]) {
      await page.evaluate(`(() => { const s = document.createElement('style'); s.id = '__x'; s.textContent = ${JSON.stringify(css)}; document.head.append(s); })()`);
      await frames('scroll, ' + label, async () => {
        for (let i = 0; i < 30; i++) { await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 600, y: 400, deltaX: 0, deltaY: 120 }); await sleep(30); }
        for (let i = 0; i < 30; i++) { await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 600, y: 400, deltaX: 0, deltaY: -120 }); await sleep(30); }
      });
      await page.evaluate("document.getElementById('__x').remove()");
    }
    await go('community', base + 'community');
    await go('downloads', base + 'downloads');
    await go('profile', base + 'profile');
    await go('settings', base + 'settings');
    await go('admin', base + 'admin');
    await go('library again', base + 'library');
  } finally {
    page.close();
    app.kill();
    server.child.kill();
    await sleep(800);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
