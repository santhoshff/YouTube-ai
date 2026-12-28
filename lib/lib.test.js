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
  assert(google.length === 4 && google.every(c => c.init.headers['x-goog-api-key'] === 'AQ.fake-gemini-key-123456' && c.url.indexOf('AQ.fake') < 0), 'key goes in a header, not the url');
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

/* ---------- YouTube and phone calls (all with fakes: no real service is contacted) ---------- */
const yt = require('./youtube.js');
const calls = require('./calls.js');
const crypto = require('crypto');
const fullEnv = Object.assign({}, env, {
  GOOGLE_CLIENT_ID: 'cid-123', GOOGLE_CLIENT_SECRET: 'csec-456', YOUTUBE_UPLOAD: 'on',
  ELEVENLABS_API_KEY: 'el-key-789', ELEVENLABS_AGENT_ID: 'agent_1', ELEVENLABS_PHONE_ID: 'phnum_1', MY_PHONE: '+919876543210', ELEVENLABS_WEBHOOK_SECRET: 'whsec_abc'
});
const R = (status, body, headers) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: k => (headers || {})[String(k).toLowerCase()] || null },
  json: async () => body, body: 'STREAM'
});
const SLOT_READY = new Date('2026-12-20T06:10:00.000Z'); // 11:40 in India, after the 11:30 slot
function fakeGoogle(opts) {
  const o = opts || {}; const log = [];
  const f = async (url, init) => {
    url = String(url); log.push({ url, init: init || {} });
    if (url.startsWith('https://oauth2.googleapis.com/token')) return o.token || R(200, { access_token: 'acc-1', refresh_token: 'ref-1' });
    if (url.startsWith('https://www.googleapis.com/youtube/v3/channels')) return R(200, { items: [{ snippet: { title: 'My Channel' } }] });
    if (url.startsWith('https://files.example.com/')) return o.source || R(200, {}, { 'content-length': '1000', 'content-type': 'video/mp4' });
    if (url.indexOf('upload_id=u1') > -1) { if (o.put === 'throw') throw new Error('reset'); return o.put || R(200, { id: 'yt123', status: { privacyStatus: 'private' } }); }
    if (url.startsWith('https://www.googleapis.com/upload/youtube/v3/videos?')) return o.init || R(200, {}, { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=u1' });
    throw new Error('unexpected ' + url);
  };
  f.log = log; return f;
}
const approvedReady = extra => {
  const s = withVideo(Object.assign({ file: 'https://files.example.com/a.mp4', description: 'Desc here' }, extra || {}));
  return L.applyAct(s, { type: 'command', text: 'ok 1' }, T0).state;
};

test('seal: round trip, wrong key and tampering fail, nothing readable inside', () => {
  const blob = auth.seal(env, 'refresh-token-XYZ');
  assert(!blob.includes('refresh-token-XYZ'));
  assert.strictEqual(auth.unseal(env, blob), 'refresh-token-XYZ');
  assert.strictEqual(auth.unseal(Object.assign({}, env, { APP_SECRET: 'other' }), blob), null);
  assert.strictEqual(auth.unseal(env, blob.slice(0, -3) + 'AAA'), null);
  assert.strictEqual(auth.unseal(env, 'junk'), null);
  assert.notStrictEqual(auth.seal(env, 'a'), auth.seal(env, 'a'), 'new random start each time');
});
test('oauth state: valid once signed, refused when expired, edited or foreign', () => {
  const s = auth.makeOauthState(env, T0.getTime(), 10);
  assert(auth.checkOauthState(env, s, T0.getTime() + 1000));
  assert(!auth.checkOauthState(env, s, T0.getTime() + 11 * 60000));
  assert(!auth.checkOauthState(env, s.slice(0, -2) + 'zz', T0.getTime()));
  assert(!auth.checkOauthState(Object.assign({}, env, { APP_SECRET: 'x' }), s, T0.getTime()));
  assert(!auth.checkOauthState(env, 'abc', T0.getTime()));
});
test('video link: only public https addresses are accepted', () => {
  yt.safeSourceUrl('https://files.example.com/a.mp4');
  ['http://files.example.com/a.mp4', 'https://localhost/a.mp4', 'https://127.0.0.1/a.mp4', 'https://10.0.0.5/a', 'https://user:pw@files.example.com/a',
    'https://files.example.com:8443/a', 'https://intranet/a', 'https://[::1]/a', 'my-video.mp4', '', 'https://meta.internal/a'].forEach(u => {
    assert.throws(() => yt.safeSourceUrl(u), u + ' should be refused');
  });
});
test('upload: sends size and metadata, defaults to private, key never in a URL', async () => {
  const f = fakeGoogle();
  const out = await yt.upload(fullEnv, f, { accessToken: 'acc-1', fileUrl: 'https://files.example.com/a.mp4', title: 'Hello <b>', description: 'D', tags: ['a', 'b'], privacy: yt.privacyOf(fullEnv) });
  assert.strictEqual(out.id, 'yt123'); assert.strictEqual(out.url, 'https://youtu.be/yt123'); assert.strictEqual(out.privacy, 'private');
  const init = f.log.find(c => c.url.includes('uploadType=resumable'));
  const meta = JSON.parse(init.init.body);
  assert.strictEqual(meta.status.privacyStatus, 'private'); assert.strictEqual(meta.snippet.title, 'Hello b');
  assert.strictEqual(init.init.headers['x-upload-content-length'], '1000');
  const put = f.log.find(c => c.url.includes('upload_id=u1'));
  assert.strictEqual(put.init.method, 'PUT'); assert.strictEqual(put.init.headers['content-length'], '1000');
  assert(f.log.every(c => !c.url.includes('csec') && !c.url.includes('acc-1')));
});
test('upload: refuses pages, unknown size, huge files and redirects to private places before sending anything', async () => {
  const job = { accessToken: 'a', fileUrl: 'https://files.example.com/a.mp4', title: 'T' };
  const noUpload = f => assert(!f.log.some(c => c.url.includes('googleapis.com/upload')), 'nothing was sent to YouTube');
  let f = fakeGoogle({ source: R(200, {}, { 'content-length': '10', 'content-type': 'text/html' }) });
  await assert.rejects(yt.upload(fullEnv, f, job), /web page/); noUpload(f);
  f = fakeGoogle({ source: R(200, {}, { 'content-type': 'video/mp4' }) });
  await assert.rejects(yt.upload(fullEnv, f, job), /how big/); noUpload(f);
  f = fakeGoogle({ source: R(200, {}, { 'content-length': String(300 * 1048576), 'content-type': 'video/mp4' }) });
  await assert.rejects(yt.upload(fullEnv, f, job), /limit here/); noUpload(f);
  f = fakeGoogle({ source: R(302, {}, { location: 'https://127.0.0.1/secret' }) });
  await assert.rejects(yt.upload(fullEnv, f, job), /public web address/); noUpload(f);
  f = fakeGoogle({ source: R(404, {}) });
  await assert.rejects(yt.upload(fullEnv, f, job), /status 404/);
  await assert.rejects(yt.upload(fullEnv, fakeGoogle(), Object.assign({}, job, { title: '  ' })), /no title/);
});
test('upload: quota, refusal, and a broken connection are told apart', async () => {
  const job = { accessToken: 'a', fileUrl: 'https://files.example.com/a.mp4', title: 'T' };
  await assert.rejects(yt.upload(fullEnv, fakeGoogle({ init: R(403, { error: { message: 'quota exceeded' } }) }), job), /quota/);
  await assert.rejects(yt.upload(fullEnv, fakeGoogle({ init: R(401, { error: { message: 'bad token' } }) }), job), e => /refused to start/.test(e.message) && !e.maybePosted);
  await assert.rejects(yt.upload(fullEnv, fakeGoogle({ put: 'throw' }), job), e => e.maybePosted === true);
  await assert.rejects(yt.upload(fullEnv, fakeGoogle({ put: R(503, {}) }), job), e => e.maybePosted === true);
  await assert.rejects(yt.upload(fullEnv, fakeGoogle({ put: R(400, { error: {} }) }), job), e => e.maybePosted === false);
});

test('claimPost: needs all five gates, once only, and counts uploads in flight against the daily limit', () => {
  const no = L.claimPost(withVideo(), 1, SLOT_READY);
  assert.strictEqual(no.ok, false); assert(/your ok/i.test(no.message));
  const early = L.claimPost(approvedReady(), 1, T0); // 10:30, before the 11:30 slot
  assert.strictEqual(early.ok, false); assert(/time/i.test(early.message));
  const paused = approvedReady(); paused.paused = true;
  assert.strictEqual(L.claimPost(paused, 1, SLOT_READY).ok, false);
  const changed = approvedReady(); changed.videos[0].caption = 'edited after OK';
  assert.strictEqual(L.claimPost(changed, 1, SLOT_READY).ok, false);
  const c = L.claimPost(approvedReady(), 1, SLOT_READY);
  assert.strictEqual(c.ok, true); assert.strictEqual(c.state.videos[0].status, 'posting');
  assert.strictEqual(L.claimPost(c.state, 1, SLOT_READY).ok, false, 'a second tap does not start a second upload');
  const two = approvedReady();
  const extra = id => Object.assign({}, two.videos[0], { id, status: 'posting', postingAt: SLOT_READY.toISOString() });
  two.videos.push(extra(2), extra(3));
  assert(/daily limit/i.test(L.claimPost(two, 1, SLOT_READY).message));
});
test('finishPost: only a confirmed upload becomes posted; failures go back or are flagged for a manual check', () => {
  const claimed = L.claimPost(approvedReady(), 1, SLOT_READY).state;
  const good = L.finishPost(claimed, 1, { ok: true, id: 'yt1', url: 'https://youtu.be/yt1', privacy: 'private' }, SLOT_READY);
  assert.strictEqual(good.state.videos[0].status, 'posted'); assert.strictEqual(good.state.videos[0].youtubeId, 'yt1'); assert(good.state.videos[0].postedAt);
  assert.strictEqual(G.postedToday(good.state.videos, SLOT_READY), 1);
  const bad = L.finishPost(claimed, 1, { ok: false, message: 'YouTube refused.' }, SLOT_READY);
  assert.strictEqual(bad.state.videos[0].status, 'awaiting'); assert.strictEqual(bad.state.videos[0].ok, 'yes', 'OK is kept for a retry');
  const maybe = L.finishPost(claimed, 1, { ok: false, message: 'Connection broke.', maybePosted: true }, SLOT_READY);
  assert.strictEqual(maybe.state.videos[0].status, 'uncertain');
  assert.strictEqual(L.claimPost(maybe.state, 1, SLOT_READY).ok, false, 'no automatic retry after an uncertain upload');
  assert.strictEqual(L.finishPost(approvedReady(), 1, { ok: true, id: 'x', url: 'u', privacy: 'private' }, SLOT_READY).ok, false, 'cannot finish what never started');
});
test('tick: an upload that never reported back becomes "uncertain" after 15 minutes, never "posted"', () => {
  const claimed = L.claimPost(approvedReady(), 1, SLOT_READY).state;
  assert.strictEqual(L.tick(claimed, new Date(SLOT_READY.getTime() + 10 * 60000)).state.videos[0].status, 'posting');
  const t = L.tick(claimed, new Date(SLOT_READY.getTime() + 16 * 60000));
  assert.strictEqual(t.state.videos[0].status, 'uncertain'); assert.strictEqual(t.changed, true);
});

async function ytApp(over) {
  const f = fakeGoogle(over && over.google);
  const made = makeApp(Object.assign({ env: fullEnv, fetch: f }, (over && over.app) || {}));
  const token = await loginToken(made.app);
  return Object.assign(made, { f, token });
}
test('youtube door: connect needs sign-in and setup; the Google link carries a signed state and read-only-safe scopes', async () => {
  const bare = makeApp(); const t0 = await loginToken(bare.app);
  assert.strictEqual((await bare.app.youtube({ method: 'POST', headers: {}, body: { action: 'connect' } })).status, 401);
  assert.strictEqual((await bare.app.youtube(authed(t0, 'POST', { action: 'connect' }))).status, 409);
  const { app, token } = await ytApp();
  const r = await app.youtube(authed(token, 'POST', { action: 'connect' }));
  const u = new URL(r.body.url);
  assert.strictEqual(u.host, 'accounts.google.com'); assert.strictEqual(u.searchParams.get('access_type'), 'offline');
  assert(auth.checkOauthState(fullEnv, u.searchParams.get('state'), T0.getTime()));
  assert(!r.body.url.includes('csec-456'), 'the secret is never in the link');
});
test('youtube door: coming back from Google stores the sign-in sealed; a forged or declined return stores nothing', async () => {
  const { app, store, token } = await ytApp();
  const state = new URL((await app.youtube(authed(token, 'POST', { action: 'connect' }))).body.url).searchParams.get('state');
  const forged = await app.youtube({ method: 'GET', headers: {}, body: {}, query: { code: 'abc', state: 'x.y.z' } });
  assert.strictEqual(forged.status, 302); assert(forged.redirect.endsWith('failed'));
  assert.strictEqual(((await store.get()).state.secrets || {}).youtube, undefined);
  const declined = await app.youtube({ method: 'GET', headers: {}, body: {}, query: { error: 'access_denied', state } });
  assert(declined.redirect.endsWith('declined'));
  const ok = await app.youtube({ method: 'GET', headers: {}, body: {}, query: { code: 'abc', state } });
  assert(ok.redirect.endsWith('connected'));
  const saved = (await store.get()).state;
  assert(!JSON.stringify(saved).includes('ref-1'), 'the refresh token is not stored in clear');
  assert.strictEqual(auth.unseal(fullEnv, saved.secrets.youtube.token), 'ref-1');
  const seen = await app.state(authed(token, 'GET'));
  assert(!JSON.stringify(seen.body).includes('secrets') && !JSON.stringify(seen.body).includes(saved.secrets.youtube.token), 'the dashboard never receives it');
  assert.strictEqual(seen.body.conn.youtube.connected, true); assert.strictEqual(seen.body.conn.youtube.channel, 'My Channel');
});
async function connected(over) {
  const x = await ytApp(over);
  const base = approvedReady(); base.secrets = { youtube: { token: auth.seal(fullEnv, 'ref-1'), channel: 'My Channel', at: T0.toISOString() } };
  await x.store.put(base, 0); x.setNow(SLOT_READY);
  return x;
}
test('post: all gates green + connected uploads once, as private, and records it', async () => {
  const { app, store, token, f } = await connected();
  const r = await app.youtube(authed(token, 'POST', { action: 'post', id: 1 }));
  assert.strictEqual(r.body.ok, true, r.body.message);
  const v = (await store.get()).state.videos[0];
  assert.strictEqual(v.status, 'posted'); assert.strictEqual(v.youtubeId, 'yt123'); assert.strictEqual(v.privacy, 'private');
  assert.strictEqual(f.log.filter(c => c.url.includes('uploadType=resumable')).length, 1);
  const again = await app.youtube(authed(token, 'POST', { action: 'post', id: 1 }));
  assert.strictEqual(again.body.ok, false);
  assert.strictEqual(f.log.filter(c => c.url.includes('uploadType=resumable')).length, 1, 'no second upload');
});
test('post: refused with no OK, outside the slot, paused, switched off or not connected, and nothing is sent', async () => {
  const sent = f => f.log.filter(c => c.url.includes('googleapis.com/upload')).length;
  let x = await connected(); x.setNow(T0);
  assert.strictEqual((await x.app.youtube(authed(x.token, 'POST', { action: 'post', id: 1 }))).body.ok, false); assert.strictEqual(sent(x.f), 0);
  x = await connected(); let st = (await x.store.get()); st.state.paused = true; await x.store.put(st.state, st.version);
  assert.strictEqual((await x.app.youtube(authed(x.token, 'POST', { action: 'post', id: 1 }))).body.ok, false); assert.strictEqual(sent(x.f), 0);
  x = await connected(); st = await x.store.get(); st.state.videos[0].ok = 'no'; await x.store.put(st.state, st.version);
  assert.strictEqual((await x.app.youtube(authed(x.token, 'POST', { action: 'post', id: 1 }))).body.ok, false); assert.strictEqual(sent(x.f), 0);
  const off = makeApp({ env: Object.assign({}, fullEnv, { YOUTUBE_UPLOAD: 'off' }), fetch: fakeGoogle() });
  const t = await loginToken(off.app);
  assert.strictEqual((await off.app.youtube(authed(t, 'POST', { action: 'post', id: 1 }))).status, 409);
  const nc = await ytApp(); await nc.store.put(approvedReady(), 0); nc.setNow(SLOT_READY);
  assert.strictEqual((await nc.app.youtube(authed(nc.token, 'POST', { action: 'post', id: 1 }))).status, 409);
  assert.strictEqual(sent(nc.f), 0);
  const bare = makeApp(); const bt = await loginToken(bare.app);
  assert.strictEqual((await bare.app.youtube({ method: 'POST', headers: {}, body: { action: 'post', id: 1 } })).status, 401);
});
test('post: a refused upload leaves the video waiting with its OK; a broken connection is flagged, not retried', async () => {
  let x = await connected({ google: { init: R(403, { error: { message: 'forbidden' } }) } });
  let r = await x.app.youtube(authed(x.token, 'POST', { action: 'post', id: 1 }));
  assert.strictEqual(r.body.ok, false);
  let v = (await x.store.get()).state.videos[0]; assert.strictEqual(v.status, 'awaiting'); assert.strictEqual(v.ok, 'yes');
  x = await connected({ google: { put: 'throw' } });
  r = await x.app.youtube(authed(x.token, 'POST', { action: 'post', id: 1 }));
  assert.strictEqual(r.body.ok, false); assert(/Studio/.test(r.body.message));
  assert.strictEqual((await x.store.get()).state.videos[0].status, 'uncertain');
  x = await connected({ google: { token: R(400, { error: 'invalid_grant' }) } });
  r = await x.app.youtube(authed(x.token, 'POST', { action: 'post', id: 1 }));
  assert(/Connect YouTube again/.test(r.body.message)); assert.strictEqual((await x.store.get()).state.videos[0].status, 'awaiting');
});
test('disconnect removes the saved sign-in', async () => {
  const { app, store, token } = await connected();
  const r = await app.youtube(authed(token, 'POST', { action: 'disconnect' }));
  assert.strictEqual(r.body.conn.youtube.connected, false);
  assert.strictEqual(((await store.get()).state.secrets || {}).youtube, undefined);
});

function signedHook(secret, payload, t) {
  const raw = JSON.stringify(payload); const ts = t == null ? Math.floor(SLOT_READY.getTime() / 1000) : t;
  const v0 = crypto.createHmac('sha256', secret).update(ts + '.' + raw).digest('hex');
  return { method: 'POST', headers: { 'elevenlabs-signature': 't=' + ts + ',v0=' + v0 }, body: {}, rawBody: raw };
}
const callPayload = (conv, vid, decision, minutes) => ({
  type: 'post_call_transcription', event_timestamp: 1,
  data: { conversation_id: conv, status: 'done', analysis: { data_collection_results: { decision: { value: decision }, wait_minutes: { value: minutes } } }, conversation_initiation_client_data: { dynamic_variables: { video_id: String(vid) } } }
});
test('signature: right secret passes; wrong secret, edited body, old message and missing header fail', () => {
  const h = signedHook('whsec_abc', { a: 1 });
  const sig = h.headers['elevenlabs-signature'], now = Math.floor(SLOT_READY.getTime() / 1000);
  assert(calls.verifySignature('whsec_abc', sig, h.rawBody, now));
  assert(!calls.verifySignature('other', sig, h.rawBody, now));
  assert(!calls.verifySignature('whsec_abc', sig, h.rawBody + ' ', now));
  assert(!calls.verifySignature('whsec_abc', sig, h.rawBody, now + 3600));
  assert(!calls.verifySignature('whsec_abc', undefined, h.rawBody, now));
  assert(!calls.verifySignature('', sig, h.rawBody, now));
});
test('call: placing sends the key as a header, the right ids, and hides secrets in errors', async () => {
  let seen;
  const f = async (url, init) => { seen = { url, init }; return R(200, { success: true, conversation_id: 'conv_1', callSid: 'CA1' }); };
  const out = await calls.place(fullEnv, f, { id: 1, title: 'Free tools', plannedText: 'today at 11:30 am', gateText: 'Your OK' });
  assert.strictEqual(out.conversationId, 'conv_1');
  assert.strictEqual(seen.init.headers['xi-api-key'], 'el-key-789');
  const b = JSON.parse(seen.init.body);
  assert.strictEqual(b.agent_id, 'agent_1'); assert.strictEqual(b.agent_phone_number_id, 'phnum_1'); assert.strictEqual(b.to_number, '+919876543210');
  assert.strictEqual(b.conversation_initiation_client_data.dynamic_variables.video_id, '1');
  assert(!seen.url.includes('el-key') && !seen.init.body.includes('el-key'));
  const bad = async () => R(422, { detail: { message: 'number +919876543210 not allowed, key el-key-789' } });
  await assert.rejects(calls.place(fullEnv, bad, { id: 1 }), e => !/919876543210|el-key-789/.test(e.message) && /could not start/.test(e.message));
});
test('call door: needs sign-in and setup, only for videos waiting on you, and not twice in two minutes', async () => {
  const bare = makeApp(); const bt = await loginToken(bare.app);
  assert.strictEqual((await bare.app.call(authed(bt, 'POST', { id: 1 }))).status, 409);
  const f = async () => R(200, { success: true, conversation_id: 'conv_1' });
  const x = makeApp({ env: fullEnv, fetch: f }); const token = await loginToken(x.app);
  assert.strictEqual((await x.app.call({ method: 'POST', headers: {}, body: { id: 1 } })).status, 401);
  await x.store.put(withVideo(), 0);
  const r = await x.app.call(authed(token, 'POST', { id: 1 }));
  assert.strictEqual(r.body.ok, true); assert.strictEqual((await x.store.get()).state.videos[0].callId, 'conv_1');
  assert.strictEqual((await x.app.call(authed(token, 'POST', { id: 1 }))).status, 429);
  assert.strictEqual((await x.app.call(authed(token, 'POST', { id: 9 }))).status, 404);
});
async function hookApp(decision, minutes, conv) {
  const x = makeApp({ env: fullEnv, fetch: async () => R(200, { success: true, conversation_id: 'conv_1' }) });
  const token = await loginToken(x.app);
  await x.store.put(withVideo(), 0); x.setNow(SLOT_READY);
  await x.app.call(authed(token, 'POST', { id: 1 }));
  const res = await x.app.hook(signedHook('whsec_abc', callPayload(conv || 'conv_1', 1, decision, minutes)));
  return Object.assign(x, { res, video: async () => (await x.store.get()).state.videos[0] });
}
test('call result: "approve" gives your OK and nothing more; it cannot post', async () => {
  const x = await hookApp('approve'); const v = await x.video();
  assert.strictEqual(x.res.status, 200); assert.strictEqual(v.ok, 'yes'); assert.strictEqual(v.status, 'awaiting'); assert.strictEqual(v.callId, null);
  assert.strictEqual(G.evaluate(v, { now: SLOT_READY, paused: false, videos: [v] }).gates.filter(g => g.id === 'same')[0].pass, true);
});
test('call result: "wait" books a call-back; "reject" and unclear leave it unapproved and unstopped', async () => {
  let v = await (await hookApp('wait', 45)).video();
  assert.strictEqual(v.ok, 'no'); assert.strictEqual(new Date(v.callbackAt).getTime(), SLOT_READY.getTime() + 45 * 60000);
  for (const d of ['reject', 'none', 'banana']) {
    v = await (await hookApp(d)).video();
    assert.strictEqual(v.ok, 'no'); assert.strictEqual(v.status, 'awaiting'); assert.strictEqual(v.callbackAt, null);
  }
});
test('call result: bad signature, wrong call, repeated call and other event types change nothing', async () => {
  const x = makeApp({ env: fullEnv, fetch: async () => R(200, { success: true, conversation_id: 'conv_1' }) });
  const token = await loginToken(x.app); await x.store.put(withVideo(), 0); x.setNow(SLOT_READY);
  await x.app.call(authed(token, 'POST', { id: 1 }));
  const before = (await x.store.get()).version;
  assert.strictEqual((await x.app.hook(signedHook('wrong-secret', callPayload('conv_1', 1, 'approve')))).status, 401);
  assert.strictEqual((await x.app.hook(signedHook('whsec_abc', callPayload('conv_1', 1, 'approve'), Math.floor(SLOT_READY.getTime() / 1000) - 7200))).status, 401);
  assert.strictEqual((await x.app.hook({ method: 'POST', headers: {}, body: {}, rawBody: '{}' })).status, 401);
  assert.strictEqual((await x.app.hook(signedHook('whsec_abc', callPayload('conv_OTHER', 1, 'approve')))).body.applied, false);
  assert.strictEqual((await x.app.hook(signedHook('whsec_abc', { type: 'post_call_audio', data: { conversation_id: 'conv_1' } }))).body.ignored, true);
  assert.strictEqual((await x.store.get()).version, before, 'nothing was written');
  assert.strictEqual((await x.app.hook(signedHook('whsec_abc', callPayload('conv_1', 1, 'approve')))).body.applied, true);
  assert.strictEqual((await x.app.hook(signedHook('whsec_abc', callPayload('conv_1', 1, 'approve')))).body.applied, false, 'the same call cannot approve twice');
});

test('config files are valid JSON and point at real files', () => {
  const fs = require('fs'), path = require('path');
  const root = path.join(__dirname, '..');
  const v = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  JSON.parse(fs.readFileSync(path.join(root, 'capacitor.config.json'), 'utf8'));
  Object.keys(v.functions || {}).forEach(f => assert(fs.existsSync(path.join(root, f)), f + ' exists'));
  ["login", "state", "act", "agent", "health", "youtube", "call", "hook", "cron"].forEach(n => assert(fs.existsSync(path.join(root, 'api', n + '.js')), n));
  assert(fs.readFileSync(path.join(root, 'scripts/build-web.js'), 'utf8').indexOf('app.js') > -1);
  assert(fs.readFileSync(path.join(root, 'scripts/build-web.js'), 'utf8').indexOf('yt-tools.js') > -1);
});

test('voice profile and seo edits save cleanly without breaking OK gate on description/tags', async () => {
  const { app, store } = makeApp();
  const token = await loginToken(app);
  const base = L.emptyState(T0);
  base.nextId = 2;
  base.videos.push(withVideo().videos[0]);
  await store.put(base, 0);

  let r = await app.act(authed(token, 'POST', { type: 'voice', voice: { audience: 'indie devs', avoid: 'unlock' } }));
  assert.strictEqual(r.body.ok, true);
  assert.strictEqual((await store.get()).state.settings.voice.audience, 'indie devs');

  await app.act(authed(token, 'POST', { type: 'command', text: 'ok 1' }));
  r = await app.act(authed(token, 'POST', { type: 'seo', id: 1, description: 'New desc', tags: 'ai, tools, ai' }));
  assert.strictEqual(r.body.ok, true);
  const v = (await store.get()).state.videos[0];
  assert.strictEqual(v.description, 'New desc');
  assert.deepStrictEqual(v.tags, ['ai', 'tools']);
  assert.strictEqual(G.evaluate(v, { now: new Date('2026-12-20T06:10:00.000Z'), paused: false, videos: [v] }).gates.filter(g => g.id === 'same')[0].pass, true);
});

test('agent seo and shorts routes update video state', async () => {
  const agents = {
    seo: async input => {
      assert(input.voice && input.voice.audience === 'devs');
      return { ok: true, value: { description: 'SEO desc', tags: ['a', 'b', 'c'], queries: ['q1', 'q2', 'q3'], queryChecks: [] } };
    },
    shorts: async input => {
      assert(input.script === 'Body');
      return { ok: true, value: { shorts: [{ hook: 'Stop doing this', script: 'Short body', thumbText: 'STOP NOW' }] } };
    }
  };
  const { app, store } = makeApp({ agents: Object.assign({}, makeApp().o.agents, agents) });
  const token = await loginToken(app);
  const base = L.emptyState(T0);
  base.settings.voice.audience = 'devs';
  base.nextId = 2;
  base.videos.push(withVideo({ stage: 'script', script: 'Body' }).videos[0]);
  await store.put(base, 0);

  let r = await app.agent(authed(token, 'POST', { agent: 'seo', id: 1 }));
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual((await store.get()).state.videos[0].tags, ['a', 'b', 'c']);

  r = await app.agent(authed(token, 'POST', { agent: 'shorts', id: 1 }));
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await store.get()).state.videos[0].shorts.length, 1);
});

