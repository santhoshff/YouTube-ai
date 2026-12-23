/* Copies the dashboard files into www/, the folder the Android app loads from. */
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const out = path.join(root, 'www');
const files = ['index.html', 'styles.css', 'app.js', 'gates.js', 'yt-tools.js', 'icon.svg', 'manifest.webmanifest'];

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
files.forEach(f => {
  const from = path.join(root, f);
  if (!fs.existsSync(from)) throw new Error('Missing file: ' + f);
  fs.copyFileSync(from, path.join(out, f));
});

fs.mkdirSync(path.join(out, 'vendor'), { recursive: true });
fs.readdirSync(path.join(root, 'vendor')).filter(f => f.endsWith('.js')).forEach(f => fs.copyFileSync(path.join(root, 'vendor', f), path.join(out, 'vendor', f)));
fs.copyFileSync(path.join(root, 'vendor', 'THREE-LICENSE.txt'), path.join(out, 'vendor', 'THREE-LICENSE.txt'));

/* A build id the page can compare against. Vercel provides the commit; otherwise use the time. */
const id = String(process.env.VERCEL_GIT_COMMIT_SHA || Date.now()).slice(0, 12);
fs.writeFileSync(path.join(out, 'build.js'), 'window.__BUILD__ = ' + JSON.stringify(id) + ';\n');
fs.writeFileSync(path.join(out, 'version.json'), JSON.stringify({ v: id }) + '\n');
console.log('Copied ' + files.length + ' files to www/ (build ' + id + ')');
