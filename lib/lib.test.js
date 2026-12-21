'use strict';
const assert = require('assert');
const process_ = process;
process_.env.TZ = 'Asia/Kolkata';
const auth = require('./auth.js');
const L = require('./logic.js');
const { memoryStore, supabaseStore } = require('./store.js');
const { createApp } = require('./handler.js');
const { parseRss, parseHn } = require('./sources.js');
const G = require('../gates.js');

let pass = 0, fail = 0;
const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

const env = { APP_SECRET: 'secret-1', ADMIN_PASSCODE: 'abcd-efgh-jklm-npqr', GEMINI_API_KEY: 'x' };
const T0 = new Date('2026-12-20T05:00:00.000Z'); // 10:30 in India

/* ---------- auth ---------- */
test('passcode: right one, any case, with or without dashes', () => {
  assert(auth.checkPasscode(env, 'abcd-efgh-jklm-npqr'));
  assert(auth.checkPasscode(env, 'ABCD EFGH JKLM NPQR'));
  assert(auth.checkPasscode(env, 'abcdefghjklmnpqr'));
});
test('passcode: wrong, empty and missing are refused', () => {
  assert(!auth.checkPasscode(env, 'abcd-efgh-jklm-npqs'));
  assert(!auth.checkPasscode(env, ''));
  assert(!auth.checkPasscode(env, undefined));
  assert(!auth.checkPasscode({}, ''));
});
test('token: valid, expired, tampered, wrong key', () => {
  const t = auth.sign(env, T0.getTime(), 30);
  assert(auth.verify(env, t, T0.getTime() + 1000));
  assert(!auth.verify(env, t, T0.getTime() + 31 * 86400000));
  assert(!auth.verify(env, t.slice(0, -2) + 'xx', T0.getTime()));
  assert(!auth.verify(env, '9999999999999.abc', T0.getTime()));
  assert(!auth.verify(Object.assign({}, env, { ADMIN_PASSCODE: 'other-pass-code-xxxx' }), t, T0.getTime()), 'a new passcode signs everyone out');
  assert(!auth.verify(env, undefined, T0.getTime()));
  assert(!auth.verify(env, 'nodot', T0.getTime()));
});

/* ---------- store ---------- */
test('memory store: stale save is refused', async () => {
  const s = memoryStore({});
  const a = await s.get();
  assert.strictEqual((await s.put({ x: 1 }, a.version)).ok, true);
  assert.strictEqual((await s.put({ x: 2 }, a.version)).ok, false);
  assert.deepStrictEqual((await s.get()).state, { x: 1 });
});
test('supabase store: sends the secret, parses answers, hides nothing in errors', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('rw_get')) return { ok: true, json: async () => ({ state: { v: 2 }, version: 3 }) };
    if (url.endsWith('rw_put')) return { ok: true, json: async () => ({ ok: true, version: 4 }) };
  };
  const s = supabaseStore({ url: 'https://db.example/', anonKey: 'anon', secret: 'S3', fetchImpl: fakeFetch });
  const g = await s.get();
  assert.strictEqual(g.version, 3);
  const p = await s.put({ v: 2 }, 3);
  assert.deepStrictEqual(p, { ok: true, version: 4 });
  assert.strictEqual(calls[0].url, 'https://db.example/rest/v1/rpc/rw_get');
  assert.strictEqual(JSON.parse(calls[0].init.body).p_secret, 'S3');
  assert.strictEqual(calls[0].init.headers.apikey, 'anon');
  const bad = supabaseStore({ url: 'https://db.example', anonKey: 'anon', secret: 'S3', fetchImpl: async () => ({ ok: false, status: 401 }) });
  await assert.rejects(() => bad.get(), e => /401/.test(e.message) && !/S3/.test(e.message));
  assert.throws(() => supabaseStore({ url: '', anonKey: 'a', secret: 's' }));
});

