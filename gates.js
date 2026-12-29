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
  var MAX_ALLOWED_PER_DAY = 6; // YouTube default quota is 10,000 units/day; videos.insert costs 1,600 units
  var QUIET_START = 22;   // quiet from 10 pm ...
  var QUIET_END = 7;      // ... until 7 am
  var MAX_LATE_HOURS = 3; // a slot missed by more than this moves to the next slot
  var SCHEDULE_LEAD_MS = 5 * 60000; // minimum lead time for YouTube publishAt
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  function clampMaxPerDay(n) {
    var x = Math.round(Number(n));
    if (!isFinite(x) || x < 1) return MAX_PER_DAY;
    return Math.min(x, MAX_ALLOWED_PER_DAY);
  }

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
      var stamp = v.uploadedAt || v.postedAt;
      if (stamp && dayKey(new Date(stamp)) === key) n++;
    });
    return n;
  }

  function scheduledOnDay(videos, targetDate, excludeId) {
    if (!targetDate || isNaN(targetDate.getTime())) return 0;
    var key = dayKey(targetDate);
    var n = 0;
    (videos || []).forEach(function (v) {
      if (excludeId != null && v.id === excludeId) return;
      if (v.status === 'stopped') return;
      var stamp = null;
      if (v.status === 'posted') stamp = v.publishAt || v.postedAt;
      else if (v.status === 'scheduled') stamp = v.publishAt || v.scheduledAt;
      else if (v.status === 'posting') stamp = v.scheduledAt || v.postingAt;
      if (stamp && dayKey(new Date(stamp)) === key) n++;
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

  function scheduleTimeGate(video, now) {
    var g = { id: 'time', label: 'Right time', pass: false, detail: '', mode: null, publishAt: null };
    var at = video.scheduledAt ? new Date(video.scheduledAt) : null;
    if (!at || isNaN(at.getTime())) { g.detail = 'No time set'; return g; }
    if (at.getTime() >= now.getTime() + SCHEDULE_LEAD_MS) {
      if (isQuietHour(at)) {
        var moved = nextSlot(video.scheduledAt, now);
        g.next = moved;
        g.detail = 'Quiet hours. Moves to ' + dayWord(moved, now) + ' at ' + clock(moved);
        return g;
      }
      g.pass = true;
      g.mode = 'schedule';
      g.publishAt = at.toISOString();
      g.detail = 'Schedules for ' + dayWord(at, now) + ' at ' + clock(at);
      return g;
    }
    if (now < at) {
      g.detail = 'Slot starts in under 5 min';
      return g;
    }
    if (isQuietHour(now) || now - at > MAX_LATE_HOURS * 3600000) {
      var n = nextSlot(video.scheduledAt, now);
      g.next = n;
      g.detail = (isQuietHour(now) ? 'Quiet hours. ' : 'Missed the slot. ') +
                 'Moves to ' + dayWord(n, now) + ' at ' + clock(n);
      return g;
    }
    g.pass = true;
    g.mode = 'now';
    g.detail = 'Posting now';
    return g;
  }

  function baseEvaluate(video, ctx, tg) {
    var now = ctx.now || new Date();
    var limit = clampMaxPerDay(ctx.maxPerDay);
    if (video.status === 'posted' || video.status === 'scheduled') {
      return { ready: false, final: video.status, gates: [], blockers: [], mode: null, publishAt: null };
    }
    if (video.status === 'stopped') {
      return { ready: false, final: 'stopped', gates: [], blockers: [], mode: null, publishAt: null };
    }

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
    var limitOk = used < limit;
    var limitDetail = used + ' of ' + limit + ' posts used today';
    if (limitOk && tg.mode === 'schedule' && tg.publishAt) {
      var targetDate = new Date(tg.publishAt);
      var onDay = scheduledOnDay(ctx.videos, targetDate, video.id);
      if (onDay >= limit) {
        limitOk = false;
        limitDetail = onDay + ' of ' + limit + ' already planned for ' + dayWord(targetDate, now);
      }
    }
    gates.push({
      id: 'limit', label: 'Daily limit', pass: limitOk, detail: limitDetail
    });
    gates.push(tg);
    gates.push({
      id: 'running', label: 'Factory running', pass: !ctx.paused,
      detail: ctx.paused ? 'Paused' : 'Running'
    });

    var blockers = gates.filter(function (g) { return !g.pass; });
    return {
      ready: blockers.length === 0,
      gates: gates,
      blockers: blockers,
      nextSlot: tg.next || null,
      mode: tg.mode || (tg.pass ? 'now' : null),
      publishAt: tg.publishAt || null
    };
  }

  /* Check one video against the five gates.
     ctx = { now: Date, paused: boolean, videos: [all videos], maxPerDay?: number } */
  function evaluate(video, ctx) {
    var now = (ctx && ctx.now) || new Date();
    return baseEvaluate(video, ctx || {}, timeGate(video, now));
  }

  /* Check one video for native YouTube publishAt scheduling (future slot uploads as private + publishAt;
     active-window slot uploads immediately). Still enforces OK, same content, daily quota, quiet hours, running. */
  function evaluateSchedule(video, ctx) {
    var now = (ctx && ctx.now) || new Date();
    return baseEvaluate(video, ctx || {}, scheduleTimeGate(video, now));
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

  return {
    MAX_PER_DAY: MAX_PER_DAY, MAX_ALLOWED_PER_DAY: MAX_ALLOWED_PER_DAY, QUIET_START: QUIET_START, QUIET_END: QUIET_END, MAX_LATE_HOURS: MAX_LATE_HOURS,
    SCHEDULE_LEAD_MS: SCHEDULE_LEAD_MS, clampMaxPerDay: clampMaxPerDay,
    fingerprint: fingerprint, isComplete: isComplete, isQuietHour: isQuietHour,
    postedToday: postedToday, scheduledOnDay: scheduledOnDay, nextSlot: nextSlot, evaluate: evaluate, evaluateSchedule: evaluateSchedule, rollSlot: rollSlot,
    approve: approve, parseCommand: parseCommand, applyCommand: applyCommand,
    clock: clock, dayWord: dayWord, dayKey: dayKey
  };
});
