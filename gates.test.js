/* Run with: node gates.test.js
 * Every gate has a test that proves it blocks when it should, and one that proves
 * a video passes when everything is right. */
'use strict';
var assert = require('assert');
var G = require('./gates.js');

var passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}
function at(h, m, dayOffset) { return new Date(2026, 11, 20 + (dayOffset || 0), h, m || 0, 0, 0); }

function video(over) {
  var v = {
    id: 12, title: 'Five free AI tools', caption: 'Try these today.', file: 'tools.mp4', fileVersion: 1,
    status: 'awaiting', ok: 'no', okMark: null, scheduledAt: at(19, 0).toISOString(),
    postedAt: null, callbackAt: null
  };
  for (var k in over) v[k] = over[k];
  return v;
}
function ctx(now, over) {
  var c = { now: now, paused: false, videos: [] };
  for (var k in over) c[k] = over[k];
  return c;
}
function gate(result, id) { return result.gates.filter(function (g) { return g.id === id; })[0]; }

console.log('Gate 1: your OK');
test('silence means no: a new video is blocked', function () {
  var v = video();
  var r = G.evaluate(v, ctx(at(19, 5), { videos: [v] }));
  assert.strictEqual(r.ready, false);
  assert.strictEqual(gate(r, 'ok').pass, false);
});
test('a video with an OK of "maybe" is blocked', function () {
  var v = video({ ok: 'maybe' });
  assert.strictEqual(G.evaluate(v, ctx(at(19, 5), { videos: [v] })).ready, false);
});

console.log('Gate 2: same file and caption');
test('approved and unchanged passes gate 2', function () {
  var v = G.approve(video(), at(18, 0));
  var r = G.evaluate(v, ctx(at(19, 5), { videos: [v] }));
  assert.strictEqual(gate(r, 'same').pass, true);
});
test('caption changed after OK blocks', function () {
  var v = G.approve(video(), at(18, 0));
  v.caption = 'A different caption';
  var r = G.evaluate(v, ctx(at(19, 5), { videos: [v] }));
  assert.strictEqual(r.ready, false);
  assert.strictEqual(gate(r, 'same').pass, false);
  assert.ok(/Approve again/.test(gate(r, 'same').detail));
});
test('title changed after OK blocks', function () {
  var v = G.approve(video(), at(18, 0));
  v.title = 'New title';
  assert.strictEqual(G.evaluate(v, ctx(at(19, 5), { videos: [v] })).ready, false);
});
test('new file version after OK blocks', function () {
  var v = G.approve(video(), at(18, 0));
  v.fileVersion = 2;
  assert.strictEqual(G.evaluate(v, ctx(at(19, 5), { videos: [v] })).ready, false);
});
test('different file after OK blocks', function () {
  var v = G.approve(video(), at(18, 0));
  v.file = 'other.mp4';
  assert.strictEqual(G.evaluate(v, ctx(at(19, 5), { videos: [v] })).ready, false);
});
test('approving again after a change makes it pass', function () {
  var v = G.approve(video(), at(18, 0));
  v.caption = 'Edited';
  v = G.approve(v, at(18, 30));
  assert.strictEqual(G.evaluate(v, ctx(at(19, 5), { videos: [v] })).ready, true);
});
test('fingerprint is stable and changes with content', function () {
  assert.strictEqual(G.fingerprint(video()), G.fingerprint(video()));
  assert.notStrictEqual(G.fingerprint(video()), G.fingerprint(video({ caption: 'x' })));
});

console.log('Gate 3: two posts a day');
test('two posts already today blocks', function () {
  var a = video({ id: 1, status: 'posted', postedAt: at(9, 0).toISOString() });
  var b = video({ id: 2, status: 'posted', postedAt: at(13, 0).toISOString() });
  var v = G.approve(video(), at(18, 0));
  var r = G.evaluate(v, ctx(at(19, 5), { videos: [a, b, v] }));
  assert.strictEqual(r.ready, false);
  assert.strictEqual(gate(r, 'limit').pass, false);
});
test('one post today still allows another', function () {
  var a = video({ id: 1, status: 'posted', postedAt: at(9, 0).toISOString() });
  var v = G.approve(video(), at(18, 0));
  assert.strictEqual(G.evaluate(v, ctx(at(19, 5), { videos: [a, v] })).ready, true);
});
test('posts from yesterday do not count', function () {
  var a = video({ id: 1, status: 'posted', postedAt: at(9, 0, -1).toISOString() });
  var b = video({ id: 2, status: 'posted', postedAt: at(13, 0, -1).toISOString() });
  var v = G.approve(video(), at(18, 0));
  assert.strictEqual(gate(G.evaluate(v, ctx(at(19, 5), { videos: [a, b, v] })), 'limit').pass, true);
});

