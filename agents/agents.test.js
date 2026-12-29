/* Run with: node agents.test.js
 * A fake Gemini stands in for the real service, so no key and no network are needed. */
'use strict';
const assert = require('assert');
const A = require('./agents.js');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
}

const KEY = 'SECRET-KEY-DO-NOT-LEAK-123';
const NOW = new Date('2026-12-20T12:00:00Z');
const SOURCES = [
  { url: 'https://news.example.com/a', title: 'A', publishedAt: '2026-12-20T09:00:00Z' },
  { url: 'https://blog.example.org/b/', title: 'B', publishedAt: '2026-12-20T02:00:00Z' },
  { url: 'https://news.example.com/c', title: 'C', publishedAt: '2026-12-10T02:00:00Z' },
  { url: 'https://other.example.net/d', title: 'D' }
];

/* a fake Gemini: each call answers with the next item in the list (object or {status}) */
function fake(answers, log) {
  let i = 0;
  return async (url, init) => {
    if (log) log.push({ url, init });
    const a = answers[Math.min(i, answers.length - 1)]; i++;
    if (a && a.status) return { ok: false, status: a.status, json: async () => ({}) };
    if (a && a.throws) throw a.throws;
    const text = typeof a === 'string' ? a : JSON.stringify(a);
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) };
  };
}
const FILLER = ['free', 'tool', 'makes', 'clean', 'simple', 'captions', 'fast', 'phone'];
const words = n => Array.from({ length: n }, (_, i) => FILLER[i % FILLER.length]).join(' ');
const opts = (answers, log) => ({ apiKey: KEY, fetchImpl: fake(answers, log), sleep: async () => {} });

