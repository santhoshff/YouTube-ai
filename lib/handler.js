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
  const connections = st => {
    const now = clock();
    const lim = L.limitsFrom(st);
    const usedToday = G.usedOnDay(st && st.videos || [], now, null);
    return {
      youtube: {
        configured: yt.configured(env),
        connected: hasYoutube(st),
        channel: hasYoutube(st) ? String(st.secrets.youtube.channel || '') : '',
        uploadOn: yt.uploadOn(env),
        privacy: yt.privacyOf(env),
        quota: {
          usedToday,
          videoUsedToday: G.usedOnDay(st && st.videos || [], now, 'video'),
          shortUsedToday: G.usedOnDay(st && st.videos || [], now, 'short'),
          limits: lim,
          unitsUsed: usedToday * yt.QUOTA_UNITS.upload,
          dailyUnits: yt.QUOTA_UNITS.dailyLimit
        }
      },
      calls: { configured: calls.configured(env) },
      ring: { configured: ring.configured(env, st), topic: st && st.settings && st.settings.ringTopic ? st.settings.ringTopic : (env.NTFY_TOPIC ? '(from server)' : '') }
    };
  };
  const insightsFor = st => computeInsights((st.videos || []).filter(x => x.status === 'posted' && typeof x.views === 'number'));
  const lessonOf = ins => {
    if (!ins || !ins.ready) return '';
    if (ins.summaryLine) return ins.summaryLine;
    return ins.lesson ? ins.lesson.kind + ' videos average ' + ins.lesson.mean.toFixed(1) + 'x views.' : '';
  };
  const canScheduleAhead = (st, v, now) => {
    if (yt.privacyOf(env) !== 'public') return false;
    if (!(st.settings && st.settings.scheduleAhead)) return false;
    if (!v.scheduledAt || isNaN(new Date(v.scheduledAt).getTime())) return false;
    if (new Date(v.scheduledAt).getTime() <= now.getTime() + 120000) return false;
    return G.evaluate(v, { now, paused: st.paused, videos: st.videos, limits: L.limitsFrom(st), schedule: true }).ready;
  };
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
    if (res.ok && a && a.type === 'attach' && r.state.settings && r.state.settings.autopilot &&
        !r.state.paused && canRing(r.state)) {
      const now = clock();
      const v = L.findVideo(r.state, Number(a.id));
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
    if (res.ok && a && a.type === 'ring_decision' && String(a.decision || '').toLowerCase() === 'approve' &&
        r.state.settings && r.state.settings.autopilot && yt.configured(env) && yt.uploadOn(env) && hasYoutube(r.state)) {
      const now = clock();
      const v = L.findVideo(r.state, Number(a.id));
      const lim = L.limitsFrom(r.state);
      const postNow = v && L.inQueue(v) && G.evaluate(v, { now, paused: r.state.paused, videos: r.state.videos, limits: lim }).ready;
      const schedLater = v && L.inQueue(v) && !postNow && canScheduleAhead(r.state, v, now);
      if (postNow || schedLater) {
        const up = await youtube({
          method: 'POST',
          headers: { authorization: 'Bearer ' + auth.sign(env, now.getTime(), 1) },
          body: { action: schedLater ? 'schedule' : 'post', id: v.id }
        });
        if (up && up.body && up.body.state) {
          r = { state: up.body.state, version: up.body.version, out: { res: up.body } };
        }
        if (up && up.body && up.body.message) message = up.body.message;
      }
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
    const ins = insightsFor(s);
    const lesson = lessonOf(ins);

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
          niche: s.settings.niche, covered, now, lesson,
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
        const result = await deps.agents.script({ topic: v.title, format: G.formatOf(v), sourceText: v.sourceText, examples, voice: s.settings && s.settings.voice, lesson });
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
        const result = await deps.agents.title({ topic: v.title, format: G.formatOf(v), lesson, script: v.script, voice: s.settings && s.settings.voice });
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
          topic: v.title, title: v.title, format: G.formatOf(v), script: v.script, caption: v.caption || '',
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
        if (v.status !== 'awaiting') return stop(409, 'Video ' + v.id + ' is already ' + v.status + '.');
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
      const wantSchedule = !!(opts && opts.schedule);
      if (!yt.configured(env) || !yt.uploadOn(env)) return { status: 409, ok: false, message: 'Uploading is switched off on the server. Nothing was posted.' };
      const { state: raw } = await store.get();
      const pre = L.normalize(raw, clock());
      const refresh = hasYoutube(pre) ? auth.unseal(env, pre.secrets.youtube.token) : null;
      if (!refresh) return { status: 409, ok: false, message: 'Connect YouTube first.' };
      try {
        const access = await yt.accessToken(env, net(), refresh); // fails here cost nothing
        const claim = await mutate((st, now) => {
          const target = L.findVideo(st, id);
          const useSchedule = wantSchedule && target && target.scheduledAt && new Date(target.scheduledAt).getTime() > now.getTime() + 120000;
          const r = L.claimPost(st, id, now, { schedule: useSchedule });
          return { write: r.ok, state: r.state, res: r };
        });
        if (!claim.out.res.ok) return Object.assign({ status: 200, ok: false, message: claim.out.res.message }, view(claim));
        const v = L.findVideo(claim.state, id);
        const mode = claim.out.res.mode || 'post';
        let result;
        try {
          const up = await yt.upload(env, net(), {
            accessToken: access,
            fileUrl: v.file,
            title: v.title,
            description: v.description || v.caption,
            tags: Array.isArray(v.tags) ? v.tags : [],
            format: G.formatOf(v),
            publishAt: mode === 'schedule' ? v.scheduledAt : null,
            now: clock().toISOString(),
            categoryId: claim.state.settings && claim.state.settings.categoryId,
            defaultLanguage: claim.state.settings && claim.state.settings.defaultLanguage,
            privacy: yt.privacyOf(env)
          });
          result = Object.assign({ ok: true }, up);
          if (v.thumbnailUrl && typeof yt.uploadThumbnail === 'function') {
            try {
              await yt.uploadThumbnail(env, net(), { accessToken: access, videoId: up.id, imageUrl: v.thumbnailUrl });
              result.thumbnailUploaded = true;
            } catch (te) {
              result.thumbnailUploaded = false;
              result.thumbnailNote = 'Thumbnail skipped: ' + String(te && te.message || 'upload failed');
            }
          }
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

    async function syncStats() {
      if (!yt.configured(env)) return { status: 409, ok: false, message: 'YouTube is not configured on the server yet.' };
      const { state: raw } = await store.get();
      const pre = L.normalize(raw, clock());
      const refresh = hasYoutube(pre) ? auth.unseal(env, pre.secrets.youtube.token) : null;
      if (!refresh) return { status: 409, ok: false, message: 'Connect YouTube first.' };
      try {
        const access = await yt.accessToken(env, net(), refresh);
        const ids = pre.videos.filter(v => v.youtubeId && (v.status === 'posted' || v.status === 'scheduled')).map(v => v.youtubeId);
        const [statsById, channelStats] = await Promise.all([
          ids.length ? yt.fetchStats(env, net(), { accessToken: access, videoIds: ids }) : Promise.resolve({}),
          yt.fetchChannelStats(net(), access)
        ]);
        const fin = await mutate((st, now) => {
          const res = L.applyStatsSync(st, statsById, channelStats, now);
          return { write: true, state: res.state, res };
        });
        const msg = 'Synced ' + fin.out.res.updated + ' video' + (fin.out.res.updated === 1 ? '' : 's') +
          (fin.out.res.promotedLive ? ' (' + fin.out.res.promotedLive + ' newly live)' : '') +
          (channelStats ? ' · ' + channelStats.totalViews.toLocaleString('en-IN') + ' channel views.' : '.');
        return Object.assign({ status: 200, ok: true, message: msg }, view(fin));
      } catch (e) {
        return { status: 502, ok: false, message: String(e && e.message || 'Could not sync YouTube stats.') };
      }
    }

    if (b.action === 'post') {
      const out = await uploadVideo(Number(b.id), { schedule: false });
      if (out.status !== 200) return stop(out.status, out.message);
      return json(200, { state: out.state, version: out.version, now: out.now, conn: out.conn, ok: out.ok, message: out.message });
    }
    if (b.action === 'schedule') {
      const out = await uploadVideo(Number(b.id), { schedule: true });
      if (out.status !== 200) return stop(out.status, out.message);
      return json(200, { state: out.state, version: out.version, now: out.now, conn: out.conn, ok: out.ok, message: out.message });
    }
    if (b.action === 'sync') {
      const out = await syncStats();
      if (out.status !== 200) return stop(out.status, out.message);
      return json(200, { state: out.state, version: out.version, now: out.now, conn: out.conn, ok: out.ok, message: out.message });
    }
    return stop(400, 'Unknown action.');
  }

  async function placeManagerCall(s, v, now, isAuto) {
    const e = G.evaluate(v, { now, paused: s.paused, videos: s.videos, limits: L.limitsFrom(s) });
    const when = e.nextSlot || (v.scheduledAt ? new Date(v.scheduledAt) : null);
    const info = {
      id: v.id, title: v.title,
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
    if (r.out.res.ok && d.decision === 'approve' && r.state.settings && r.state.settings.autopilot &&
        yt.configured(env) && yt.uploadOn(env) && hasYoutube(r.state)) {
      const now = clock();
      const v = L.findVideo(r.state, d.videoId);
      const lim = L.limitsFrom(r.state);
      const postNow = v && L.inQueue(v) && G.evaluate(v, { now, paused: r.state.paused, videos: r.state.videos, limits: lim }).ready;
      const schedLater = v && L.inQueue(v) && !postNow && canScheduleAhead(r.state, v, now);
      if (postNow || schedLater) {
        const up = await youtube({
          method: 'POST',
          headers: { authorization: 'Bearer ' + auth.sign(env, now.getTime(), 1) },
          body: { action: schedLater ? 'schedule' : 'post', id: v.id }
        });
        posted = !!(up && up.body && up.body.ok);
        postMessage = (up && up.body && up.body.message) || '';
      }
    }
    return json(200, { ok: true, applied: r.out.res.ok, posted, postMessage });
  }

  /* Autonomous factory tick: sync stats -> ship approved -> research -> take -> script/title/seo/shorts -> promote -> ring manager. */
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

    // 1. Sync live YouTube stats at most every 30 min (1-2 API quota units) to fuel closed-loop learning & confirm scheduled posts went live
    const nowSync = clock();
    const lastSyncMs = s.settings.lastStatsSyncAt ? new Date(s.settings.lastStatsSyncAt).getTime() : 0;
    const hasTrackedYt = s.videos.some(v => v.youtubeId && (v.status === 'posted' || v.status === 'scheduled'));
    if (yt.configured(env) && hasYoutube(s) && hasTrackedYt && (nowSync.getTime() - lastSyncMs >= 30 * 60000) && Date.now() < deadline) {
      try {
        const sy = await youtube({
          method: 'POST',
          headers: { authorization: 'Bearer ' + auth.sign(env, nowSync.getTime(), 1) },
          body: { action: 'sync' }
        });
        if (sy && sy.body && sy.body.state) {
          latest = { state: sy.body.state, version: sy.body.version, out: {} };
          s = latest.state;
        }
        if (sy && sy.body && sy.body.ok) actions.push('sync');
      } catch (e) { /* keep pipeline moving */ }
    }

    // 2. Ship approved videos FIRST before spending LLM time (post immediately if slot open, or schedule via publishAt if ahead)
    const nowPost = clock();
    if (yt.configured(env) && yt.uploadOn(env) && hasYoutube(s) && Date.now() < deadline) {
      const lim = L.limitsFrom(s);
      const readyNow = s.videos
        .filter(v => L.inQueue(v) && G.evaluate(v, { now: nowPost, paused: s.paused, videos: s.videos, limits: lim }).ready)
        .sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt))[0];
      const readyLater = !readyNow ? s.videos
        .filter(v => L.inQueue(v) && canScheduleAhead(s, v, nowPost))
        .sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt))[0] : null;
      const target = readyNow || readyLater;
      if (target) {
        const mode = readyNow ? 'post' : 'schedule';
        const up = await youtube({
          method: 'POST',
          headers: { authorization: 'Bearer ' + auth.sign(env, nowPost.getTime(), 1) },
          body: { action: mode, id: target.id }
        });
        if (up && up.body && up.body.state) {
          latest = { state: up.body.state, version: up.body.version, out: {} };
          s = latest.state;
        }
        actions.push((up && up.body && up.body.ok ? mode + ':' : mode + '-fail:') + target.id);
      }
    }

    const ins = insightsFor(s);
    const lesson = lessonOf(ins);

    // 3. Research topics if fewer than 2 untaken topics exist
    if (s.topics.filter(t => !t.taken).length < 2 && deps.getSources && deps.agents && deps.agents.research && Date.now() < deadline) {
      try {
        const sources = await deps.getSources(s.settings.niche);
        if (sources && sources.length) {
          const covered = s.topics.map(t => t.title).concat(s.videos.map(v => v.title));
          const res = await deps.agents.research({
            niche: s.settings.niche, covered, now: clock(), lesson,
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

    // 4. Pick top untaken topic if fewer than 2 awaiting long-form videos exist
    if (s.videos.filter(v => v.status === 'awaiting' && G.formatOf(v) === 'video').length < 2) {
      const top = s.topics.filter(t => !t.taken).sort((a, b) => (b.score || 0) - (a.score || 0))[0];
      if (top) {
        latest = await mutate((st, n) => {
          const out = L.applyAct(st, { type: 'take', topicId: top.id, format: 'video' }, n);
          return { write: out.ok, state: out.state, res: out };
        });
        s = latest.state;
        if (latest.out.res.ok) actions.push('take:' + top.id);
      }
    }

    // 5. Advance up to 2 awaiting videos through script -> title -> seo -> shorts
    const pending = s.videos.filter(v => v.status === 'awaiting').slice(0, 2);
    for (const pv of pending) {
      if (Date.now() >= deadline) break;
      let v = L.findVideo(s, pv.id);
      if (!v) continue;

      if (v.stage === 'idea' && String(v.sourceText || '').trim() && deps.agents && deps.agents.script) {
        try {
          const examples = s.videos.filter(x => x.status === 'posted' && x.script).slice(-2).map(x => x.script);
          const res = await deps.agents.script({ topic: v.title, format: G.formatOf(v), sourceText: v.sourceText, examples, voice: s.settings.voice, lesson });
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
          const res = await deps.agents.title({ topic: v.title, format: G.formatOf(v), lesson, script: v.script, voice: s.settings.voice });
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
            topic: v.title, title: v.title, format: G.formatOf(v), script: v.script, caption: v.caption || '', chapters: '', voice: s.settings.voice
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

      if (v && G.formatOf(v) === 'video' && v.stage !== 'idea' && String(v.script || '').trim() &&
          (!v.shorts || !v.shorts.length) && deps.agents && deps.agents.shorts && Date.now() < deadline) {
        try {
          const res = await deps.agents.shorts({ topic: v.title, script: v.script, transcript: '', voice: s.settings.voice });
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

    // 6. Auto-promote extracted Shorts into the Shorts queue if autoPromoteShorts is on
    if (s.settings.autoPromoteShorts && Date.now() < deadline) {
      let awaitingShorts = s.videos.filter(v => v.status === 'awaiting' && G.formatOf(v) === 'short').length;
      let promoted = 0;
      for (const pv of s.videos.slice()) {
        if (awaitingShorts >= 3 || promoted >= 2) break;
        if (!Array.isArray(pv.shorts)) continue;
        for (let idx = 0; idx < pv.shorts.length; idx++) {
          if (awaitingShorts >= 3 || promoted >= 2) break;
          const sh = pv.shorts[idx];
          if (!sh || sh.promotedVideoId) continue;
          latest = await mutate((st, n) => {
            const out = L.promoteShort(st, pv.id, idx, n);
            return { write: out.ok, state: out.state, res: out };
          });
          if (latest.out.res.ok) {
            s = latest.state;
            awaitingShorts++;
            promoted++;
            actions.push('promote-short:' + latest.out.res.id);
          }
        }
      }
    }

    // 7. Auto-call manager for final approval if an edited video needs OK (outside quiet hours)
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
