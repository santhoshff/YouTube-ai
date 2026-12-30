/* The server's four doors: login, state, act, agent.
   Everything it needs from outside (database, Gemini, news, clock, secrets) is passed in,
   so the tests run the real code with fakes and the Vercel files stay thin.
   Each door takes { method, headers, body } and returns { status, body }. */
'use strict';
process.env.TZ = process.env.APP_TZ || 'Asia/Kolkata'; // slots and quiet hours follow India time

const auth = require('./auth.js');
const L = require('./logic.js');
const probe = require('./probe.js');
const yt = require('./youtube.js');
const calls = require('./calls.js');
const ring = require('./ring.js');
const G = require('../gates.js');
const { DEFAULT_MODEL, computeInsights } = require('../agents/agents.js');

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

  const net = () => deps.fetch || fetch;
  const hasYoutube = st => !!(st && st.secrets && st.secrets.youtube && st.secrets.youtube.token);
  const canRing = st => calls.configured(env) || ring.configured(env, st);
  /* What is switched on. Only yes/no, channel name, or ntfy topic: never a key or a token. */
  const connections = st => ({
    youtube: { configured: yt.configured(env), connected: hasYoutube(st), channel: hasYoutube(st) ? String(st.secrets.youtube.channel || '') : '', uploadOn: yt.uploadOn(env), privacy: yt.privacyOf(env) },
    calls: { configured: calls.configured(env) },
    ring: { configured: ring.configured(env, st), topic: st && st.settings && st.settings.ringTopic ? st.settings.ringTopic : (env.NTFY_TOPIC ? '(from server)' : '') }
  });
  const view = r => {
    const st = Object.assign({}, r.state);
    delete st.secrets;
    return { state: st, version: r.version, now: clock().toISOString(), conn: connections(r.state) };
  };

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
      const t = L.tick(s, now, { upload: yt.uploadOn(env) && hasYoutube(s), calls: canRing(s) });
      return { write: t.changed || fresh, state: t.state };
    });
    return json(200, view(r));
  }

  async function syncYoutubeStats() {
    if (!yt.configured(env)) return { status: 409, ok: false, message: 'YouTube is not set up on the server yet.' };
    const { state: raw, version } = await store.get();
    const pre = L.normalize(raw, clock());
    const refresh = hasYoutube(pre) ? auth.unseal(env, pre.secrets.youtube.token) : null;
    if (!refresh) return { status: 409, ok: false, message: 'Connect YouTube first.' };
    const ids = pre.videos
      .filter(v => (v.status === 'posted' || v.status === 'scheduled') && yt.isValidVideoId(v.youtubeId))
      .map(v => v.youtubeId);
    if (!ids.length) {
      return Object.assign({ status: 200, ok: true, updated: 0, message: 'No uploaded YouTube videos to sync yet.' }, view({ state: pre, version }));
    }
    try {
      const access = await yt.accessToken(env, net(), refresh);
      const items = await yt.videoStats(net(), access, ids);
      const fin = await mutate((st, now) => {
        const res = L.applyStats(st, items, now);
        return { write: true, state: res.state, res };
      });
      const u = fin.out.res.updated;
      const msg = 'Synced live stats for ' + u + (u === 1 ? ' YouTube video.' : ' YouTube videos.') +
        (fin.out.res.reachedNew ? ' Target hit on ' + fin.out.res.reachedNew + '!' : '') +
        (fin.out.res.heldPrivateCount ? ' Warning: ' + fin.out.res.heldPrivateCount + ' still private after scheduled time.' : '');
      return Object.assign({ status: 200, ok: true, updated: u, message: msg }, view(fin));
    } catch (e) {
      return { status: 502, ok: false, message: String(e && e.message || 'Could not sync YouTube stats.') };
    }
  }

  async function autoPublishIfReady(curState, id) {
    if (!(curState.settings && curState.settings.autopilot && yt.configured(env) && yt.uploadOn(env) && hasYoutube(curState))) {
      return null;
    }
    const now = clock();
    const v = L.findVideo(curState, Number(id));
    if (!v || !L.inQueue(v)) return null;
    const ctx = { now, paused: curState.paused, videos: curState.videos, maxPerDay: L.maxPerDayOf(curState) };
    let action = null;
    if (G.evaluate(v, ctx).ready) action = 'post';
    else if (curState.settings.autoSchedule !== false && L.evaluateSchedule(v, ctx).ready) action = 'schedule';
    if (!action) return null;
    return youtube({
      method: 'POST',
      headers: { authorization: 'Bearer ' + auth.sign(env, now.getTime(), 1) },
      body: { action, id: v.id }
    });
  }

  async function act(req) {
    if (req.method !== 'POST') return json(405, { error: 'POST only' });
    if (!signedIn(req)) return json(401, { error: 'login' });
    const a = req.body;
    let r = await mutate((s, now) => {
      const res = L.applyAct(s, a, now);
      return { write: res.ok, state: res.state, res };
    });
    const res = r.out.res;
    let message = res.message;
    const targetId = a && a.type === 'new_video' ? Number(res.id) : Number(a && a.id);
    if (res.ok && a && (a.type === 'attach' || (a.type === 'new_video' && res.id)) && r.state.settings && r.state.settings.autopilot &&
        !r.state.paused && canRing(r.state)) {
      const now = clock();
      const v = L.findVideo(r.state, targetId);
      if (v && L.inQueue(v) && v.ok !== 'yes' && !G.isQuietHour(now) &&
          (!v.callAt || now.getTime() - new Date(v.callAt).getTime() >= 120000)) {
        try {
          r = await placeManagerCall(r.state, v, now, true);
          message += calls.configured(env) ? ' Calling you now for final approval.' : ' Ringing your phone now for final approval.';
        } catch (err) {
          message += ' (Auto-ring failed: ' + String(err && err.message || 'ring error') + ')';
        }
      }
    }
    if (res.ok && a && a.type === 'ring_decision' && String(a.decision || '').toLowerCase() === 'approve') {
      const up = await autoPublishIfReady(r.state, Number(a.id));
      if (up && up.body && up.body.state) {
        r = { state: up.body.state, version: up.body.version, out: { res: up.body } };
      }
      if (up && up.body && up.body.message) message = up.body.message;
    }
    return json(200, Object.assign(view(r), { ok: res.ok, message }));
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
        const ins = computeInsights(s.videos.filter(x => x.status === 'posted' && typeof x.views === 'number'));
        const lesson = ins && ins.lesson ? ins.lesson.kind + ' videos average ' + ins.lesson.mean.toFixed(1) + 'x views.' : '';
        const result = await deps.agents.script({ topic: v.title, format: v.format || 'video', sourceText: v.sourceText, examples, voice: s.settings && s.settings.voice, lesson });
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
        const result = await deps.agents.title({ topic: v.title, script: v.script, voice: s.settings && s.settings.voice });
        if (!result.ok) return stop(502, 'The title writer could not meet the rules: ' + result.errors.join(' '));
        return done((st, n) => {
          const out = L.applyTitle(st, v.id, result.value, n);
          return { write: out.ok, state: out.state, res: { ok: out.ok, message: out.message || 'Titles written.' } };
        });
      }

      if (which === 'seo') {
        const v = L.findVideo(s, Number(req.body.id));
        if (!v) return stop(404, 'There is no video ' + req.body.id + '.');
        if (v.status !== 'awaiting') return stop(409, 'Video ' + v.id + ' is already ' + v.status + '.');
        if (!String(v.script || '').trim()) return stop(409, 'Write the script first.');
        if (!deps.agents.seo) return stop(501, 'SEO agent is not configured.');
        const result = await deps.agents.seo({
          topic: v.title, title: v.title, format: v.format || 'video', script: v.script, caption: v.caption || '',
          chapters: String((req.body && req.body.chapters) || '').slice(0, 2000),
          voice: s.settings && s.settings.voice
        });
        if (!result.ok) return stop(502, 'The SEO writer could not meet the rules: ' + result.errors.join(' '));
        return done((st, n) => {
          const out = L.applySeo(st, v.id, result.value, n);
          return { write: out.ok, state: out.state, res: { ok: out.ok, message: out.message || 'SEO description and tags written.' } };
        });
      }

      if (which === 'shorts') {
        const v = L.findVideo(s, Number(req.body.id));
        if (!v) return stop(404, 'There is no video ' + req.body.id + '.');
        if (v.status === 'stopped') return stop(409, 'Video ' + v.id + ' is stopped.');
        const transcript = String((req.body && req.body.transcript) || '').slice(0, 8000);
        if (!String(v.script || '').trim() && !transcript.trim()) return stop(409, 'Write the script or paste a transcript first.');
        if (!deps.agents.shorts) return stop(501, 'Shorts agent is not configured.');
        const result = await deps.agents.shorts({
          topic: v.title, script: v.script || '', transcript,
          voice: s.settings && s.settings.voice
        });
        if (!result.ok) return stop(502, 'The Shorts extractor could not meet the rules: ' + result.errors.join(' '));
        return done((st, n) => {
          const out = L.applyShorts(st, v.id, result.value, n);
          return { write: out.ok, state: out.state, res: { ok: out.ok, message: out.message || 'Shorts extracted.' } };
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

  /* Connect the channel, and post an approved video. Google also sends your browser back here (GET). */
  async function youtube(req) {
    const q = req.query || {};
    if (req.method === 'GET') {
      const back = word => ({ status: 302, redirect: '/?youtube=' + word, body: {} });
      if (!q.code && !q.error) return json(400, { error: 'Nothing to do.' });
      if (!yt.configured(env) || !auth.checkOauthState(env, String(q.state || ''), clock().getTime())) return back('failed');
      if (q.error || !q.code) return back('declined');
      try {
        const t = await yt.exchangeCode(env, net(), String(q.code));
        const name = await yt.channelName(net(), t.accessToken);
        await mutate((st, now) => {
          st.secrets = Object.assign({}, st.secrets, { youtube: { token: auth.seal(env, t.refreshToken), channel: name, at: now.toISOString() } });
          L.note(st, 'YouTube connected' + (name ? ': ' + name : '') + '.', now);
          return { write: true, state: st };
        });
        return back('connected');
      } catch (e) { return back('failed'); }
    }
    if (req.method !== 'POST') return json(405, { error: 'GET or POST only' });
    if (!signedIn(req)) return json(401, { error: 'login' });
    const b = req.body || {};
    const stop = (status, message) => json(status, { ok: false, message });

    if (b.action === 'connect') {
      if (!yt.configured(env)) return stop(409, 'YouTube is not set up on the server yet. It needs a Google client ID and secret.');
      return json(200, { ok: true, url: yt.consentUrl(env, auth.makeOauthState(env, clock().getTime(), 10)) });
    }

    if (b.action === 'disconnect') {
      const r = await mutate((st, now) => {
        if (st.secrets) delete st.secrets.youtube;
        L.note(st, 'YouTube disconnected.', now);
        return { write: true, state: st };
      });
      return json(200, Object.assign(view(r), { ok: true, message: 'YouTube disconnected.' }));
    }

    async function uploadVideo(id, opts) {
      const o = opts || {};
      if (!yt.configured(env) || !yt.uploadOn(env)) return { status: 409, ok: false, message: 'Uploading is switched off on the server. Nothing was posted.' };
      const { state: raw } = await store.get();
      const pre = L.normalize(raw, clock());
      const refresh = hasYoutube(pre) ? auth.unseal(env, pre.secrets.youtube.token) : null;
      if (!refresh) return { status: 409, ok: false, message: 'Connect YouTube first.' };
      try {
        const access = await yt.accessToken(env, net(), refresh); // fails here cost nothing
        const claim = await mutate((st, now) => {
          const r = L.claimPost(st, id, now, { publishAt: !!o.schedule });
          return { write: r.ok, state: r.state, res: r };
        });
        if (!claim.out.res.ok) return Object.assign({ status: 200, ok: false, message: claim.out.res.message }, view(claim));
        const v = L.findVideo(claim.state, id);
        let result;
        try {
          const up = await yt.upload(env, net(), {
            accessToken: access, fileUrl: v.file, title: v.title, description: v.description || v.caption,
            tags: Array.isArray(v.tags) ? v.tags : [],
            format: v.format || 'video',
            categoryId: v.categoryId || (claim.state.settings && claim.state.settings.categoryId) || '28',
            privacy: yt.privacyOf(env),
            publishAt: claim.out.res.publishAt || undefined
          });
          let thumbStatus = '';
          let thumbNote = '';
          if (v.thumbnailUrl) {
            const tr = await yt.setThumbnail(net(), access, up.id, v.thumbnailUrl);
            thumbStatus = tr.ok ? 'uploaded' : 'failed';
            thumbNote = tr.ok ? 'Thumbnail uploaded.' : ('Thumbnail skipped: ' + tr.message);
          }
          result = Object.assign({ ok: true, thumbStatus, thumbNote }, up);
        } catch (e) {
          result = { ok: false, message: String(e && e.message || 'The upload failed.'), maybePosted: !!(e && e.maybePosted) };
        }
        try {
          const fin = await mutate((st, now) => {
            const r = L.finishPost(st, id, result, now);
            return { write: true, state: r.state, res: r };
          });
          return Object.assign({ status: 200, ok: !!fin.out.res.ok, message: fin.out.res.message }, view(fin));
        } catch (e) {
          return { status: 502, ok: false, message: (result.ok ? 'It reached YouTube (' + result.url + ') but saving the result failed. ' : '') + 'Check the Approve tab in a minute.' };
        }
      } catch (e) {
        return { status: 502, ok: false, message: String(e && e.message || 'Something went wrong. Nothing was posted.') };
      }
    }

    if (b.action === 'post' || b.action === 'schedule') {
      const out = await uploadVideo(Number(b.id), { schedule: b.action === 'schedule' });
      if (out.status !== 200) return stop(out.status, out.message);
      return json(200, { state: out.state, version: out.version, now: out.now, conn: out.conn, ok: out.ok, message: out.message });
    }
    if (b.action === 'sync_stats') {
      const out = await syncYoutubeStats();
      if (out.status !== 200) return stop(out.status, out.message);
      return json(200, { state: out.state, version: out.version, now: out.now, conn: out.conn, ok: out.ok, updated: out.updated, message: out.message });
    }
    return stop(400, 'Unknown action.');
  }

  async function placeManagerCall(s, v, now, isAuto) {
    const e = G.evaluate(v, { now, paused: s.paused, videos: s.videos, maxPerDay: L.maxPerDayOf(s) });
    const when = e.nextSlot || (v.scheduledAt ? new Date(v.scheduledAt) : null);
    const info = {
      id: v.id, title: (v.format === 'short' ? '[Short] ' : '') + v.title,
      plannedText: when ? G.dayWord(when, now) + ' at ' + G.clock(when) : '',
      gateText: e.ready ? 'everything is ready' : e.blockers.map(x => x.label).join(', ')
    };
    if (calls.configured(env)) {
      const c = await calls.place(env, net(), info);
      return mutate((st, n) => {
        const m = L.markCall(st, v.id, c.conversationId, n, isAuto);
        return { write: m.ok, state: m.state, res: m };
      });
    }
    if (ring.configured(env, s)) {
      await ring.send(env, s, net(), info);
      return mutate((st, n) => {
        const m = L.markRing(st, v.id, n, isAuto);
        return { write: m.ok, state: m.state, res: m };
      });
    }
    throw new Error('Phone calls are not set up yet.');
  }

  /* The manager rings you about one video (via ElevenLabs or Free Manager Ring). */
  async function call(req) {
    if (req.method !== 'POST') return json(405, { error: 'POST only' });
    if (!signedIn(req)) return json(401, { error: 'login' });
    const stop = (status, message) => json(status, { ok: false, message });
    const now = clock();
    const { state: raw } = await store.get();
    const s = L.normalize(raw, now);
    if (req.body && req.body.test) {
      if (!ring.configured(env, s)) return stop(409, 'Turn on Free Manager Ring first.');
      try {
        await ring.send(env, s, net(), { test: true });
        return json(200, { ok: true, message: 'Test ring sent to your phone.' });
      } catch (err) {
        return stop(502, String(err && err.message || 'Could not send test ring.'));
      }
    }
    if (!canRing(s)) return stop(409, 'Phone calls are not set up on the server yet.');
    const id = Number(req.body && req.body.id);
    const v = L.findVideo(s, id);
    if (!v) return stop(404, 'There is no video ' + id + '.');
    if (!L.inQueue(v)) return stop(409, 'Video ' + v.id + ' is not waiting for your OK.');
    if (v.callAt && now.getTime() - new Date(v.callAt).getTime() < 120000) return stop(429, 'A call was just placed. Give it two minutes.');
    try {
      const r = await placeManagerCall(s, v, now, false);
      return json(200, Object.assign(view(r), { ok: true, message: calls.configured(env) ? 'Calling you now.' : 'Ringing your phone now.' }));
    } catch (err) {
      return stop(502, String(err && err.message || 'The call could not start.'));
    }
  }

  /* ElevenLabs tells us how the call went. Needs the secret signature, no sign-in. */
  async function hook(req) {
    if (req.method !== 'POST') return json(405, { error: 'POST only' });
    const sig = req.headers && (req.headers['elevenlabs-signature'] || req.headers['ElevenLabs-Signature']);
    if (!calls.verifySignature(env.ELEVENLABS_WEBHOOK_SECRET, sig, String(req.rawBody == null ? '' : req.rawBody), Math.floor(clock().getTime() / 1000))) {
      return json(401, { error: 'bad signature' });
    }
    let payload;
    try { payload = JSON.parse(req.rawBody); } catch (e) { return json(200, { ok: true, ignored: true }); }
    const d = calls.parseDecision(payload);
    if (!d) return json(200, { ok: true, ignored: true });
    const r = await mutate((st, now) => {
      const res = L.applyCallDecision(st, d, now);
      return { write: res.ok, state: res.state, res };
    });
    let posted = false;
    let postMessage = '';
    if (r.out.res.ok && d.decision === 'approve') {
      const up = await autoPublishIfReady(r.state, d.videoId);
      posted = !!(up && up.body && up.body.ok);
      postMessage = (up && up.body && up.body.message) || '';
    }
    return json(200, { ok: true, applied: r.out.res.ok, posted, postMessage });
  }

  /* Autonomous factory tick: post/schedule approved -> ring manager -> sync stats -> research -> take -> script -> title -> seo -> shorts. */
  async function cron(req) {
    if (req.method !== 'GET' && req.method !== 'POST') return json(405, { error: 'GET or POST only' });
    const cronSecret = bearer(req) || String((req.query && req.query.secret) || '');
    if (!signedIn(req) && !auth.checkCron(env, cronSecret)) {
      return json(401, { error: 'login' });
    }

    const actions = [];
    const deadline = Date.now() + 45000;
    let latest = await mutate((st, now) => {
      const t = L.tick(st, now, { upload: yt.uploadOn(env) && hasYoutube(st), calls: canRing(st) });
      return { write: t.changed, state: t.state };
    });
    let s = latest.state;
    if (s.paused) {
      return json(200, Object.assign(view(latest), { ok: true, actions, paused: true, message: 'Factory is paused.' }));
    }
    if (!s.settings || !s.settings.autopilot) {
      return json(200, Object.assign(view(latest), { ok: true, actions, autopilot: false, message: 'Autopilot is off.' }));
    }

    // 1. Auto-post due approved videos OR auto-schedule future-slotted approved videos FIRST
    //    so slow Gemini calls can never starve an approved upload past the 60s function limit.
    const nowPost = clock();
    if (yt.configured(env) && yt.uploadOn(env) && hasYoutube(s) && Date.now() < deadline) {
      const maxPerDay = L.maxPerDayOf(s);
      const ctxPost = { now: nowPost, paused: s.paused, videos: s.videos, maxPerDay };
      const readyVid = s.videos
        .filter(v => L.inQueue(v) && G.evaluate(v, ctxPost).ready)
        .sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt))[0];
      if (readyVid) {
        const up = await youtube({
          method: 'POST',
          headers: { authorization: 'Bearer ' + auth.sign(env, nowPost.getTime(), 1) },
          body: { action: 'post', id: readyVid.id }
        });
        if (up && up.body && up.body.state) {
          latest = { state: up.body.state, version: up.body.version, out: {} };
          s = latest.state;
        }
        actions.push((up && up.body && up.body.ok ? 'post:' : 'post-fail:') + readyVid.id);
      } else if (s.settings.autoSchedule !== false) {
        const schedVid = s.videos
          .filter(v => L.inQueue(v) && L.evaluateSchedule(v, ctxPost).ready)
          .sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt))[0];
        if (schedVid) {
          const up = await youtube({
            method: 'POST',
            headers: { authorization: 'Bearer ' + auth.sign(env, nowPost.getTime(), 1) },
            body: { action: 'schedule', id: schedVid.id }
          });
          if (up && up.body && up.body.state) {
            latest = { state: up.body.state, version: up.body.version, out: {} };
            s = latest.state;
          }
          actions.push((up && up.body && up.body.ok ? 'schedule:' : 'schedule-fail:') + schedVid.id);
        }
      }
    }

    // 2. Auto-call manager for final approval if an edited video needs OK (outside quiet hours)
    const nowCall = clock();
    if (!G.isQuietHour(nowCall) && canRing(s) && Date.now() < deadline) {
      const needCall = s.videos
        .filter(v => L.inQueue(v) && v.ok !== 'yes')
        .filter(v => !v.callAt || nowCall.getTime() - new Date(v.callAt).getTime() >= 10 * 60000)
        .filter(v => v.autoCalledVersion !== (v.fileVersion || 1) || v.callbackDue === true)
        .filter(v => !v.callbackAt || nowCall.getTime() >= new Date(v.callbackAt).getTime())
        .sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt))[0];
      if (needCall) {
        try {
          latest = await placeManagerCall(s, needCall, nowCall, true);
          s = latest.state;
          actions.push('call:' + needCall.id);
        } catch (e) { /* continue */ }
      }
    }

    // 3. Sync live YouTube stats if connected and stale (> 30 min) so insights & heldPrivate stay current
    const nowStats = clock();
    const lastSync = s.settings.statsSyncedAt ? new Date(s.settings.statsSyncedAt).getTime() : 0;
    const hasUploaded = s.videos.some(v => (v.status === 'posted' || v.status === 'scheduled') && yt.isValidVideoId(v.youtubeId));
    if (yt.configured(env) && hasYoutube(s) && hasUploaded && nowStats.getTime() - lastSync > 30 * 60000 && Date.now() < deadline) {
      try {
        const sr = await syncYoutubeStats();
        if (sr && sr.ok && sr.state) {
          latest = { state: sr.state, version: sr.version, out: {} };
          s = latest.state;
          actions.push('stats:' + (sr.updated || 0));
        }
      } catch (e) { /* keep pipeline moving */ }
    }

    // 4. Research topics if fewer than 2 untaken topics exist
    if (s.topics.filter(t => !t.taken).length < 2 && deps.getSources && deps.agents && deps.agents.research && Date.now() < deadline) {
      try {
        const sources = await deps.getSources(s.settings.niche);
        if (sources && sources.length) {
          const covered = s.topics.map(t => t.title).concat(s.videos.map(v => v.title));
          const res = await deps.agents.research({
            niche: s.settings.niche, covered, now: clock(),
            sources: sources.map(x => ({ title: x.title, url: x.url, publishedAt: x.publishedAt, snippet: x.snippet, site: x.site }))
          });
          if (res && res.ok) {
            latest = await mutate((st, n) => {
              const out = L.applyResearch(st, res.value, sources, n);
              return { write: true, state: out.state, res: out };
            });
            s = latest.state;
            actions.push('research:' + (latest.out.res.added || 0));
          }
        }
      } catch (e) { /* keep pipeline moving */ }
    }

    // 5. Pick top untaken topic if fewer than 2 awaiting videos exist
    if (s.videos.filter(v => v.status === 'awaiting').length < 2) {
      const top = s.topics.filter(t => !t.taken).sort((a, b) => (b.score || 0) - (a.score || 0))[0];
      if (top) {
        latest = await mutate((st, n) => {
          const out = L.applyAct(st, { type: 'take', topicId: top.id, format: st.settings.defaultFormat || 'short' }, n);
          return { write: out.ok, state: out.state, res: out };
        });
        s = latest.state;
        if (latest.out.res.ok) actions.push('take:' + top.id);
      }
    }

    // 6. Advance up to 2 awaiting videos through script -> title -> seo -> shorts
    const pending = s.videos.filter(v => v.status === 'awaiting').slice(0, 2);
    for (const pv of pending) {
      if (Date.now() >= deadline) break;
      let v = L.findVideo(s, pv.id);
      if (!v) continue;

      if (v.stage === 'idea' && String(v.sourceText || '').trim() && deps.agents && deps.agents.script) {
        try {
          const examples = s.videos.filter(x => x.status === 'posted' && x.script).slice(-2).map(x => x.script);
          const ins = computeInsights(s.videos.filter(x => x.status === 'posted' && typeof x.views === 'number'));
          const lesson = ins && ins.lesson ? ins.lesson.kind + ' videos average ' + ins.lesson.mean.toFixed(1) + 'x views.' : '';
          const res = await deps.agents.script({ topic: v.title, format: v.format || 'video', sourceText: v.sourceText, examples, voice: s.settings.voice, lesson });
          if (res && res.ok) {
            latest = await mutate((st, n) => {
              const out = L.applyScript(st, v.id, res.value, n);
              return { write: out.ok, state: out.state, res: out };
            });
            s = latest.state;
            v = L.findVideo(s, pv.id);
            if (latest.out.res.ok) actions.push('script:' + pv.id);
          }
        } catch (e) { /* continue */ }
      }

      if (v && v.stage !== 'idea' && String(v.script || '').trim() && (!v.titleOptions || !v.titleOptions.length) &&
          deps.agents && deps.agents.title && Date.now() < deadline) {
        try {
          const res = await deps.agents.title({ topic: v.title, script: v.script, voice: s.settings.voice });
          if (res && res.ok) {
            latest = await mutate((st, n) => {
              const out = L.applyTitle(st, v.id, res.value, n);
              return { write: out.ok, state: out.state, res: out };
            });
            s = latest.state;
            v = L.findVideo(s, pv.id);
            if (latest.out.res.ok) actions.push('title:' + pv.id);
          }
        } catch (e) { /* continue */ }
      }

      if (v && v.stage !== 'idea' && String(v.script || '').trim() && (!v.tags || !v.tags.length) &&
          deps.agents && deps.agents.seo && Date.now() < deadline) {
        try {
          const res = await deps.agents.seo({
            topic: v.title, title: v.title, format: v.format || 'video', script: v.script, caption: v.caption || '', chapters: '', voice: s.settings.voice
          });
          if (res && res.ok) {
            latest = await mutate((st, n) => {
              const out = L.applySeo(st, v.id, res.value, n);
              return { write: out.ok, state: out.state, res: out };
            });
            s = latest.state;
            v = L.findVideo(s, pv.id);
            if (latest.out.res.ok) actions.push('seo:' + pv.id);
          }
        } catch (e) { /* continue */ }
      }

      if (v && v.stage !== 'idea' && v.format !== 'short' && String(v.script || '').trim() && (!v.shorts || !v.shorts.length) &&
          deps.agents && deps.agents.shorts && Date.now() < deadline) {
        try {
          const res = await deps.agents.shorts({
            topic: v.title, script: v.script, transcript: '', voice: s.settings.voice
          });
          if (res && res.ok) {
            latest = await mutate((st, n) => {
              const out = L.applyShorts(st, v.id, res.value, n);
              return { write: out.ok, state: out.state, res: out };
            });
            s = latest.state;
            if (latest.out.res.ok) actions.push('shorts:' + pv.id);
          }
        } catch (e) { /* continue */ }
      }
    }

    // 7. Also extract Shorts from 1 scheduled/posted long-form video that lacks Shorts yet
    if (deps.agents && deps.agents.shorts && Date.now() < deadline) {
      const longCandidate = s.videos.find(v =>
        (v.status === 'scheduled' || v.status === 'posted') &&
        v.format !== 'short' && String(v.script || '').trim() && (!v.shorts || !v.shorts.length)
      );
      if (longCandidate) {
        try {
          const res = await deps.agents.shorts({
            topic: longCandidate.title, script: longCandidate.script, transcript: '', voice: s.settings.voice
          });
          if (res && res.ok) {
            latest = await mutate((st, n) => {
              const out = L.applyShorts(st, longCandidate.id, res.value, n);
              return { write: out.ok, state: out.state, res: out };
            });
            s = latest.state;
            if (latest.out.res.ok) actions.push('shorts:' + longCandidate.id);
          }
        } catch (e) { /* continue */ }
      }
    }

    const msg = actions.length
      ? 'Autopilot finished: ' + actions.join(', ') + '.'
      : 'Autopilot checked: nothing pending right now.';
    return json(200, Object.assign(view(latest), { ok: true, actions, message: msg }));
  }

  return { login, state, act, agent, health, youtube, call, hook, cron };
}

/* Vercel gives (req, res). This turns one of the doors above into that shape. */
function toVercel(door, opts) {
  return async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    try {
      let body = req.body, rawBody;
      if (opts && opts.raw) { // the call webhook is signed over the exact bytes, so keep them
        const parts = [];
        for await (const c of req) parts.push(Buffer.from(c));
        rawBody = Buffer.concat(parts).toString('utf8');
        body = {};
      }
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
      const out = await door({ method: req.method, headers: req.headers, body: body || {}, rawBody: rawBody, query: req.query || {} });
      if (out.redirect) { res.setHeader('location', out.redirect); res.status(out.status).end(); return; }
      res.status(out.status).json(out.body);
    } catch (e) {
      res.status(500).json({ error: 'Server error.' });
    }
  };
}

module.exports = { createApp, toVercel };