test('autopilot cron: authenticates, runs research -> take -> script -> title -> seo, and respects toggle/pause', async () => {
  const cronEnv = Object.assign({}, fullEnv, { CRON_SECRET: 'cron-sec-99' });
  const sources = [{ title: 'AI Launch', url: 'https://a.com/1', publishedAt: T0.toISOString(), snippet: 'Fast launch.', site: 'a.com' }];
  const agents = {
    research: async () => ({ ok: true, value: [{ title: 'AI Launch', why: 'Hot', urls: ['https://a.com/1'], stories: 1, sites: 1, recent: 1, score: 50, basis: 'b' }] }),
    script: async () => ({ ok: true, value: { hooks: ['h1', 'h2', 'h3'], script: 'Body words.', caption: 'Cap', flagged: [], needsCheck: false } }),
    title: async () => ({ ok: true, value: { titles: ['Launch Tool 2026', 'Option B', 'Option C'], thumbText: 'FAST AI', thumbnail: 'thumb', description: 'desc' } }),
    seo: async () => ({ ok: true, value: { description: 'SEO desc', tags: ['ai', 'launch', 'tool'], queries: ['q1', 'q2', 'q3'], queryChecks: [] } })
  };
  const { app, store } = makeApp({ env: cronEnv, agents, getSources: async () => sources });
  const token = await loginToken(app);

  assert.strictEqual((await app.cron({ method: 'GET', headers: {}, body: {}, query: {} })).status, 401);
  assert.strictEqual((await app.cron({ method: 'GET', headers: {}, body: {}, query: { secret: 'wrong' } })).status, 401);

  const r = await app.cron({ method: 'GET', headers: { authorization: 'Bearer cron-sec-99' }, body: {}, query: {} });
  assert.strictEqual(r.status, 200);
  const st = (await store.get()).state;
  assert.strictEqual(st.topics.length, 1);
  assert.strictEqual(st.videos.length, 1);
  assert.strictEqual(st.videos[0].stage, 'script');
  assert.strictEqual(st.videos[0].title, 'Launch Tool 2026');
  assert.deepStrictEqual(st.videos[0].tags, ['ai', 'launch', 'tool']);

  await app.act(authed(token, 'POST', { type: 'autopilot', enabled: false }));
  const off = await app.cron({ method: 'GET', headers: {}, body: {}, query: { secret: 'cron-sec-99' } });
  assert.strictEqual(off.body.autopilot, false);
  assert.strictEqual(off.body.actions.length, 0);
});

