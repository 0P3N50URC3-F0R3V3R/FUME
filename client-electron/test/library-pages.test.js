'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { mk } = require('./helpers/harness');

const asset = (f) => fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', f), 'utf8');
const page = async (qs) => (await mk().call('GET', '/?' + qs)).text();
const settle = () => new Promise((r) => setImmediate(r));
const once = (text, ids) => {
  for (const id of ids.split(' ')) assert.equal(text.split(`id="${id}"`).length - 1, 1, id);
};

test('the library page has the game list, the shelf, the grid and today\'s tools', async () => {
  const text = await page('page=library');
  once(text, 'gamelist library-search gamelist-items library-grid library-empty library-recent news-banner news-banner-content btn-news-close btn-news-toggle btn-refresh-library');
  for (const filter of ['all', 'recent', 'hidden']) assert.equal(text.split(`data-filter="${filter}"`).length - 1, 1, filter);
  const main = /<main [\s\S]*<\/main>/.exec(text)[0];
  assert.ok(main.includes('href="/?page=store"'));
  assert.ok(text.indexOf('/assets/js/gamelist.js') > 0);
  assert.ok(text.indexOf('/assets/js/gamelist.js') < text.indexOf('/assets/js/library.js'));
});

test('the game page has its parts, the selected game and the save backups', async () => {
  const text = await page('page=game&appid=1001');
  once(text, 'gamelist game-hero game-bg game-logo game-title game-meta game-actions game-stats game-description game-cover game-quick-info game-friends game-trailer game-trailer-video game-screenshots game-shot-view game-shot-full game-launch-section game-saves cmd-popup cmd-popup-body cmd-launch-btn cmd-popup-close cmd-popup-cancel');
  assert.ok(text.includes('data-selected="1001"'));
  assert.ok(text.indexOf('/assets/js/gamelist.js') > 0);
  assert.ok(text.indexOf('/assets/js/gamelist.js') < text.indexOf('/assets/js/game.js'));
  const blocks = text.match(/<!-- fume-saves:start -->[\s\S]*?<!-- fume-saves:end -->/g);
  assert.equal(blocks.length, 1);
  assert.ok(blocks[0].includes('/api/saves.php'));
  assert.ok(blocks[0].includes('confirm('));
  assert.ok(!blocks[0].includes('innerHTML'));
});

test('the appid is escaped on the game page', async () => {
  const text = await page('page=game&appid=%3Cb%20a%3D%22x%22%3E%26%27');
  assert.ok(!text.includes('<b a='));
  assert.ok(text.includes('data-selected="&lt;b a=&quot;x&quot;&gt;&amp;&#039;"'));
});

test('the game page without an appid says so', async () => {
  assert.ok((await page('page=game')).includes('No appid specified.'));
});

function element(extra = {}) {
  return {
    innerHTML: '', textContent: '', value: '', hidden: false, dataset: {}, style: {}, listeners: {},
    classList: {
      names: new Set(),
      add(n) { this.names.add(n); },
      remove(n) { this.names.delete(n); },
      toggle(n, on) { if (on) this.names.add(n); else this.names.delete(n); },
      contains(n) { return this.names.has(n); },
    },
    addEventListener(t, fn) { this.listeners[t] = fn; },
    querySelector: () => null,
    querySelectorAll: () => [],
    ...extra,
  };
}

const GAMES = [
  { appid: '1', name: '<img src=x>', hidden: 0, last_played: 20 },
  { appid: '2', name: 'Windward', hidden: 0, last_played: 10 },
  { appid: '3', name: 'Secret', hidden: 1, last_played: null },
];

