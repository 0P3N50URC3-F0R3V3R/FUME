'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { mk } = require('./helpers/harness');

const asset = (f) => fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', f), 'utf8');
const settle = () => new Promise((r) => setImmediate(r));

test('the store page has the search, the offline banner, the featured banner, the filters and the grid', async () => {
  const text = await (await mk().call('GET', '/?page=store')).text();
  for (const id of ['store-search', 'store-offline', 'store-featured', 'store-genre', 'store-collection', 'store-grid']) {
    assert.equal(text.split(`id="${id}"`).length - 1, 1, id);
  }
  assert.match(text, /id="store-featured"[^>]* hidden/);
});

function element(extra = {}) {
  return {
    innerHTML: '', hidden: false, style: {}, listeners: {},
    addEventListener(t, fn) { this.listeners[t] = fn; },
    focus(o) { this.focused = (this.focused || 0) + 1; this.focusArgs = o; },
    querySelectorAll: () => [],
    ...extra,
  };
}

// The cards of the grid as the store script finds them: one stub per card in what it last wrote.
function cardStubs(grid) {
  const made = [];
  grid.querySelectorAll = (sel) => {
    if (sel !== '.fume-game-card') return [];
    made.length = 0;
    for (const html of grid.innerHTML.split('class="fume-game-card"').slice(1)) {
      const buttons = {};
      made.push({
        listeners: {}, buttons, html,
        getAttribute: () => /data-appid="([^"]*)"/.exec(html)[1],
        addEventListener(t, fn) { this.listeners[t] = fn; },
        querySelector: (s) => { const a = /data-action="(\w+)"/.exec(s)[1]; return html.includes(`data-action="${a}"`) ? (buttons[a] ??= element()) : null; },
      });
    }
    return made;
  };
  return made;
}

async function store(games, online = true, _unused = {}, { library = [], add = { success: true }, back = null } = {}) {
  const byId = {
    'store-grid': element(),
    'store-offline': element(),
    'store-search': element(),
    'store-genre': element({ value: '' }),
    'store-collection': element({ value: '' }),
    'store-featured': element({ hidden: true }),
    'store-pager': element(),
  };
  const kept = {};
  const scrolls = [];
  const window = {
    location: { href: '' },
    sessionStorage: { getItem: (k) => kept[k] ?? null, setItem: (k, v) => { kept[k] = v; } },
    performance: { getEntriesByType: () => [{ type: back ? 'back_forward' : 'navigate' }] },
  };
  if (back) kept['fume.storeState'] = JSON.stringify(back);
  const posts = [];
  const fetch = async (url, init) => {
    if (library === null && url === '/api/games.php?show_hidden=1') throw new Error('down');
    if (init) posts.push([url, JSON.parse(init.body)]);
    return { json: async () => (init ? add : url === '/api/store_list.php' ? { online, games } : url === '/api/games.php?show_hidden=1' ? { success: true, games: library } : { games: [] }) };
  };
  vm.runInNewContext(asset('app.js'), { window, fetch, document: { readyState: 'loading', addEventListener() {} } });
  const backdrops = [];
  const toasts = [];
  window.fumeBackdrop = (s) => backdrops.push(s);
  window.fumeToast = (m, type) => toasts.push([m, type]);
  const keys = {};
  vm.runInNewContext(asset('store.js'), {
    window, fetch,
    document: { readyState: 'complete', getElementById: (id) => byId[id] ?? null, addEventListener(t, fn) { keys[t] = fn; } },
  });
  const box = { _top: 340, get scrollTop() { return this._top; }, set scrollTop(v) { this._top = v; scrolls.push(v); } };
  byId['store-grid'].closest = (sel) => (sel === '.fume-content' ? box : null);
  const cards = cardStubs(byId['store-grid']);
  await settle();
  return { byId, backdrops, window, posts, toasts, cards, keys, kept, scrolls };
}

const ART = 'http://x.invalid/a"b.jpg';
const GAME = { appid: '1', name: 'A<b>', background_url: ART, genre: 'RPG', size_formatted: '2 GB' };