console.log('Gate 4: right time');
test('before the planned time blocks', function () {
  var v = G.approve(video(), at(10, 0));
  var r = G.evaluate(v, ctx(at(18, 59), { videos: [v] }));
  assert.strictEqual(r.ready, false);
  assert.strictEqual(gate(r, 'time').pass, false);
  assert.ok(/Posts today at 7:00 pm/.test(gate(r, 'time').detail));
});
test('exactly at the planned time passes', function () {
  var v = G.approve(video(), at(10, 0));
  assert.strictEqual(G.evaluate(v, ctx(at(19, 0), { videos: [v] })).ready, true);
});
test('two hours late still passes', function () {
  var v = G.approve(video(), at(10, 0));
  assert.strictEqual(G.evaluate(v, ctx(at(21, 0), { videos: [v] })).ready, true);
});
test('a missed slot (more than 3 hours late) moves to the next slot', function () {
  var v = G.approve(video({ scheduledAt: at(14, 0).toISOString() }), at(10, 0));
  var r = G.evaluate(v, ctx(at(18, 0), { videos: [v] }));
  assert.strictEqual(r.ready, false);
  assert.ok(/Missed the slot/.test(gate(r, 'time').detail));
  assert.strictEqual(r.nextSlot.getTime(), at(14, 0, 1).getTime());
});
test('it never posts in quiet hours at night', function () {
  var v = G.approve(video({ scheduledAt: at(21, 0).toISOString() }), at(10, 0));
  var r = G.evaluate(v, ctx(at(23, 30), { videos: [v] }));
  assert.strictEqual(r.ready, false);
  assert.ok(/Quiet hours/.test(gate(r, 'time').detail));
});
test('it never posts in the early morning', function () {
  var v = G.approve(video({ scheduledAt: at(5, 0).toISOString() }), at(1, 0));
  assert.strictEqual(G.evaluate(v, ctx(at(5, 10), { videos: [v] })).ready, false);
});
test('a slot inside quiet hours moves to 7 am', function () {
  var n = G.nextSlot(at(23, 0).toISOString(), at(12, 0));
  assert.strictEqual(n.getTime(), at(7, 0, 1).getTime());
  var m = G.nextSlot(at(3, 0).toISOString(), at(12, 0));
  assert.strictEqual(m.getTime(), at(7, 0, 1).getTime());
});
test('nextSlot is always later than now', function () {
  for (var h = 0; h < 24; h++) {
    var now = at(h, 17);
    var n = G.nextSlot(at(19, 0).toISOString(), now);
    assert.ok(n > now, 'hour ' + h);
    assert.ok(!G.isQuietHour(n), 'hour ' + h);
  }
});
test('no planned time blocks', function () {
  var v = G.approve(video({ scheduledAt: null }), at(10, 0));
  assert.strictEqual(G.evaluate(v, ctx(at(19, 5), { videos: [v] })).ready, false);
});
test('a bad planned time blocks', function () {
  var v = G.approve(video({ scheduledAt: 'not a date' }), at(10, 0));
  assert.strictEqual(G.evaluate(v, ctx(at(19, 5), { videos: [v] })).ready, false);
});
test('rollSlot moves a missed slot and leaves a good one alone', function () {
  var missed = video({ scheduledAt: at(14, 0).toISOString() });
  var rolled = G.rollSlot(missed, at(18, 0));
  assert.strictEqual(new Date(rolled.scheduledAt).getTime(), at(14, 0, 1).getTime());
  var fine = video();
  assert.strictEqual(G.rollSlot(fine, at(19, 5)), fine);
});

console.log('Gate 5: factory running');
test('paused blocks even when everything else is right', function () {
  var v = G.approve(video(), at(10, 0));
  var r = G.evaluate(v, ctx(at(19, 5), { videos: [v], paused: true }));
  assert.strictEqual(r.ready, false);
  assert.strictEqual(gate(r, 'running').pass, false);
});