async function gamelist({ games = GAMES, selected = '', fetch: custom } = {}) {
  const posts = [];
  const menus = [];
  const tabs = ['all', 'recent', 'hidden'].map((f) => element({ getAttribute: () => f }));
  const byId = {
    gamelist: element({ dataset: { selected } }),
    'gamelist-items': element(),
    'library-search': element(),
  };
  const timers = [];
  const calls = [];
  const launched = [];
  const menuItems = ['launch', 'props', 'hide', 'remove', 'delete'].map((a) => element({ getAttribute: () => a }));
  const window = { location: { href: '' } };
  vm.runInNewContext(asset('app.js'), { window, document: { readyState: 'loading', addEventListener() {} } });
  window.fumeToast = () => {};
  window.fumeLaunch = (appid) => launched.push(appid);
  vm.runInNewContext(asset('gamelist.js'), {
    window,
    document: {
      readyState: 'complete',
      body: { appendChild() {} },
      addEventListener() {},
      getElementById: (id) => byId[id] ?? null,
      querySelectorAll: (s) => (s === '.fume-filter-tabs button' ? tabs : []),
      createElement: () => menus[menus.push(element({ querySelectorAll: () => menuItems, remove() {} })) - 1],
    },
    fetch: custom ?? (async (url, init) => { calls.push(url); if (init) posts.push([url, JSON.parse(init.body)]); return { json: async () => ({ success: true, games }) }; }),
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
    confirm: () => true,
  });
  await settle();
  return { window, byId, tabs, timers, calls, posts, menus, launched, menuItems, items: byId['gamelist-items'] };
}

const names = (list) => [...list].map((g) => g.name);

test('the game list escapes names, filters, searches and tells later subscribers at once', async () => {
  const { window, byId, tabs, items } = await gamelist();
  assert.ok(items.innerHTML.includes('&lt;img src=x&gt;'));
  assert.ok(!items.innerHTML.includes('<img src=x'));
  assert.ok(items.innerHTML.includes('bi-controller fume-gl-icon'));

  const seen = [];
  window.fumeLibrary.onChange((list, info) => seen.push([names(list), info.filtering]));
  assert.deepEqual(seen, [[['<img src=x>', 'Windward'], false]]);

  tabs[2].listeners.click();
  assert.deepEqual(seen.at(-1), [['Secret'], true]);
  tabs[0].listeners.click();
  byId['library-search'].listeners.input({ target: { value: 'wind' } });
  assert.deepEqual(seen.at(-1), [['Windward'], true]);
  // Windward's App ID.
  byId['library-search'].listeners.input({ target: { value: ' 2 ' } });
  assert.deepEqual(seen.at(-1), [['Windward'], true]);
});

test('the shown game is marked in the list', async () => {
  const { items } = await gamelist({ selected: '2' });
  assert.match(items.innerHTML, /<li data-appid="2" class="active">/);
  assert.equal(items.innerHTML.split('class="active"').length - 1, 1);
});

test('no games, or a failed load, leaves a message in the list', async () => {
  assert.ok((await gamelist({ games: [] })).items.innerHTML.includes('No games'));
  const failed = await gamelist({ fetch: async () => { throw new Error('down'); } });
  assert.ok(failed.items.innerHTML.includes('Failed to load.'));
  const seen = [];
  failed.window.fumeLibrary.onChange((list, info) => seen.push([list.length, info.error]));
  assert.deepEqual(seen, [[0, true]]);
});

const click = (detail) => ({ detail, preventDefault() {}, target: { closest: () => null } });

test('a click opens the game; a double click launches it instead', async () => {
  const { window, timers, launched } = await gamelist({ games: [{ appid: 'a b', name: 'A', hidden: 0, install_path: 'C:\\g' }] });
  const card = element();
  window.fumeGameEvents(card, 'a b');
  card.listeners.click(click(1));
  assert.equal(timers.at(-1).ms, 400);
  timers.at(-1).fn();
  assert.equal(window.location.href, '/?page=game&appid=a%20b');

  window.location.href = '';
  card.listeners.click(click(1));
  card.listeners.click(click(2));
  card.listeners.dblclick(click(2));
  assert.deepEqual(timers.map((t) => t.fn).slice(1), [null]);
  assert.deepEqual(launched, ['a b']);
  assert.equal(window.location.href, '');
});