test('the first game with art is featured and behind the page, with its name escaped', async () => {
  const { byId, backdrops, window } = await store([{ appid: '0', name: 'No art' }, GAME]);
  const featured = byId['store-featured'];
  assert.equal(featured.hidden, false);
  assert.ok(featured.innerHTML.includes('A&lt;b&gt;') && !featured.innerHTML.includes('<b>'));
  assert.ok(featured.innerHTML.includes('RPG') && featured.innerHTML.includes('2 GB'));
  assert.equal(featured.style.backgroundImage, 'url(' + JSON.stringify(ART) + ')');
  assert.equal(backdrops.at(-1), ART);
  featured.listeners.click();
  assert.equal(window.location.href, '/?page=game&appid=1');

  const grid = byId['store-grid'].innerHTML;
  assert.ok(grid.includes('A&lt;b&gt;') && !grid.includes('<b>'));
  assert.match(grid, /<div class="fume-game-card"[^>]*>\s*<div class="fume-tilt">\s*<div class="fume-tilt-frame">\s*<img class="fume-tilt-img"/);
});

test('the banner follows the filtered list and is hidden without art', async () => {
  const { byId, backdrops } = await store([GAME, { appid: '2', name: 'Plain' }]);
  byId['store-search'].listeners.input({ target: { value: 'plain' } });
  assert.equal(byId['store-featured'].hidden, true);
  assert.equal(backdrops.at(-1), '');
  assert.equal((await store([{ appid: '2', name: 'Plain' }])).byId['store-featured'].hidden, true);
});

test('offline shows the offline banner and no featured game', async () => {
  const { byId } = await store([], false);
  assert.equal(byId['store-offline'].style.display, 'block');
  assert.ok(byId['store-grid'].innerHTML.includes('Server offline'));
  assert.equal(byId['store-featured'].hidden, true);
});

test('searching an empty store keeps its offline or empty message', async () => {
  for (const [online, message] of [[false, 'Server offline'], [true, 'No games in depot.']]) {
    const { byId } = await store([], online);
    byId['store-search'].listeners.input({ target: { value: 'x' } });
    assert.ok(byId['store-grid'].innerHTML.includes(message), message);
  }
});

const options = (select) => [...select.innerHTML.matchAll(/value="([^"]*)"/g)].map((m) => m[1]);
const cardNames = (byId) => [...byId['store-grid'].innerHTML.matchAll(/class="fume-game-name" title="([^"]*)"/g)].map((m) => m[1]);
const pick = (select, value) => { select.value = value; select.listeners.change(); };

test('the genre list holds single genres and a game shows under each of its genres', async () => {
  const games = [
    { appid: '1', name: 'Both', genre: 'Action; RPG' },
    { appid: '2', name: 'OldStyle', genre: 'rpg, Indie' },
    { appid: '3', name: 'Shooter', genre: 'Action' },
  ];
  const { byId } = await store(games);
  const genre = byId['store-genre'];
  assert.deepEqual(options(genre), ['all', 'action', 'indie', 'rpg']);
  pick(genre, 'rpg');
  assert.deepEqual(cardNames(byId), ['Both', 'OldStyle']);
  pick(genre, 'action');
  assert.deepEqual(cardNames(byId), ['Both', 'Shooter']);
  pick(genre, 'indie');
  assert.deepEqual(cardNames(byId), ['OldStyle']);
});

const SETS = [
  { appid: '1', name: 'Alpha', genre: 'RPG', collection: 'Saga' },
  { appid: '2', name: 'Beta', genre: 'Action', collection: ' saga ' },
  { appid: '3', name: 'Gamma', genre: 'RPG', collection: '<i>"' },
  { appid: '4', name: 'Delta', genre: 'RPG', collection: '' },
];

test('a picked collection overrides search and genre, and Off brings them back', async () => {
  const { byId } = await store(SETS);
  const [search, genre, collection] = ['store-search', 'store-genre', 'store-collection'].map((id) => byId[id]);
  assert.deepEqual(options(collection), ['', '&lt;i&gt;&quot;', 'saga']);
  pick(genre, 'rpg');
  search.listeners.input({ target: { value: 'alp' } });
  assert.deepEqual(cardNames(byId), ['Alpha']);
  pick(collection, 'saga');
  assert.deepEqual(cardNames(byId), ['Alpha', 'Beta']);
  assert.equal(search.disabled, true);
  assert.equal(genre.disabled, true);
  pick(collection, '');
  assert.deepEqual(cardNames(byId), ['Alpha']);
  assert.equal(search.disabled, false);
  assert.equal(genre.disabled, false);
});

