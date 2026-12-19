'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const asset = (f) => fs.readFileSync(path.join(__dirname, '..', 'www', 'assets', 'js', f), 'utf8');

const window = {};
vm.runInNewContext(asset('app.js'), { window, document: { readyState: 'loading', addEventListener() {} } });
const clean = window.fumeSanitizeHtml;

const ALLOWED = /<\/?(?:b|i|u|em|strong|p|ul|ol|li|h3|h4|code)>|<br>/g;
const assertInert = (out) => assert.ok(!/[<>]/.test(out.replace(ALLOWED, '')), `markup survived: ${out}`);

test('sanitizer keeps allowed tags without any attribute, case-insensitively', () => {
  assert.equal(clean('<B CLASS="x" onclick=alert(1)>hi</B> <Br/><h3 id=a>T</h3>'), '<b>hi</b> <br><h3>T</h3>');
  assert.equal(clean('<ul><li style="x">a</li></ul><code>c</code>'), '<ul><li>a</li></ul><code>c</code>');
});

test('sanitizer drops other tags but keeps their text', () => {
  assert.equal(clean('<div><span>a</span> <a href="javascript:alert(1)">link</a></div>'), 'a link');
  assert.equal(clean('x<img src=x onerror=alert(1)>y'), 'xy');
  assert.equal(clean('<svg onload=alert(1)><circle/></svg>z'), 'z');
});

test('sanitizer drops script and style content entirely', () => {
  assert.equal(clean('a<script>alert("<b>")</script>b<STYLE >p{}</Style >c'), 'abc');
  assert.equal(clean('a<script>never closed <b>x'), 'a');
  assert.equal(clean('a<svg><script>x()</script></svg>b'), 'ab');
});

test('sanitizer neutralises hostile and malformed input', () => {
  const hostile = [
    '<img title="a>b" src=x onerror=alert(1)>',
    "<p title='</p><img src=x onerror=alert(1)>'>t</p>",
    '<<b>script>alert(1)<</b>/script>',
    '<scr<script>ipt>alert(1)</script>',
    '<img src=x onerror=alert(1)',
    '<a x="unterminated><img src=x onerror=1>',
    '<!-- <img src=x onerror=1> -->ok',
    '<!-- never closed <img src=x onerror=1>',
    '<!DOCTYPE html><?xml?><![CDATA[<img>]]>',
    '</p></div><iframe srcdoc="<script>1</script>"></iframe>',
    '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
    '<b/onmouseover=alert(1)>x',
  ];
  for (const h of hostile) {
    const out = clean(h);
    assertInert(out);
    assert.ok(!/<[^>]*on[a-z]+\s*=/i.test(out), out);
  }
  assert.equal(clean('<img title="a>b" src=x>ok'), 'ok');
  assert.equal(clean('<!-- <img> -->ok'), 'ok');
});

test('sanitizer escapes text, keeps entities, and balances tags', () => {
  assert.equal(clean('1 < 2 && "q" &amp; &#39; &lt;b&gt;'), '1 &lt; 2 &amp;&amp; &quot;q&quot; &amp; &#39; &lt;b&gt;');
  assert.equal(clean('<b><i>x'), '<b><i>x</i></b>');
  assert.equal(clean('</li>x</b><ul><li>y</ul>'), 'x<ul><li>y</li></ul>');
  assert.equal(clean(null), '');
});

test('server rich text only reaches innerHTML through the sanitizer', () => {
  assert.ok(asset('game.js').includes('window.fumeDescription.render(descEl, g.description);'));
  assert.doesNotMatch(asset('description.js'), /innerHTML|outerHTML|insertAdjacentHTML|insertHTML/);
  assert.ok(asset('library.js').includes("window.fumeSanitizeHtml(n.content || n.body || '')"));
  assert.ok(!asset('library.js').includes("${n.content || n.body || ''}"));
  const community = require('../pages/community');
  const { openDb } = require('../core/db');
  assert.ok(String(community.render({ db: openDb(':memory:') }).body).includes('${window.fumeSanitizeHtml(n.body)}'));
});
