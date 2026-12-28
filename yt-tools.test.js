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

test('Shorts tag and Google Drive direct download normalizer', () => {
  assert.strictEqual(T.hasShortsTag('Free AI tip #Shorts'), true);
  assert.strictEqual(T.hasShortsTag('Normal video title'), false);
  assert.strictEqual(T.ensureShortsTag('Free AI tip'), 'Free AI tip #Shorts');
  assert.strictEqual(T.ensureShortsTag('Already #shorts', 40), 'Already #shorts');

  const g1 = T.normalizeVideoUrl('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view?usp=sharing');
  assert.strictEqual(g1.converted, true);
  assert.strictEqual(g1.url, 'https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOpQr&export=download&confirm=t');

  const g2 = T.normalizeVideoUrl('https://drive.google.com/open?id=1AbCdEfGhIjKlMnOpQr');
  assert.strictEqual(g2.converted, true);

  const direct = T.normalizeVideoUrl('https://cdn.example.com/clip.mp4');
  assert.strictEqual(direct.converted, false);
  assert.strictEqual(direct.url, 'https://cdn.example.com/clip.mp4');
});

test('scoreReadiness rates complete Short higher than bare draft', () => {
  const strongShort = T.scoreReadiness({
    format: 'short',
    title: '3 free AI tools that cut your editing #Shorts',
    thumbText: 'ZERO COST',
    hooks: ['97% of your editing time disappears with these 3 free tools.'],
    script: Array(45).fill('word').join(' '),
    description: 'Stop wasting hours editing Shorts. Use these 3 free AI apps right now. #Shorts',
    tags: ['shorts', 'ai tools', 'editing'],
    queryChecks: [{ query: 'free ai editing tools', matched: true }],
    caption: 'Try these 3 free apps.',
    file: 'https://cdn.example.com/short.mp4',
    needsCheck: false
  });
  const bareDraft = T.scoreReadiness({
    format: 'short',
    title: 'My cool video',
    script: 'Too short [CHECK]',
    file: 'local.mp4'
  });
  assert.ok(strongShort.score >= 80, 'expected >=80, got ' + strongShort.score);
  assert.strictEqual(strongShort.band, 'VIRAL-READY');
  assert.ok(bareDraft.score < 40);
  assert.strictEqual(bareDraft.band, 'NEEDS WORK');
  assert.ok(bareDraft.fixes.length >= 3);
});

test('computeTargetProgress computes 1M target, velocity, engagement, and format split', () => {
  const now = Date.parse('2026-12-28T12:00:00Z');
  const p = T.computeTargetProgress([
    { id: 1, title: 'Hit Short', format: 'short', status: 'posted', postedAt: '2026-12-27T12:00:00Z', views: 1200000, likes: 60000, comments: 2000 },
    { id: 2, title: 'Main Vid', format: 'video', status: 'posted', postedAt: '2026-12-26T12:00:00Z', views: 200000, likes: 10000, comments: 500 },
    { id: 3, title: 'Queued', format: 'short', status: 'awaiting', views: 999999 }
  ], 1000000, now);
  assert.strictEqual(p.postedCount, 2);
  assert.strictEqual(p.trackedCount, 2);
  assert.strictEqual(p.atTarget, 1);
  assert.strictEqual(p.totalViews, 1400000);
  assert.strictEqual(p.byFormat.short.avgViews, 1200000);
  assert.strictEqual(p.byFormat.video.avgViews, 200000);
  assert.strictEqual(p.rows[0].tier, 'TARGET HIT');
  assert.strictEqual(p.rows[0].velocityPerHour, 50000);
  assert.ok(p.rows[0].engagementRate > 5);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
