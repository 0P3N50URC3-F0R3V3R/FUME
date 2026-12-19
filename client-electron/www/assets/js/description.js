/* FUME - game descriptions: the sanitizer every shown description goes through, and the admin's editor.
 * A description is server data and untrusted: it is parsed into an inert document and new nodes are built
 * from the allowlist below; no string of it is ever assigned as markup. */
(function () {
    'use strict';

    const ALLOWED = new Set(['P', 'BR', 'B', 'STRONG', 'I', 'EM', 'U', 'H1', 'H2', 'H3', 'H4', 'UL', 'OL', 'LI', 'A', 'BLOCKQUOTE', 'HR', 'CODE',
        'S', 'SUB', 'SUP', 'PRE', 'SPAN', 'IMG', 'TABLE', 'CAPTION', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TH', 'TD']);
    const RENAMED = { DIV: 'P', H5: 'H4', H6: 'H4', STRIKE: 'S', DEL: 'S' };
    const DROPPED = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'FRAME', 'FRAMESET', 'OBJECT', 'EMBED', 'APPLET', 'SVG', 'MATH', 'TEMPLATE', 'NOSCRIPT',
        'NOEMBED', 'NOFRAMES', 'VIDEO', 'AUDIO', 'SELECT', 'TEXTAREA', 'TITLE', 'HEAD']);
    const BLOCKS = new Set(['P', 'DIV', 'UL', 'OL', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'HR', 'TABLE', 'PRE']);

    // Anything naming one of these tags is HTML; everything else is plain text, "<3" and "<name>" included.
    const HTML_TAG = /<\/?(?:p|br|b|strong|i|em|u|h[1-6]|ul|ol|li|a|blockquote|hr|code|div|span|img|script|style|iframe|s|strike|del|sub|sup|pre|table|caption|thead|tbody|tfoot|tr|th|td)(?:\s[^<>]*)?\/?>/i;
    const BLOCK_TAG = /<(?:p|br|div|ul|ol|li|h[1-6]|blockquote|hr|pre|table)\b/i;
    const isHtml = (s) => HTML_TAG.test(String(s ?? ''));

    function webUrl(href) {
        try {
            const u = new URL(String(href ?? '').trim());
            return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
        } catch {
            return null;
        }
    }

    const holdsBlock = (node) => [...node.childNodes].some((c) => c.nodeType === 1 && (BLOCKS.has(c.nodeName.toUpperCase()) || holdsBlock(c)));

    function sanitize(source, doc, into) {
        for (const node of source.childNodes) {
            if (node.nodeType === 3) into.appendChild(doc.createTextNode(node.nodeValue));
            if (node.nodeType !== 1) continue;
            const name = node.nodeName.toUpperCase();
            if (DROPPED.has(name)) continue;
            const tag = RENAMED[name] || name;
            const href = tag === 'A' ? webUrl(node.getAttribute('href')) : null;
            const src = tag === 'IMG' ? webUrl(node.getAttribute('src')) : null;
            if (!ALLOWED.has(tag) || (tag === 'A' && !href) || (tag === 'IMG' && !src) || (/^(P|H\d)$/.test(tag) && holdsBlock(node))) {
                sanitize(node, doc, into);
                continue;
            }
            const out = doc.createElement(tag.toLowerCase());
            if (href) out.setAttribute('href', href);
            if (src) {
                out.setAttribute('src', src);
                const alt = node.getAttribute('alt');
                if (alt) out.setAttribute('alt', alt);
            }
            into.appendChild(out);
            sanitize(node, doc, out);
        }
    }

    const escapeText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const attribute = (node, name) => {
        const v = node.getAttribute(name);
        return v ? ` ${name}="${escapeText(v).replace(/"/g, '&quot;')}"` : '';
    };

    // Only ever given a tree that sanitize() built.
    function serialize(node) {
        return [...node.childNodes].map((c) => {
            if (c.nodeType === 3) return escapeText(c.nodeValue);
            const tag = c.nodeName.toLowerCase();
            if (tag === 'br' || tag === 'hr') return `<${tag}>`;
            if (tag === 'img') return `<img${attribute(c, 'src')}${attribute(c, 'alt')}>`;
            return `<${tag}${tag === 'a' ? attribute(c, 'href') : ''}>${serialize(c)}</${tag}>`;
        }).join('');
    }

    const parse = (markup) => new DOMParser().parseFromString(markup, 'text/html').body;

    function lines(text) {
        const out = document.createDocumentFragment();
        text.replace(/\r\n?/g, '\n').split('\n').forEach((line, i) => {
            if (i) out.appendChild(document.createElement('br'));
            if (line) out.appendChild(document.createTextNode(line));
        });
        return out;
    }

    function fromHtml(markup) {
        const out = document.createDocumentFragment();
        sanitize(parse(markup), document, out);
        return out;
    }

    // Stored description -> new nodes. Plain text keeps its line breaks; only its entities are decoded.
    function build(value) {
        const s = String(value ?? '').replace(/\r\n?/g, '\n');
        // HTML source saved as text (escaped, one <br> or <p> per line) is shown as the HTML it is.
        const unwrapped = s.replace(/<br>|<\/(?:p|div)>/g, '\n').replace(/<(?:p|div)>/g, '');
        if (/^\s*&lt;[a-z!]/i.test(unwrapped) && !unwrapped.includes('<')) {
            const decoded = parse(unwrapped).textContent;
            if (isHtml(decoded)) return build(decoded);
        }
        if (!isHtml(s)) return lines(parse(s.replace(/</g, '&lt;')).textContent);
        return fromHtml(BLOCK_TAG.test(s) ? s : s.replace(/\n/g, '<br>'));
    }

    const clean = (value) => serialize(build(value));
    const render = (target, value) => {
        target.setAttribute?.('data-no-i18n', '');
        target.replaceChildren(build(value));
    };

    // What the editor holds, as it is stored. Newlines inside its text nodes show as spaces there.
    function read(area) {
        const holder = document.createDocumentFragment();
        sanitize(area, document, holder);
        const out = serialize(holder).split(/(<pre>[\s\S]*?<\/pre>)/).map((part, i) => (i % 2 ? part : part.replace(/\n/g, ' '))).join('');
        return out.replace(/<hr>|<img /g, 'x').replace(/<[^>]*>|&nbsp;|\s/g, '') ? out : '';
    }

    const TOOLS = [
        ['Bold', 'bi-type-bold', 'bold'], ['Italic', 'bi-type-italic', 'italic'], ['Underline', 'bi-type-underline', 'underline'],
        ['Heading', 'bi-type-h2', 'formatBlock', 'h2'], ['Subheading', 'bi-type-h3', 'formatBlock', 'h3'], ['Normal text', 'bi-paragraph', 'formatBlock', 'p'],
        ['Bulleted list', 'bi-list-ul', 'insertUnorderedList'], ['Numbered list', 'bi-list-ol', 'insertOrderedList'],
        ['Remove link', 'bi-x-circle', 'unlink'], ['Clear formatting', 'bi-eraser', 'removeFormat'],
    ];

    // -> { node, value }. value reads and writes the stored string; an untouched editor gives it back exactly.
    function editor(h, initial) {
        const { el, button, input } = h;
        const area = el('div', { className: 'fume-input fume-rich fume-editor-area', contentEditable: 'true' });
        area.setAttribute('role', 'textbox');
        area.setAttribute('aria-multiline', 'true');
        area.setAttribute('aria-label', 'Description');
        const preview = el('div', { className: 'fume-card fume-rich fume-editor-preview', hidden: true });
        const source = el('textarea', { className: 'fume-input fume-editor-source', hidden: true, spellcheck: false });
        source.setAttribute('aria-label', 'HTML');
        let original = '';
        let touched = false;
        let typed = false;
        let range = null;
        // Typed HTML goes through the same sanitizer before it becomes the editor's content.
        function sync() {
            if (!typed) return;
            typed = false;
            render(area, source.value);
            touched = true;
        }
        const value = () => {
            sync();
            return touched ? read(area) : original;
        };

        function load(next) {
            original = next;
            touched = false;
            typed = false;
            source.value = next;
            render(area, next);
            if (!preview.hidden) render(preview, next);
        }

        const selection = () => {
            const s = window.getSelection();
            if (!s.rangeCount) return null;
            const r = s.getRangeAt(0);
            return area.contains(r.commonAncestorContainer) ? r : null;
        };

        function run(command, argument) {
            area.focus();
            document.execCommand('defaultParagraphSeparator', false, 'p');
            document.execCommand(command, false, argument);
            touched = true;
        }

        // Inserts already built nodes at the caret, or at the end.
        function insert(nodes) {
            let at = selection();
            if (!at) {
                at = document.createRange();
                at.selectNodeContents(area);
                at.collapse(false);
            }
            at.deleteContents();
            const last = nodes.lastChild;
            at.insertNode(nodes);
            if (last) {
                at.setStartAfter(last);
                at.collapse(true);
                window.getSelection().removeAllRanges();
                window.getSelection().addRange(at);
            }
            touched = true;
        }

        function take(e, data) {
            e.preventDefault();
            const markup = data.getData('text/html');
            const text = data.getData('text/plain');
            // Copied HTML source is markup even when the source app also offers it styled as code.
            if (/^\s*</.test(text) && isHtml(text)) insert(build(text));
            else insert(markup ? fromHtml(markup) : lines(text));
        }
        area.addEventListener('paste', (e) => take(e, e.clipboardData));
        area.addEventListener('drop', (e) => take(e, e.dataTransfer));
        area.addEventListener('input', () => { touched = true; });
        area.addEventListener('focus', () => document.execCommand('defaultParagraphSeparator', false, 'p'));
        // A link in the editor is text to edit, not a place to go.
        area.addEventListener('click', (e) => e.preventDefault());

        const url = Object.assign(input('link_url', ''), { placeholder: 'https://example.com' });
        const addLink = () => {
            const typed = url.value.trim();
            const href = webUrl(/^[a-z][a-z0-9+.-]*:/i.test(typed) ? typed : typed && 'https://' + typed);
            if (!href) return window.fumeToast('Enter a web address (http or https)', 'error');
            area.focus();
            if (range) {
                window.getSelection().removeAllRanges();
                window.getSelection().addRange(range);
            }
            const at = selection();
            if (at && !at.collapsed) {
                run('createLink', href);
            } else {
                const a = document.createElement('a');
                a.setAttribute('href', href);
                a.appendChild(document.createTextNode(typed));
                const nodes = document.createDocumentFragment();
                nodes.appendChild(a);
                insert(nodes);
            }
            linkRow.hidden = true;
            url.value = '';
        };
        url.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); addLink(); } };
        const linkRow = el('div', { className: 'fume-admin-bar', hidden: true }, url, button('Add link', addLink), button('Cancel', () => { linkRow.hidden = true; }));

        const tool = (title, iconName, action) => {
            const b = el('button', { type: 'button', className: 'fume-btn', title, onclick: action }, el('i', { className: 'bi ' + iconName }));
            b.setAttribute('aria-label', title);
            // Keeps the text selection while the button is pressed.
            b.onmousedown = (e) => e.preventDefault();
            return b;
        };
        const tools = TOOLS.map(([title, iconName, command, argument]) => tool(title, iconName, () => run(command, argument)));
        tools.splice(8, 0, tool('Link', 'bi-link-45deg', () => {
            range = selection()?.cloneRange() ?? null;
            linkRow.hidden = false;
            url.focus();
        }));

        source.addEventListener('input', () => { typed = true; });

        let mode = 'edit';
        function show(next) {
            sync();
            mode = next;
            if (mode === 'html') source.value = value();
            if (mode === 'preview') render(preview, value());
            area.hidden = mode !== 'edit';
            source.hidden = mode !== 'html';
            preview.hidden = mode !== 'preview';
            linkRow.hidden = true;
            for (const b of tools) b.disabled = mode !== 'edit';
            html.textContent = mode === 'html' ? 'Edit' : 'HTML';
            toggle.textContent = mode === 'preview' ? 'Edit' : 'Preview';
        }
        const html = button('HTML', () => show(mode === 'html' ? 'edit' : 'html'), 'fume-editor-toggle');
        const toggle = button('Preview', () => show(mode === 'preview' ? 'edit' : 'preview'));

        load(String(initial ?? ''));
        return {
            node: el('div', { className: 'fume-editor' }, el('div', { className: 'fume-editor-toolbar' }, ...tools, html, toggle), linkRow, area, source, preview),
            get value() { return value(); },
            set value(next) {
                load(clean(next));
            },
        };
    }

    window.fumeDescription = { isHtml, sanitize, serialize, clean, render, editor };
})();