/* ---------- logic ---------- */
function withVideo(extra) {
  const s = L.emptyState(T0);
  s.nextId = 2;
  s.videos.push(Object.assign({
    id: 1, title: 'Free tools', kind: 'general', stage: 'edited', status: 'awaiting', caption: 'Save this', file: 'a.mp4', fileVersion: 1,
    ok: 'no', okMark: null, scheduledAt: new Date('2026-12-20T06:00:00.000Z').toISOString(), postedAt: null, callbackAt: null
  }, extra || {}));
  return s;
}
test('empty state is valid and sample free', () => {
  const s = L.emptyState(T0);
  assert.strictEqual(s.videos.length, 0);
  assert.strictEqual(s.topics.length, 0);
  assert.strictEqual(L.normalize({}, T0).v, 2);
  assert.strictEqual(L.normalize(null, T0).v, 2);
  assert.strictEqual(L.normalize({ v: 1, videos: [] }, T0).videos.length, 0);
});
test('tick never marks a video posted, even when every gate passes', () => {
  let s = withVideo();
  s = L.applyAct(s, { type: 'command', text: 'ok 1' }, T0).state;
  const at = new Date('2026-12-20T06:10:00.000Z'); // 11:40 IST, after the 11:30 slot
  const t = L.tick(s, at);
  const v = t.state.videos[0];
  assert.strictEqual(v.status, 'awaiting');
  assert(!v.postedAt);
  assert(t.state.log[0].m.indexOf('not connected') > -1 || t.state.log[0].m.indexOf('not posted') > -1);
  const again = L.tick(t.state, at);
  assert.strictEqual(again.changed, false, 'the note is written once');
});
test('tick moves a missed slot and notes a due call-back once', () => {
  let s = withVideo({ scheduledAt: new Date('2026-12-19T06:00:00.000Z').toISOString(), callbackAt: new Date('2026-12-20T04:00:00.000Z').toISOString() });
  const t = L.tick(s, T0);
  assert(new Date(t.state.videos[0].scheduledAt) > T0);
  assert.strictEqual(t.state.videos[0].callbackAt, null);
  assert(t.state.log.some(x => /Call-back due/.test(x.m)));
  assert.strictEqual(L.tick(t.state, T0).changed, false);
});
test('tick uses India time for quiet hours', () => {
  // 17:30 UTC on Dec 20 is 23:00 in India: quiet hours
  const late = new Date('2026-12-20T17:30:00.000Z');
  const s = withVideo({ scheduledAt: new Date('2026-12-20T06:00:00.000Z').toISOString() });
  const ok = L.applyAct(s, { type: 'command', text: 'ok 1' }, late).state;
  const e = G.evaluate(ok.videos[0], { now: late, paused: false, videos: ok.videos });
  assert.strictEqual(e.ready, false);
  assert(/Quiet hours/.test(e.gates.filter(g => g.id === 'time')[0].detail));
});
test('commands: ok, wait, undo, stop work and a bad command changes nothing', () => {
  let s = withVideo();
  let r = L.applyAct(s, { type: 'command', text: 'OK 1' }, T0);
  assert(r.ok && r.state.videos[0].ok === 'yes');
  r = L.applyAct(r.state, { type: 'command', text: 'undo 1' }, T0);
  assert(r.ok && r.state.videos[0].ok === 'no');
  r = L.applyAct(r.state, { type: 'command', text: 'wait 1 45' }, T0);
  assert(r.ok && r.state.videos[0].callbackAt);
  const before = JSON.stringify(r.state.videos);
  const bad = L.applyAct(r.state, { type: 'command', text: 'launch the rocket' }, T0);
  assert(!bad.ok);
  assert.strictEqual(JSON.stringify(bad.state.videos), before);
  r = L.applyAct(r.state, { type: 'command', text: 'stop 1' }, T0);
  assert.strictEqual(r.state.videos[0].status, 'stopped');
  assert(!L.applyAct(r.state, { type: 'command', text: 'ok 1' }, T0).ok, 'a stopped video cannot be approved');
});
test('caption change after OK cancels the OK', () => {
  let s = L.applyAct(withVideo(), { type: 'command', text: 'ok 1' }, T0).state;
  s = L.applyAct(s, { type: 'caption', id: 1, caption: 'Different words' }, T0).state;
  const e = G.evaluate(s.videos[0], { now: new Date('2026-12-20T06:10:00.000Z'), paused: false, videos: s.videos });
  assert.strictEqual(e.ready, false);
  assert.strictEqual(e.gates.filter(g => g.id === 'same')[0].pass, false);
});
test('caption: unknown video, idea stage and posted video are refused; long text is cut', () => {
  const s = withVideo();
  assert(!L.applyAct(s, { type: 'caption', id: 99, caption: 'x' }, T0).ok);
  const idea = withVideo({ stage: 'idea' });
  assert(!L.applyAct(idea, { type: 'caption', id: 1, caption: 'x' }, T0).ok);
  const r = L.applyAct(s, { type: 'caption', id: 1, caption: 'y'.repeat(5000) }, T0);
  assert.strictEqual(r.state.videos[0].caption.length, 2000);
});
test('take a topic: makes one idea, only once', () => {
  const s = L.emptyState(T0);
  s.topics.push({ id: 't1', title: 'Topic', urls: ['https://a.com/x'], sourceText: 'src', taken: false });
  const r = L.applyAct(s, { type: 'take', topicId: 't1' }, T0);
  assert(r.ok);
  assert.strictEqual(r.state.videos.length, 1);
  assert.strictEqual(r.state.videos[0].sourceText, 'src');
  assert.strictEqual(r.state.nextId, 2);
  assert(!L.applyAct(r.state, { type: 'take', topicId: 't1' }, T0).ok);
  assert(!L.applyAct(r.state, { type: 'take', topicId: 'nope' }, T0).ok);
});
test('attach file: schedules, needs a title and caption, new file cancels the OK', () => {
  const s = withVideo({ stage: 'script', file: '', fileVersion: 0 });
  assert(!L.applyAct(s, { type: 'attach', id: 1, file: '  ' }, T0).ok);
  const noCap = withVideo({ stage: 'script', caption: '' });
  assert(!L.applyAct(noCap, { type: 'attach', id: 1, file: 'a.mp4' }, T0).ok);
  const r = L.applyAct(s, { type: 'attach', id: 1, file: 'https://drive.example/v1' }, T0);
  assert(r.ok);
  const v = r.state.videos[0];
  assert.strictEqual(v.stage, 'edited');
  assert(new Date(v.scheduledAt) >= new Date(T0.getTime() + 30 * 60000));
  assert(!G.isQuietHour(new Date(v.scheduledAt)));
  let a = L.applyAct(r.state, { type: 'command', text: 'ok 1' }, T0).state;
  a = L.applyAct(a, { type: 'attach', id: 1, file: 'https://drive.example/v2' }, T0).state;
  assert.strictEqual(a.videos[0].fileVersion, 2);
  assert.strictEqual(G.evaluate(a.videos[0], { now: T0, paused: false, videos: a.videos }).gates.filter(g => g.id === 'same')[0].pass, false);
});
test('pick slot never lands in quiet hours and is 30+ minutes away', () => {
  for (let h = 0; h < 24; h++) {
    const now = new Date(2026, 11, 20, h, 17, 0, 0);
    const slot = L.pickSlot(now);
    assert(slot.getTime() >= now.getTime() + 30 * 60000, 'hour ' + h);
    assert(!G.isQuietHour(slot), 'hour ' + h);
  }
});
test('pick title option; refuse one that is not offered', () => {
  const s = withVideo({ titleOptions: ['A', 'B', 'C'], title: 'A' });
  assert.strictEqual(L.applyAct(s, { type: 'title', id: 1, index: 1 }, T0).state.videos[0].title, 'B');
  assert(!L.applyAct(s, { type: 'title', id: 1, index: 7 }, T0).ok);
});
test('settings: needs a few words and is cut to 200', () => {
  const s = L.emptyState(T0);
  assert(!L.applyAct(s, { type: 'settings', niche: 'a' }, T0).ok);
  assert.strictEqual(L.applyAct(s, { type: 'settings', niche: 'z'.repeat(400) }, T0).state.settings.niche.length, 200);
});
test('unknown actions change nothing', () => {
  const s = withVideo();
  assert(!L.applyAct(s, { type: 'explode' }, T0).ok);
  assert(!L.applyAct(s, null, T0).ok);
  assert(!L.applyAct(s, 'ok 1', T0).ok);
});
test('research result: adds topics with source text, skips repeats, keeps taken ones', () => {
  const s = L.emptyState(T0);
  const sources = [{ title: 'Story one', url: 'https://a.com/1', snippet: 'About tools', site: 'a.com' }];
  const found = [{ title: 'Free tools', why: 'w', urls: ['https://a.com/1'], stories: 1, sites: 1, recent: 1, score: 30, basis: 'b' }];
  const r = L.applyResearch(s, found, sources, T0);
  assert.strictEqual(r.added, 1);
  assert(/Story one/.test(r.state.topics[0].sourceText));
  const r2 = L.applyResearch(r.state, found, sources, T0);
  assert.strictEqual(r2.added, 0);
});
test('research result: list is capped at 30 untaken topics', () => {
  let s = L.emptyState(T0);
  const found = [];
  for (let i = 0; i < 45; i++) found.push({ title: 'Topic ' + i, why: '', urls: ['https://a.com/' + i], stories: 1, sites: 1, recent: 0, score: i, basis: '' });
  s = L.applyResearch(s, found, [], T0).state;
  assert.strictEqual(s.topics.length, 30);
  assert.strictEqual(s.topics[0].title, 'Topic 44');
});