test('the page of a hidden game still lists it, and its row does not reload the page', async () => {
  const { window, items, timers } = await gamelist({ selected: '3' });
  assert.match(items.innerHTML, /<li data-appid="3" class="active">/);
  assert.ok(!(await gamelist({ selected: '2' })).items.innerHTML.includes('Secret'));
  const row = element();
  window.fumeGameEvents(row, '3');
  row.listeners.click(click(1));
  assert.equal(timers.length, 0);
});

test('the menu of a hidden game offers Unhide and posts hidden: 0', async () => {
  const { window, menus, menuItems, posts } = await gamelist();
  window.fumeLibrary.contextMenu(0, 0, '3');
  assert.ok(menus.at(-1).innerHTML.includes('Unhide'));
  await menuItems[2].listeners.click();
  assert.deepEqual(JSON.parse(JSON.stringify(posts)), [['/api/game_hide.php', { appid: '3', hidden: 0 }]]);
});

for (const [act, index] of [['remove', 3], ['delete', 4]]) {
  test(`${act}: the shown game leads back to the library, another one reloads the list`, async () => {
    for (const [appid, href] of [['2', '/?page=library'], ['1', '']]) {
      const { window, menuItems, calls } = await gamelist({ selected: '2' });
      window.fumeLibrary.contextMenu(0, 0, appid);
      await menuItems[index].listeners.click();
      await settle();
      assert.equal(window.location.href, href, appid);
      assert.equal(calls.filter((u) => u.startsWith('/api/games.php')).length, href ? 1 : 2, appid);
    }
  });
}

async function library(games, info = { filtering: false, error: false }) {
  const byId = {};
  for (const id of ['library-grid', 'library-empty', 'library-recent', 'library-recent-grid']) byId[id] = element();
  const backdrops = [];
  let notify;
  const window = { fumeLibrary: { onChange: (cb) => { notify = cb; } }, fumeGameEvents() {}, fumeGameIcon: () => '<i class="fume-gl-icon"></i>', fumeBackdrop: (s) => backdrops.push(s) };
  vm.runInNewContext(asset('app.js'), { window, document: { readyState: 'loading', addEventListener() {} } });
  window.fumeBackdrop = (s) => backdrops.push(s);
  vm.runInNewContext(asset('library.js'), {
    window,
    document: { getElementById: (id) => byId[id] ?? null },
    localStorage: { getItem: () => null },
  });
  notify(games, info);
  return { byId, backdrops };
}

const played = (n) => Array.from({ length: n }, (_, i) => ({
  appid: String(i), name: 'g' + i, hidden: 0, last_played: i + 1,
  cover_url: '/c' + i, background_url: '/b' + i, background_path: 'x',
}));

test('the recent shelf holds the six last played games and sets the backdrop', async () => {
  const { byId, backdrops } = await library(played(8));
  assert.equal(byId['library-recent'].hidden, false);
  const shelf = byId['library-recent-grid'].innerHTML;
  assert.deepEqual([...shelf.matchAll(/data-appid="(\d+)"/g)].map((m) => m[1]), ['7', '6', '5', '4', '3', '2']);
  assert.match(shelf, /<i class="fume-gl-icon"><\/i>\s*<span class="fume-game-name"/);
  assert.match(shelf, /<div class="fume-game-card"[^>]*>\s*<div class="fume-tilt">\s*<div class="fume-tilt-frame">\s*<img class="fume-tilt-img"/);
  assert.deepEqual(backdrops, ['/b7']);
});

test('the shelf is hidden while filtering or when nothing was played; no art means no backdrop', async () => {
  assert.equal((await library(played(2), { filtering: true, error: false })).byId['library-recent'].hidden, true);
  const { byId, backdrops } = await library([{ appid: '1', name: 'a', hidden: 0, last_played: null }]);
  assert.equal(byId['library-recent'].hidden, true);
  assert.deepEqual(backdrops, ['']);
  assert.deepEqual((await library([{ appid: '1', name: 'a', hidden: 0, last_played: 5, background_url: '/b' }])).backdrops, ['']);
});

test('an empty or failed library shows a message', async () => {
  assert.equal((await library([])).byId['library-empty'].style.display, 'block');
  const failed = (await library([], { filtering: false, error: true })).byId;
  assert.ok(failed['library-grid'].innerHTML.includes('Failed to load.'));
  assert.equal(failed['library-empty'].style.display, 'none');
});