test('autopilot: auto-calls manager for edited video, re-calls after wait, and auto-posts immediately upon call approval', async () => {
  const f = fakeGoogle();
  const callsMade = [];
  const net = async (url, init) => {
    if (url.includes('elevenlabs.io')) {
      callsMade.push(JSON.parse(init.body));
      return R(200, { success: true, conversation_id: 'conv_auto_' + callsMade.length });
    }
    return f(url, init);
  };
  const cronEnv = Object.assign({}, fullEnv, { CRON_SECRET: 'cron-sec-99' });
  const { app, store, setNow } = makeApp({ env: cronEnv, fetch: net });
  setNow(SLOT_READY);

  const base = L.emptyState(T0);
  base.secrets = { youtube: { token: auth.seal(cronEnv, 'ref-1'), channel: 'My Channel', at: T0.toISOString() } };
  base.nextId = 2;
  base.videos.push({
    id: 1, title: 'Free tools', kind: 'general', stage: 'edited', status: 'awaiting',
    caption: 'Save this', description: 'Desc', tags: ['tools'], file: 'https://files.example.com/v1.mp4', fileVersion: 1,
    ok: 'no', okMark: null, scheduledAt: SLOT_READY.toISOString(), postedAt: null, callbackAt: null
  });
  await store.put(base, 0);

  // 1. Cron auto-places the manager approval call once
  let r = await app.cron({ method: 'GET', headers: {}, body: {}, query: { secret: 'cron-sec-99' } });
  assert.strictEqual(callsMade.length, 1);
  assert.ok(r.body.actions.includes('call:1'));

  // 2. Second cron right after does NOT spam another call
  setNow(new Date(SLOT_READY.getTime() + 15 * 60000));
  await app.cron({ method: 'GET', headers: {}, body: {}, query: { secret: 'cron-sec-99' } });
  assert.strictEqual(callsMade.length, 1);

  // 3. Manager webhook says "wait 20" -> callback becomes due -> cron auto-calls again
  await app.hook(signedHook('whsec_abc', callPayload('conv_auto_1', 1, 'wait', 20)));
  setNow(new Date(SLOT_READY.getTime() + 40 * 60000));
  await app.cron({ method: 'GET', headers: {}, body: {}, query: { secret: 'cron-sec-99' } });
  assert.strictEqual(callsMade.length, 2);

  // 4. Manager webhook says "approve" -> immediately auto-posts to YouTube because all 5 gates pass!
  const tNowSec = Math.floor((SLOT_READY.getTime() + 40 * 60000) / 1000);
  const hk = await app.hook(signedHook('whsec_abc', callPayload('conv_auto_2', 1, 'approve'), tNowSec));
  assert.strictEqual(hk.status, 200);
  assert.strictEqual(hk.body.applied, true);
  assert.strictEqual(hk.body.posted, true);
  const posted = (await store.get()).state.videos[0];
  assert.strictEqual(posted.status, 'posted');
  assert.strictEqual(posted.youtubeId, 'yt123');
});

