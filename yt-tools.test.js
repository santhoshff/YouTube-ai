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

console.log('Shorts helpers & 1M Readiness Scorer');
test('ensureShortsTag appends #Shorts once and respects max length', () => {
  assert.strictEqual(T.hasShortsTag('Quick tip #shorts'), true);
  assert.strictEqual(T.ensureShortsTag('Quick tip'), 'Quick tip\n\n#Shorts');
  assert.strictEqual(T.ensureShortsTag('Quick tip #Shorts'), 'Quick tip #Shorts');
  assert.ok(T.ensureShortsTag('x'.repeat(20), 15).length <= 15);
});
test('scoreReadiness ranks complete clean Short above draft with [CHECK] and missing link', () => {
  const ready = T.scoreReadiness({
    format: 'short',
    title: '97% quit before video 30 — fix this',
    thumbText: 'ZERO COST',
    hooks: ['97% of channels quit before video 30 unless you fix this'],
    script: 'If you keep skipping your first three seconds, viewers swipe away immediately. Start with the result on screen and cut every pause over half a second.',
    description: '97% quit before video 30. Fix your opening hook in 30 seconds. #Shorts',
    tags: ['youtube shorts', 'retention', 'creator tips'],
    needsCheck: false,
    file: 'https://cdn.example.com/short1.mp4'
  });
  const weak = T.scoreReadiness({
    format: 'video',
    title: 'Amazing video',
    script: 'Stats say 99% [CHECK]',
    needsCheck: true,
    file: 'local.mp4'
  });
  assert.strictEqual(ready.band, 'READY');
  assert.ok(ready.score >= 75);
  assert.ok(ready.score > weak.score);
  assert.strictEqual(weak.band, 'DRAFT');
  assert.ok(weak.blockers.some(b => b.id === 'facts'));
  assert.ok(weak.blockers.some(b => b.id === 'media'));
});
test('scoreReadiness credits 120-word Shorts and custom thumbnailUrl on videos', () => {
  const words120 = Array(120).fill('word').join(' ');
  const s = T.scoreReadiness({
    format: 'short',
    title: '3 tools that save 5 hours weekly',
    thumbText: 'FREE STACK',
    script: words120,
    description: '3 tools that save 5 hours weekly. #Shorts',
    tags: ['ai', 'shorts', 'tools'],
    file: 'https://cdn.example.com/s.mp4'
  });
  const fmt = s.checks.find(c => c.id === 'format');
  assert.strictEqual(fmt.score, 10);
  const v = T.scoreReadiness({
    format: 'video',
    title: '3 tools that save 5 hours weekly',
    thumbText: 'FREE STACK',
    thumbnailUrl: 'https://cdn.example.com/thumb.jpg',
    script: words120,
    description: '0:00 Intro\nDetailed guide to three tools that save five hours every week.',
    tags: ['ai', 'tools', 'youtube'],
    file: 'https://cdn.example.com/v.mp4'
  });
  const pkg = v.checks.find(c => c.id === 'packaging');
  assert.ok(/custom thumb/.test(pkg.detail));
});
test('hintVideoUrl flags invalid links and notes Drive/Dropbox auto-conversion', () => {
  assert.strictEqual(T.hintVideoUrl('https://cdn.example.com/v.mp4').ok, true);
  assert.strictEqual(T.hintVideoUrl('http://cdn.example.com/v.mp4').ok, false);
  assert.strictEqual(T.hintVideoUrl('video.mp4').ok, false);
  assert.strictEqual(T.hintVideoUrl('https://youtube.com/watch?v=abc123').ok, false);
  assert.strictEqual(T.hintVideoUrl('https://localhost/v.mp4').ok, false);
  const gd = T.hintVideoUrl('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view');
  assert.strictEqual(gd.ok, true);
  assert.strictEqual(gd.kind, 'gdrive');
  const db = T.hintVideoUrl('https://www.dropbox.com/s/abc/v.mp4?dl=0');
  assert.strictEqual(db.ok, true);
  assert.strictEqual(db.kind, 'dropbox');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
