'use strict';
// Turns an entry script and the files it requires by relative path into one script, for a Node SEA exe, which
// takes a single file. Built-ins stay require()d; modules are found by path at run time, so no source is rewritten.
// Limits: requires are found by a regex on the source text and must be literal './x' or '../x' strings (a .js file or a folder
// with index.js; no .json, no require.resolve, no require.cache); every module sees the bundle's own __dirname, and
// require.main is not the entry. Anything else stays a plain require() and fails at run time inside the exe.
const fs = require('node:fs');
const path = require('node:path');

const RELATIVE = /\brequire\(\s*(['"])(\.{1,2}\/[^'"]*)\1\s*\)/g;

function resolve(from, spec) {
    const base = path.resolve(path.dirname(from), spec);
    for (const file of [base, `${base}.js`, path.join(base, 'index.js')]) {
        if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
    }
    throw new Error(`Cannot find module '${spec}' required from ${from}`);
}

function bundle(entryFile) {
    const entry = path.resolve(entryFile);
    const root = path.dirname(entry);
    const modules = new Map();
    const idOf = file => path.relative(root, file).split(path.sep).join('/');

    const add = (file) => {
        const id = idOf(file);
        if (modules.has(id)) return;
        // Set before the dependencies are read, so a cycle ends here.
        modules.set(id, '');
        const source = fs.readFileSync(file, 'utf8').replace(/^#!.*/, '');
        for (const [, , spec] of source.matchAll(RELATIVE)) add(resolve(file, spec));
        modules.set(id, source);
    };
    add(entry);

    const wrapped = [...modules].map(([id, source]) =>
        `${JSON.stringify(id)}: function (module, exports, require) {\n${source}\n},`).join('\n');
    return `'use strict';
const __modules = {
${wrapped}
};
const __cache = {};
function __find(dir, spec) {
    const base = require('node:path').posix.join(dir, spec);
    for (const id of [base, base + '.js', base + '/index.js']) {
        if (Object.hasOwn(__modules, id)) return id;
    }
    throw new Error("Cannot find module '" + spec + "'");
}
function __load(id) {
    if (__cache[id]) return __cache[id].exports;
    const module = __cache[id] = { exports: {} };
    const dir = id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : '.';
    __modules[id].call(module.exports, module, module.exports, spec => spec.startsWith('.') ? __load(__find(dir, spec)) : require(spec));
    return module.exports;
}
__load(${JSON.stringify(idOf(entry))});
`;
}

module.exports = { bundle };