test('attach immediately triggers manager call in Autopilot mode outside quiet hours', async () => {
  const callsMade = [];
  const net = async (url, init) => {
    callsMade.push(JSON.parse(init.body));
    return R(200, { success: true, conversation_id: 'conv_attach_1' });
  };
  const { app, store, setNow } = makeApp({ env: fullEnv, fetch: net });
  setNow(SLOT_READY);
  const token = await loginToken(app);
  const base = L.emptyState(T0);
  base.nextId = 2;
  base.videos.push({
    id: 1, title: 'Instant Call Video', kind: 'general', stage: 'script', status: 'awaiting',
    caption: 'Cap', file: '', fileVersion: 0, ok: 'no', okMark: null, scheduledAt: null, postedAt: null, callbackAt: null
  });
  await store.put(base, 0);

  const r = await app.act(authed(token, 'POST', { type: 'attach', id: 1, file: 'https://files.example.com/ready.mp4' }));
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.ok, true);
  assert.ok(/Calling you now/.test(r.body.message));
  assert.strictEqual(callsMade.length, 1);
  assert.strictEqual((await store.get()).state.videos[0].callId, 'conv_attach_1');
});

test('free manager ring (ntfy.sh): setup, test ring, auto-ring on attach, and auto-post on approve', async () => {
  const f = fakeGoogle();
  const rings = [];
  const net = async (url, init) => {
    if (url === 'https://ntfy.sh') {
      rings.push(JSON.parse(init.body));
      return R(200, { id: 'ntfy_1' });
    }
    return f(url, init);
  };
  const noElevenEnv = Object.assign({}, fullEnv, { ELEVENLABS_API_KEY: '', ELEVENLABS_AGENT_ID: '', ELEVENLABS_PHONE_ID: '', MY_PHONE: '', ELEVENLABS_WEBHOOK_SECRET: '' });
  const { app, store, setNow } = makeApp({ env: noElevenEnv, fetch: net });
  setNow(SLOT_READY);
  const token = await loginToken(app);

  // Reject too-short topic
  assert.strictEqual((await app.act(authed(token, 'POST', { type: 'ring_setup', topic: 'ab' }))).body.ok, false);

  // Save valid topic
  let r = await app.act(authed(token, 'POST', { type: 'ring_setup', topic: 'reelworks-test-99' }));
  assert.strictEqual(r.body.ok, true);
  assert.strictEqual(r.body.conn.ring.configured, true);
  assert.strictEqual(r.body.conn.ring.topic, 'reelworks-test-99');

  // Test ring
  const tr = await app.call(authed(token, 'POST', { test: true }));
  assert.strictEqual(tr.status, 200);
  assert.strictEqual(rings.length, 1);
  assert.strictEqual(rings[0].topic, 'reelworks-test-99');

  // Connect YouTube + attach video -> immediately rings phone via ntfy
  const st = (await store.get()).state;
  st.secrets = { youtube: { token: auth.seal(noElevenEnv, 'ref-1'), channel: 'My Channel', at: T0.toISOString() } };
  st.nextId = 2;
  st.videos.push({
    id: 1, title: 'Free Ring Video', kind: 'general', stage: 'script', status: 'awaiting',
    caption: 'Cap', file: '', fileVersion: 0, ok: 'no', okMark: null, scheduledAt: null, postedAt: null, callbackAt: null
  });
  await store.put(st, (await store.get()).version);

  r = await app.act(authed(token, 'POST', { type: 'attach', id: 1, file: 'https://files.example.com/v1.mp4' }));
  assert.strictEqual(r.status, 200);
  assert.ok(/Ringing your phone/.test(r.body.message));
  assert.strictEqual(rings.length, 2);
  assert.ok(rings[1].click.endsWith('/#call=1'));
  assert.ok((await store.get()).state.videos[0].ringAt);

  // Set scheduledAt to SLOT_READY so all 5 gates pass, then approve via in-app Voice Call -> auto-posts!
  const st2 = (await store.get()).state;
  st2.videos[0].scheduledAt = SLOT_READY.toISOString();
  await store.put(st2, (await store.get()).version);

  const dec = await app.act(authed(token, 'POST', { type: 'ring_decision', id: 1, decision: 'approve' }));
  assert.strictEqual(dec.status, 200);
  assert.strictEqual(dec.body.ok, true);
  const posted = (await store.get()).state.videos[0];
  assert.strictEqual(posted.status, 'posted');
  assert.strictEqual(posted.youtubeId, 'yt123');
});