console.log('Other safety checks');
test('everything right: ready', function () {
  var v = G.approve(video(), at(10, 0));
  var r = G.evaluate(v, ctx(at(19, 5), { videos: [v] }));
  assert.strictEqual(r.ready, true);
  assert.strictEqual(r.blockers.length, 0);
});
test('a missing caption blocks even with an OK', function () {
  var v = G.approve(video({ caption: '  ' }), at(10, 0));
  assert.strictEqual(G.evaluate(v, ctx(at(19, 5), { videos: [v] })).ready, false);
});
test('a missing file blocks even with an OK', function () {
  var v = G.approve(video({ file: '' }), at(10, 0));
  assert.strictEqual(G.evaluate(v, ctx(at(19, 5), { videos: [v] })).ready, false);
});
test('a stopped video can never be ready', function () {
  var v = G.approve(video({ status: 'stopped' }), at(10, 0));
  var r = G.evaluate(v, ctx(at(19, 5), { videos: [v] }));
  assert.strictEqual(r.ready, false);
  assert.strictEqual(r.final, 'stopped');
});
test('a posted video is not posted twice', function () {
  var v = G.approve(video({ status: 'posted' }), at(10, 0));
  assert.strictEqual(G.evaluate(v, ctx(at(19, 5), { videos: [v] })).ready, false);
});
test('evaluate does not change the video', function () {
  var v = G.approve(video(), at(10, 0));
  var before = JSON.stringify(v);
  G.evaluate(v, ctx(at(19, 5), { videos: [v] }));
  assert.strictEqual(JSON.stringify(v), before);
});

console.log('Commands');
test('parseCommand reads the four commands and wait', function () {
  assert.deepStrictEqual(G.parseCommand('OK 12'), { type: 'ok', id: 12 });
  assert.deepStrictEqual(G.parseCommand('  stop #7 '), { type: 'stop', id: 7 });
  assert.deepStrictEqual(G.parseCommand('undo 3'), { type: 'undo', id: 3 });
  assert.deepStrictEqual(G.parseCommand('PAUSE'), { type: 'pause' });
  assert.deepStrictEqual(G.parseCommand('resume'), { type: 'resume' });
  assert.deepStrictEqual(G.parseCommand('wait 12'), { type: 'wait', id: 12, minutes: 30 });
  assert.deepStrictEqual(G.parseCommand('wait 12 45'), { type: 'wait', id: 12, minutes: 45 });
});
test('parseCommand ignores anything unclear', function () {
  ['', 'ok', 'ok twelve', 'okay 12', 'ok 12 now', 'post 12', null, undefined, 'stop'].forEach(function (t) {
    assert.strictEqual(G.parseCommand(t), null, String(t));
  });
});
test('wait minutes are kept between 1 and 1440', function () {
  assert.strictEqual(G.parseCommand('wait 1 0').minutes, 1);
  assert.strictEqual(G.parseCommand('wait 1 99999').minutes, 1440);
});
test('OK saves the approval and the fingerprint', function () {
  var s = { paused: false, videos: [video()] };
  var r = G.applyCommand(s, G.parseCommand('ok 12'), at(18, 0));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.state.videos[0].ok, 'yes');
  assert.strictEqual(r.state.videos[0].okMark, G.fingerprint(r.state.videos[0]));
});
test('OK does not post by itself', function () {
  var s = { paused: false, videos: [video()] };
  var r = G.applyCommand(s, G.parseCommand('ok 12'), at(18, 0));
  assert.strictEqual(r.state.videos[0].status, 'awaiting');
  assert.strictEqual(r.state.videos[0].postedAt, null);
});
test('STOP is final', function () {
  var s = { paused: false, videos: [G.approve(video(), at(9, 0))] };
  var r = G.applyCommand(s, G.parseCommand('stop 12'), at(10, 0));
  assert.strictEqual(r.state.videos[0].status, 'stopped');
  var again = G.applyCommand(r.state, G.parseCommand('ok 12'), at(11, 0));
  assert.strictEqual(again.ok, false);
  assert.strictEqual(again.state.videos[0].status, 'stopped');
  assert.strictEqual(G.evaluate(again.state.videos[0], ctx(at(19, 5), { videos: again.state.videos })).ready, false);
});
test('UNDO takes the OK back', function () {
  var s = { paused: false, videos: [G.approve(video(), at(9, 0))] };
  var r = G.applyCommand(s, G.parseCommand('undo 12'), at(10, 0));
  assert.strictEqual(r.state.videos[0].ok, 'no');
  assert.strictEqual(G.evaluate(r.state.videos[0], ctx(at(19, 5), { videos: r.state.videos })).ready, false);
});
test('WAIT sets a call-back time and does not approve', function () {
  var s = { paused: false, videos: [video()] };
  var r = G.applyCommand(s, G.parseCommand('wait 12 30'), at(18, 0));
  assert.strictEqual(r.state.videos[0].ok, 'no');
  assert.strictEqual(new Date(r.state.videos[0].callbackAt).getTime(), at(18, 30).getTime());
});
test('PAUSE and RESUME flip the switch', function () {
  var s = { paused: false, videos: [] };
  var p = G.applyCommand(s, G.parseCommand('pause'), at(9, 0));
  assert.strictEqual(p.state.paused, true);
  var q = G.applyCommand(p.state, G.parseCommand('resume'), at(9, 1));
  assert.strictEqual(q.state.paused, false);
});
test('an unknown video id changes nothing', function () {
  var s = { paused: false, videos: [video()] };
  var r = G.applyCommand(s, G.parseCommand('ok 99'), at(9, 0));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.state.videos[0].ok, 'no');
});
test('applyCommand never edits the old state', function () {
  var s = { paused: false, videos: [video()] };
  var before = JSON.stringify(s);
  G.applyCommand(s, G.parseCommand('ok 12'), at(9, 0));
  G.applyCommand(s, G.parseCommand('stop 12'), at(9, 0));
  G.applyCommand(s, G.parseCommand('pause'), at(9, 0));
  assert.strictEqual(JSON.stringify(s), before);
});
test('a null command changes nothing', function () {
  var s = { paused: false, videos: [video()] };
  var r = G.applyCommand(s, null, at(9, 0));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(JSON.stringify(r.state), JSON.stringify(s));
});

