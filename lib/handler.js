/* The server's four doors: login, state, act, agent.
   Everything it needs from outside (database, Gemini, news, clock, secrets) is passed in,
   so the tests run the real code with fakes and the Vercel files stay thin.
   Each door takes { method, headers, body } and returns { status, body }. */
'use strict';
process.env.TZ = process.env.APP_TZ || 'Asia/Kolkata'; // slots and quiet hours follow India time

const auth = require('./auth.js');
const L = require('./logic.js');
const probe = require('./probe.js');
const { DEFAULT_MODEL } = require('../agents/agents.js');

const MAX_TRIES = 4;

function createApp(deps) {
  const { store, env } = deps;
  const clock = deps.now || (() => new Date());

  const json = (status, body) => ({ status, body });
  const bearer = req => String((req.headers && (req.headers.authorization || req.headers.Authorization)) || '').replace(/^Bearer\s+/i, '');
  const signedIn = req => auth.verify(env, bearer(req), clock().getTime());

  /* Read, change, write back. If another device saved in between, read again and redo the change. */
  async function mutate(change) {
    for (let i = 0; i < MAX_TRIES; i++) {
      const now = clock();
      const { state: raw, version } = await store.get();
      const state = L.normalize(raw, now);
      const fresh = !(raw && raw.v === 2);
      const out = change(state, now, fresh);
      if (!out.write) return { out, state: out.state || state, version };
      const put = await store.put(out.state, version);
      if (put.ok) return { out, state: out.state, version: put.version };
    }
    throw new Error('Another device kept changing things. Try again.');
  }

  const view = r => ({ state: r.state, version: r.version, now: clock().toISOString() });

  async function login(req) {
    if (req.method !== 'POST') return json(405, { error: 'POST only' });
    const pass = req.body && req.body.passcode;
    if (!auth.checkPasscode(env, pass)) {
      await new Promise(r => setTimeout(r, deps.failDelayMs == null ? 700 : deps.failDelayMs));
      return json(401, { error: 'That passcode is not right.' });
    }
    return json(200, { token: auth.sign(env, clock().getTime(), 30) });
  }

  async function state(req) {
    if (req.method !== 'GET') return json(405, { error: 'GET only' });
    if (!signedIn(req)) return json(401, { error: 'login' });
    const r = await mutate((s, now, fresh) => {
      const t = L.tick(s, now);
      return { write: t.changed || fresh, state: t.state };
    });
    return json(200, view(r));
  }

  async function act(req) {
    if (req.method !== 'POST') return json(405, { error: 'POST only' });
    if (!signedIn(req)) return json(401, { error: 'login' });
    const a = req.body;
    const r = await mutate((s, now) => {
      const res = L.applyAct(s, a, now);
      return { write: res.ok, state: res.state, res };
    });
    const res = r.out.res;
    return json(200, Object.assign(view(r), { ok: res.ok, message: res.message }));
  }

  async function agent(req) {
    if (req.method !== 'POST') return json(405, { error: 'POST only' });
    if (!signedIn(req)) return json(401, { error: 'login' });
    const which = req.body && req.body.agent;
    const now = clock();
    const { state: raw } = await store.get();
    const s = L.normalize(raw, now);

    const stop = (status, message) => json(status, { ok: false, message });
    const done = async (change, message) => {
      const r = await mutate(change);
      const res = r.out.res || {};
      return json(200, Object.assign(view(r), { ok: res.ok !== false, message: res.message || message }));
    };

    try {
      if (which === 'research') {
        const sources = await deps.getSources(s.settings.niche);
        if (!sources.length) return stop(502, 'Could not fetch any news sources right now. Try again in a minute.');
        const covered = s.topics.map(t => t.title).concat(s.videos.map(v => v.title));
        const result = await deps.agents.research({
          niche: s.settings.niche, covered, now,
          sources: sources.map(x => ({ title: x.title, url: x.url, publishedAt: x.publishedAt, snippet: x.snippet, site: x.site }))
        });
        if (!result.ok) return stop(502, 'Research could not produce valid topics: ' + result.errors.join(' '));
        return done((st, n) => {
          const out = L.applyResearch(st, result.value, sources, n);
          return { write: true, state: out.state, res: { ok: true, message: out.added ? 'Found ' + out.added + (out.added === 1 ? ' new topic.' : ' new topics.') : 'No new topics this time.' } };
        });
      }

      if (which === 'script') {
        const v = L.findVideo(s, Number(req.body.id));
        if (!v) return stop(404, 'There is no video ' + req.body.id + '.');
        if (v.status !== 'awaiting') return stop(409, 'Video ' + v.id + ' is already ' + v.status + '.');
        if (!String(v.sourceText || '').trim()) return stop(409, 'This video has no source text. Make it from a topic.');
        const examples = s.videos.filter(x => x.status === 'posted' && x.script).slice(-2).map(x => x.script);
        const result = await deps.agents.script({ topic: v.title, sourceText: v.sourceText, examples });
        if (!result.ok) return stop(502, 'The script writer could not meet the rules: ' + result.errors.join(' '));
        return done((st, n) => {
          const out = L.applyScript(st, v.id, result.value, n);
          return { write: out.ok, state: out.state, res: { ok: out.ok, message: out.message || 'Script written.' } };
        });
      }

      if (which === 'title') {
        const v = L.findVideo(s, Number(req.body.id));
        if (!v) return stop(404, 'There is no video ' + req.body.id + '.');
        if (v.status !== 'awaiting') return stop(409, 'Video ' + v.id + ' is already ' + v.status + '.');
        if (!String(v.script || '').trim()) return stop(409, 'Write the script first.');
        const result = await deps.agents.title({ topic: v.title, script: v.script });
        if (!result.ok) return stop(502, 'The title writer could not meet the rules: ' + result.errors.join(' '));
        return done((st, n) => {
          const out = L.applyTitle(st, v.id, result.value, n);
          return { write: out.ok, state: out.state, res: { ok: out.ok, message: out.message || 'Titles written.' } };
        });
      }

      return stop(400, 'Unknown agent.');
    } catch (e) {
      // Messages from our own code are safe to show. They never contain a key.
      return stop(502, String(e && e.message ? e.message : 'Something went wrong.'));
    }
  }

  /* Tells you whether the database answers. With the probe token it also checks Gemini and the
     other services from here. It never returns a key. */
  async function health(req) {
    let db = false;
    try { await store.get(); db = true; } catch (e) { db = false; }
    const out = {
      ok: db, database: db,
      gemini: !!env.GEMINI_API_KEY,
      passcode: !!env.ADMIN_PASSCODE, tz: process.env.TZ
    };
    const given = req && req.query && req.query.probe;
    if (given && auth.checkProbe(env, String(given))) {
      out.probe = await probe.run(env, deps.fetch || fetch, deps.model || DEFAULT_MODEL);
    }
    return json(200, out);
  }

  return { login, state, act, agent, health };
}

/* Vercel gives (req, res). This turns one of the doors above into that shape. */
function toVercel(door) {
  return async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    try {
      let body = req.body;
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
      const out = await door({ method: req.method, headers: req.headers, body: body || {}, query: req.query || {} });
      res.status(out.status).json(out.body);
    } catch (e) {
      res.status(500).json({ error: 'Server error.' });
    }
  };
}

module.exports = { createApp, toVercel };
