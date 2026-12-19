'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CHAT_JS = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'chat.js'), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));

function chatPage({ send } = {}) {
  const subs = {};
  const posts = [];
  const element = (extra = {}) => ({
    children: [], dataset: {}, style: {}, listeners: {}, value: '', disabled: false,
    classList: { add() {}, remove() {} },
    addEventListener(t, fn) { this.listeners[t] = fn; },
    appendChild(c) { this.children.push(c); },
    querySelector: () => null,
    focus() {},
    ...extra,
  });
  const contact = element({ getAttribute: (n) => ({ 'data-sid': '42', 'data-name': 'Pal' })[n] });
  const ids = new Map();
  const byId = (id) => ids.get(id) ?? ids.set(id, element()).get(id);
  const document = {
    hidden: false,
    hasFocus: () => true,
    querySelectorAll: () => [contact],
    getElementById: byId,
    createElement: () => element(),
    addEventListener() {},
    body: { getAttribute: () => 'me', dataset: {} },
  };
  const window = { fume: { on: (t, cb) => { subs[t] = cb; }, send() {} }, fumeEscape: String, fumeToast() {} };
  const fetch = async (url, init) => {
    if (url.startsWith('/api/chat_send')) return { ok: true, json: () => send(subs) };
    if (url.startsWith('/api/chat_unread')) posts.push(init?.method);
    return { ok: true, json: async () => ({ messages: [] }) };
  };
  vm.runInNewContext(CHAT_JS, { window, document, fetch, FormData: class {} });
  contact.listeners.click();
  return { subs, posts, byId, document };
}

const row = { id: 7, from_steam_id: 'me', to_steam_id: '42', message: 'hi', timestamp: 100, is_outgoing: 1 };

for (const order of ['push first', 'response first']) {
  test(`a sent message is rendered exactly once (${order})`, async () => {
    const page = chatPage({
      send: async (subs) => {
        if (order === 'push first') subs.chat(row);
        return { success: true, id: 7, timestamp: 100 };
      },
    });
    await tick();
    page.byId('chat-input').value = 'hi';
    await page.byId('chat-send').listeners.click();
    if (order === 'response first') page.subs.chat(row);
    assert.equal(page.byId('chat-messages').children.length, 1);
  });
}
