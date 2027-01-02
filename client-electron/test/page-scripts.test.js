'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { mk } = require('./helpers/harness');
const { createConsoleSession } = require('../core/consolesession');

const tick = () => new Promise((r) => setImmediate(r));

// Runs the page's own inline script (the one mentioning `marker`) against stub elements.
async function runPageScript(slug, marker, fetch) {
  const page = await (await mk().call('GET', '/?page=' + slug)).text();
  const code = [...page.matchAll(/<script nonce="[^"]*">([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes(marker));
  return runScript(code, fetch);
}

// A script served from www/assets/js, against the same stubs.
const runAsset = (file, fetch) => runScript(fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', file), 'utf8'), fetch);

function runScript(code, fetch) {
  const element = () => {
    const el = {
      children: [], listeners: {}, value: '', innerHTML: '', textContent: '',
      addEventListener: (t, fn) => { el.listeners[t] = fn; },
      appendChild: (c) => el.children.push(c),
      replaceChildren: () => { el.children = []; el.innerHTML = ''; },
    };
    return el;
  };
  const byId = new Map();
  const get = (id) => byId.get(id) ?? byId.set(id, element()).get(id);
  vm.runInNewContext(code, {
    document: { getElementById: get, createElement: element, querySelectorAll: () => [] },
    window: { addEventListener() {} },
    fetch,
    setTimeout: (fn) => setImmediate(fn),
    setInterval: () => 1,
    clearInterval() {},
    FormData: class {},
  });
  return get;
}

test('logs: Clear empties the pane even while paused', async () => {
  const get = await runPageScript('logs', 'logs-pane', async () => ({ json: async () => ({ success: true, lines: ['old line'] }) }));
  await tick();
  assert.ok(get('logs-pane').innerHTML.includes('old line'));
  get('logs-pause').listeners.click({ currentTarget: {} });
  await get('logs-clear').listeners.click();
  assert.equal(get('logs-pane').innerHTML, '');
});

// Runs one line in a console session over a fake API and returns what it printed and what it asked for.
function consoleSession(replies = () => ({ success: true, output: 'ok' }), over = {}) {
  const calls = [];
  const state = { user: '1', server: 'http://a' };
  const session = createConsoleSession({
    call: async (url, body) => {
      const call = { url, body };
      calls.push(call);
      return replies(call, state);
    },
    user: () => state.user, server: () => state.server, version: '1.0.0', delay: tick, ...over,
  });
  const printed = () => session.read().lines.map((l) => l.text.replace(/^\[[\d:]+\] /, ''));
  return { session, calls, state, printed };
}
async function consoleLine(line, replies) {
  const c = consoleSession(replies);
  await c.session.run(line);
  return { calls: c.calls, printed: c.printed() };
}

test("console: `server <url>` shows the server's error message", async () => {
  const { printed } = await consoleLine('server nonsense', () => ({ success: false, error: 'Server URL must start with http:// or https://' }));
  assert.match(printed.at(-1), /Save failed: Server URL must start with http/);
});

test('console: remote sends the rest of the line and prints the output', async () => {
  const { calls, printed } = await consoleLine('remote news add Party | at  8', () => ({ success: true, output: 'Added news 2.' }));
  assert.deepEqual(calls, [{ url: '/api/admin.php', body: { method: 'POST', path: 'console', body: { line: 'news add Party | at  8' } } }]);
  assert.deepEqual(printed, ['> remote news add Party | at  8', 'Added news 2.']);
});

test('console: a background job is followed until its final summary', async () => {
  for (const [line, started, running, done] of [
    ['remote depth all', 'Depth started: 2 games.', ['Depth is starting.', 'Depth 1/2: A', 'Depth 1/2: A'], 'Done: 2 depth pictures.'],
    ['remote verify all quick', 'Verify started.', ['Verify is starting.', 'Checking 1/2: A (50%)'], 'Done: 2 of 2 clean, 0 problems. Report: r.txt'],
  ]) {
    const statuses = [...running, done];
    const { calls, printed } = await consoleLine(line, ({ url, body }) => (url === '/api/server_account.php' ? { signedIn: true, role: 'admin' }
      : { success: true, output: body.body.line.endsWith(' status') ? statuses.shift() : started }));
    assert.deepEqual(printed.slice(1), [started, ...new Set(running), done]);
    assert.equal(calls.filter((c) => c.body?.body.line.endsWith(' status')).length, running.length + 1);
  }
});

test('console: a job that did not start is not followed', async () => {
  const { calls } = await consoleLine('remote depth all', () => ({ success: true, output: 'A depth run is already running.' }));
  assert.equal(calls.length, 1);
});

test('console: remote passwd and admin are echoed with ***', async () => {
  for (const word of ['passwd', 'admin']) {
    const { calls, printed } = await consoleLine(`remote ${word} bob my secret pass`);
    assert.equal(printed[0], `> remote ${word} bob ***`);
    assert.equal(calls[0].body.body.line, `${word} bob my secret pass`);
  }
});

test('console: remote shows the error when refused or signed out', async () => {
  const { printed } = await consoleLine('remote users', () => ({ success: false, error: 'Admin rights required' }));
  assert.deepEqual(printed.slice(1), ['Admin rights required']);
});

test('console: storage is short for remote storage and keeps the path as typed', async () => {
  const { calls, printed } = await consoleLine('storage add E:\\x  y');
  assert.deepEqual(calls, [{ url: '/api/admin.php', body: { method: 'POST', path: 'console', body: { line: 'storage add E:\\x  y' } } }]);
  assert.deepEqual(printed, ['> storage add E:\\x  y', 'ok']);
  assert.ok((await consoleLine('help')).printed.some((l) => l.startsWith('  storage ')));
});

test('console: bare remote prints usage and calls nothing', async () => {
  const { calls, printed } = await consoleLine('remote');
  assert.equal(calls.length, 0);
  assert.match(printed[1], /Usage: remote <command>/);
});

test('console: a refused player list is not reported as zero players', async () => {
  const { printed } = await consoleLine('scan', () => ({ success: false, error: 'Read-only mode' }));
  assert.deepEqual(printed.slice(1), ['Refreshing LAN players...', 'Read-only mode']);
});

// Replies by path; the query string is kept in the recorded call.
const by = (table) => ({ url }) => table[url.split('?')[0]] ?? { success: true };
const said = async (line, table) => {
  const { calls, printed } = await consoleLine(line, by(table));
  return { calls, out: printed.slice(1) };
};
const PLAYERS = { success: true, players: [{ persona_name: 'Ann Lee', ip_address: '10.0.0.5', status: 'online' }] };

test('console: list games, store, players and lan', async () => {
  const table = {
    '/api/games.php': { success: true, games: [{ appid: '70', name: 'Half-Life' }] },
    '/api/store_list.php': { success: true, games: [{ appid: '80', name: 'Portal' }] },
    '/api/players.php': PLAYERS,
    '/api/discover.php': { success: true, servers: [{ url: 'http://10.0.0.2:7070', name: 'LAN box' }] },
  };
  assert.deepEqual((await said('list games', table)).out, ['  [70] Half-Life', 'Total: 1']);
  assert.deepEqual((await said('list store', table)).out, ['  [80] Portal', 'Total: 1']);
  assert.deepEqual((await said('list players', table)).out, ['  Ann Lee @ 10.0.0.5 [online]', 'Found 1 player(s)']);
  assert.deepEqual((await said('list lan', table)).out,
    ['  server LAN box @ http://10.0.0.2:7070', '  Ann Lee @ 10.0.0.5 [online]', 'Found 1 server(s), 1 player(s)']);
  assert.deepEqual((await said('list', table)).out, ['Usage: list games|store|players|lan']);
});

test('console: verify one game, or every installed one past a refusal', async () => {
  const one = await said('verify 70', {});
  assert.deepEqual(one.calls, [{ url: '/api/download.php', body: { appid: '70', verify: 1 } }]);
  assert.deepEqual(one.out, ['Verify queued: 70']);
  const { calls, printed } = await consoleLine('verify all', ({ url, body }) => {
    if (url === '/api/installed_games.php') return { games: [{ appid: '1', name: 'A' }, { appid: '2', name: 'B' }] };
    return body.appid === '1' ? { success: false, error: 'Close the game first' } : { success: true };
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(printed.slice(1), ['Close the game first', 'Verify queued: B']);
  assert.deepEqual((await said('verify', {})).out, ['Usage: verify <appid|all>']);
});

test('console: downloads are listed and controlled', async () => {
  const table = { '/api/download_progress.php': { downloads: [{ id: 3, name: 'Portal', status: 'paused', pct: 42.5 }] } };
  assert.deepEqual((await said('downloads', table)).out, ['  3  Portal  paused  42.5%']);
  assert.deepEqual((await said('downloads', { '/api/download_progress.php': { downloads: [] } })).out, ['No downloads.']);
  const paused = await said('downloads pause 3', {});
  assert.deepEqual(paused.calls, [{ url: '/api/download_control.php', body: { id: '3', action: 'pause' } }]);
  assert.deepEqual(paused.out, ['Download 3: pause']);
  assert.deepEqual((await said('downloads stop 3', {})).out, ['Usage: downloads [pause|resume|cancel|retry <id>]']);
});

test('console: friends and the log tail', async () => {
  const friends = await said('friends', { '/api/friends_list.php': { success: true, friends: [{ display_name: 'Bo', status: 'offline' }] } });
  assert.deepEqual(friends.out, ['  Bo [offline]']);
  const lines = Array.from({ length: 60 }, (_, i) => 'line ' + (i + 1));
  const tail = await said('logs 2', { '/api/logs_tail.php': { success: true, lines } });
  assert.equal(tail.calls[0].url, '/api/logs_tail.php?lines=50');
  assert.deepEqual(tail.out, ['line 59', 'line 60']);
  assert.equal((await said('logs', { '/api/logs_tail.php': { success: true, lines } })).out.length, 50);
  assert.equal((await said('logs 200', {})).calls[0].url, '/api/logs_tail.php?lines=200');
});

test('console: update shows, checks and installs', async () => {
  const status = { success: true, current: '0.11.0', available: { version: '0.12.0' } };
  assert.deepEqual((await said('update', { '/api/update_status.php': status })).out, ['Version 0.11.0. Available: 0.12.0.']);
  const check = await said('update check', { '/api/update_check.php': { ...status, available: null, error: 'offline' } });
  assert.deepEqual(check.calls, [{ url: '/api/update_check.php', body: {} }]);
  assert.deepEqual(check.out, ['Version 0.11.0. Available: none.', 'Last error: offline']);
  const install = await said('update install', {});
  assert.deepEqual(install.calls, [{ url: '/api/update_install.php', body: {} }]);
  assert.deepEqual(install.out, ['Installing the update.']);
});

test('console: help lists every client command', async () => {
  const { out } = await said('help', {});
  for (const word of ['list', 'verify', 'downloads', 'friends', 'logs', 'update', 'ping', 'netdiag', 'remote'])
    assert.ok(out.some((line) => line.trim().startsWith(word)), word);
});

test('console: ping sends the rest of the line and reports the figures', async () => {
  const reply = { '/api/ping.php': { success: true, ip: '10.0.0.5', sent: 4, received: 3, min: 1, avg: 5, max: 9 } };
  const r = await said('ping Ann Lee', reply);
  assert.deepEqual(r.calls, [{ url: '/api/ping.php', body: { target: 'Ann Lee' } }]);
  assert.deepEqual(r.out, ['10.0.0.5: 4 sent, 3 received, min/avg/max 1/5/9 ms']);
  const silent = await said('ping 10.0.0.9', { '/api/ping.php': { success: true, ip: '10.0.0.9', sent: 4, received: 0, min: null, avg: null, max: null } });
  assert.deepEqual(silent.out, ['No reply (a firewall may block ICMP).']);
  assert.deepEqual((await said('ping', {})).out, ['Usage: ping <player|ip>']);
});

test('console: netdiag', async () => {
  const r = await said('netdiag', { '/api/netdiag.php': { success: true, addresses: ['10.0.0.3'], server: { url: 'http://s:7070', online: true, latency_ms: 4 }, discovered: [], players: 2 } });
  assert.deepEqual(r.out, ['Addresses: 10.0.0.3', 'Server: http://s:7070 online (4ms)', 'Discovered servers: none', 'LAN players seen: 2']);
});

test('console: the echo masks the password after a quoted name', async () => {
  const { printed } = await consoleLine('remote passwd "John Doe" secret pass', () => ({ success: true, output: 'ok' }));
  assert.equal(printed[0], '> remote passwd "John Doe" ***');
});

const signedAs = (role) => ({ '/api/server_account.php': { success: true, signedIn: !!role, role }, '/api/admin.php': { success: true, output: 'done' } });
const relayed = (calls) => calls.filter((c) => c.url === '/api/admin.php').map((c) => c.body.body.line);

test('console: an admin runs a server command without remote', async () => {
  const r = await said('depth all force', signedAs('admin'));
  assert.deepEqual(relayed(r.calls), ['depth all force']);
  assert.deepEqual(r.out, ['done']);
});

test('console: a player and a signed-out user get no server commands', async () => {
  for (const role of ['user', null]) {
    const r = await said('depth all', signedAs(role));
    assert.deepEqual(relayed(r.calls), []);
    assert.deepEqual(r.out, ['Unknown command: depth (type "help")']);
  }
});

test('console: stopping the server needs remote', async () => {
  for (const line of ['stop yes', 'exit']) {
    const r = await said(line, signedAs('admin'));
    assert.deepEqual(relayed(r.calls), []);
    assert.match(r.out[0], /^This stops the server\. Type: remote stop/);
  }
});

test('console: help adds the server commands for an admin only', async () => {
  const admin = await said('help', signedAs('admin'));
  assert.deepEqual(relayed(admin.calls), ['help']);
  assert.equal(admin.out.at(-1), 'done');
  const player = await said('help', signedAs('user'));
  assert.deepEqual(relayed(player.calls), []);
  assert.ok(!player.out.some((l) => l.startsWith('Server commands')));
});

test('console: a bare passwd or admin line is echoed with ***', async () => {
  for (const word of ['passwd', 'admin']) {
    const { printed } = await consoleLine(`${word} bob secret`, by(signedAs('admin')));
    assert.equal(printed[0], `> ${word} bob ***`);
  }
});

const admin = (status) => ({ url, body }) => (url === '/api/server_account.php' ? { signedIn: true, role: 'admin' }
  : { success: true, output: body.body.line.endsWith(' status') ? status.shift() : 'Depth started: 1 game.' });

test('console: a job is followed with nobody looking, and other commands run meanwhile', async () => {
  const { session, printed } = consoleSession(admin(['Depth 1/1: A', 'Done: 1 depth picture.']));
  const job = session.run('remote depth all');
  await session.run('version');
  await job;
  assert.ok(printed().includes('FUME 1.0.0'));
  assert.equal(printed().at(-1), 'Done: 1 depth picture.');
});

test('console: another user gets an empty console and the running job is dropped', async () => {
  const { session, state, calls, printed } = consoleSession(admin(Array(50).fill('Depth 1/1: A')));
  const job = session.run('remote depth all');
  await tick();
  const before = session.read().view;
  state.user = '2';
  await job;
  assert.deepEqual(printed(), []);
  assert.notEqual(session.read().view, before);
  assert.ok(calls.length < 5);
});

test('console: a password is not kept, and clear empties the console', async () => {
  const { session, printed } = consoleSession();
  await session.run('remote passwd bob secret');
  assert.ok(!printed().join('\n').includes('secret'));
  await session.run('clear');
  assert.deepEqual(printed(), []);
});

test('console: the API keeps the output for the next visit of the page', async () => {
  const { call } = mk();
  assert.equal((await call('POST', '/api/console.php', { line: 'version' })).status, 200);
  await tick();
  const first = await (await call('GET', '/api/console.php')).json();
  assert.match(first.lines.map((l) => l.text).join('\n'), /> version[\s\S]*FUME \d/);
  const again = await (await call('GET', '/api/console.php?since=' + first.lines.at(-1).id)).json();
  assert.deepEqual(again.lines, []);
});

test('console: the page shows what the client kept and empties on a new view', async () => {
  let reply = { success: true, view: 1, lines: [{ id: 1, cls: 'info', text: 'kept' }] };
  const asked = [];
  const get = runAsset('console.js', async (url) => {
    asked.push(url);
    return { json: async () => reply };
  });
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(get('console-out').children[0].textContent, 'kept');
  reply = { success: true, view: 2, lines: [] };
  get('console-out').innerHTML = 'old';
  const input = get('console-in');
  input.value = 'clear';
  await input.listeners.keydown({ key: 'Enter' });
  assert.equal(get('console-out').innerHTML, '');
  assert.equal(asked.at(-1), '/api/console.php?since=1');
});

test('console: history keeps the last 15 commands, without blanks and repeats', async () => {
  const { session } = consoleSession();
  for (let i = 1; i <= 17; i++) await session.run('echo' + i);
  await session.run('echo17');
  await session.run('   ');
  const { history } = session.read();
  assert.equal(history.length, 15);
  assert.equal(history[0], 'echo3');
  assert.equal(history.at(-1), 'echo17');
});

test('console: history has no passwords, stays after clear, goes with the user', async () => {
  const { session, state } = consoleSession();
  for (const line of ['passwd bob pw', 'remote passwd bob pw', 'admin bob pw', 'admin bob', 'clear']) await session.run(line);
  session.clear();
  assert.deepEqual(session.read().history, ['admin bob', 'clear']);
  state.user = '2';
  assert.deepEqual(session.read().history, []);
});

test('console: the arrow keys walk the history and give the draft back', async () => {
  const get = runAsset('console.js', async () => ({ json: async () => ({ success: true, view: 1, lines: [], history: ['one', 'two'] }) }));
  for (let i = 0; i < 5; i++) await tick();
  const input = get('console-in');
  const press = async (key) => { await input.listeners.keydown({ key, preventDefault() {} }); return input.value; };
  input.value = 'dra';
  assert.equal(await press('ArrowDown'), 'dra');
  assert.equal(await press('ArrowUp'), 'two');
  assert.equal(await press('ArrowUp'), 'one');
  assert.equal(await press('ArrowUp'), 'one');
  assert.equal(await press('ArrowDown'), 'two');
  assert.equal(await press('ArrowDown'), 'dra');
});
