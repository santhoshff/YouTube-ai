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
  var MAX_SHORTS_PER_DAY = 3;
  var MAX_TOTAL_PER_DAY = 5; // 5 uploads/day = 8,000 of YouTube's 10,000 daily quota units
  var QUIET_START = 22;   // quiet from 10 pm ...
  var QUIET_END = 7;      // ... until 7 am
  var MAX_LATE_HOURS = 3; // a slot missed by more than this moves to the next slot
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function formatOf(video) {
    return video && String(video.format || '').toLowerCase() === 'short' ? 'short' : 'video';
  }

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

  /* Counts uploads that went out or are YouTube-scheduled for the given day, optionally filtered by format. */
  function usedOnDay(videos, when, format) {
    var key = dayKey(when);
    var n = 0;
    (videos || []).forEach(function (v) {
      if (format && formatOf(v) !== format) return;
      if (v.postedAt && dayKey(new Date(v.postedAt)) === key) { n++; return; }
      if (v.status === 'scheduled' && v.publishAt && dayKey(new Date(v.publishAt)) === key) { n++; return; }
      if (v.status === 'posting' && v.postingAt && dayKey(new Date(v.postingAt)) === key) { n++; }
    });
    return n;
  }

  function limitsOf(ctx) {
    var l = (ctx && ctx.limits) || {};
    var video = Number.isInteger(l.video) && l.video >= 0 ? l.video : MAX_PER_DAY;
    var short = Number.isInteger(l.short) && l.short >= 0 ? l.short : MAX_SHORTS_PER_DAY;
    var total = Number.isInteger(l.total) && l.total >= 1 ? l.total : Math.min(6, Math.max(MAX_TOTAL_PER_DAY, video + short));
    return { video: video, short: short, total: total };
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
     ctx = { now: Date, paused: boolean, videos: [all videos], limits?: { video, short, total }, schedule?: boolean } */
  function evaluate(video, ctx) {
    var now = ctx.now || new Date();
    if (video.status === 'posted') return { ready: false, final: 'posted', gates: [], blockers: [] };
    if (video.status === 'scheduled') return { ready: false, final: 'scheduled', gates: [], blockers: [] };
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
    var fmt = formatOf(video);
    var lim = limitsOf(ctx);
    var targetDay = ctx.schedule && video.scheduledAt && !isNaN(new Date(video.scheduledAt).getTime()) ? new Date(video.scheduledAt) : now;
    var usedFmt = usedOnDay(ctx.videos, targetDay, fmt);
    var fmtMax = fmt === 'short' ? lim.short : lim.video;
    var totalUsed = usedOnDay(ctx.videos, targetDay, null);
    var limitOk = usedFmt < fmtMax && totalUsed < lim.total;
    var fmtLabel = fmt === 'short' ? 'Shorts' : 'posts';
    gates.push({
      id: 'limit', label: 'Daily limit', pass: limitOk,
      detail: totalUsed >= lim.total
        ? totalUsed + ' of ' + lim.total + ' total uploads used ' + dayWord(targetDay, now)
        : usedFmt + ' of ' + fmtMax + ' ' + fmtLabel + ' used ' + dayWord(targetDay, now)
    });
    var tg;
    if (ctx.schedule) {
      var at = video.scheduledAt ? new Date(video.scheduledAt) : null;
      var futureOk = at && !isNaN(at.getTime()) && at.getTime() > now.getTime() + 120000;
      tg = {
        id: 'time', label: 'Right time', pass: !!futureOk,
        detail: !at || isNaN(at.getTime()) ? 'No time set'
          : futureOk ? 'Schedules on YouTube for ' + dayWord(at, now) + ' at ' + clock(at)
          : 'Slot has arrived — post directly'
      };
    } else {
      tg = timeGate(video, now);
    }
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

  return {
    MAX_PER_DAY: MAX_PER_DAY, MAX_SHORTS_PER_DAY: MAX_SHORTS_PER_DAY, MAX_TOTAL_PER_DAY: MAX_TOTAL_PER_DAY,
    QUIET_START: QUIET_START, QUIET_END: QUIET_END, MAX_LATE_HOURS: MAX_LATE_HOURS,
    formatOf: formatOf, fingerprint: fingerprint, isComplete: isComplete, isQuietHour: isQuietHour,
    postedToday: postedToday, usedOnDay: usedOnDay, limitsOf: limitsOf,
    nextSlot: nextSlot, evaluate: evaluate, rollSlot: rollSlot,
    approve: approve, parseCommand: parseCommand, applyCommand: applyCommand,
    clock: clock, dayWord: dayWord, dayKey: dayKey
  };
});
