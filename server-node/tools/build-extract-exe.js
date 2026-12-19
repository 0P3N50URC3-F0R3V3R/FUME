'use strict';
// Builds tools/out/fume-extract.exe: the extractor as one file that needs no Node install.
// Needs: npm i --no-save postject   (run once). Uses the Node that runs this script as the base.
const path = require('node:path');
const { buildSeaExe } = require('./build-sea');

console.log('Built ' + buildSeaExe({ entry: path.join(__dirname, 'extract-depot.js'), exe: 'fume-extract.exe' }));