(async () => {
  console.log('Gemini call');
  await test('sends the key in a header, never in the address', async () => {
    const log = [];
    await A.callGemini(Object.assign({ system: 's', user: 'u' }, opts(['{"a":1}'], log)));
    assert.ok(!log[0].url.includes(KEY));
    assert.strictEqual(log[0].init.headers['x-goog-api-key'], KEY);
  });
  await test('no key means a clear error', async () => {
    await assert.rejects(() => A.callGemini({ system: 's', user: 'u', fetchImpl: fake(['{}']) }), /not set/);
  });
  await test('an error never contains the key', async () => {
    try { await A.callGemini(Object.assign({ system: 's', user: 'u' }, opts([{ status: 403 }, { status: 403 }]))); assert.fail('should throw'); }
    catch (e) { assert.ok(!e.message.includes(KEY)); assert.ok(/403/.test(e.message)); }
  });
  await test('a network error never contains the key', async () => {
    try { await A.callGemini(Object.assign({ system: 's', user: 'u' }, opts([{ throws: new Error('boom ' + KEY) }, { throws: new Error('boom ' + KEY) }]))); assert.fail('should throw'); }
    catch (e) { assert.ok(!e.message.includes(KEY)); }
  });
  await test('retries once on 429 then succeeds', async () => {
    const log = [];
    const t = await A.callGemini(Object.assign({ system: 's', user: 'u' }, opts([{ status: 429 }, '{"ok":true}'], log)));
    assert.strictEqual(t, '{"ok":true}'); assert.strictEqual(log.length, 2);
  });
  await test('a retired model (404) falls back to the next model and works', async () => {
    const log = [];
    const t = await A.callGemini(Object.assign({ system: 's', user: 'u' }, opts([{ status: 404 }, '{"ok":true}'], log)));
    assert.strictEqual(t, '{"ok":true}');
    assert.strictEqual(log.length, 2);
    assert.ok(log[0].url.indexOf(A.DEFAULT_MODEL) > -1 && log[1].url.indexOf(A.DEFAULT_MODEL) < 0, 'second call uses a different model');
  });
  await test('every model missing gives one clear message and no key', async () => {
    const log = [];
    try { await A.callGemini(Object.assign({ system: 's', user: 'u' }, opts([{ status: 404 }], log))); assert.fail('should throw'); }
    catch (e) { assert.ok(/404/.test(e.message) && /GEMINI_MODEL/.test(e.message) && !e.message.includes(KEY)); assert.strictEqual(log.length, 3); }
  });
  await test('an explicit model is used alone and never swapped', async () => {
    const log = [];
    await assert.rejects(() => A.callGemini(Object.assign({ system: 's', user: 'u', model: 'my-model' }, opts([{ status: 404 }], log))), /404/);
    assert.strictEqual(log.length, 1);
  });
  await test('thinking parts are left out of the answer', async () => {
    const f = async () => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'secret thoughts', thought: true }, { text: '{"a":1}' }] } }] }) });
    assert.strictEqual(await A.callGemini({ apiKey: KEY, system: 's', user: 'u', fetchImpl: f }), '{"a":1}');
  });
  await test('Gemini 3 models get a low thinking level and no temperature', async () => {
    const log = [];
    await A.callGemini(Object.assign({ system: 's', user: 'u', model: 'gemini-3.5-flash' }, opts(['{}'], log)));
    const cfg = JSON.parse(log[0].init.body).generationConfig;
    assert.strictEqual(cfg.thinkingConfig.thinkingLevel, 'low');
    assert.ok(!('temperature' in cfg));
  });
  await test('older models keep temperature and get no thinking level', async () => {
    const log = [];
    await A.callGemini(Object.assign({ system: 's', user: 'u', model: 'gemini-2.5-flash' }, opts(['{}'], log)));
    const cfg = JSON.parse(log[0].init.body).generationConfig;
    assert.ok('temperature' in cfg && !('thinkingConfig' in cfg));
  });
  await test('a 400 about thinking is retried once without it', async () => {
    const log = [];
    const t = await A.callGemini(Object.assign({ system: 's', user: 'u', model: 'gemini-3.5-flash' }, opts([{ status: 400 }, '{"ok":1}'], log)));
    assert.strictEqual(t, '{"ok":1}');
    assert.ok(JSON.parse(log[0].init.body).generationConfig.thinkingConfig);
    assert.ok(!JSON.parse(log[1].init.body).generationConfig.thinkingConfig);
  });
  await test('an overloaded model (503) or a slow one hands over to the next model', async () => {
    const log = [];
    const t = await A.callGemini(Object.assign({ system: 's', user: 'u' }, opts([{ status: 503 }, { throws: Object.assign(new Error('x'), { name: 'AbortError' }) }, '{"ok":2}'], log)));
    assert.strictEqual(t, '{"ok":2}');
    assert.strictEqual(log.length, 3);
    assert.strictEqual(new Set(log.map(l => l.url)).size, 3, 'three different models');
  });
  await test('when every model is busy the message says so and the call count is bounded', async () => {
    const log = [];
    try { await A.callGemini(Object.assign({ system: 's', user: 'u' }, opts([{ status: 503 }], log))); assert.fail('should throw'); }
    catch (e) { assert.ok(/503/.test(e.message) && /busy/.test(e.message)); assert.strictEqual(log.length, 3); }
  });
  await test('the whole call respects its time budget', async () => {
    const log = [];
    const slow = async (url, init) => { log.push(url); await new Promise((r, j) => init.signal.addEventListener('abort', () => j(Object.assign(new Error('a'), { name: 'AbortError' })))); };
    const t0 = Date.now();
    await assert.rejects(() => A.callGemini({ apiKey: KEY, system: 's', user: 'u', fetchImpl: slow, sleep: async () => {}, timeoutMs: 3000, budgetMs: 3500 }), /timed out/);
    assert.ok(Date.now() - t0 < 8000, 'stopped within the budget, not after every model timed out');
    assert.ok(log.length <= 2);
  });
  await test('does not retry on 400', async () => {
    const log = [];
    await assert.rejects(() => A.callGemini(Object.assign({ system: 's', user: 'u' }, Object.assign(opts([{ status: 400 }, '{}'], log), { model: 'my-old-model' }))), /400/);
    assert.strictEqual(log.length, 1);
  });

  console.log('Research agent');
  const ask = (answers, extra) => A.makeApi(opts(answers)).research(Object.assign({ niche: 'creator tools', sources: SOURCES, covered: [], now: NOW }, extra));
  await test('a topic with a supplied link survives and is counted from the links', async () => {
    const r = await ask([{ topics: [{ title: 'Free caption tools', why: 'Helps silent viewers.', urls: ['https://news.example.com/a', 'https://blog.example.org/b', 'https://news.example.com/c'] }] }]);
    assert.ok(r.ok);
    const t = r.value[0];
    assert.strictEqual(t.stories, 3); assert.strictEqual(t.sites, 2); assert.strictEqual(t.recent, 2);
    assert.strictEqual(t.score, 3 * 12 + 2 * 8 + 2 * 10);
    assert.ok(/3 stories on 2 sites, 2 in the last 24 hours/.test(t.basis));
  });
  await test('an invented link is dropped: no link, no topic', async () => {
    const r = await ask([{ topics: [{ title: 'Made up', why: 'x', urls: ['https://invented.example.com/zzz'] }] }, { topics: [{ title: 'Made up', why: 'x', urls: ['https://invented.example.com/zzz'] }] }]);
    assert.strictEqual(r.ok, false);
    assert.ok(r.last.dropped.some(d => /no source link/.test(d.reason)));
  });
  await test('a topic with no links at all is dropped', async () => {
    const r = await ask([{ topics: [{ title: 'No links', why: 'x' }] }, { topics: [{ title: 'No links', why: 'x' }] }]);
    assert.strictEqual(r.ok, false);
  });
  await test('an http link is not accepted', async () => {
    const r = await ask([{ topics: [{ title: 'Plain http', why: 'x', urls: ['http://news.example.com/a'] }] }, { topics: [] }]);
    assert.strictEqual(r.ok, false);
  });
  await test('the model cannot set its own counts or score', async () => {
    const r = await ask([{ topics: [{ title: 'Inflated', why: 'x', urls: ['https://other.example.net/d'], stories: 99, sites: 99, score: 100 }] }]);
    assert.strictEqual(r.value[0].score, 1 * 12 + 1 * 8 + 0);
  });
  await test('topics already covered are dropped', async () => {
    const r = await ask([{ topics: [{ title: 'Old Idea', why: 'x', urls: ['https://news.example.com/a'] }, { title: 'New idea', why: 'x', urls: ['https://news.example.com/a'] }] }], { covered: ['old idea'] });
    assert.deepStrictEqual(r.value.map(t => t.title), ['New idea']);
    assert.ok(r.dropped.some(d => d.reason === 'already covered'));
  });
  await test('duplicates in one answer are dropped', async () => {
    const r = await ask([{ topics: [{ title: 'Same', why: 'x', urls: ['https://news.example.com/a'] }, { title: 'same', why: 'x', urls: ['https://news.example.com/a'] }] }]);
    assert.strictEqual(r.value.length, 1);
  });
  await test('sorted best first and capped at 5', async () => {
    const mk = (n, u) => ({ title: 'Topic ' + n, why: 'x', urls: u });
    const r = await ask([{ topics: [mk(1, ['https://other.example.net/d']), mk(2, SOURCES.map(s => s.url)), mk(3, ['https://news.example.com/a']), mk(4, ['https://news.example.com/c']), mk(5, ['https://blog.example.org/b']), mk(6, ['https://other.example.net/d'])] }]);
    assert.ok(r.value.length <= 5);
    assert.strictEqual(r.value[0].title, 'Topic 2');
    assert.ok(r.value.every((t, i, a) => i === 0 || a[i - 1].score >= t.score));
  });
  await test('score never goes over 100', async () => {
    assert.strictEqual(A.scoreTopic(20, 20, 20), 100);
  });
  await test('a first bad answer is retried with the broken rule listed', async () => {
    const log = [];
    const api = A.makeApi(opts([{ topics: [{ title: 'X', why: 'x', urls: ['https://invented.example.com/'] }] }, { topics: [{ title: 'Good', why: 'x', urls: ['https://news.example.com/a'] }] }], log));
    const r = await api.research({ niche: 'n', sources: SOURCES, now: NOW });
    assert.ok(r.ok); assert.strictEqual(r.tries, 2);
    assert.ok(/broke these rules/.test(JSON.parse(log[1].init.body).contents[0].parts[0].text));
  });
  await test('text that is not JSON is retried, not crashed on', async () => {
    const r = await ask(['Sure! Here are some topics', { topics: [{ title: 'Fine', why: 'x', urls: ['https://news.example.com/a'] }] }]);
    assert.ok(r.ok); assert.strictEqual(r.tries, 2);
  });
  await test('JSON in a code fence is accepted', async () => {
    const r = await ask(['```json\n' + JSON.stringify({ topics: [{ title: 'Fenced', why: 'x', urls: ['https://news.example.com/a'] }] }) + '\n```']);
    assert.ok(r.ok);
  });
  await test('gives up after two tries and says why', async () => {
    const r = await ask(['nope', 'still nope']);
    assert.strictEqual(r.ok, false); assert.strictEqual(r.tries, 2); assert.ok(r.errors.length);
  });

  console.log('Script agent');
  const SOURCE_TEXT = 'The tool launched in 2025 and costs nothing. It handles 40 languages. A review tested it on 3 phones.';
  const goodScript = () => ({ hooks: ['Is this free tool too good?', 'Stop paying for captions.', 'I got captions in 40 languages for free.'], script: words(120) + '.', caption: 'Free captions in one tap.' });
  const askScript = (answers) => A.makeApi(opts(answers)).script({ topic: 'Free captions', sourceText: SOURCE_TEXT });
  await test('a good script passes with no flags', async () => {
    const r = await askScript([goodScript()]);
    assert.ok(r.ok); assert.strictEqual(r.value.needsCheck, false);
  });
  await test('a number that is not in the source gets [CHECK]', async () => {
    const g = goodScript(); g.script = words(100) + '. It saves 90 percent of your time. It handles 40 languages.';
    const r = await askScript([g]);
    assert.ok(r.ok); assert.ok(r.value.needsCheck);
    assert.ok(/saves 90 percent of your time\. \[CHECK\]/.test(r.value.script));
    assert.ok(!/40 languages\. \[CHECK\]/.test(r.value.script), 'a number from the source is not flagged');
    assert.deepStrictEqual(r.value.flagged[0].numbers, ['90']);
  });
  await test('numbers written with commas match the source', async () => {
    const r = await A.makeApi(opts([Object.assign(goodScript(), { script: words(100) + '. It has 12,000 users.' })])).script({ topic: 't', sourceText: 'It has 12000 users.' });
    assert.strictEqual(r.value.needsCheck, false);
  });
  await test('an existing [CHECK] is not doubled', async () => {
    const g = goodScript(); g.script = words(100) + '. It costs 5 dollars [CHECK].';
    const r = await askScript([g]);
    assert.ok(!/\[CHECK\] \[CHECK\]/.test(r.value.script));
  });
  await test('two hooks is wrong and gets retried', async () => {
    const bad = goodScript(); bad.hooks = bad.hooks.slice(0, 2);
    const r = await askScript([bad, goodScript()]);
    assert.ok(r.ok); assert.strictEqual(r.tries, 2);
  });
  await test('a hook over 12 words is wrong', async () => {
    const bad = goodScript(); bad.hooks[0] = words(13);
    const r = await askScript([bad, bad]);
    assert.strictEqual(r.ok, false); assert.ok(r.errors.some(e => /more than 12 words/.test(e)));
  });
  await test('a script that is too short or too long is wrong', async () => {
    const s = goodScript(); s.script = words(40);
    assert.strictEqual((await askScript([s, s])).ok, false);
    const l = goodScript(); l.script = words(300);
    assert.strictEqual((await askScript([l, l])).ok, false);
  });
  await test('an empty or long caption is wrong', async () => {
    const e = goodScript(); e.caption = '';
    assert.strictEqual((await askScript([e, e])).ok, false);
    const l = goodScript(); l.caption = 'x'.repeat(301);
    assert.strictEqual((await askScript([l, l])).ok, false);
  });

  console.log('Title agent');
  const SCRIPT = 'Free captions tools help silent viewers. Captions matter.';
  const askTitle = (answers) => A.makeApi(opts(answers)).title({ topic: 'Free captions', script: SCRIPT });
  const goodTitle = () => ({ titles: ['Free captions in one tap', 'The best free captions tool', 'Captions without paying'], thumbnail: 'A phone with captions and the words FREE CAPTIONS NOW.', description: 'A short look at free captions. See how it works.' });
  await test('good titles pass', async () => { assert.ok((await askTitle([goodTitle()])).ok); });
  await test('a title over 70 characters is wrong', async () => {
    const b = goodTitle(); b.titles[0] = 'Captions ' + 'x'.repeat(70);
    assert.strictEqual((await askTitle([b, b])).ok, false);
  });
  await test('an all-capitals title is wrong', async () => {
    const b = goodTitle(); b.titles[1] = 'FREE CAPTIONS TOOL';
    const r = await askTitle([b, b]);
    assert.ok(r.errors.some(e => /all capitals/.test(e)));
  });
  await test('an off-topic title is wrong', async () => {
    const b = goodTitle(); b.titles[2] = 'You will not believe this';
    const r = await askTitle([b, b]);
    assert.ok(r.errors.some(e => /shares no word/.test(e)));
  });
  await test('missing thumbnail brief is wrong', async () => {
    const b = goodTitle(); b.thumbnail = '';
    assert.strictEqual((await askTitle([b, b])).ok, false);
  });

  console.log('Insights');
  const V = (id, kind, views, day) => ({ id, kind, views, postedAt: new Date(2026, 11, day, 19).toISOString() });
  const sample = [V(1, 'tips', 400, 1), V(2, 'tools', 2400, 2), V(3, 'tips', 350, 3), V(4, 'tools', 1800, 4), V(5, 'tips', 500, 5), V(6, 'tools', 2100, 6), V(7, 'tips', 450, 7)];
  await test('fewer than 3 videos: not ready', () => { assert.strictEqual(A.computeInsights(sample.slice(0, 2)).ready, false); });
  await test('average and multiples are right', () => {
    const r = A.computeInsights(sample);
    assert.ok(Math.abs(r.average - 8000 / 7) < 1e-9);
    assert.ok(Math.abs(r.rows[1].times - 2400 / (8000 / 7)) < 1e-9);
  });
  await test('lesson needs 3 videos of one kind averaging 1.5x', () => {
    const r = A.computeInsights(sample);
    assert.strictEqual(r.lesson.kind, 'tools'); assert.strictEqual(r.lesson.count, 3); assert.ok(r.lesson.mean >= 1.5);
  });
  await test('no lesson when the kind has only 2 videos', () => {
    const r = A.computeInsights([V(1, 'tips', 100, 1), V(2, 'tips', 100, 2), V(3, 'tips', 100, 3), V(4, 'tools', 5000, 4), V(5, 'tools', 5000, 5)]);
    assert.strictEqual(r.lesson, null);
  });
  await test('no lesson when nothing beats 1.5x', () => {
    const flat = [1, 2, 3, 4, 5, 6].map(i => V(i, 'tips', 1000, i));
    assert.strictEqual(A.computeInsights(flat).lesson, null);
  });
  await test('best hour needs the last 10 videos', () => {
    assert.strictEqual(A.computeInsights(sample).bestHour, null);
    const ten = Array.from({ length: 10 }, (_, i) => ({ id: i, kind: 'tools', views: 1000 + i * 100, postedAt: new Date(2026, 11, i + 1, i % 2 ? 19 : 12).toISOString() }));
    const r = A.computeInsights(ten);
    assert.ok(r.bestHour && r.bestHour.hour === 19);
  });
  await test('all zero views: not ready, no divide by zero', () => {
    assert.strictEqual(A.computeInsights([V(1, 'a', 0, 1), V(2, 'a', 0, 2), V(3, 'a', 0, 3)]).ready, false);
  });
  await test('bad numbers are ignored', () => {
    const r = A.computeInsights([V(1, 'a', NaN, 1), V(2, 'a', 10, 2), V(3, 'a', 10, 3), V(4, 'a', 10, 4)]);
    assert.ok(r.ready && r.rows.length === 3);
  });

  console.log('Voice, hook scoring, SEO, and Shorts agents');
  await test('script agent scores hooks and passes voice profile in prompt', async () => {
    const log = [];
    const r = await A.makeApi(opts([goodScript()], log)).script({
      topic: 'Free captions', sourceText: SOURCE_TEXT,
      voice: { audience: 'new creators', avoid: 'game-changer' }
    });
    assert.ok(r.ok && Array.isArray(r.value.hookScores) && r.value.hookScores.length === 3);
    assert.ok(r.value.hookScores[0].verdict >= r.value.hookScores[1].verdict);
    assert.ok(/new creators/.test(JSON.parse(log[0].init.body).contents[0].parts[0].text));
  });
  await test('title agent returns titleChecks when thumbText is supplied', async () => {
    const g = Object.assign(goodTitle(), { thumbText: 'ONE TAP' });
    const r = await askTitle([g]);
    assert.ok(r.ok && r.value.thumbText === 'ONE TAP' && r.value.titleChecks.length === 3);
  });
  await test('seo agent checks queries against title and description head', async () => {
    const r = await A.makeApi(opts([{
      description: 'Learn free captions in one tap on your phone.\n\nChapters:\n0:00 Intro',
      tags: ['free captions', 'subtitles', 'ai video'],
      queries: ['free captions phone', 'one tap subtitles', 'unrelated query']
    }])).seo({ title: 'Free captions in one tap', script: words(40) });
    assert.ok(r.ok);
    assert.strictEqual(r.value.queryChecks[0].matched, true);
    assert.strictEqual(r.value.queryChecks[2].matched, false);
  });
  await test('shorts agent extracts scored Shorts', async () => {
    const r = await A.makeApi(opts([{
      shorts: [{ hook: 'Stop paying for captions when this tool is free.', script: words(25), thumbText: 'ZERO COST' }]
    }])).shorts({ topic: 'Free captions', script: words(60) });
    assert.ok(r.ok && r.value.shorts.length === 1);
    assert.ok(r.value.shorts[0].hookScore.verdict > 0);
  });
  await test('short-format script allows 40-130 words and auto-tags #Shorts caption', async () => {
    const r = await A.makeApi(opts([{
      hooks: ['Stop editing slow', 'Save 2 hours now', 'You need this cut'],
      script: words(55),
      caption: 'Cut your edit time in half.'
    }])).script({ topic: 'Fast edits', format: 'short', sourceText: SOURCE_TEXT });
    assert.ok(r.ok);
    assert.ok(/#Shorts/.test(r.value.caption));
    assert.ok(r.value.hookFormula);
  });
  await test('title agent picks bestIndex matching highest checkTitle score', async () => {
    const r = await askTitle([{
      titles: ['Amazing ultimate captions video', '7 free caption tools for creators', 'Captions guide'],
      thumbText: 'ONE TAP',
      thumbnail: 'Clean contrast close-up of phone screen.',
      description: 'Seven free caption tools tested for speed.'
    }]);
    assert.ok(r.ok);
    assert.strictEqual(r.value.bestIndex, 1);
  });
  await test('seo agent adds #Shorts for Short format and passes through pinnedComment', async () => {
    const r = await A.makeApi(opts([{
      description: 'Free captions in one tap.',
      tags: ['free captions', 'subtitles', 'ai video'],
      queries: ['free captions', 'one tap subtitles', 'ai captions'],
      pinnedComment: 'Which app do you edit on?'
    }])).seo({ title: 'Free captions', format: 'short', script: words(40) });
    assert.ok(r.ok);
    assert.ok(/#Shorts/.test(r.value.description));
    assert.strictEqual(r.value.pinnedComment, 'Which app do you edit on?');
  });
  await test('computeInsights reports format comparison, top hook formula, engagement, and summaryLine', () => {
    const vids = [
      { id: 1, kind: 'g', format: 'short', views: 50000, likes: 3000, comments: 200, hooks: ['97% quit before video 30'] },
      { id: 2, kind: 'g', format: 'short', views: 40000, likes: 2400, comments: 160, hooks: ['80% miss this setting'] },
      { id: 3, kind: 'g', format: 'video', views: 5000, likes: 150, comments: 10, title: 'Weekly tips' },
      { id: 4, kind: 'g', format: 'video', views: 4000, likes: 120, comments: 8, title: 'Channel review' }
    ];
    const ins = A.computeInsights(vids);
    assert.strictEqual(ins.ready, true);
    assert.ok(ins.formatLesson && ins.formatLesson.format === 'short');
    assert.ok(ins.topFormula && ins.topFormula.formula === 'The Statistic');
    assert.ok(ins.avgEngagement > 0.04);
    assert.ok(/Shorts outperform/.test(ins.summaryLine));
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
