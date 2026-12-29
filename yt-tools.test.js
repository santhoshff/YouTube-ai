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

test('parseIsoDuration parses YouTube PT durations cleanly', () => {
  assert.strictEqual(T.parseIsoDuration('PT45S'), 45);
  assert.strictEqual(T.parseIsoDuration('PT2M15S'), 135);
  assert.strictEqual(T.parseIsoDuration('PT1H0M5S'), 3605);
  assert.strictEqual(T.parseIsoDuration('invalid'), null);
});

test('checkReadiness rewards strong Short packaging and flags weak/unverified videos', () => {
  const strongShort = {
    format: 'short',
    title: '3 AI tools that save you 4 hours weekly #Shorts',
    thumbText: 'ZERO COST',
    hooks: ['Stop wasting 4 hours every week editing videos you can automate today?'],
    script: 'Clean verified script with no flags.',
    description: 'Cut your weekly editing time with three free AI tools.\n\nFast workflow breakdown for creators.\n#Shorts',
    tags: ['Shorts', 'ai tools', 'video editing'],
    file: 'https://cdn.example.com/short.mp4',
    needsCheck: false
  };
  const weakVideo = {
    format: 'video',
    title: 'Amazing Ultimate Update',
    script: 'This has 99% speedup [CHECK]',
    description: 'Short',
    tags: [],
    file: 'local.mp4',
    needsCheck: true
  };
  const rs = T.checkReadiness(strongShort, { targetViews: 1000000 });
  const rw = T.checkReadiness(weakVideo, { targetViews: 1000000 });
  assert.ok(rs.score >= 80 && rs.band === 'READY', 'expected strong short READY, got ' + rs.score);
  assert.ok(rw.score < 50 && rw.band === 'WEAK', 'expected weak video WEAK, got ' + rw.score);
  assert.ok(rw.fixes.length >= 3);
});

test('goalProgress computes 1M-view milestones, format averages, velocity, and engagement', () => {
  const nowMs = Date.parse('2026-12-29T12:00:00Z');
  const vids = [
    { id: 1, title: 'Hit Short', format: 'short', status: 'posted', views: 1200000, likes: 60000, comments: 2000, postedAt: '2026-12-28T12:00:00Z', youtubeUrl: 'https://youtube.com/shorts/a' },
    { id: 2, title: 'Mid Short', format: 'short', status: 'posted', views: 20000, likes: 1000, comments: 50, postedAt: '2026-12-29T02:00:00Z' },
    { id: 3, title: 'Long Vid', format: 'video', status: 'posted', views: 150000, likes: 5000, comments: 300, postedAt: '2026-12-27T12:00:00Z' }
  ];
  const gp = T.goalProgress(vids, 1000000, nowMs);
  assert.strictEqual(gp.countPosted, 3);
  assert.strictEqual(gp.countMillion, 1);
  assert.strictEqual(gp.count100k, 2);
  assert.strictEqual(gp.count10k, 3);
  assert.strictEqual(gp.byFormat.short.count, 2);
  assert.strictEqual(gp.byFormat.short.avgViews, 610000);
  assert.strictEqual(gp.byFormat.video.avgViews, 150000);
  assert.strictEqual(gp.rows[0].milestone, '1M+');
  assert.strictEqual(gp.rows[0].viewsPerHour, 50000);
  assert.ok(gp.rows[0].engagementPct > 5);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
