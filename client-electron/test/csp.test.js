'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { mk } = require('./helpers/harness');
const { CASES, customize } = require('../scripts/lib/page-cases');
const { CSP } = require('../core/protocol');
const { NONCE } = require('../core/nonce');

const HANDLER_RE = /\son[a-z]+\s*=\s*\\?["'`]/i;
const EXTRA = ['page=chat&with=123&name=x', 'page=chat&popup=1', 'page=friends&popup=1', 'page=notifications&popup=1', 'page=game&appid=1001&popup=1'];
const AUTH = ['page=login', 'page=register'];

test('CSP: scripts need the per-process nonce, no unsafe-inline', () => {
  const directive = CSP.split('; ').find((d) => d.startsWith('script-src '));
  assert.equal(directive, `script-src 'self' 'nonce-${NONCE}'`);
  assert.ok(NONCE.length >= 20);
});

test('no page renders an inline handler or an inline script without the nonce', async () => {
  const { db, call } = mk();
  customize(db);
  db.prepare("INSERT INTO downloads (appid, game_name, status, finished_at) VALUES ('1001', 'G', 'complete', 1)").run();
  let inline = 0;
  for (const qs of [...CASES.map((c) => c[1]), ...EXTRA, ...AUTH]) {
    const res = await call('GET', '/?' + qs);
    const page = await res.text();
    assert.ok(res.headers.get('content-security-policy').includes(`'nonce-${NONCE}'`), qs);
    assert.doesNotMatch(page, HANDLER_RE, qs);
    assert.doesNotMatch(page, /javascript:/i, qs);
    for (const [tag] of page.matchAll(/<script\b[^>]*>/gi)) {
      if (/\ssrc="\/assets\//.test(tag)) continue;
      assert.equal(tag, `<script nonce="${NONCE}">`, qs);
      inline++;
    }
  }
  assert.ok(inline > 20, 'the scan saw the inline scripts');
});

test('no client script builds markup with inline handlers or script tags', () => {
  const dir = path.join(__dirname, '..', 'www', 'assets', 'js');
  for (const f of fs.readdirSync(dir)) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.doesNotMatch(src, HANDLER_RE, f);
    assert.doesNotMatch(src, /<script\b/i, f);
  }
});

test('every element a page script binds by id exists in that page', async () => {
  const { call } = mk();
  const page = async (slug) => (await call('GET', '/?page=' + slug)).text();
  for (const id of ['wc-min', 'wc-max', 'wc-close']) assert.ok((await page('library')).includes(`id="${id}"`), id);
  assert.ok((await page('console')).includes('id="console-clear"'));
  assert.ok((await page('chat')).includes('id="btn-send-invite"'));
  const game = await page('game&appid=1001');
  for (const id of ['cmd-popup-close', 'cmd-popup-cancel']) assert.ok(game.includes(`id="${id}"`), id);
});