test('with no collections the collection list is greyed out', async () => {
  const { byId } = await store([{ appid: '1', name: 'A' }]);
  assert.equal(byId['store-collection'].disabled, true);
});

test('coming back from a game keeps the picked collection', async () => {
  const { byId } = await store(SETS, true, {}, { back: { page: 0, query: 'gam', genre: 'all', collection: 'saga', y: 0 } });
  assert.equal(byId['store-collection'].value, 'saga');
  assert.deepEqual(cardNames(byId), ['Alpha', 'Beta']);
});

test('the search finds a game by name or by App ID', async () => {
  const { byId } = await store([{ appid: '620', name: 'Portal 2' }, { appid: '70', name: 'Half-Life' }]);
  for (const [query, found] of [['620', ['Portal 2']], [' 70 ', ['Half-Life']], ['half', ['Half-Life']]]) {
    byId['store-search'].listeners.input({ target: { value: query } });
    assert.deepEqual(cardNames(byId), found, query);
  }
});

test('the banner names each genre once', async () => {
  const { byId } = await store([{ ...GAME, genre: 'RPG; Action,rpg;' }]);
  assert.ok(byId['store-featured'].innerHTML.includes('<p>RPG, Action &middot; 2 GB</p>'));
});

test('a page holds 36 covers and loads them all at once', async () => {
  const games = Array.from({ length: 40 }, (_, i) => ({ appid: String(i), name: 'G' + i }));
  const html = (await store(games)).byId['store-grid'].innerHTML;
  assert.equal(html.match(/class="fume-game-card"/g).length, 36);
  assert.ok(!html.includes('loading="lazy"') && !html.includes('decoding="async"'));
});

const LIBRARY = [
  { appid: 'b', install_path: '', exe_path: 'C:\\g\\b.exe', hidden: 0 },
  { appid: 'c', install_path: 'C:\\g\\c', exe_path: 'C:\\g\\c\\c.exe', hidden: 0 },
  { appid: 'd', install_path: '', exe_path: '', hidden: 1 },
];
const SHOP = ['a', 'b', 'c', 'd'].map((appid) => ({ appid, name: 'G' + appid }));

test('a game offers Add to library until it is in the library, then a disabled In library; an installed one stays Installed', async () => {
  const { cards, byId } = await store(SHOP, true, {}, { library: LIBRARY });
  const html = Object.fromEntries(cards.map((c) => [c.getAttribute(), c.html]));
  assert.match(html.a, /data-action="detail"[\s\S]*<button class="fume-btn fume-icon-btn" data-action="add" title="Add to library" aria-label="Add to library"><i class="bi bi-bookmark-plus"><\/i><\/button>/);
  assert.doesNotMatch(html.a, /In library|disabled/);
  for (const appid of ['b', 'd']) {
    assert.match(html[appid], /data-action="detail"[\s\S]*<button class="fume-btn fume-icon-btn" disabled title="In library" aria-label="In library"><i class="bi bi-bookmark-check"><\/i><\/button>/, appid);
    assert.doesNotMatch(html[appid], /<\/i> In library/, 'icon only, the words live in the tooltip');
    assert.doesNotMatch(html[appid], /data-action="add"|>Installed</, appid);
  }
  assert.match(html.c, /<button class="fume-btn" style="opacity:.7" disabled><i class="bi bi-check-circle"><\/i> Installed<\/button>/);
  assert.doesNotMatch(html.c, /data-action|In library|Add to library/);
  assert.equal(byId['store-grid'].innerHTML.split('data-action="add"').length - 1, 1);
});

test('Add to library adds the game without opening it, and the button turns into In library, also after searching', async () => {
  const { cards, byId, window, posts, toasts } = await store(SHOP, true, {}, { library: LIBRARY });
  const card = cards.find((c) => c.getAttribute() === 'a');
  let stopped = 0;
  card.buttons.add.listeners.click({ stopPropagation: () => { stopped++; } });
  assert.equal(card.buttons.add.disabled, true, 'no second click while the request runs');
  await settle();
  assert.deepEqual(posts, [['/api/game_add.php', { appid: 'a' }]]);
  assert.equal(stopped, 1);
  assert.equal(window.location.href, '');
  assert.deepEqual(toasts, [['Added to library', 'success']]);
  const shown = () => cards.find((c) => c.getAttribute() === 'a').html;
  assert.match(shown(), /<button class="fume-btn fume-icon-btn" disabled title="In library" aria-label="In library"><i class="bi bi-bookmark-check"><\/i><\/button>/);
  assert.doesNotMatch(shown(), /data-action="add"/);

  byId['store-search'].listeners.input({ target: { value: 'Ga' } });
  assert.match(shown(), /In library/);
});

