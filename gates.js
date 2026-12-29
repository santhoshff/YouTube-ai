/*
 * gates.js: the upload gates for the YouTube factory.
 *
 * Pure functions. No browser, no network, no clock of their own: every
 * function that needs the time takes `now` as an argument, so the same code
 * runs in the dashboard and in the tests.
 *
 * A video may be posted only when ALL five gates say yes:
 *   1. ok      You said OK to this video.
 *   2. same    The video and caption are unchanged since your OK.
 *   3. limit   Fewer than 2 posts have gone out today.
 *   4. time    It is the planned time, outside quiet hours, and not missed.
 *   5. running The factory is not paused.
 * Silence means no: a video starts with ok = "no".
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Gates = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_PER_DAY = 2;
  var QUIET_START = 22;   // quiet from 10 pm ...
  var QUIET_END = 7;      // ... until 7 am
  var MAX_LATE_HOURS = 3; // a slot missed by more than this moves to the next slot
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  function dayKey(d) {
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function clock(d) {
    var h = d.getHours();
    var ap = h >= 12 ? 'pm' : 'am';
    h = h % 12;
    if (h === 0) h = 12;
    return h + ':' + pad(d.getMinutes()) + ' ' + ap;
  }

  function dayWord(d, now) {
    if (dayKey(d) === dayKey(now)) return 'today';
    var tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    if (dayKey(d) === dayKey(tomorrow)) return 'tomorrow';
    return DAYS[d.getDay()];
  }

  function clone(x) { return JSON.parse(JSON.stringify(x)); }

  /* A short fingerprint of what you approved. If the file, its version, the
     title or the caption changes, the fingerprint changes and the OK stops
     counting. This detects edits. It is not a security hash. */
  function fingerprint(video) {
    var s = [video.file || '', video.fileVersion || 0, video.title || '', video.caption || ''].join('\u241F');
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  function isComplete(video) {
    return !!(String(video.file || '').trim() &&
              String(video.title || '').trim() &&
              String(video.caption || '').trim());
  }

  function isQuietHour(d) {
    var h = d.getHours();
    return h >= QUIET_START || h < QUIET_END;
  }

  function postedToday(videos, now) {
    var key = dayKey(now);
    var n = 0;
    (videos || []).forEach(function (v) {
      if (v.postedAt && dayKey(new Date(v.postedAt)) === key) n++;
    });
    return n;
  }

  /* The next time this video's slot (same hour and minute) comes round,
     moved out of quiet hours. Always later than `now`. */
  function nextSlot(scheduledAt, now) {
    var s = new Date(scheduledAt);
    var c = new Date(now.getFullYear(), now.getMonth(), now.getDate(), s.getHours(), s.getMinutes(), 0, 0);
    if (c <= now) c = new Date(c.getFullYear(), c.getMonth(), c.getDate() + 1, s.getHours(), s.getMinutes(), 0, 0);
    if (isQuietHour(c)) {
      var day = c.getHours() >= QUIET_START ? c.getDate() + 1 : c.getDate();
      c = new Date(c.getFullYear(), c.getMonth(), day, QUIET_END, 0, 0, 0);
    }
    return c;
  }

  function timeGate(video, now) {
    var g = { id: 'time', label: 'Right time', pass: false, detail: '' };
    var at = video.scheduledAt ? new Date(video.scheduledAt) : null;
    if (!at || isNaN(at.getTime())) { g.detail = 'No time set'; return g; }
    if (now < at) { g.detail = 'Posts ' + dayWord(at, now) + ' at ' + clock(at); return g; }
    if (isQuietHour(now) || now - at > MAX_LATE_HOURS * 3600000) {
      var n = nextSlot(video.scheduledAt, now);
      g.next = n;
      g.detail = (isQuietHour(now) ? 'Quiet hours. ' : 'Missed the slot. ') +
                 'Moves to ' + dayWord(n, now) + ' at ' + clock(n);
      return g;
    }
    g.pass = true;
    g.detail = 'Posting now';
    return g;
  }

  /* Check one video against the five gates.
     ctx = { now: Date, paused: boolean, videos: [all videos] } */
  function evaluate(video, ctx) {
    var now = ctx.now || new Date();
    if (video.status === 'posted') return { ready: false, final: 'posted', gates: [], blockers: [] };
    if (video.status === 'stopped') return { ready: false, final: 'stopped', gates: [], blockers: [] };

    var gates = [];
    if (!isComplete(video)) {
      gates.push({ id: 'complete', label: 'Video, title and caption', pass: false, detail: 'Something is missing' });
    }
    var hasOk = video.ok === 'yes';
    var same = hasOk && video.okMark === fingerprint(video);
    gates.push({ id: 'ok', label: 'Your OK', pass: hasOk, detail: hasOk ? 'Given' : 'Not given yet' });
    gates.push({
      id: 'same', label: 'Same file and caption', pass: same,
      detail: same ? 'Unchanged since your OK'
        : hasOk ? 'Changed after your OK. Approve again.'
        : 'Needs your OK first'
    });
    var used = postedToday(ctx.videos, now);
    gates.push({
      id: 'limit', label: 'Daily limit', pass: used < MAX_PER_DAY,
      detail: used + ' of ' + MAX_PER_DAY + ' posts used today'
    });
    var tg = timeGate(video, now);
    gates.push(tg);
    gates.push({
      id: 'running', label: 'Factory running', pass: !ctx.paused,
      detail: ctx.paused ? 'Paused' : 'Running'
    });

    var blockers = gates.filter(function (g) { return !g.pass; });
    return { ready: blockers.length === 0, gates: gates, blockers: blockers, nextSlot: tg.next || null };
  }

  /* If a slot was missed or fell in quiet hours, move it to the next slot.
     Returns the same object when nothing needs to move. */
  function rollSlot(video, now) {
    if (video.status !== 'awaiting' || !video.scheduledAt) return video;
    var g = timeGate(video, now);
    if (!g.next) return video;
    var copy = clone(video);
    copy.scheduledAt = g.next.toISOString();
    return copy;
  }

  function approve(video, now) {
    var v = clone(video);
    v.ok = 'yes';
    v.okMark = fingerprint(v);
    v.okAt = now.toISOString();
    v.callbackAt = null;
    return v;
  }

  /* "OK 12", "STOP 12", "UNDO 12", "WAIT 12" or "WAIT 12 45", "PAUSE", "RESUME".
     Anything else returns null, and nothing happens. */
  function parseCommand(text) {
    var t = String(text || '').trim().toLowerCase();
    var m = t.match(/^(ok|stop|undo)\s+#?(\d+)$/);
    if (m) return { type: m[1], id: Number(m[2]) };
    m = t.match(/^wait\s+#?(\d+)(?:\s+(\d+))?$/);
    if (m) {
      var mins = m[2] ? Number(m[2]) : 30;
      return { type: 'wait', id: Number(m[1]), minutes: Math.min(Math.max(mins, 1), 1440) };
    }
    if (t === 'pause' || t === 'resume') return { type: t };
    return null;
  }

  /* Apply one command to the whole state. Returns a new state, never edits the old one.
     state = { paused: boolean, videos: [...] } */
  function applyCommand(state, cmd, now) {
    var next = clone(state);
    if (!cmd) return { state: next, ok: false, message: 'Not understood. Nothing changed.' };
    if (cmd.type === 'pause') { next.paused = true; return { state: next, ok: true, message: 'Factory paused. Nothing will post.' }; }
    if (cmd.type === 'resume') { next.paused = false; return { state: next, ok: true, message: 'Factory running again.' }; }

    var idx = -1;
    next.videos.forEach(function (v, i) { if (v.id === cmd.id) idx = i; });
    if (idx < 0) return { state: next, ok: false, message: 'There is no video ' + cmd.id + '.' };
    var v = next.videos[idx];
    if (v.status !== 'awaiting') {
      return { state: next, ok: false, message: 'Video ' + v.id + ' is already ' + v.status + '.' };
    }

    if (cmd.type === 'ok') {
      next.videos[idx] = approve(v, now);
      return { state: next, ok: true, message: 'OK saved for video ' + v.id + '. It still has to pass every gate.' };
    }
    if (cmd.type === 'undo') {
      v.ok = 'no'; v.okMark = null; v.okAt = null;
      return { state: next, ok: true, message: 'Your OK for video ' + v.id + ' was taken back.' };
    }
    if (cmd.type === 'stop') {
      v.status = 'stopped'; v.ok = 'no'; v.okMark = null; v.okAt = null; v.callbackAt = null;
      return { state: next, ok: true, message: 'Video ' + v.id + ' will never be posted.' };
    }
    if (cmd.type === 'wait') {
      v.callbackAt = new Date(now.getTime() + cmd.minutes * 60000).toISOString();
      return { state: next, ok: true, message: 'Okay. Calling back about video ' + v.id + ' in ' + cmd.minutes + ' minutes.' };
    }
    return { state: next, ok: false, message: 'Not understood. Nothing changed.' };
  }

  function scheduledOnDay(videos, targetDate) {
    var key = dayKey(targetDate);
    var n = 0;
    (videos || []).forEach(function (v) {
      if (v.status === 'posted' && v.postedAt && dayKey(new Date(v.postedAt)) === key) n++;
      else if (v.status === 'scheduled' && (v.scheduledPublishAt || v.scheduledAt) && dayKey(new Date(v.scheduledPublishAt || v.scheduledAt)) === key) n++;
    });
    return n;
  }

  /* Checks if an approved video can be uploaded ahead of time as private with YouTube publishAt.
     Uses the same OK, unchanged-fingerprint, running, complete, and daily-limit gates. */
  function canSchedule(video, ctx) {
    var now = ctx.now || new Date();
    if (video.status === 'posted' || video.status === 'scheduled') return { ready: false, final: video.status, gates: [], blockers: [] };
    if (video.status === 'stopped') return { ready: false, final: 'stopped', gates: [], blockers: [] };

    var gates = [];
    if (!isComplete(video)) {
      gates.push({ id: 'complete', label: 'Video, title and caption', pass: false, detail: 'Something is missing' });
    }
    var hasOk = video.ok === 'yes';
    var same = hasOk && video.okMark === fingerprint(video);
    gates.push({ id: 'ok', label: 'Your OK', pass: hasOk, detail: hasOk ? 'Given' : 'Not given yet' });
    gates.push({
      id: 'same', label: 'Same file and caption', pass: same,
      detail: same ? 'Unchanged since your OK'
        : hasOk ? 'Changed after your OK. Approve again.'
        : 'Needs your OK first'
    });

    var at = video.scheduledAt ? new Date(video.scheduledAt) : null;
    var validTime = !!(at && !isNaN(at.getTime()));
    var used = validTime ? scheduledOnDay(ctx.videos, at) : postedToday(ctx.videos, now);
    gates.push({
      id: 'limit', label: 'Daily limit', pass: used < MAX_PER_DAY,
      detail: used + ' of ' + MAX_PER_DAY + ' slots used for ' + (validTime ? dayWord(at, now) : 'today')
    });

    var futureOk = validTime && at.getTime() >= now.getTime() + 2 * 60000 && !isQuietHour(at);
    gates.push({
      id: 'time', label: 'Future slot', pass: futureOk,
      detail: !validTime ? 'No time set'
        : isQuietHour(at) ? 'Slot falls in quiet hours'
        : at.getTime() < now.getTime() + 2 * 60000 ? 'Slot is not in the future'
        : 'Schedules for ' + dayWord(at, now) + ' at ' + clock(at)
    });
    gates.push({
      id: 'running', label: 'Factory running', pass: !ctx.paused,
      detail: ctx.paused ? 'Paused' : 'Running'
    });

    var blockers = gates.filter(function (g) { return !g.pass; });
    return { ready: blockers.length === 0, gates: gates, blockers: blockers, publishAt: validTime ? at.toISOString() : null };
  }

  return {
    MAX_PER_DAY: MAX_PER_DAY, QUIET_START: QUIET_START, QUIET_END: QUIET_END, MAX_LATE_HOURS: MAX_LATE_HOURS,
    fingerprint: fingerprint, isComplete: isComplete, isQuietHour: isQuietHour,
    postedToday: postedToday, scheduledOnDay: scheduledOnDay, nextSlot: nextSlot, evaluate: evaluate, canSchedule: canSchedule, rollSlot: rollSlot,
    approve: approve, parseCommand: parseCommand, applyCommand: applyCommand,
    clock: clock, dayWord: dayWord, dayKey: dayKey
  };
});
