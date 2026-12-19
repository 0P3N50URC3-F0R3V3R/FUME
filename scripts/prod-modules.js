'use strict';

// Prints the package folders (relative to <appDir>, one per line) of the production dependency closure,
// resolved from the installed node_modules the way require() would. Used by package.ps1.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(process.argv[2]);
const readPackage = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));

function resolveFrom(dir, name) {
  for (let cur = dir; ; cur = path.dirname(cur)) {
    const candidate = path.join(cur, 'node_modules', name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    if (cur === root) return null;
  }
}

const found = new Set();
const queue = [root];
while (queue.length) {
  const dir = queue.pop();
  const { dependencies = {}, optionalDependencies = {} } = readPackage(dir);
  for (const name of Object.keys({ ...dependencies, ...optionalDependencies })) {
    const target = resolveFrom(dir, name);
    if (!target) {
      if (Object.hasOwn(optionalDependencies, name)) continue;
      console.error(`Missing production dependency "${name}" required by ${dir}; run npm install in ${root}`);
      process.exit(1);
    }
    if (!found.has(target)) {
      found.add(target);
      queue.push(target);
    }
  }
}
console.log([...found].map((p) => path.relative(root, p)).sort().join('\n'));