/* ---------- sources ---------- */
test('rss parser: takes title, link, date, real site; ignores items without https', () => {
  const xml = '<rss><channel><item><title>Big &amp; small</title><link>https://news.google.com/rss/articles/abc</link>' +
    '<pubDate>Sat, 19 Dec 2026 10:00:00 GMT</pubDate><description>&lt;a href="x"&gt;Hello&lt;/a&gt; world</description>' +
    '<source url="https://www.example.com">Example</source></item>' +
    '<item><title>No link</title><link>http://insecure</link></item></channel></rss>';
  const out = parseRss(xml);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].title, 'Big & small');
  assert.strictEqual(out[0].site, 'example.com');
  assert.strictEqual(out[0].snippet, 'Hello world');
  assert.strictEqual(out[0].publishedAt, '2026-12-19T10:00:00.000Z');
});
test('hn parser: falls back to the discussion link', () => {
  const out = parseHn({ hits: [{ title: 'A', url: 'https://x.com/a', created_at: '2026-12-19T00:00:00Z', objectID: '1' }, { title: 'B', url: null, objectID: '22' }, { title: '' }] });
  assert.strictEqual(out.length, 2);
  assert.strictEqual(out[1].url, 'https://news.ycombinator.com/item?id=22');
});

/* ---------- handler, end to end with fakes ---------- */
function makeApp(over) {
  const store = memoryStore({});
  let nowRef = T0;
  const o = Object.assign({
    env, store, failDelayMs: 0, now: () => nowRef,
    agents: { research: async () => ({ ok: false, errors: ['x'] }), script: async () => ({ ok: false, errors: ['x'] }), title: async () => ({ ok: false, errors: ['x'] }) },
    getSources: async () => []
  }, over || {});
  const app = createApp(o);
  return { app, store, setNow: d => { nowRef = d; }, o };
}
async function loginToken(app) {
  const r = await app.login({ method: 'POST', headers: {}, body: { passcode: 'abcd-efgh-jklm-npqr' } });
  assert.strictEqual(r.status, 200);
  return r.body.token;
}
const authed = (token, method, body) => ({ method, headers: { authorization: 'Bearer ' + token }, body: body || {} });