test('a failed add leaves the button usable, says why and does not mark the game', async () => {
  const { cards, posts, toasts } = await store(SHOP, true, {}, { library: LIBRARY, add: { success: false, error: 'Server unreachable' } });
  const card = cards.find((c) => c.getAttribute() === 'a');
  card.buttons.add.listeners.click({ stopPropagation() {} });
  await settle();
  assert.equal(posts.length, 1);
  assert.deepEqual(toasts, [['Server unreachable', 'error']]);
  assert.equal(card.buttons.add.disabled, false);
  assert.match(cards.find((c) => c.getAttribute() === 'a').html, /Add to library/);
});

test('the store still lists games when the library cannot be read', async () => {
  const { cards } = await store(SHOP, true, {}, { library: null });
  assert.equal(cards.length, 4);
  assert.ok(cards.every((c) => c.html.includes('data-action="add"')));
});

test('the search bar sits next to the ordering, and has the focus without scrolling the page', async () => {
  const text = await (await mk().call('GET', '/?page=store')).text();
  assert.match(text, /<select id="store-sort"[\s\S]*?<\/select>\s*<div class="fume-store-search">\s*<i class="bi bi-search"><\/i>\s*<input[^>]*id="store-search"/);
  assert.doesNotMatch(text, /fume-page-tools|autofocus/);
  const { byId } = await store([GAME]);
  assert.equal(byId['store-search'].focused, 1);
  assert.equal(byId['store-search'].focusArgs.preventScroll, true);
});

const many = (n) => Array.from({ length: n }, (_, i) => ({ appid: String(i + 1), name: 'Game ' + String(i + 1).padStart(3, '0') }));
const keyEvent = (key, target, extra = {}) => ({ key, target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra });
const pageText = (byId) => /Page (\d+) of (\d+)/.exec(byId['store-pager'].innerHTML)?.slice(1).map(Number);

test('Left and Right flip the Black Market page, Up goes to the first page and Down to the last', async () => {
  const { byId, keys } = await store(many(80));
  const body = { tagName: 'BODY' };
  assert.deepEqual(pageText(byId), [1, 3]);
  keys.keydown(keyEvent('ArrowRight', body));
  assert.deepEqual(pageText(byId), [2, 3]);
  keys.keydown(keyEvent('ArrowRight', body));
  keys.keydown(keyEvent('ArrowRight', body));
  assert.deepEqual(pageText(byId), [3, 3], 'stops at the last page');
  keys.keydown(keyEvent('ArrowLeft', body));
  assert.deepEqual(pageText(byId), [2, 3]);
  keys.keydown(keyEvent('ArrowUp', body));
  assert.deepEqual(pageText(byId), [1, 3]);
  keys.keydown(keyEvent('ArrowLeft', body));
  assert.deepEqual(pageText(byId), [1, 3], 'stops at the first page');
  const down = keyEvent('ArrowDown', body);
  keys.keydown(down);
  assert.deepEqual(pageText(byId), [3, 3]);
  assert.equal(down.defaultPrevented, true);
});

