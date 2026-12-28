/* Run with: node yt-tools.test.js */
'use strict';
const assert = require('assert');
const T = require('./yt-tools.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
}

console.log('21 hook formulas & Hook Scorer');
test('contains all 21 hook formulas', () => {
  assert.strictEqual(T.HOOK_FORMULAS.length, 21);
});
test('scores a strong specific hook above a vague filler hook', () => {
  const strong = T.scoreHook('97% of channels quit before video 30 unless you fix this');
  const weak = T.scoreHook('Hey guys welcome back today we have an amazing video');
  assert.ok(strong.verdict > weak.verdict);
  assert.strictEqual(strong.formula, 'The Statistic');
  assert.ok(['STRONG', 'WORKABLE'].includes(strong.band));
  assert.strictEqual(weak.band, 'WEAK');
});
test('scoreHooks ranks highest verdict first', () => {
  const ranked = T.scoreHooks([
    'Hey guys welcome today',
    'If you waste 4 hours editing, stop doing this before you quit'
  ]);
  assert.strictEqual(ranked.length, 2);
  assert.ok(ranked[0].verdict >= ranked[1].verdict);
});

console.log('Title & Thumbnail linter');
test('detects thumbnail word duplication and mobile truncation', () => {
  const r = T.checkTitle('I let an AI run my YouTube channel for 30 days', 'AI RAN CHANNEL');
  assert.ok(r.issues.some(i => i.code === 'duplicate'));
  assert.ok(r.issues.some(i => i.code === 'mobile'));
  assert.ok(r.good.some(g => /concrete figure/.test(g)));
});
test('clean pairing scores higher than duplicate vague title', () => {
  const clean = T.checkTitle('7 ways I cut editing time in half', 'HALF THE TIME');
  const bad = T.checkTitle('THIS AMAZING ULTIMATE SECRET VIDEO IS INSANE FOR EVERYTHING', 'SECRET VIDEO NOW HERE TODAY');
  assert.ok(clean.score > bad.score);
  assert.ok(bad.issues.some(i => i.code === 'shouting'));
  assert.ok(bad.issues.some(i => i.code === 'vague'));
  assert.ok(bad.issues.some(i => i.code === 'thumb-length'));
});

console.log('Transcript EDL & Chapters');
const SRT = [
  '1', '00:00:00,000 --> 00:00:04,000', 'How to cut editing time by 50 percent.', '',
  '2', '00:00:04,100 --> 00:00:05,000', 'um', '',
  '3', '00:00:07,000 --> 00:00:12,000', 'First configure the audio levels carefully.', '',
  '4', '00:00:12,100 --> 00:00:18,000', 'First configure the audio levels with presets.', '',
  '5', '00:00:20,000 --> 00:00:35,000', 'Second design bright contrast thumbnails for mobile feeds.', '',
  '6', '00:00:38,000 --> 00:00:55,000', 'Third write tight search descriptions and tags.'
].join('\n');

test('deadair detects FILLER, DEAD gap, and REPEAT restarts', () => {
  const edl = T.analyzeDeadAir(SRT, 0.45);
  assert.strictEqual(edl.ok, true);
  assert.ok(edl.cuts.some(c => c.kind === 'FILLER'));
  assert.ok(edl.cuts.some(c => c.kind === 'DEAD'));
  assert.ok(edl.cuts.some(c => c.kind === 'REPEAT'));
  assert.ok(edl.removed > 0 && edl.out < edl.duration);
});

test('chapters enforces 0:00 start, 3+ chapters, and 10s minimum', () => {
  const ch = T.generateChapters(SRT, 4);
  assert.strictEqual(ch.ok, true);
  assert.strictEqual(ch.valid, true);
  assert.strictEqual(ch.chapters[0].start, 0);
  assert.strictEqual(ch.chapters[0].label, '0:00');
  assert.ok(ch.chapters.length >= 3);
  assert.ok(ch.chapters.every(c => c.seconds >= 10));
});

console.log('Retention CSV & Niche Outliers');
test('retention detects hook leak, cliffs, and transcript quotes', () => {
  const csv = [
    'Position,Retention',
    '0,100', '5,72', '10,60', '20,58', '30,42', '40,40', '50,38', '60,36', '80,34', '100,32'
  ].join('\n');
  const r = T.analyzeRetention(csv, SRT, 100);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.hookLeak, 58);
  assert.strictEqual(r.hookVerdict, 'severe');
  assert.ok(r.cliffs.length >= 1);
  assert.ok(r.cliffs.some(c => c.said && c.said.length > 0));
});