async function gamePage(local, players = { friends: [], lan: [] }, server = null, downloads = [], add = { success: true }) {
  const byId = { 'game-page': element({ dataset: { appid: '1001' } }), 'game-friends': element({ hidden: true }) };
  const backdrops = [];
  const posts = [];
  const toasts = [];
  const reloads = [];
  const window = { fumeLibrary: { reload: () => reloads.push(1) } };
  const fetch = async (url, init) => ({
      json: async () => {
        if (init) return posts.push([url, JSON.parse(init.body)]) && add;
        if (url.startsWith('/api/games.php')) return { success: true, games: local ? [local] : [] };
        if (url.startsWith('/api/download_progress.php')) return { downloads };
        if (url.startsWith('/api/friends_list.php')) return { success: true, ...players };
        if (server && url.startsWith('/api/store_detail.php')) return { success: true, game: server };
        return { success: false };
      },
    });
  vm.runInNewContext(asset('app.js'), { window, fetch, document: { readyState: 'loading', addEventListener() {} } });
  window.fumeBackdrop = (s) => backdrops.push(s);
  window.fumeToast = (m, type) => toasts.push([m, type]);
  vm.runInNewContext(asset('game.js'), {
    window, fetch,
    document: { getElementById: (id) => (byId[id] ??= element()) },
    setInterval() {},
  });
  await settle();
  return { byId, backdrops, posts, toasts, reloads };
}

const LOCAL = { appid: '1001', name: 'Windward', cover_url: '/c', background_url: '/b', logo_url: '/l', last_played: 1790000000, playtime_formatted: '2 h' };

test('a player in the same app is listed even when the game is named differently there', async () => {
  const { byId } = await gamePage(LOCAL, {
    friends: [],
    lan: [
      { steam_id: '3', persona_name: 'Bob', current_appid: '1001', current_game: 'App 1001' },
      { steam_id: '4', persona_name: 'Other', current_appid: '1002', current_game: 'Windward 2' },
    ],
  });
  const box = byId['game-friends'];
  assert.equal(box.hidden, false);
  assert.ok(box.innerHTML.includes('Bob'));
  assert.ok(!box.innerHTML.includes('Other'));
});

test('friends and LAN players in this game are listed, escaped', async () => {
  const { byId } = await gamePage(LOCAL, {
    friends: [
      { steam_id: '1', display_name: '<b>Ann</b>', online: true, current_game: 'Windward' },
      { steam_id: '2', display_name: 'Offline', online: false, current_game: 'Windward' },
    ],
    lan: [
      { steam_id: '1', persona_name: 'AnnAgain', current_game: 'Windward' },
      { steam_id: '3', persona_name: 'Bob', current_game: 'Windward' },
      { steam_id: '4', persona_name: 'Other', current_game: 'Elsewhere' },
    ],
  });
  const box = byId['game-friends'];
  assert.equal(box.hidden, false);
  assert.ok(box.innerHTML.includes('&lt;b&gt;Ann&lt;/b&gt;') && box.innerHTML.includes('Bob'));
  assert.ok(!/Offline|AnnAgain|Other|<b>/.test(box.innerHTML));
  assert.equal((await gamePage(LOCAL)).byId['game-friends'].hidden, true);
});

test('play stats are shown, and only cached art is used behind the page', async () => {
  const bare = await gamePage(LOCAL);
  assert.ok(bare.byId['game-stats'].innerHTML.includes('2 h'));
  assert.ok(bare.byId['game-stats'].innerHTML.includes(new Date(1790000000 * 1000).toLocaleDateString()));
  assert.equal(bare.backdrops.at(-1), '');
  assert.equal(bare.byId['game-bg']?.style.backgroundImage, undefined);
  assert.equal(bare.byId['game-logo'].src, undefined);
  assert.equal((await gamePage({ ...LOCAL, cover_path: 'x' })).backdrops.at(-1), '/c');
  const full = await gamePage({ ...LOCAL, cover_path: 'x', background_path: 'x', logo_path: 'x' });
  assert.equal(full.backdrops.at(-1), '/b');
  assert.equal(full.byId['game-bg'].style.backgroundImage, 'url("/b")');
  assert.equal(full.byId['game-logo'].src, '/l');
});