test('the arrows work while the search box has the focus, until the caret has somewhere to go', async () => {
  const { byId, keys } = await store(many(80));
  const box = byId['store-search'];
  Object.assign(box, { tagName: 'INPUT', value: '', selectionStart: 0, selectionEnd: 0 });
  keys.keydown(keyEvent('ArrowRight', box));
  assert.deepEqual(pageText(byId), [2, 3], 'empty box: the arrows are free');
  Object.assign(box, { value: 'game', selectionStart: 2, selectionEnd: 2 });
  const left = keyEvent('ArrowLeft', box);
  keys.keydown(left);
  keys.keydown(keyEvent('ArrowRight', box));
  assert.deepEqual(pageText(byId), [2, 3], 'caret in the middle: Left and Right move the caret');
  assert.equal(left.defaultPrevented, false);
  Object.assign(box, { selectionStart: 4, selectionEnd: 4 });
  keys.keydown(keyEvent('ArrowRight', box));
  assert.deepEqual(pageText(byId), [3, 3], 'caret at the end: Right flips the page');
  Object.assign(box, { selectionStart: 0, selectionEnd: 0 });
  keys.keydown(keyEvent('ArrowLeft', box));
  assert.deepEqual(pageText(byId), [2, 3], 'caret at the start: Left flips back');
  keys.keydown(keyEvent('ArrowUp', box));
  assert.deepEqual(pageText(byId), [1, 3], 'Up and Down always jump');
});

test('the arrows leave other fields, modifier keys and a single page alone', async () => {
  const { byId, keys } = await store(many(80));
  keys.keydown(keyEvent('ArrowRight', { tagName: 'SELECT' }));
  keys.keydown(keyEvent('ArrowRight', { tagName: 'TEXTAREA' }));
  keys.keydown(keyEvent('ArrowRight', { tagName: 'DIV', isContentEditable: true }));
  keys.keydown(keyEvent('ArrowRight', { tagName: 'BODY' }, { altKey: true }));
  keys.keydown(keyEvent('ArrowRight', { tagName: 'BODY' }, { ctrlKey: true }));
  keys.keydown(keyEvent('ArrowRight', { tagName: 'BODY' }, { defaultPrevented: true }));
  assert.deepEqual(pageText(byId), [1, 3]);
  const one = await store(many(5));
  const down = keyEvent('ArrowDown', { tagName: 'BODY' });
  one.keys.keydown(down);
  assert.equal(down.defaultPrevented, false, 'one page: Down still scrolls the page');
});

test('a long game name stays inside its card instead of running over the next one', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'css', 'style.css'), 'utf8');
  assert.match(css, /\.fume-cards \.fume-game-name\s*\{[^}]*max-width:\s*100%/);
  assert.match(css, /\.fume-cards \.fume-game-info\s*\{[^}]*min-width:\s*0/);
  assert.match(css, /\.fume-game-name\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap/);
});

test('coming back from a game returns to the same page, search, genre and scroll; a fresh visit starts at the top', async () => {
  const games = many(80).map((g, i) => ({ ...g, genre: i % 2 ? 'RPG' : 'Action' }));
  const first = await store(games);
  first.keys.keydown(keyEvent('ArrowRight', { tagName: 'BODY' }));
  assert.deepEqual(JSON.parse(first.kept['fume.storeState']), { page: 1, query: '', genre: 'all', collection: '', y: 340 });

  const back = await store(games, true, {}, { back: { page: 1, query: 'game', genre: 'rpg', y: 900 } });
  assert.equal(back.byId['store-search'].value, 'game');
  assert.deepEqual(pageText(back.byId), [2, 2]);
  assert.match(back.byId['store-grid'].innerHTML, /Game 0[4-8]\d|Game 0\d[02468]/);
  assert.deepEqual(back.scrolls, [900]);

  const fresh = await store(games);
  assert.deepEqual(pageText(fresh.byId), [1, 3]);
  assert.deepEqual(fresh.scrolls, []);
});

test('a status that asks for a sign-in shows that banner instead of the offline one', async () => {
  const handlers = {};
  const byId = { 'store-grid': element(), 'store-offline': element(), 'store-signin': element({ style: { display: 'none' } }), 'store-search': element(), 'store-genre': element(), 'store-collection': element() };
  const window = { fumeStoreCache: [], fumeWS: { on: (t, fn) => { handlers[t] = fn; }, send() {} }, sessionStorage: { getItem: () => null, setItem() {} } };
  vm.runInNewContext(asset('store.js'), { window, document: { readyState: 'complete', getElementById: (id) => byId[id] ?? null, addEventListener() {} } });
  await settle();
  handlers.status({ online: false, sign_in: true });
  assert.equal(byId['store-signin'].style.display, 'block');
  assert.equal(byId['store-offline'].style.display, 'none');
  assert.match(byId['store-grid'].innerHTML, /This server needs a sign-in\./);
  handlers.status({ online: true });
  assert.equal(byId['store-signin'].style.display, 'none');
});
