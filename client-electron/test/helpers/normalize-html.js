'use strict';

// Normalizes page HTML for PHP-vs-Node parity comparison. Output is one token per line so
// a failing deepEqual shows a readable diff. What is ignored (all presentation-neutral):
//   - HTML comments, CRLF vs LF
//   - whitespace between/around tags and runs of whitespace in text nodes
//   - whitespace inside a tag (before `>`, between attributes, around `=`); attribute quote style
//   - the CSP nonce attribute on <script> tags (random per process; csp.test.js checks it)
//   - blank lines and indentation inside <script>/<style> (content is otherwise compared verbatim)
// What is NOT ignored: element names/order, every attribute name/value (classes, ids, data-*,
// style, hrefs), attribute order, text content, script/style text, entity spelling.

const TAG_RE = /<\/?[A-Za-z][^\s>/]*(?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*\s*\/?>/y;
const ATTR_RE = /([^\s=>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

function normTag(tag) {
  const m = /^<(\/?)([A-Za-z][^\s>/]*)([\s\S]*?)(\/?)>$/.exec(tag);
  const [, close, name, rest] = m;
  const attrs = [];
  for (const a of rest.matchAll(ATTR_RE)) {
    if (a[1] === 'nonce' && name.toLowerCase() === 'script') continue;
    const v = a[2] ?? a[3] ?? a[4];
    attrs.push(v === undefined ? a[1] : `${a[1]}="${v}"`);
  }
  return `<${close}${name.toLowerCase()}${attrs.length ? ' ' + attrs.join(' ') : ''}>`;
}

function normRaw(text) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .join('\n');
}

function normalizeHtml(src) {
  const s = String(src).replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '');
  const out = [];
  let text = '';
  const flush = () => {
    const t = text.replace(/\s+/g, ' ').trim();
    if (t) out.push(t);
    text = '';
  };
  let i = 0;
  while (i < s.length) {
    if (s[i] === '<') {
      TAG_RE.lastIndex = i;
      const m = TAG_RE.exec(s);
      if (m) {
        flush();
        const tag = m[0];
        out.push(normTag(tag));
        i += tag.length;
        const raw = /^<(script|style)\b/i.exec(tag);
        if (raw) {
          const end = s.toLowerCase().indexOf(`</${raw[1].toLowerCase()}`, i);
          const stop = end === -1 ? s.length : end;
          const body = normRaw(s.slice(i, stop));
          if (body) out.push(body);
          i = stop;
        }
        continue;
      }
      if (/^<!doctype[^>]*>/i.test(s.slice(i, i + 40))) {
        flush();
        const d = /^<!doctype[^>]*>/i.exec(s.slice(i, i + 40))[0];
        out.push(d.toLowerCase().replace(/\s+/g, ' '));
        i += d.length;
        continue;
      }
    }
    text += s[i++];
  }
  flush();
  return out.join('\n');
}

module.exports = { normalizeHtml };