test('a game with an icon shows it before its name', () => {
  const src = asset('gamelist.js');
  assert.ok(src.indexOf('${icon(g)}') < src.indexOf('<span>${window.fumeEscape(g.name)}</span>'));
  assert.ok(src.includes('src="${window.fumeEscape(g.icon_url)}"'));
});

test('an installed game offers Update only when one is due', async () => {
  const actions = async (extra) => (await gamePage({ ...LOCAL, ...extra })).byId['game-actions'].innerHTML;
  assert.ok(!(await actions({ update_available: 0, incomplete: 0 })).includes('btn-update'));
  assert.match(await actions({ update_available: 1 }), /id="btn-update"[\s\S]*Update/);
  assert.match(await actions({ incomplete: 1 }), /id="btn-update"[\s\S]*Resume update/);
});

test('the game page shows each genre on its own, also from the cached copy', async () => {
  const meta = (await gamePage({ ...LOCAL, genre: 'Action; RPG, Indie' })).byId['game-meta'].innerHTML;
  assert.equal(meta.split('bi-tag').length - 1, 3);
  assert.ok(!meta.includes('Action;'));
});

const BROKEN = { appid: '9', name: 'Broken', hidden: 0, last_played: 5, install_path: 'C:\\g\\broken', exe_missing: true };
const REMOVED = { appid: '7', name: 'Removed', hidden: 0, last_played: 4, install_path: '', exe_missing: true };
const FINE = { appid: '8', name: 'Fine', hidden: 0, install_path: 'C:\\g\\fine', exe_missing: false };

test('an installed game without its executable says missing files and has Play disabled in the library', async () => {
  const { byId } = await library([BROKEN, FINE]);
  const cards = byId['library-grid'].innerHTML.split('class="fume-game-card"').slice(1);
  assert.match(cards[0], /data-action="launch" disabled title="Game executable not found"/);
  assert.match(cards[0], /<span class="fume-status-badge error">missing files<\/span>/);
  assert.doesNotMatch(cards[0], /not installed|files missing/);
  assert.doesNotMatch(cards[1], /disabled|fume-status-badge/);
  assert.match(byId['library-recent-grid'].innerHTML, /data-action="launch" disabled/);
});

test('a game that was uninstalled says not installed, never missing', async () => {
  const { byId } = await library([REMOVED, FINE]);
  const [card] = byId['library-grid'].innerHTML.split('class="fume-game-card"').slice(1);
  assert.match(card, /data-action="launch" disabled title="Not installed"/);
  assert.match(card, /<span class="fume-status-badge">not installed<\/span>/);
  assert.doesNotMatch(card, /missing|not found|error/i);
  assert.doesNotMatch(byId['library-recent-grid'].innerHTML, /missing|not found/i);
});

test('a game without its executable cannot be launched from the list or its menu', async () => {
  for (const [game, title] of [[BROKEN, 'Game executable not found'], [REMOVED, 'Not installed']]) {
    const { window, launched, menus, menuItems } = await gamelist({ games: [game] });
    const row = element();
    window.fumeGameEvents(row, game.appid);
    row.listeners.dblclick(click(2));
    window.fumeLibrary.contextMenu(0, 0, game.appid);
    assert.match(menus.at(-1).innerHTML, new RegExp('class="fume-ctxitem disabled" data-act="launch" title="' + title + '"'));
    await menuItems[0].listeners.click();
    assert.deepEqual(launched, [], title);
  }
});

