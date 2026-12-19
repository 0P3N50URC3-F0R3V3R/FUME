'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveCommand, launchOptions } = require('../game/launcher');
const { mk } = require('./helpers/harness');

const CMDS = [
  { label: 'Play', exe_name: 'game.exe', primary: true },
  { label: 'Server', exe_path: 'bin', exe_name: 'srv.exe', command_line: '-dedicated' },
  { exe_name: 'tool.exe' },
  { command_line: '-x' },
];
const game = { install_path: 'C:\\g', exe_path: 'C:\\g\\game.exe' };
const pick = (index, preset) => resolveCommand(game, { launch_commands: CMDS }, index, '', preset);

test('launch options are labelled by label and exe and identified by the command', () => {
  const options = launchOptions(CMDS);
  assert.deepEqual(options.map((o) => o.label), ['Play (game.exe)', 'Server (srv.exe)', 'tool.exe', 'Command 4']);
  assert.equal(new Set(options.map((o) => o.key)).size, 4);
  assert.deepEqual(launchOptions(undefined), []);
});

test('the stored default is used without a command_index, and survives reordering', () => {
  const server = launchOptions(CMDS)[1].key;
  assert.equal(pick(-1, server).exe, path.join('C:\\g', 'bin', 'srv.exe'));
  assert.equal(pick(-1, server).args, '-dedicated');
  const reordered = resolveCommand(game, { launch_commands: [...CMDS].reverse() }, -1, '', server);
  assert.equal(reordered.args, '-dedicated');
  assert.equal(pick(0, server).exe, path.join('C:\\g', 'game.exe'), 'an explicit index wins');
  for (const stale of ['', '[object Object]', 'gone']) assert.equal(pick(-1, stale).exe, path.join('C:\\g', 'game.exe'), stale);
});

test('game_settings GET offers the cached commands as options, offline too', async () => {
  const { db, call } = mk();
  db.prepare("UPDATE games SET manifest_json = ? WHERE appid = '1001'").run(JSON.stringify({ success: true, appid: '1001', launch_commands: CMDS }));
  const body = await (await call('GET', '/api/game_settings.php?appid=1001')).json();
  assert.deepEqual(body.launch_options, launchOptions(CMDS));
});

test('the Properties dialog renders option keys and labels, never raw command objects', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', 'gamelist.js'), 'utf8');
  assert.ok(src.includes('window.fumeEscape(o.key)') && src.includes('window.fumeEscape(o.label)'));
  assert.ok(src.includes('Default launch option'));
  assert.ok(!src.includes('launch_commands'));
});
