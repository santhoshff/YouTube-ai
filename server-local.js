/* Runs the dashboard and the API on your own computer with an in-memory database and a fake
   Gemini. For tests only. Never used in production. */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { createApp } = require('./lib/handler.js');
const { memoryStore } = require('./lib/store.js');

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };

function start(opts) {
  const o = opts || {};
  const env = Object.assign({ APP_SECRET: 'test-secret', ADMIN_PASSCODE: 'abcd-efgh-jklm-npqr', GEMINI_API_KEY: 'fake' }, o.env || {});
  const store = memoryStore(o.initial);
  const clockRef = { fn: o.now || (() => new Date()) };
  const app = createApp({
    env, store, failDelayMs: 0, now: () => clockRef.fn(),
    agents: o.agents || { research: async () => ({ ok: false, errors: ['fake'] }), script: async () => ({ ok: false, errors: ['fake'] }), title: async () => ({ ok: false, errors: ['fake'] }) },
    getSources: o.getSources || (async () => []),
    fetch: o.fetch
  });
  const buildRef = { v: o.build || 'b1' };
  const doors = { '/api/login': app.login, '/api/state': app.state, '/api/act': app.act, '/api/agent': app.agent, '/api/health': app.health, '/api/youtube': app.youtube, '/api/call': app.call, '/api/hook': app.hook, '/api/cron': app.cron };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const door = doors[url.pathname];
    if (door) {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', async () => {
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch (e) { /* ignore */ }
        const out = await door({ method: req.method, headers: req.headers, body, rawBody: raw, query: Object.fromEntries(url.searchParams) });
        if (out.redirect) { res.writeHead(out.status, { location: out.redirect }); res.end(); return; }
        res.writeHead(out.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(out.body));
      });
      return;
    }
    if (url.pathname === '/build.js') { res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' }); res.end('window.__BUILD__ = ' + JSON.stringify(buildRef.v) + ';'); return; }
    if (url.pathname === '/version.json') { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify({ v: buildRef.v })); return; }
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.join(__dirname, name);
    if (!file.startsWith(__dirname) || !fs.existsSync(file) || fs.statSync(file).isDirectory() || /node_modules|android|\.git/.test(name)) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(resolve => server.listen(o.port || 0, '127.0.0.1', () => {
    resolve({ server, store, env, setBuild: v => { buildRef.v = v; }, setNow: fn => { clockRef.fn = fn; }, port: server.address().port, close: () => new Promise(r => server.close(r)) });
  }));
}

module.exports = { start };
if (require.main === module) start({ port: 8765 }).then(s => console.log('http://127.0.0.1:' + s.port));