test('youtube: normalizes Drive/Dropbox links, tags Shorts, schedules via publishAt, and syncs live stats', async () => {
  assert.strictEqual(
    yt.normalizeSourceUrl('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrSt/view?usp=sharing'),
    'https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOpQrSt&export=download&confirm=t'
  );
  assert.strictEqual(
    yt.normalizeSourceUrl('https://www.dropbox.com/s/abc/vid.mp4?dl=0'),
    'https://www.dropbox.com/s/abc/vid.mp4?dl=1'
  );

  const seen = [];
  const f = async (url, init) => {
    url = String(url);
    seen.push({ url, init: init || {} });
    if (url.startsWith('https://drive.usercontent.google.com/')) return R(200, {}, { 'content-length': '500', 'content-type': 'video/mp4' });
    if (url.indexOf('upload_id=u9') > -1) return R(200, { id: 'sh123', status: { privacyStatus: 'private', publishAt: '2026-12-20T13:30:00.000Z' } });
    if (url.startsWith('https://www.googleapis.com/upload/youtube/v3/videos?')) return R(200, {}, { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=u9' });
    if (url.startsWith('https://www.googleapis.com/youtube/v3/videos?part=statistics')) {
      return R(200, { items: [{ id: 'sh123', statistics: { viewCount: '1250000', likeCount: '54000', commentCount: '1200' }, status: { privacyStatus: 'public' }, contentDetails: { duration: 'PT45S' } }] });
    }
    throw new Error('unexpected ' + url);
  };
  const pubAt = '2026-12-20T13:30:00.000Z';
  const up = await yt.upload(fullEnv, f, {
    accessToken: 'acc', format: 'short', privacy: 'public', publishAt: pubAt, now: T0.toISOString(),
    fileUrl: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrSt/view', title: 'Fast AI tip', description: 'Save this', tags: ['ai']
  });
  assert.strictEqual(up.url, 'https://youtube.com/shorts/sh123');
  assert.strictEqual(up.scheduled, true);
  assert.strictEqual(up.privacy, 'scheduled');
  const meta = JSON.parse(seen.find(c => c.url.includes('uploadType=resumable')).init.body);
  assert.strictEqual(meta.status.privacyStatus, 'private');
  assert.strictEqual(meta.status.publishAt, pubAt);
  assert.ok(/#Shorts/.test(meta.snippet.description));
  assert.ok(meta.snippet.tags.includes('shorts'));

  const stats = await yt.fetchVideoStats(f, 'acc', ['sh123']);
  assert.strictEqual(stats.sh123.views, 1250000);
  assert.strictEqual(stats.sh123.likes, 54000);
  assert.strictEqual(stats.sh123.duration, 'PT45S');
});

test('shorts & 1M pipeline: create_video, promote_short, autoApprove guardrails, publishAt scheduling, and stats sync', async () => {
  const pubEnv = Object.assign({}, fullEnv, { YOUTUBE_PRIVACY: 'public', CRON_SECRET: 'cron-1m' });
  const baseFetch = fakeGoogle();
  const net = async (url, init) => {
    if (String(url).startsWith('https://www.googleapis.com/youtube/v3/videos?part=statistics')) {
      return R(200, { items: [{ id: 'yt123', statistics: { viewCount: '1000000', likeCount: '42000', commentCount: '900' }, status: { privacyStatus: 'public' }, contentDetails: { duration: 'PT48S' } }] });
    }
    return baseFetch(url, init);
  };
  const { app, store, setNow } = makeApp({ env: pubEnv, fetch: net });
  setNow(T0);
  const token = await loginToken(app);

  // Connect YouTube + parent video with extracted Short
  const st0 = L.emptyState(T0);
  st0.secrets = { youtube: { token: auth.seal(pubEnv, 'ref-1'), channel: 'My Channel', at: T0.toISOString() } };
  st0.nextId = 2;
  st0.videos.push({
    id: 1, title: 'Long AI Guide', kind: 'video', format: 'video', stage: 'script', status: 'awaiting',
    caption: 'Cap', description: 'Desc', tags: ['ai tools', 'youtube'], script: 'Long body text',
    shorts: [{ hook: '97% quit before video 30 — fix this', script: 'Start with the result on screen and cut every pause over half a second right away.', thumbText: 'NO PAUSES' }],
    file: '', fileVersion: 0, ok: 'no', okMark: null, scheduledAt: null, postedAt: null, callbackAt: null
  });
  await store.put(st0, 0);

  // Promote extracted Short into queueable Short #2
  const prom = await app.act(authed(token, 'POST', { type: 'promote_short', id: 1, index: 0 }));
  assert.strictEqual(prom.body.ok, true);
  let st = (await store.get()).state;
  const s2 = st.videos.find(v => v.id === 2);
  assert.strictEqual(s2.format, 'short');
  assert.ok(/#Shorts/.test(s2.description));
  assert.strictEqual(st.videos[0].shorts[0].queuedVideoId, 2);

  // Raise daily limit to 4 and turn on auto-approve (minReadiness 70)
  const ps = await app.act(authed(token, 'POST', { type: 'posting_settings', maxPerDay: 4, targetViews: 1000000, autoApprove: true, scheduleMode: 'publishAt', minReadiness: 70 }));
  assert.strictEqual(ps.body.ok, true);
  assert.strictEqual(ps.body.state.settings.maxPerDay, 4);
  assert.strictEqual(ps.body.state.settings.autoApprove, true);

  // Draft with [CHECK] flag is NOT auto-approved
  const bad = await app.act(authed(token, 'POST', { type: 'create_video', format: 'short', title: 'Bad short', caption: 'Cap #Shorts', script: '99% [CHECK]', file: 'https://files.example.com/bad.mp4' }));
  assert.strictEqual(bad.body.ok, true);
  assert.strictEqual((await store.get()).state.videos.find(v => v.id === bad.body.state.nextId - 1).ok, 'no');

  // Attach direct link to Short #2 -> auto-approves at high readiness AND immediately uploads scheduled via publishAt!
  const att = await app.act(authed(token, 'POST', { type: 'attach', id: 2, file: 'https://files.example.com/s2.mp4' }));
  assert.strictEqual(att.body.ok, true);
  assert.ok(/Auto-approved/.test(att.body.message), att.body.message);
  assert.ok(/scheduled on YouTube/i.test(att.body.message), att.body.message);
  st = (await store.get()).state;
  const uploaded = st.videos.find(v => v.id === 2);
  assert.strictEqual(uploaded.status, 'posted');
  assert.strictEqual(uploaded.okBy, 'autopilot');
  assert.strictEqual(uploaded.scheduledOnYouTube, true);
  assert.ok(uploaded.publishAt);

  // Sync live stats -> hits 1M milestone!
  const sr = await app.youtube(authed(token, 'POST', { action: 'stats' }));
  assert.strictEqual(sr.status, 200);
  assert.strictEqual(sr.body.updated, 1);
  assert.ok(/1M milestone/.test(sr.body.message));
  const synced = (await store.get()).state.videos.find(v => v.id === 2);
  assert.strictEqual(synced.views, 1000000);
  assert.ok(synced.targetReachedAt);
});

test('cron: extracts Shorts, respects canRing(st), auto-schedules future approved video, and syncs stats', async () => {
  const cronEnv = Object.assign({}, fullEnv, { YOUTUBE_PRIVACY: 'public', CRON_SECRET: 'cron-pipe', ELEVENLABS_API_KEY: '', ELEVENLABS_AGENT_ID: '', ELEVENLABS_PHONE_ID: '', MY_PHONE: '', ELEVENLABS_WEBHOOK_SECRET: '' });
  const baseFetch = fakeGoogle();
  const net = async (url, init) => {
    if (String(url).startsWith('https://www.googleapis.com/youtube/v3/videos?part=statistics')) {
      return R(200, { items: [{ id: 'old1', statistics: { viewCount: '5000', likeCount: '200', commentCount: '10' }, status: { privacyStatus: 'public' } }] });
    }
    return baseFetch(url, init);
  };
  let shortsCalled = 0;
  const agents = {
    shorts: async () => {
      shortsCalled++;
      return { ok: true, value: { shorts: [{ hook: 'Stop wasting edits', script: 'Tight script words here for a short.', thumbText: 'CUT FAST' }] } };
    }
  };
  const { app, store, setNow } = makeApp({ env: cronEnv, fetch: net, agents });
  setNow(T0);

  const st = L.emptyState(T0);
  st.settings.ringTopic = 'reelworks-free-ring-123';
  st.secrets = { youtube: { token: auth.seal(cronEnv, 'ref-1'), channel: 'My Channel', at: T0.toISOString() } };
  st.nextId = 3;
  // Video 1: already scripted & SEO'd, no shorts yet; approved with future slot -> should extract shorts AND schedule!
  const v1 = G.approve({
    id: 1, title: 'Approved future video', kind: 'video', format: 'video', stage: 'edited', status: 'awaiting',
    caption: 'Cap', description: 'Desc', tags: ['ai', 'tools', 'yt'], script: 'Full script here.',
    file: 'https://files.example.com/v1.mp4', fileVersion: 1,
    scheduledAt: new Date(T0.getTime() + 2 * 3600000).toISOString(), postedAt: null, callbackAt: null
  }, T0);
  // Video 2: already posted, stale stats -> should auto-sync!
  const v2 = {
    id: 2, title: 'Old video', kind: 'video', format: 'video', stage: 'edited', status: 'posted',
    youtubeId: 'old1', postedAt: new Date(T0.getTime() - 2 * 3600000).toISOString(), statsAt: null
  };
  st.videos.push(v1, v2);
  await store.put(st, 0);

  const r = await app.cron({ method: 'GET', headers: { authorization: 'Bearer cron-pipe' }, body: {}, query: {} });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(shortsCalled, 1);
  assert.ok(r.body.actions.includes('shorts:1'));
  assert.ok(r.body.actions.includes('schedule:1'));
  assert.ok(r.body.actions.includes('stats:1'));
  const final = (await store.get()).state;
  assert.strictEqual(final.videos[0].status, 'posted');
  assert.strictEqual(final.videos[0].scheduledOnYouTube, true);
  assert.strictEqual(final.videos[0].shorts.length, 1);
  assert.strictEqual(final.videos[1].views, 5000);
});

test('tick reschedules multiple missed videos into distinct open slots', () => {
  const s = L.emptyState(T0); // 10:30 IST
  s.settings.maxPerDay = 2;
  const past = new Date(T0.getTime() - 5 * 3600000).toISOString();
  s.videos.push(
    { id: 1, title: 'A', format: 'video', stage: 'edited', status: 'awaiting', caption: 'c', file: 'https://a.com/1.mp4', ok: 'no', scheduledAt: past },
    { id: 2, title: 'B', format: 'short', stage: 'edited', status: 'awaiting', caption: 'c', file: 'https://a.com/2.mp4', ok: 'no', scheduledAt: past }
  );
  const t = L.tick(s, T0);
  assert.strictEqual(t.changed, true);
  assert.notStrictEqual(t.state.videos[0].scheduledAt, t.state.videos[1].scheduledAt, 'missed videos must not collide on the same slot');
  assert.ok(new Date(t.state.videos[0].scheduledAt) > T0);
  assert.ok(new Date(t.state.videos[1].scheduledAt) > T0);
});

test('reschedule updates slot without breaking okMark and rejects quiet hours/past', () => {
  let s = L.emptyState(T0);
  const v = G.approve({
    id: 1, title: 'Good Video', format: 'video', stage: 'edited', status: 'awaiting',
    caption: 'Cap', file: 'https://a.com/v.mp4', fileVersion: 1,
    scheduledAt: new Date('2026-12-20T09:30:00.000Z').toISOString()
  }, T0);
  s.videos.push(v);
  const markBefore = v.okMark;

  assert.strictEqual(L.applyAct(s, { type: 'reschedule', id: 1, scheduledAt: new Date('2026-12-20T04:00:00.000Z').toISOString() }, T0).ok, false);
  assert.strictEqual(L.applyAct(s, { type: 'reschedule', id: 1, scheduledAt: new Date('2026-12-20T17:30:00.000Z').toISOString() }, T0).ok, false); // 23:00 IST quiet

  const ok = L.applyAct(s, { type: 'reschedule', id: 1, scheduledAt: new Date('2026-12-20T13:30:00.000Z').toISOString() }, T0); // 19:00 IST
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.state.videos[0].okMark, markBefore);
  assert.strictEqual(ok.state.videos[0].scheduledAt, '2026-12-20T13:30:00.000Z');
});

test('applyStats preserves scheduled privacy and zero velocity until publishAt passes', () => {
  const s = L.emptyState(T0);
  const futurePub = new Date(T0.getTime() + 4 * 3600000).toISOString();
  s.videos.push({
    id: 1, title: 'Sched', status: 'posted', youtubeId: 'sch1',
    privacy: 'scheduled', scheduledOnYouTube: true, publishAt: futurePub, postedAt: T0.toISOString()
  });
  const r1 = L.applyStats(s, { sch1: { views: 0, likes: 0, comments: 0, privacy: 'private', publishAt: futurePub } }, T0);
  assert.strictEqual(r1.state.videos[0].privacy, 'scheduled');
  assert.strictEqual(r1.state.videos[0].scheduledOnYouTube, true);
  assert.strictEqual(r1.state.videos[0].viewsPerHour, 0);

  const later = new Date(T0.getTime() + 6 * 3600000);
  const r2 = L.applyStats(r1.state, { sch1: { views: 2000, likes: 100, comments: 10, privacy: 'public', publishAt: null } }, later);
  assert.strictEqual(r2.state.videos[0].privacy, 'public');
  assert.strictEqual(r2.state.videos[0].scheduledOnYouTube, false);
  assert.strictEqual(r2.state.videos[0].viewsPerHour, 1000);
});

test('pickTopExamples selects highest-view scripts and falls back to latest when unsynced', () => {
  const unsynced = [
    { status: 'posted', script: 's1' }, { status: 'posted', script: 's2' }, { status: 'posted', script: 's3' }
  ];
  assert.deepStrictEqual(L.pickTopExamples(unsynced, 2), ['s2', 's3']);
  const synced = [
    { status: 'posted', script: 'low', views: 50 },
    { status: 'posted', script: 'viral', views: 900000 },
    { status: 'posted', script: 'mid', views: 12000 }
  ];
  assert.deepStrictEqual(L.pickTopExamples(synced, 2), ['viral', 'mid']);
});

test('promote_short links back to parent YouTube URL when parent is already posted', () => {
  const s = L.emptyState(T0);
  s.nextId = 2;
  s.videos.push({
    id: 1, title: 'Main video', status: 'posted', stage: 'edited',
    youtubeUrl: 'https://youtu.be/abc123', tags: ['ai'],
    shorts: [{ hook: 'Stop doing this now', script: 'Quick proof.', thumbText: 'NO MORE' }]
  });
  const r = L.applyAct(s, { type: 'promote_short', id: 1, index: 0 }, T0);
  assert.strictEqual(r.ok, true);
  assert.ok(r.state.videos[1].description.includes('Full video: https://youtu.be/abc123'));
  assert.ok(r.state.videos[1].description.includes('#Shorts'));
});

test('uploadThumbnail succeeds on PNG, rejects non-image and YouTube page links, and handler treats failure as non-fatal', async () => {
  const yt = require('./youtube.js');
  await assert.rejects(
    () => yt.upload({}, async () => { throw new Error('should not fetch'); }, {
      accessToken: 'tok', fileUrl: 'https://www.youtube.com/watch?v=abc', title: 'X', privacy: 'public'
    }),
    /YouTube page link/
  );
  await assert.rejects(
    () => yt.uploadThumbnail({}, async () => ({
      ok: true, status: 200, headers: new Map([['content-type', 'text/html'], ['content-length', '100']]),
      arrayBuffer: async () => Buffer.from('<html></html>')
    }), { accessToken: 'tok', videoId: 'vid123', thumbnailUrl: 'https://cdn.example.com/page' }),
    /not a JPG or PNG/
  );

  let thumbUploaded = false;
  const okNet = async (url, init) => {
    if (url.includes('thumbnails/set')) {
      thumbUploaded = init.method === 'POST' && init.headers['content-type'] === 'image/png';
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return {
      ok: true, status: 200,
      headers: new Map([['content-type', 'image/png'], ['content-length', '12']]),
      arrayBuffer: async () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])
    };
  };
  await yt.uploadThumbnail({}, okNet, { accessToken: 'tok', videoId: 'vid123', thumbnailUrl: 'https://cdn.example.com/t.png' });
  assert.strictEqual(thumbUploaded, true);

  // End-to-end handler: thumbnail failure must NOT fail the video upload
  const thEnv = Object.assign({}, env, { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csec', YOUTUBE_UPLOAD: 'on', YOUTUBE_PRIVACY: 'public' });
  const hNet = async (url) => {
    if (url.includes('oauth2.googleapis.com/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'acc' }) };
    if (url.includes('files.example.com/v1.mp4')) return { ok: true, status: 200, headers: new Map([['content-type', 'video/mp4'], ['content-length', '100']]), body: 'x' };
    if (url.includes('upload_id=u1')) return { ok: true, status: 200, json: async () => ({ id: 'up999', status: { privacyStatus: 'public' } }) };
    if (url.includes('upload/youtube/v3/videos')) return { ok: true, status: 200, headers: new Map([['location', 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=u1']]), json: async () => ({}) };
    if (url.includes('cdn.example.com/bad-thumb.jpg')) return { ok: false, status: 404, headers: new Map() };
    return { ok: false, status: 404, headers: new Map(), json: async () => ({}) };
  };
  const { app, store, setNow } = makeApp({ env: thEnv, fetch: hNet });
  setNow(T0);
  const st = L.emptyState(T0);
  st.secrets = { youtube: { token: auth.seal(thEnv, 'ref-1'), channel: 'Ch', at: T0.toISOString() } };
  st.nextId = 2;
  st.videos.push(G.approve({
    id: 1, title: 'Video with bad thumb', format: 'video', stage: 'edited', status: 'awaiting',
    caption: 'Cap', file: 'https://files.example.com/v1.mp4', fileVersion: 1,
    thumbnailUrl: 'https://cdn.example.com/bad-thumb.jpg',
    scheduledAt: new Date(T0.getTime() - 10 * 60000).toISOString()
  }, T0));
  await store.put(st, 0);
  const tok = auth.sign(thEnv, T0.getTime(), 1);
  const res = await app.youtube({ method: 'POST', headers: { authorization: 'Bearer ' + tok }, body: { action: 'post', id: 1 }, query: {} });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.ok, true);
  assert.ok(/Thumbnail skipped/.test(res.body.message));
  const saved = (await store.get()).state.videos[0];
  assert.strictEqual(saved.status, 'posted');
  assert.strictEqual(saved.youtubeId, 'up999');
  assert.strictEqual(saved.thumbnailUploaded, false);
});

test('cron skips completed awaiting Shorts/videos and advances video #3 needing agent work', async () => {
  const cronEnv = Object.assign({}, fullEnv, { CRON_SECRET: 'cron-starve' });
  const agents = {
    script: async () => ({ ok: true, value: { hooks: ['h1', 'h2', 'h3'], script: 'Fresh script words.', caption: 'Cap', flagged: [], needsCheck: false } }),
    title: async () => ({ ok: true, value: { titles: ['Fresh Title', 'T2', 'T3'], thumbText: 'NEW TIP', thumbnail: 'thumb', description: 'desc' } }),
    seo: async () => ({ ok: true, value: { description: 'SEO desc', tags: ['ai', 'shorts', 'tips'], queries: ['q1', 'q2', 'q3'], queryChecks: [] } }),
    shorts: async () => ({ ok: true, value: { shorts: [{ hook: 'Do this now', script: 'Tight script words for short.', thumbText: 'TRY IT' }] } })
  };
  const { app, store, setNow } = makeApp({ env: cronEnv, agents });
  setNow(T0);
  const st = L.emptyState(T0);
  st.nextId = 4;
  st.videos.push(
    { id: 1, title: 'Ready Short 1', format: 'short', kind: 'short', stage: 'edited', status: 'awaiting', script: 'Done', titleOptions: ['Ready Short 1'], tags: ['shorts'], file: 'https://files.example.com/1.mp4', caption: 'c #Shorts', ok: 'no', scheduledAt: new Date(T0.getTime() + 3600000).toISOString() },
    { id: 2, title: 'Ready Short 2', format: 'short', kind: 'short', stage: 'edited', status: 'awaiting', script: 'Done', titleOptions: ['Ready Short 2'], tags: ['shorts'], file: 'https://files.example.com/2.mp4', caption: 'c #Shorts', ok: 'no', scheduledAt: new Date(T0.getTime() + 7200000).toISOString() },
    { id: 3, title: 'Pending Idea 3', format: 'video', kind: 'video', stage: 'idea', status: 'awaiting', sourceText: 'Source facts here.', caption: '', file: '', ok: 'no' }
  );
  await store.put(st, 0);

  const r = await app.cron({ method: 'GET', headers: { authorization: 'Bearer cron-starve' }, body: {}, query: {} });
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.actions.includes('script:3'), 'idea 3 must not be starved');
  assert.ok(r.body.actions.includes('title:3'));
  assert.ok(r.body.actions.includes('seo:3'));
  assert.ok(r.body.actions.includes('shorts:3'));
});

test('schedule action refuses when YOUTUBE_PRIVACY is not public, stats returns updated:0 when empty, and upload checks publishAt', async () => {
  const privEnv = Object.assign({}, fullEnv, { YOUTUBE_PRIVACY: 'private' });
  const { app, store, setNow } = makeApp({ env: privEnv });
  setNow(T0);
  const tok = await loginToken(app);
  const st = L.emptyState(T0);
  st.secrets = { youtube: { token: auth.seal(privEnv, 'ref-1'), channel: 'My Channel', at: T0.toISOString() } };
  await store.put(st, 0);

  const sch = await app.youtube(authed(tok, 'POST', { action: 'schedule', id: 1 }));
  assert.strictEqual(sch.status, 409);
  assert.ok(/YOUTUBE_PRIVACY=public/.test(sch.body.message));

  const emptyStats = await app.youtube(authed(tok, 'POST', { action: 'stats' }));
  assert.strictEqual(emptyStats.status, 200);
  assert.strictEqual(emptyStats.body.updated, 0);

  const yt = require('./youtube.js');
  const f = async (url) => {
    url = String(url);
    if (url.startsWith('https://files.example.com/')) return R(200, {}, { 'content-length': '500', 'content-type': 'video/mp4' });
    if (url.indexOf('upload_id=u7') > -1) return R(200, { id: 'vid7', status: { privacyStatus: 'public' } });
    if (url.startsWith('https://www.googleapis.com/upload/youtube/v3/videos?')) return R(200, {}, { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=u7' });
    throw new Error('unexpected ' + url);
  };
  const up = await yt.upload(fullEnv, f, {
    accessToken: 'acc', format: 'video', privacy: 'public',
    publishAt: new Date(T0.getTime() + 3600000).toISOString(), now: T0.toISOString(),
    fileUrl: 'https://files.example.com/v.mp4', title: 'Test'
  });
  assert.strictEqual(up.scheduled, false);
  assert.strictEqual(up.publishAt, null);
  assert.strictEqual(up.privacy, 'public');
});

test('autoApprove rejects YouTube page URLs, surfaces skip reason, clears stale scheduled flag, and thumbnail rejects WebP >2MB', async () => {
  const yt = require('./youtube.js');
  assert.strictEqual(yt.MAX_THUMB_BYTES, 2 * 1024 * 1024);
  await assert.rejects(
    () => yt.uploadThumbnail({}, async () => ({
      ok: true, status: 200, headers: new Map([['content-type', 'image/webp'], ['content-length', '100']]),
      arrayBuffer: async () => Buffer.from('RIFFxxxxWEBP')
    }), { accessToken: 'tok', videoId: 'vid123', thumbnailUrl: 'https://cdn.example.com/t.webp' }),
    /not a JPG or PNG/
  );

  const s = L.emptyState(T0);
  s.settings.autoApprove = true;
  s.videos.push({
    id: 1, title: '97% fail at this', format: 'short', kind: 'short', stage: 'edited', status: 'awaiting',
    caption: 'Cap #Shorts', description: '97% fail at this. Fix your first 3 seconds right now. #Shorts',
    tags: ['ai', 'shorts', 'tips'], file: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', fileVersion: 1,
    ok: 'no', scheduledAt: new Date(T0.getTime() + 3600000).toISOString()
  });
  const aa = L.applyAutoApprove(s, 1, T0);
  assert.strictEqual(aa.ok, false);
  assert.ok(/YouTube page link/.test(aa.message));

  const pastPub = new Date(T0.getTime() - 3600000).toISOString();
  const s2 = L.emptyState(T0);
  s2.videos.push({
    id: 2, title: 'Old Scheduled', status: 'posted', youtubeId: 'oldsch',
    privacy: 'scheduled', scheduledOnYouTube: true, publishAt: pastPub, postedAt: pastPub
  });
  const stRes = L.applyStats(s2, { oldsch: { views: 10, likes: 1, comments: 0, privacy: 'private', publishAt: null } }, T0);
  assert.strictEqual(stRes.state.videos[0].scheduledOnYouTube, false);

  const { app, store, setNow } = makeApp({ env: fullEnv });
  setNow(T0);
  const tok = await loginToken(app);
  const base = L.emptyState(T0);
  base.settings.autoApprove = true;
  base.settings.minReadiness = 70;
  await store.put(base, 0);
  const cv = await app.act(authed(tok, 'POST', {
    type: 'create_video', format: 'short', title: 'Bad short', caption: 'Cap #Shorts',
    script: '99% [CHECK]', file: 'https://files.example.com/bad.mp4'
  }));
  assert.strictEqual(cv.body.ok, true);
  assert.ok(/Auto-approve skipped/.test(cv.body.message), cv.body.message);
});

test('take supports format=short, applyTitle picks highest-scoring title, and promote_short keeps loopLine', () => {
  const s = L.emptyState(T0);
  s.topics.push({ id: 't1', title: 'Fast AI trick', urls: ['https://a.com/1'], sourceText: 'src', taken: false });
  const took = L.applyAct(s, { type: 'take', topicId: 't1', format: 'short' }, T0);
  assert.strictEqual(took.ok, true);
  assert.strictEqual(took.state.videos[0].format, 'short');
  assert.strictEqual(took.state.videos[0].kind, 'short');

  const titled = L.applyTitle(took.state, 1, {
    titles: ['Amazing secret video tips', '3 AI tricks cut edit time by 50%', 'Another long vague video tips'],
    thumbText: 'FAST CUTS',
    thumbnail: 'Sharp close-up',
    description: 'Desc'
  }, T0);
  assert.strictEqual(titled.ok, true);
  assert.strictEqual(titled.state.videos[0].title, '3 AI tricks cut edit time by 50%');

  const withSh = L.applyShorts(titled.state, 1, {
    shorts: [{ hook: 'Cut editing time in half.', script: 'Fast vertical script.', loopLine: 'Which brings us back to...', thumbText: 'HALF TIME' }]
  }, T0).state;
  const promoted = L.applyAct(withSh, { type: 'promote_short', id: 1, index: 0 }, T0);
  assert.strictEqual(promoted.ok, true);
  assert.strictEqual(promoted.state.videos[1].loopLine, 'Which brings us back to...');
});

test('cron uploads multiple ready Shorts/Videos up to maxPerDay and passes format to script/seo', async () => {
  let uploadCount = 0;
  const seenScriptFormats = [];
  const f = fakeGoogle();
  const net = async (url, init) => {
    if (String(url).includes('upload_id=u1')) {
      uploadCount++;
      return R(200, { id: 'yt_' + uploadCount, status: { privacyStatus: 'private' } });
    }
    return f(url, init);
  };
  const cronEnv = Object.assign({}, fullEnv, { CRON_SECRET: 'cron-sec-99' });
  const agents = {
    script: async input => {
      seenScriptFormats.push(input.format);
      return { ok: true, value: { hooks: ['h1', 'h2', 'h3'], script: 'Body words.', caption: 'Cap #Shorts', flagged: [], needsCheck: false } };
    },
    seo: async () => ({ ok: true, value: { description: 'Desc #Shorts', tags: ['shorts', 'ai', 'tips'], queries: ['q1', 'q2', 'q3'], queryChecks: [] } })
  };
  const { app, store, setNow } = makeApp({ env: cronEnv, fetch: net, agents });
  setNow(SLOT_READY);

  const base = L.emptyState(T0);
  base.secrets = { youtube: { token: auth.seal(cronEnv, 'ref-1'), channel: 'My Channel', at: T0.toISOString() } };
  base.settings.maxPerDay = 3;
  base.nextId = 4;
  const mkReady = (id, format) => {
    const v = {
      id, title: 'Ready ' + id, kind: format === 'short' ? 'short' : 'general', format, stage: 'edited', status: 'awaiting',
      caption: 'Cap', description: 'Desc #Shorts', tags: ['shorts'], file: 'https://files.example.com/v' + id + '.mp4',
      fileVersion: 1, ok: 'no', okMark: null, scheduledAt: SLOT_READY.toISOString(), postedAt: null, callbackAt: null
    };
    return G.approve(v, T0);
  };
  base.videos.push(
    mkReady(1, 'short'),
    mkReady(2, 'video'),
    { id: 3, title: 'Draft Short', kind: 'short', format: 'short', stage: 'idea', status: 'awaiting', caption: '', file: '', fileVersion: 0, ok: 'no', okMark: null, sourceText: 'source info' }
  );
  base.topics.push({ id: 't1', title: 'Taken1', taken: true }, { id: 't2', title: 'Free1', taken: false, score: 50 }, { id: 't3', title: 'Free2', taken: false, score: 40 });
  await store.put(base, 0);

  const r = await app.cron({ method: 'GET', headers: { authorization: 'Bearer cron-sec-99' }, body: {}, query: {} });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(uploadCount, 2);
  assert.ok(r.body.actions.includes('post:1') && r.body.actions.includes('post:2'));
  assert.deepStrictEqual(seenScriptFormats, ['short']);
});

(async () => {
  for (const t of queue) {
    try { await t.fn(); pass++; }
    catch (e) { fail++; console.log('FAIL ' + t.name + '\n   ' + (e && e.message)); }
  }
  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
