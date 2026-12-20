/* Copies the dashboard files into www/, the folder the Android app loads from. */
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const out = path.join(root, 'www');
const files = ['index.html', 'styles.css', 'app.js', 'gates.js', 'icon.svg', 'manifest.webmanifest'];

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
files.forEach(f => {
  const from = path.join(root, f);
  if (!fs.existsSync(from)) throw new Error('Missing file: ' + f);
  fs.copyFileSync(from, path.join(out, f));
});
console.log('Copied ' + files.length + ' files to www/');
