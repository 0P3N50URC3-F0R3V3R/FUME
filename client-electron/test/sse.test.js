'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findSseIni, applySseIdentity } = require('../game/sse');

const SAMPLE = fs.existsSync('F:/claude/SSE/ReadyPack/SmartSteamEmu/SmartSteamEmu.ini') ? fs.readFileSync('F:/claude/SSE/ReadyPack/SmartSteamEmu/SmartSteamEmu.ini', 'latin1')
  : '[Launcher]\r\nTarget =game.exe\r\n[SmartSteamEmu]\r\nAppId =0\r\nPersonaName =Peter\r\nSteamIdGeneration =PersonaName\r\n#ManualSteamId = 0\r\nManualSteamId=0\r\n[Networking]\r\nListenPort =31313\r\n';

function game() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-sse-'));
  fs.mkdirSync(path.join(root, 'bin', 'sse'), { recursive: true });
  fs.writeFileSync(path.join(root, 'bin', 'sse', 'SmartSteamLoader.exe'), 'x');
  fs.writeFileSync(path.join(root, 'bin', 'sse', 'SmartSteamEmu.ini'), SAMPLE, 'latin1');
  return root;
}

test('the ini beside a loader is found; a lone ini is not', () => {
  const root = game();
  assert.equal(findSseIni(root), path.join(root, 'bin', 'sse', 'SmartSteamEmu.ini'));
  fs.rmSync(path.join(root, 'bin', 'sse', 'SmartSteamLoader.exe'));
  assert.equal(findSseIni(root), null);
});

test('name and Steam ID are written, AppId only when it was 0, the rest stays', () => {
  const root = game();
  const file = findSseIni(root);
  assert.equal(applySseIdentity(file, { name: 'Pit', steamId: '76561198000000001', appid: 'GOG_77' }), true);
  const text = fs.readFileSync(file, 'latin1');
  assert.match(text, /^PersonaName=Pit\r?$/m);
  assert.match(text, /^SteamIdGeneration=Manual\r?$/m);
  assert.match(text, /^ManualSteamId=76561198000000001\r?$/m);
  assert.match(text, /^AppId=77\r?$/m);
  assert.match(text, /^ListenPort\s*=\s*31313/m);
  applySseIdentity(file, { name: 'Pit', steamId: '76561198000000001', appid: '99' });
  assert.match(fs.readFileSync(file, 'latin1'), /^AppId=77\r?$/m);
});
