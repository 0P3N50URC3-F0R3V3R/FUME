'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { rotateLog, pruneLogs } = require('../core/startup');

test('pruneLogs keeps fume.log plus the newest rotated logs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fume-logs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const d of ['01', '02', '03', '04']) fs.writeFileSync(path.join(dir, `fume_2026-01-${d}-00-00-00.log`), d);
  fs.writeFileSync(path.join(dir, 'fume.log'), 'now');
  rotateLog(dir, new Date('2026-01-05T00:00:00Z'));
  pruneLogs(dir, 3);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['fume_2026-01-04-00-00-00.log', 'fume_2026-01-05-00-00-00.log']);
});
