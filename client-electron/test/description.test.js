'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { script } = require('./helpers/admin-dom');

const text = (nodeValue) => ({ nodeType: 3, nodeName: '#text', nodeValue, childNodes: [] });
function element(name, attributes = {}, ...children) {
  return {
    nodeType: 1, nodeName: name, childNodes: children.map((c) => (typeof c === 'string' ? text(c) : c)),
    getAttribute: (n) => attributes[n] ?? null,
    setAttribute(n, v) { attributes[n] = v; },
    appendChild(c) { this.childNodes.push(c); },
    attributes,
  };
}
const doc = {
  createElement: (tag) => element(tag.toUpperCase()),
  createTextNode: text,
  createDocumentFragment: () => ({ nodeType: 11, childNodes: [], appendChild(c) { this.childNodes.push(c); } }),
};

// Only entity decoding of text is asked of the parser for plain descriptions.
class FakeParser {
  parseFromString(s) {
    return { body: { textContent: s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&') } };
  }
}

const window = {};
vm.runInNewContext(script('description.js'), { window, document: doc, DOMParser: FakeParser, URL });
const d = window.fumeDescription;

const cleaned = (...nodes) => {
  const into = doc.createDocumentFragment();
  d.sanitize(element('BODY', {}, ...nodes), doc, into);
  return d.serialize(into);
};

test('allowed elements are rebuilt without any attribute', () => {
  const out = cleaned(element('H2', { style: 'x', onclick: 'a()' }, 'T'), element('UL', { class: 'c' }, element('LI', { id: 'a' }, element('STRONG', {}, 'a'))), element('BR'), element('HR'));
  assert.equal(out, '<h2>T</h2><ul><li><strong>a</strong></li></ul><br><hr>');
});

test('scripts, styles, frames and foreign content vanish with their content', () => {
  const out = cleaned('a', element('SCRIPT', {}, 'alert(1)'), element('STYLE', {}, 'p{}'), element('IFRAME', {}, 'x'),
    element('svg', {}, element('a', { href: 'https://x.invalid' }, 'in svg')), element('TEMPLATE', {}, 't'), { nodeType: 8, nodeName: '#comment', childNodes: [] }, 'b');
  assert.equal(out, 'ab');
});

test('other elements keep only their content', () => {
  assert.equal(cleaned(element('FONT', { style: 'x' }, element('IMG', { src: 'x', onerror: 'a()' }), 'kept'), element('FORM', {}, element('BUTTON', {}, 'go'))), 'keptgo');
});

test('only http and https links survive', () => {
  assert.equal(cleaned(element('A', { href: 'https://example.com/a?b=1&c="', target: '_top' }, 'ok')), '<a href="https://example.com/a?b=1&amp;c=%22">ok</a>');
  for (const href of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,x', 'file:///c:/x', 'fume://app/?page=logout', '/?page=logout', '', null]) {
    assert.equal(cleaned(element('A', { href }, 'no')), 'no', String(href));
  }
});

test('divs become paragraphs unless they hold blocks, and lists never sit in a paragraph or heading', () => {
  assert.equal(cleaned(element('DIV', {}, 'a'), element('DIV', {}, element('DIV', {}, 'b'))), '<p>a</p><p>b</p>');
  assert.equal(cleaned(element('P', {}, element('UL', {}, element('LI', {}, 'x')))), '<ul><li>x</li></ul>');
  assert.equal(cleaned(element('H6', {}, 'h')), '<h4>h</h4>');
  assert.equal(cleaned(element('H3', {}, element('OL', {}, element('LI', {}, 'x')))), '<ol><li>x</li></ol>');
});

test('text is escaped when written back', () => {
  assert.equal(cleaned(element('P', {}, '1 < 2 & <img src=x>')), '<p>1 &lt; 2 &amp; &lt;img src=x&gt;</p>');
});

test('HTML is told from plain text by a known tag', () => {
  for (const s of ['<p>a</p>', 'a<br>b', 'a <B>b</B>', '<img src=x>', '<a href="https://x.invalid">l</a>', '<script>x</script>', 'H<sub>2</sub>O', '<table><tr><td>x</td></tr></table>', '<s>x</s>']) assert.equal(d.isHtml(s), true, s);
  for (const s of ['', 'a < b > c', '<3 the game', 'use <name> here', 'a &lt;b&gt;', 'line\nline', '<seed> of life']) assert.equal(d.isHtml(s), false, s);
});

test('plain text keeps its line breaks and is never read as markup', () => {
  assert.equal(d.clean('one\r\ntwo\n\n<name> &amp; &quot;q&quot;'), 'one<br>two<br><br>&lt;name&gt; &amp; "q"');
  assert.equal(d.clean(null), '');
});

test('the extra formatting tags are rebuilt without attributes', () => {
  const out = cleaned(element('TABLE', { border: '1' }, element('TBODY', {}, element('TR', {}, element('TD', { colspan: '2' }, element('STRIKE', {}, 'a'), element('SUP', {}, '2'))))),
    element('PRE', {}, 'x\ny'), element('SPAN', { class: 'c' }, 's'));
  assert.equal(out, '<table><tbody><tr><td><s>a</s><sup>2</sup></td></tr></tbody></table><pre>x\ny</pre><span>s</span>');
});

test('only http and https images survive, with src and alt', () => {
  assert.equal(cleaned(element('IMG', { src: 'https://x.invalid/a.png', alt: '"<', onerror: 'a()', width: '9' })), '<img src="https://x.invalid/a.png" alt="&quot;&lt;">');
  for (const src of ['javascript:alert(1)', 'data:image/png,x', 'file:///c:/x.png', 'x.png', '/x.png', null]) {
    assert.equal(cleaned(element('IMG', { src })), '', String(src));
  }
});

test('HTML source saved escaped is read as HTML again', () => {
  const seen = [];
  const Real = FakeParser.prototype.parseFromString;
  FakeParser.prototype.parseFromString = function (markup) {
    seen.push(markup);
    return markup.startsWith('<h1>') ? { body: { childNodes: [element('H1', {}, 'T')] } } : Real.call(this, markup);
  };
  try {
    assert.equal(d.clean('&lt;h1&gt;T&lt;/h1&gt;<br>'), '<h1>T</h1>');
    assert.equal(seen.at(-1), '<h1>T</h1>\n');
  } finally {
    FakeParser.prototype.parseFromString = Real;
  }
});
