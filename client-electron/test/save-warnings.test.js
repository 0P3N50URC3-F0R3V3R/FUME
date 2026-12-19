'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { mk } = require('./helpers/harness');

test('saves list reports the save paths FUME ignores', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-warn-'));
  const { db, call } = mk({ services: { saves: { dataDir } } });
  db.prepare("UPDATE games SET manifest_json = ?, install_path = ? WHERE appid = '1001'")
    .run(JSON.stringify({ success: true, appid: '1001', save_paths: ['{install}\\saves', 'C:\\Windows', '%APPDATA%'] }), path.join(dataDir, 'g'));
  const body = await (await call('GET', '/api/saves.php?appid=1001')).json();
  assert.deepEqual(body.warnings, [
    'Disallowed save path (must start with a known token): C:\\Windows',
    'Disallowed save path (names the whole root): %APPDATA%',
  ]);
  assert.deepEqual(body.backups, []);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('the game page shows the ignored save paths as text', async () => {
  const page = await (await mk().call('GET', '/?page=game&appid=1001')).text();
  const code = /<!-- fume-saves:start -->[\s\S]*?<script[^>]*>([\s\S]*?)<\/script>/.exec(page)[1];
  const element = () => ({
    children: [], dataset: { appid: '1001' }, style: {}, textContent: '',
    replaceChildren(...c) { this.children = c; }, appendChild(c) { this.children.push(c); },
    addEventListener() {}, querySelectorAll: () => [],
  });
  const byId = new Map();
  const document = {
    getElementById: (id) => byId.get(id) ?? byId.set(id, element()).get(id),
    createElement: element,
  };
  const fetch = async () => ({ json: async () => ({ success: true, backups: [], warnings: ['bad <b>path</b>'] }) });
  vm.runInNewContext(code, { document, window: {}, fetch });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(byId.get('fume-save-warnings').children.map((c) => c.textContent), ['Ignored by FUME: bad <b>path</b>']);
});