test('the menu of a game that was uninstalled never mentions missing files', async () => {
  const { window, menus } = await gamelist({ games: [REMOVED, FINE] });
  window.fumeLibrary.contextMenu(0, 0, '7');
  assert.doesNotMatch(menus.at(-1).innerHTML, /missing|not found/i);
  window.fumeLibrary.contextMenu(0, 0, '8');
  assert.doesNotMatch(menus.at(-1).innerHTML, /disabled" data-act="launch"|data-act="launch" title/);
});

test('the game page disables Play and every launch option without the executable', async () => {
  const { byId } = await gamePage({ ...LOCAL, exe_missing: true });
  const actions = byId['game-actions'].innerHTML;
  assert.match(actions, /id="btn-play" disabled/);
  assert.ok(actions.includes('executable was not found'));
  assert.doesNotMatch((await gamePage({ ...LOCAL, from_build: true })).byId['game-actions'].innerHTML, /disabled|not found/);
});

test('the game page shows cached screenshots, else the server\'s, and hides the gallery without any', async () => {
  const box = async (local, server) => (await gamePage(local, undefined, server)).byId['game-screenshots'];
  const server = { screenshot1_url: 'http://s/1.png', screenshot4_url: 'http://s/"4.png' };

  const cached = await box({ ...LOCAL, screenshots: ['/shot1'] }, server);
  assert.equal(cached.hidden, false);
  assert.ok(cached.innerHTML.includes('src="/shot1"') && !cached.innerHTML.includes('http://s/'));

  const remote = await box(LOCAL, server);
  assert.deepEqual([...remote.innerHTML.matchAll(/src="([^"]*)"/g)].map((m) => m[1]), ['http://s/1.png', 'http://s/&quot;4.png']);

  assert.equal((await box(LOCAL)).hidden, true);
});

test('without screenshots or trailers the description takes the column beside the cover', async () => {
  const beside = async (server) => {
    const { byId } = await gamePage(LOCAL, undefined, server);
    return byId['game-description'].classList.contains('beside');
  };
  assert.equal(await beside(), true);
  assert.equal(await beside({ screenshot1_url: 'http://s/1.png' }), false);
  assert.equal(await beside({ trailer_url: 'http://s/trailer.mp4' }), false);
});

test('the game page shows the server\'s trailer and hides the section without one', async () => {
  const { byId } = await gamePage(LOCAL, undefined, { trailer_url: 'http://s/trailer.mp4' });
  assert.equal(byId['game-trailer'].hidden, false);
  assert.equal(byId['game-trailer-video'].src, 'http://s/trailer.mp4');
  assert.equal((await gamePage(LOCAL)).byId['game-trailer'].hidden, true);
});

test('the game page carousel lists the trailer first and shows the picked item large', async () => {
  const { byId } = await gamePage({ ...LOCAL, screenshots: ['/shot1', '/shot2'] }, undefined, { trailer_url: 'http://s/trailer.mp4' });
  const strip = byId['game-screenshots'];
  assert.match(strip.innerHTML, /^<button[^>]*fume-shot-video[\s\S]*src="\/shot1"[\s\S]*src="\/shot2"/);
  assert.equal(byId['game-trailer'].hidden, false);
  assert.equal(byId['game-stage-shot'].hidden, true);
  const pick = (i) => strip.onclick({ target: { closest: () => ({ dataset: { i: String(i) } }) } });
  pick(2);
  assert.equal(byId['game-trailer'].hidden, true);
  assert.equal(byId['game-stage-img'].src, '/shot2');
  byId['game-strip-next'].onclick();
  assert.equal(byId['game-trailer'].hidden, false);
  byId['game-strip-prev'].onclick();
  assert.equal(byId['game-stage-img'].src, '/shot2');
});

test('the game page does not offer a download that is already under way', async () => {
  const actions = async (local, status, appid = '1001') =>
    (await gamePage(local, undefined, { file_size: 1 }, [{ appid, status }])).byId;
  const absent = { ...LOCAL, install_path: '' };
  for (const status of ['queued', 'downloading', 'extracting', 'paused']) {
    assert.equal((await actions(absent, status))['btn-download'].disabled, true, status);
  }
  assert.ok(!(await actions(absent, 'error'))['btn-download'].disabled);
  assert.ok(!(await actions(absent, 'downloading', '2'))['btn-download'].disabled);
  assert.equal((await actions({ ...LOCAL, update_available: 1 }, 'downloading'))['btn-update'].disabled, true);
});

test('the game page shows this download\'s progress and a button to the game being installed', async () => {
  const bar = async (rows) => (await gamePage(LOCAL, undefined, undefined, rows)).byId['game-download'];
  const mine = await bar([{ appid: '1001', status: 'queued', pct: 0 }, { appid: '2', name: '<Other>', status: 'downloading', pct: 45 }]);
  assert.equal(mine.hidden, false);
  assert.match(mine.innerHTML, /href="\/\?page=downloads"[\s\S]*Queued/);
  assert.match(mine.innerHTML, /appid=2"[\s\S]*&lt;Other&gt;[\s\S]*45%[\s\S]*width:45%/);
  assert.equal((await bar([{ appid: '2', status: 'queued' }])).hidden, true);
});

test('the game page offers Add to library beside Download, and In library once the game is in the library', async () => {
  const server = { file_size: 1 };
  const bare = (await gamePage(null, undefined, server)).byId['game-actions'].innerHTML;
  assert.match(bare, /id="btn-download"[\s\S]*<button class="fume-btn fume-icon-btn" id="btn-add-library" title="Add to library" aria-label="Add to library"><i class="bi bi-bookmark-plus"><\/i><\/button>/);
  const listed = (await gamePage({ ...LOCAL, install_path: '' }, undefined, server)).byId['game-actions'].innerHTML;
  assert.match(listed, /id="btn-download"[\s\S]*<button class="fume-btn fume-icon-btn" id="btn-add-library" disabled title="In library" aria-label="In library"><i class="bi bi-bookmark-check"><\/i><\/button>/);
  const installed = (await gamePage(LOCAL, undefined, server)).byId['game-actions'].innerHTML;
  assert.doesNotMatch(installed, /btn-add-library|btn-download/);
  assert.doesNotMatch((await gamePage(null, undefined, {})).byId['game-actions'].innerHTML, /btn-add-library/);
});

test('Add to library on the game page adds the game, turns into In library and refreshes the game list', async () => {
  const { byId, posts, toasts, reloads } = await gamePage(null, undefined, { file_size: 1 });
  byId['btn-add-library'].listeners.click();
  assert.equal(byId['btn-add-library'].disabled, true);
  await settle();
  assert.deepEqual(posts, [['/api/game_add.php', { appid: '1001' }]]);
  assert.deepEqual(toasts, [['Added to library', 'success']]);
  assert.equal(reloads.length, 1);
  assert.match(byId['game-actions'].innerHTML, /id="btn-add-library" disabled title="In library" aria-label="In library"><i class="bi bi-bookmark-check"><\/i><\/button>/);
  assert.match(byId['game-actions'].innerHTML, /id="btn-download"/);
});

test('a failed Add to library on the game page keeps the button and says why', async () => {
  const { byId, toasts, reloads } = await gamePage(null, undefined, { file_size: 1 }, [], { success: false, error: 'Server unreachable' });
  byId['btn-add-library'].listeners.click();
  await settle();
  assert.deepEqual(toasts, [['Server unreachable', 'error']]);
  assert.equal(reloads.length, 0);
  assert.equal(byId['btn-add-library'].disabled, false);
  assert.match(byId['game-actions'].innerHTML, /Add to library/);
});

test('Add to library is off while this game is being downloaded', async () => {
  const { byId } = await gamePage(null, undefined, { file_size: 1 }, [{ appid: '1001', status: 'downloading' }]);
  assert.equal(byId['btn-add-library'].disabled, true);
});

test('the game page cover gets the cached depth picture, else the server one', async () => {
  const cover = async (local, server) => (await gamePage(local, undefined, server)).byId['game-cover'].dataset.depth;
  assert.equal(await cover({ ...LOCAL, depth_url: '/d' }, { depth_url: '/s' }), '/d');
  assert.equal(await cover(LOCAL, { depth_url: '/s' }), '/s');
  assert.equal(await cover(LOCAL), undefined);
});