test('login: wrong passcode is 401 and gives no token; GET is refused', async () => {
  const { app } = makeApp();
  const bad = await app.login({ method: 'POST', headers: {}, body: { passcode: 'nope' } });
  assert.strictEqual(bad.status, 401);
  assert(!bad.body.token);
  assert.strictEqual((await app.login({ method: 'GET', headers: {}, body: {} })).status, 405);
});
test('every door except login and health needs a signed-in token', async () => {
  const { app } = makeApp();
  for (const door of ['state', 'act', 'agent']) {
    const method = door === 'state' ? 'GET' : 'POST';
    assert.strictEqual((await app[door]({ method, headers: {}, body: {} })).status, 401, door + ' without token');
    assert.strictEqual((await app[door]({ method, headers: { authorization: 'Bearer junk' }, body: {} })).status, 401, door + ' with junk');
  }
});
test('first state request creates the factory and saves it', async () => {
  const { app, store } = makeApp();
  const token = await loginToken(app);
  const r = await app.state(authed(token, 'GET'));
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.state.v, 2);
  assert.strictEqual(r.body.state.videos.length, 0);
  assert.strictEqual((await store.get()).state.v, 2);
});
test('act: command changes saved state; a bad command is reported and not saved', async () => {
  const { app, store } = makeApp();
  const token = await loginToken(app);
  const base = L.emptyState(T0);
  base.videos.push(withVideo().videos[0]);
  await store.put(base, 0);
  const ok = await app.act(authed(token, 'POST', { type: 'command', text: 'ok 1' }));
  assert.strictEqual(ok.body.ok, true);
  assert.strictEqual((await store.get()).state.videos[0].ok, 'yes');
  const v = (await store.get()).version;
  const bad = await app.act(authed(token, 'POST', { type: 'command', text: 'zzz' }));
  assert.strictEqual(bad.body.ok, false);
  assert.strictEqual((await store.get()).version, v, 'nothing was written');
});
test('act: two devices at once, neither change is lost', async () => {
  const { app, store } = makeApp();
  const token = await loginToken(app);
  const base = L.emptyState(T0);
  base.videos.push(withVideo().videos[0], Object.assign({}, withVideo().videos[0], { id: 2 }));
  await store.put(base, 0);
  const realGet = store.get.bind(store);
  let first = true;
  store.get = async () => { const r = await realGet(); if (first) { first = false; await store.put(Object.assign({}, r.state, { paused: true }), r.version); } return r; };
  const r = await app.act(authed(token, 'POST', { type: 'command', text: 'ok 2' }));
  assert.strictEqual(r.body.ok, true);
  const s = (await realGet()).state;
  assert.strictEqual(s.paused, true, 'the other device\'s change survived');
  assert.strictEqual(s.videos[1].ok, 'yes', 'and so did mine');
});
test('state: keeps retrying then gives a clear error instead of overwriting', async () => {
  const base = L.emptyState(T0);
  base.videos.push(withVideo({ scheduledAt: new Date('2026-12-19T06:00:00.000Z').toISOString() }).videos[0]);
  const s2 = memoryStore(base);
  s2.put = async () => ({ ok: false });
  const a2 = makeApp({ store: s2 }).app;
  const t2 = await loginToken(a2);
  await assert.rejects(() => a2.state(authed(t2, 'GET')), /Another device/);
});
test('agent research: stores topics from the supplied sources only', async () => {
  const sources = [{ title: 'S', url: 'https://a.com/1', publishedAt: T0.toISOString(), snippet: 'snip', site: 'a.com' }];
  const agents = {
    research: async input => {
      assert(input.sources.length === 1 && input.niche);
      return { ok: true, value: [{ title: 'Tool talk', why: 'w', urls: ['https://a.com/1'], stories: 1, sites: 1, recent: 1, score: 30, basis: 'b' }] };
    }
  };
  const { app, store } = makeApp({ agents: Object.assign({}, makeApp().o.agents, agents), getSources: async () => sources });
  const token = await loginToken(app);
  const r = await app.agent(authed(token, 'POST', { agent: 'research' }));
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.state.topics.length, 1);
  assert(/snip/.test((await store.get()).state.topics[0].sourceText));
});
test('agent research: no sources, bad model answer and thrown errors become clear messages', async () => {
  let a = makeApp();
  let token = await loginToken(a.app);
  let r = await a.app.agent(authed(token, 'POST', { agent: 'research' }));
  assert.strictEqual(r.status, 502);
  assert(/news sources/.test(r.body.message));

  a = makeApp({ getSources: async () => [{ title: 's', url: 'https://a.com/1' }] });
  token = await loginToken(a.app);
  r = await a.app.agent(authed(token, 'POST', { agent: 'research' }));
  assert.strictEqual(r.status, 502);
  assert(/valid topics/.test(r.body.message));

  a = makeApp({ getSources: async () => { throw new Error('Could not reach Gemini (network error).'); } });
  token = await loginToken(a.app);
  r = await a.app.agent(authed(token, 'POST', { agent: 'research' }));
  assert.strictEqual(r.status, 502);
  assert(/Gemini/.test(r.body.message));
});
test('agent script then title: video moves to script stage, gets caption and title', async () => {
  const agents = {
    script: async input => { assert(input.sourceText === 'src text'); return { ok: true, value: { hooks: ['a', 'b', 'c'], script: 'Body. [CHECK]', caption: 'Cap', flagged: [{}], needsCheck: true } }; },
    title: async input => { assert(input.script === 'Body. [CHECK]'); return { ok: true, value: { titles: ['T1', 'T2', 'T3'], thumbnail: 'thumb', description: 'desc' } }; }
  };
  const { app, store } = makeApp({ agents: Object.assign({}, makeApp().o.agents, agents) });
  const token = await loginToken(app);
  const base = L.emptyState(T0);
  base.nextId = 2;
  base.videos.push({ id: 1, title: 'Idea', kind: 'general', stage: 'idea', status: 'awaiting', caption: '', file: '', fileVersion: 0, ok: 'no', okMark: null, scheduledAt: null, postedAt: null, callbackAt: null, sourceText: 'src text', urls: [] });
  await store.put(base, 0);
  let r = await app.agent(authed(token, 'POST', { agent: 'title', id: 1 }));
  assert.strictEqual(r.status, 409, 'title needs a script first');
  r = await app.agent(authed(token, 'POST', { agent: 'script', id: 1 }));
  assert.strictEqual(r.body.ok, true);
  let v = (await store.get()).state.videos[0];
  assert.strictEqual(v.stage, 'script');
  assert.strictEqual(v.caption, 'Cap');
  assert.strictEqual(v.needsCheck, true);
  r = await app.agent(authed(token, 'POST', { agent: 'title', id: 1 }));
  v = (await store.get()).state.videos[0];
  assert.strictEqual(v.title, 'T1');
  assert.deepStrictEqual(v.titleOptions, ['T1', 'T2', 'T3']);
});
test('agent: no source text, unknown video, unknown agent, posted video', async () => {
  const { app, store } = makeApp();
  const token = await loginToken(app);
  const base = L.emptyState(T0);
  base.videos.push({ id: 1, title: 'x', stage: 'idea', status: 'awaiting', sourceText: '' }, { id: 2, title: 'y', stage: 'posted', status: 'posted', sourceText: 'z' });
  await store.put(base, 0);
  assert.strictEqual((await app.agent(authed(token, 'POST', { agent: 'script', id: 1 }))).status, 409);
  assert.strictEqual((await app.agent(authed(token, 'POST', { agent: 'script', id: 9 }))).status, 404);
  assert.strictEqual((await app.agent(authed(token, 'POST', { agent: 'script', id: 2 }))).status, 409);
  assert.strictEqual((await app.agent(authed(token, 'POST', { agent: 'dance' }))).status, 400);
});
test('health: reports database and key presence, never values', async () => {
  const { app } = makeApp();
  const r = await app.health({ method: 'GET', headers: {}, body: {} });
  assert.strictEqual(r.body.database, true);
  assert.strictEqual(r.body.gemini, true);
  assert(!JSON.stringify(r.body).includes('secret-1'));
  const broken = makeApp({ store: { get: async () => { throw new Error('down'); }, put: async () => ({ ok: false }) } });
  assert.strictEqual((await broken.app.health({ method: 'GET', headers: {}, body: {} })).body.database, false);
});


