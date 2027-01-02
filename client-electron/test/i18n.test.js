'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const asset = (f) => fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', f), 'utf8');

test('Hungarian covers built strings and dialogs, and leaves what people wrote alone', () => {
  const asked = [];
  const window = { confirm: (m) => { asked.push(m); return true; } };
  const text = (value, parent = {}) => ({ nodeType: 3, nodeValue: value, isConnected: true, parentNode: { nodeName: 'P', ...parent } });
  const el = (children, extra = {}) => ({ nodeType: 1, nodeName: 'DIV', hasAttribute: () => false, firstChild: children[0], ...extra });
  const nodes = [text('screenshots (4)'), text('Upload cover'), text('2 selected, 4 of 6 screenshot slots free'), text('Filled 3 field(s) from Play'), text('Attack on Titan'), text('[GBE] listening on UDP 47584')];
  nodes.forEach((n, i) => { n.nextSibling = nodes[i + 1]; });
  const mine = el([text('Play')], { closest: () => ({}) });
  const body = el([el(nodes, { nextSibling: mine }), mine]);
  body.firstChild.nextSibling = mine;
  vm.runInNewContext(asset('i18n.js'), { window, document: { readyState: 'complete', body }, MutationObserver: class { observe() {} } });
  assert.deepEqual(nodes.map((n) => n.nodeValue), ['képernyőképek (4)', 'Feltöltés: borító', '2 kijelölve, a 6 képernyőképhelyből 4 szabad', '3 mező kitöltve innen: Play', 'Attack on Titan', '[GBE] listening on UDP 47584']);
  assert.equal(mine.firstChild.nodeValue, 'Play');
  window.confirm('Remove the trailer from the server?');
  assert.deepEqual(asked, ['Eltávolítod az előzetest a szerverről?']);
});

test('Hungarian translates a nested error or status, never a name', () => {
  const window = {};
  vm.runInNewContext(asset('i18n.js'), { window, document: { readyState: 'loading', addEventListener() {} }, MutationObserver: class {} });
  assert.equal(window.fumeT('Update failed: the download is incomplete'), 'A frissítés nem sikerült: a letöltés hiányos');
  assert.equal(window.fumeT('Installing Error stopped: Checksum mismatch'), 'A(z) Error telepítése leállt: Hibás ellenőrzőösszeg');
  assert.equal(window.fumeT('Launched Saved'), 'Elindítva: Saved');
  assert.equal(window.fumeT('Connection lost — retrying (attempt 16)'), 'Megszakadt a kapcsolat — újrapróbálás (16. kísérlet)');
  assert.equal(window.fumeT('This location is still available at E:\\Games'), 'Ez a hely még elérhető itt: E:\\Games');
  assert.equal(window.fumeT('Remove the depot location E:\\FUME-depots? Files in it stay.'), 'Eltávolítod ezt a depóhelyet: E:\\FUME-depots? A benne lévő fájlok megmaradnak.');
  assert.equal(window.fumeT('E:\\FUME-depots (1.5 TB free)'), 'E:\\FUME-depots (1.5 TB szabad)');
  assert.equal(window.fumeT('E:\\FUME-depots (1.5 GB free)'), 'E:\\FUME-depots (1.5 GB szabad)');
});
