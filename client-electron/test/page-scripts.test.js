'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { mk } = require('./helpers/harness');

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

test("console: `server <url>` shows the server's error message", async () => {
  const get = runAsset('console.js', async () => ({ json: async () => ({ success: false, error: 'Server URL must start with http:// or https://' }) }));
  const input = get('console-in');
  input.value = 'server nonsense';
  input.listeners.keydown({ key: 'Enter' });
  await tick();
  await tick();
  assert.match(get('console-out').children.at(-1).textContent, /Save failed: Server URL must start with http/);
});

// Types a line into the console and returns what it printed and what it asked for.
async function consoleLine(line, replies = () => ({ success: true, output: 'ok' })) {
  const calls = [];
  const get = runAsset('console.js', async (url, init) => {
    const call = { url, body: init?.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    return { json: async () => replies(call) };
  });
  const input = get('console-in');
  input.value = line;
  input.listeners.keydown({ key: 'Enter' });
  for (let i = 0; i < 10; i++) await tick();
  return { calls, printed: get('console-out').children.map((c) => c.textContent.replace(/^\[[\d:]+\] /, '')) };
}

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