console.log('Scheduling and configurable daily limits');
test('maxPerDay honors settings up to HARD_MAX_PER_DAY (6)', function () {
  var v = G.approve(video(), at(10, 0));
  var posted = [1, 2].map(function (i) { return video({ id: i, status: 'posted', postedAt: at(9, i).toISOString() }); });
  var blocked = G.evaluate(v, ctx(at(19, 5), { videos: posted.concat([v]) }));
  assert.strictEqual(blocked.ready, false);
  var allowed = G.evaluate(v, ctx(at(19, 5), { videos: posted.concat([v]), maxPerDay: 4 }));
  assert.strictEqual(allowed.ready, true);
  var capped = [1, 2, 3, 4, 5, 6].map(function (i) { return video({ id: i, status: 'posted', postedAt: at(9, i).toISOString() }); });
  var overHard = G.evaluate(v, ctx(at(19, 5), { videos: capped.concat([v]), maxPerDay: 10 }));
  assert.strictEqual(overHard.ready, false);
});
test('countForDay counts scheduled uploads on their target day, not today', function () {
  var tomorrow = at(12, 0);
  tomorrow.setDate(tomorrow.getDate() + 1);
  var vids = [
    video({ id: 1, status: 'scheduled', publishAt: tomorrow.toISOString(), postedAt: null }),
    video({ id: 2, status: 'posted', postedAt: at(9, 0).toISOString() })
  ];
  assert.strictEqual(G.countForDay(vids, at(10, 0)), 1);
  assert.strictEqual(G.countForDay(vids, tomorrow), 1);
});
test('evaluateSchedule allows future non-quiet slots and refuses unapproved or quiet slots', function () {
  var future = G.approve(video({ scheduledAt: at(19, 0).toISOString() }), at(10, 0));
  var ok = G.evaluateSchedule(future, ctx(at(10, 0), { videos: [future] }));
  assert.strictEqual(ok.ready, true);
  assert.strictEqual(ok.mode, 'schedule');
  assert.strictEqual(ok.publishAt, at(19, 0).toISOString());

  var unapproved = video({ scheduledAt: at(19, 0).toISOString() });
  assert.strictEqual(G.evaluateSchedule(unapproved, ctx(at(10, 0), { videos: [unapproved] })).ready, false);

  var quietFuture = G.approve(video({ scheduledAt: at(23, 0).toISOString() }), at(10, 0));
  assert.strictEqual(G.evaluateSchedule(quietFuture, ctx(at(10, 0), { videos: [quietFuture] })).ready, false);

  var dueNow = G.approve(video({ scheduledAt: at(19, 0).toISOString() }), at(10, 0));
  var imm = G.evaluateSchedule(dueNow, ctx(at(19, 10), { videos: [dueNow] }));
  assert.strictEqual(imm.ready, true);
  assert.strictEqual(imm.mode, 'immediate');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