test('outliers skips thin channels (<4) and ranks by own-channel median', () => {
  const data = [
    { channel: 'A', title: 'Regular upload 1', views: 1000 },
    { channel: 'A', title: 'Regular upload 2', views: 1200 },
    { channel: 'A', title: 'Regular upload 3', views: 800 },
    { channel: 'A', title: '97% of channels quit before video 30', views: 5000 },
    { channel: 'Thin', title: 'Only 2 videos', views: 999999 },
    { channel: 'Thin', title: 'Second video', views: 100 }
  ];
  const r = T.analyzeOutliers(data, 2.0);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.skippedThinChannels.length, 1);
  assert.strictEqual(r.outliers.length, 1);
  assert.strictEqual(r.outliers[0].channel, 'A');
  assert.strictEqual(r.outliers[0].formula, 'The Statistic');
  assert.ok(r.outliers[0].multiple > 4);
});

test('normalizeMediaUrl converts Dropbox/GitHub and flags Drive/social/local URLs', () => {
  const dbx = T.normalizeMediaUrl('https://www.dropbox.com/s/abc/clip.mp4?dl=0');
  assert.strictEqual(dbx.direct, true);
  assert.strictEqual(dbx.changed, true);
  assert.ok(dbx.url.includes('dl=1'));

  const gh = T.normalizeMediaUrl('https://github.com/user/repo/blob/main/short.mp4');
  assert.strictEqual(gh.direct, true);
  assert.strictEqual(gh.url, 'https://raw.githubusercontent.com/user/repo/main/short.mp4');

  const drv = T.normalizeMediaUrl('https://drive.google.com/file/d/123/view');
  assert.strictEqual(drv.direct, false);
  assert.ok(/Drive/i.test(drv.warning));

  assert.strictEqual(T.normalizeMediaUrl('https://youtu.be/abc').direct, false);
  assert.strictEqual(T.normalizeMediaUrl('http://cdn.example.com/a.mp4').direct, false);
  assert.strictEqual(T.normalizeMediaUrl('https://127.0.0.1/a.mp4').direct, false);
});

test('scoreViralReadiness scores complete Short higher than incomplete draft', () => {
  const strong = T.scoreViralReadiness({
    format: 'short',
    title: '3 AI tools saved me 5 hours',
    thumbText: 'ZERO EDITING',
    hooks: ['Stop losing 5 hours editing every week with these 3 tools.'],
    script: 'Most creators waste five hours editing each clip. [ON SCREEN: Timer] Try these three free tools today so you finish in ten minutes instead of five hours. Start with auto captions, then cut dead air, then export vertical 9:16 for Shorts.',
    description: '3 free AI tools that cut video editing time. #Shorts',
    tags: ['ai tools', 'youtube shorts', 'editing'],
    file: 'https://cdn.example.com/short.mp4'
  });
  const weak = T.scoreViralReadiness({ format: 'video', title: 'My amazing video', file: 'https://drive.google.com/file/d/x/view' });
  assert.ok(strong.score >= 78, 'expected >=78, got ' + strong.score);
  assert.strictEqual(strong.band, 'STRONG');
  assert.ok(weak.score < 50);
  assert.ok(weak.topFix.length > 0);
});

test('summarizeGrowth tracks 1M target milestones and Shorts vs Videos winner', () => {
  const g = T.summarizeGrowth([
    { status: 'posted', format: 'short', title: 'S1', views: 12000 },
    { status: 'posted', format: 'short', title: 'S2', views: 120000 },
    { status: 'posted', format: 'video', title: 'V1', views: 2000 },
    { status: 'posted', format: 'video', title: 'V2', views: 4000 },
    { status: 'awaiting', format: 'short', title: 'Draft', views: 9999999 }
  ], 1000000);
  assert.strictEqual(g.postedCount, 4);
  assert.strictEqual(g.totalViews, 138000);
  assert.strictEqual(g.bestViews, 120000);
  assert.strictEqual(g.bestPct, 12);
  assert.strictEqual(g.milestones.k1, 4);
  assert.strictEqual(g.milestones.k10, 2);
  assert.strictEqual(g.milestones.k100, 1);
  assert.strictEqual(g.milestones.target, 0);
  assert.strictEqual(g.bestFormat, 'short');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