/* ---------- provider probe ---------- */
function fakeNet(routes) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    for (const [match, reply] of routes) {
      if (url.indexOf(match) >= 0) { const r = typeof reply === 'function' ? reply(url, init) : reply; return { status: r.status, ok: r.status < 300, json: async () => r.body }; }
    }
    return { status: 404, ok: false, json: async () => ({}) };
  };
  f.calls = calls;
  return f;
}
const probeEnv = Object.assign({}, env, { GEMINI_API_KEY: 'AQ.fake-gemini-key-123456', ELEVENLABS_API_KEY: 'sk_fake_eleven_key_123456' });
const probeUrl = (e) => ({ method: 'GET', headers: {}, body: {}, query: { probe: auth.probeToken(e) } });

test('probe: without the right token, no provider is contacted and nothing extra is shown', async () => {
  const net = fakeNet([]);
  const { app } = makeApp({ env: probeEnv, fetch: net });
  for (const q of [{}, { probe: 'nope' }, { probe: '' }, { probe: auth.probeToken(probeEnv).slice(0, 23) }]) {
    const r = await app.health({ method: 'GET', headers: {}, body: {}, query: q });
    assert(!('probe' in r.body));
  }
  assert.strictEqual(net.calls.length, 0);
});
test('probe: reports a working Gemini and lists flash models, never the key', async () => {
  const net = fakeNet([
    [':generateContent', { status: 200, body: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] } }],
    ['/models?', { status: 200, body: { models: [
      { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] }] } }]
  ]);
  const { app } = makeApp({ env: probeEnv, fetch: net, model: 'gemini-2.5-flash' });
  const r = await app.health(probeUrl(probeEnv));
  const g = r.body.probe.gemini;
  assert.strictEqual(g.modelAvailable, true);
  assert.strictEqual(g.generateWorks, true);
  assert.deepStrictEqual(g.flashModels, ['gemini-2.5-flash']);
  assert(!JSON.stringify(r.body).includes('AQ.fake-gemini-key'));
  const google = net.calls.filter(c => c.url.indexOf('googleapis.com') >= 0);
  assert(google.length === 2 && google.every(c => c.init.headers['x-goog-api-key'] === 'AQ.fake-gemini-key-123456' && c.url.indexOf('AQ.fake') < 0), 'key goes in a header, not the url');
  assert(net.calls.filter(c => c.url.indexOf('elevenlabs.io') >= 0).every(c => c.init.headers['xi-api-key'] === 'sk_fake_eleven_key_123456'));
});
test('probe: a wrong model name is reported with alternatives, and an echoed key is scrubbed', async () => {
  const net = fakeNet([
    [':generateContent', { status: 404, body: { error: { message: 'models/old is not found. key AQ.fake-gemini-key-123456' } } }],
    ['/models?', { status: 200, body: { models: [{ name: 'models/gemini-3-flash', supportedGenerationMethods: ['generateContent'] }] } }]
  ]);
  const { app } = makeApp({ env: probeEnv, fetch: net, model: 'old' });
  const r = await app.health(probeUrl(probeEnv));
  const g = r.body.probe.gemini;
  assert.strictEqual(g.modelAvailable, false);
  assert.strictEqual(g.generateStatus, 404);
  assert.deepStrictEqual(g.flashModels, ['gemini-3-flash']);
  assert(g.generateError.indexOf('***') >= 0 && g.generateError.indexOf('AQ.fake') < 0);
});
test('probe: network failure and missing keys are reported plainly', async () => {
  const down = async () => { throw new Error('boom'); };
  const { app } = makeApp({ env: probeEnv, fetch: down, model: 'm' });
  const r = await app.health(probeUrl(probeEnv));
  assert.strictEqual(r.body.probe.gemini.listStatus, 0);
  assert.strictEqual(r.body.probe.gemini.generateError, 'network error');
  const bare = Object.assign({}, env); delete bare.GEMINI_API_KEY;
  const { app: app2 } = makeApp({ env: bare, fetch: fakeNet([]) });
  const r2 = await app2.health(probeUrl(bare));
  assert.strictEqual(r2.body.probe.gemini.keySet, false);
  assert.strictEqual(r2.body.probe.elevenlabs.keySet, false);
});
test('probe: ElevenLabs shows plan, phone numbers and agents as counts only', async () => {
  const net = fakeNet([
    ['user/subscription', { status: 200, body: { tier: 'free', character_limit: 10000, character_count: 2500 } }],
    ['convai/phone-numbers', { status: 200, body: [] }],
    ['convai/agents', { status: 200, body: { agents: [{ agent_id: 'agent_secret_id', name: 'Manager' }] } }]
  ]);
  const { app } = makeApp({ env: Object.assign({}, probeEnv, { MY_PHONE: '+911234567890' }), fetch: net });
  const r = await app.health(probeUrl(probeEnv));
  const e = r.body.probe.elevenlabs;
  assert.strictEqual(e.tier, 'free'); assert.strictEqual(e.charactersLeft, 7500);
  assert.strictEqual(e.phoneNumbers, 0); assert.strictEqual(e.agents, 1); assert.strictEqual(e.myNumber, true);
  const text = JSON.stringify(r.body);
  assert(!text.includes('agent_secret_id') && !text.includes('+91123') && !text.includes('sk_fake_eleven'));
});

test('config files are valid JSON and point at real files', () => {
  const fs = require('fs'), path = require('path');
  const root = path.join(__dirname, '..');
  const v = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  JSON.parse(fs.readFileSync(path.join(root, 'capacitor.config.json'), 'utf8'));
  Object.keys(v.functions || {}).forEach(f => assert(fs.existsSync(path.join(root, f)), f + ' exists'));
  ['login', 'state', 'act', 'agent', 'health'].forEach(n => assert(fs.existsSync(path.join(root, 'api', n + '.js')), n));
  assert(fs.readFileSync(path.join(root, 'scripts/build-web.js'), 'utf8').indexOf('app.js') > -1);
});

(async () => {
  for (const t of queue) {
    try { await t.fn(); pass++; }
    catch (e) { fail++; console.log('FAIL ' + t.name + '\n   ' + (e && e.message)); }
  }
  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
