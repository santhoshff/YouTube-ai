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

console.log('Shorts meta, Drive/Dropbox links & 1M Readiness');
test('normalizeVideoUrl converts Google Drive and Dropbox sharing links', () => {
  assert.strictEqual(
    T.normalizeVideoUrl('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing'),
    'https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp&export=download&confirm=t'
  );
  assert.strictEqual(
    T.normalizeVideoUrl('https://www.dropbox.com/s/xyz123/short.mp4?dl=0'),
    'https://dl.dropboxusercontent.com/s/xyz123/short.mp4'
  );
  assert.strictEqual(
    T.normalizeVideoUrl('https://cdn.example.com/v1.mp4'),
    'https://cdn.example.com/v1.mp4'
  );
});

test('ensureShortsMeta appends #Shorts and Shorts tags and youtubeUrlFor picks shorts path', () => {
  const meta = T.ensureShortsMeta({ format: 'short', title: '3 free AI apps', description: 'Quick rundown.', tags: ['ai', 'AI', 'apps'] });
  assert.ok(/#Shorts\b/.test(meta.description));
  assert.ok(meta.tags.includes('Shorts') && meta.tags.includes('YouTube Shorts'));
  assert.strictEqual(meta.tags.filter(t => t.toLowerCase() === 'ai').length, 1);
  assert.strictEqual(T.youtubeUrlFor('abc123', 'short'), 'https://youtube.com/shorts/abc123');
  assert.strictEqual(T.youtubeUrlFor('abc123', 'video'), 'https://youtu.be/abc123');
});

test('scoreReadiness ranks a complete Short higher than an unfinished draft', () => {
  const good = T.scoreReadiness({
    format: 'short',
    title: '3 free AI tools that cut editing 50%',
    thumbText: 'ZERO COST',
    hooks: ['97% of creators waste 4 hours editing unless you stop this'],
    script: '[ON SCREEN: timer] ' + 'word '.repeat(45),
    description: 'Cut editing time in half with 3 free AI apps on your phone. #Shorts',
    caption: 'Save these 3 free editing apps! #Shorts',
    tags: ['ai tools', 'editing', 'Shorts'],
    queryChecks: [{ query: 'free ai editing', matched: true }],
    file: 'https://cdn.example.com/short.mp4',
    needsCheck: false
  });
  const weak = T.scoreReadiness({ format: 'short', title: 'Video', script: '' });
  assert.ok(good.score > weak.score);
  assert.ok(['VIRAL-READY', 'STRONG'].includes(good.band));
  assert.strictEqual(weak.band, 'NEEDS WORK');
  assert.ok(weak.fixes.length > 0);
});

test('formatCompact and millionProgress compute accurate 1M milestones', () => {
  assert.strictEqual(T.formatCompact(950), '950');
  assert.strictEqual(T.formatCompact(12500), '13K');
  assert.strictEqual(T.formatCompact(1000000), '1M');
  assert.strictEqual(T.formatCompact(2400000), '2.4M');
  const p = T.millionProgress(250000, 1000000);
  assert.strictEqual(p.pct, 25);
  assert.strictEqual(p.remaining, 750000);
  assert.strictEqual(p.reached, false);
  assert.strictEqual(T.millionProgress(1200000, 1000000).reached, true);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
