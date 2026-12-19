'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const asset = (f) => fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', f), 'utf8');

function banner(news, seen) {
  const store = new Map(seen ? [['fume_news_seen_ts', String(seen)]] : []);
  const element = () => ({ style: { display: 'none' }, listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } });
  const byId = { 'news-banner': element(), 'news-banner-content': element(), 'btn-news-close': element(), 'btn-news-toggle': element() };
  const window = { fumeNewsCache: news };
  const context = {
    window,
    document: { getElementById: (id) => byId[id] ?? null, querySelectorAll: () => [], readyState: 'complete', addEventListener() {} },
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
  };
  vm.runInNewContext(asset('app.js'), { window, document: { readyState: 'loading', addEventListener() {} } });
  vm.runInNewContext(asset('library.js'), context);
  return { byId, store };
}

const NEWS = [{ title: 'Hello', body: 'b', created_at: 1790000000 }];

test('news banner shows unseen news with its date and remembers when closed', () => {
  const { byId, store } = banner(NEWS);
  assert.equal(byId['news-banner'].style.display, '');
  assert.ok(byId['news-banner-content'].innerHTML.includes(new Date(1790000000 * 1000).toLocaleDateString()));
  byId['btn-news-close'].listeners.click();
  assert.equal(store.get('fume_news_seen_ts'), '1790000000');
  assert.equal(banner(NEWS, 1790000000).byId['news-banner'].style.display, 'none');
});

test('the launch picker does not promise to minimize to tray', () => {
  assert.doesNotMatch(asset('game.js'), /minimizes FUME/i);
});
