/* The factory's rules, as pure functions over the state document.
   Nothing here touches the network or the clock: the caller passes `now`.
   The upload gates themselves live in ../gates.js and are reused as they are. */
'use strict';
const G = require('../gates.js');
const { _internals, computeInsights } = require('../agents/agents.js');
const ytTools = require('../yt-tools.js');
const ring = require('./ring.js');

const SLOT_HOURS = [9, 12, 15, 17, 19, 21];
const MAX_TOPICS = 30;
const MAX_LOG = 40;
const STALE_POST_MS = 15 * 60000;
const HELD_PRIVATE_GRACE_MS = 15 * 60000;
const DEFAULT_TARGET_VIEWS = 1000000;
const MIN_SCHEDULE_LEAD_MS = 5 * 60000;

function clone(x) { return JSON.parse(JSON.stringify(x)); }

function cleanFormat(f, fallback) {
  const s = String(f || '').toLowerCase();
  if (s === 'short' || s === 'shorts') return 'short';
  if (s === 'video' || s === 'long') return 'video';
  return fallback || 'video';
}

function cleanCategoryId(id, fallback) {
  const s = String(id || '').trim();
  return ytTools.YOUTUBE_CATEGORIES.some(c => c.id === s) ? s : (fallback || '28');
}

function clampTargetViews(n) {
  const x = Math.round(Number(n));
  if (!Number.isFinite(x)) return DEFAULT_TARGET_VIEWS;
  return Math.min(1000000000, Math.max(1000, x));
}

function maxPerDayOf(state) {
  return G.clampMaxPerDay(state && state.settings && state.settings.maxPerDay !== undefined ? state.settings.maxPerDay : G.MAX_PER_DAY);
}

function defaultVoice() {
  return { audience: '', tone: '', avoid: '', keep: '', noClaim: '', format: '' };
}

function emptyState(now) {
  return {
    v: 2,
    paused: false,
    nextId: 1,
    nextTopic: 1,
    settings: {
      niche: 'free AI tools and tips for people who make short videos',
      autopilot: true,
      autoSchedule: true,
      defaultFormat: 'short',
      maxPerDay: G.MAX_PER_DAY,
      categoryId: '28',
      targetViews: DEFAULT_TARGET_VIEWS,
      statsSyncedAt: null,
      ringTopic: '',
      voice: defaultVoice()
    },
    videos: [],
    topics: [],
    log: [{ t: now.toISOString(), m: 'Factory created. Nothing is connected to YouTube yet.' }]
  };
}

/* Accepts whatever the database holds and returns a state the rest of the code can trust. */
function normalize(raw, now) {
  if (!raw || typeof raw !== 'object' || raw.v !== 2 || !Array.isArray(raw.videos) || !Array.isArray(raw.topics) || !Array.isArray(raw.log)) {
    return emptyState(now);
  }
  const s = clone(raw);
  s.paused = !!s.paused;
  s.nextId = Number.isInteger(s.nextId) ? s.nextId : 1;
  s.nextTopic = Number.isInteger(s.nextTopic) ? s.nextTopic : 1;
  s.settings = Object.assign({ niche: emptyState(now).settings.niche }, s.settings || {});
  s.settings.autopilot = s.settings.autopilot !== false;
  s.settings.autoSchedule = s.settings.autoSchedule !== false;
  s.settings.defaultFormat = cleanFormat(s.settings.defaultFormat, 'short');
  s.settings.maxPerDay = maxPerDayOf(s);
  s.settings.categoryId = cleanCategoryId(s.settings.categoryId, '28');
  s.settings.targetViews = clampTargetViews(s.settings.targetViews);
  s.settings.statsSyncedAt = s.settings.statsSyncedAt || null;
  s.settings.ringTopic = ring.cleanTopic(s.settings.ringTopic);
  s.settings.voice = Object.assign(defaultVoice(), s.settings.voice || {});
  return s;
}

function note(state, msg, now) {
  state.log.unshift({ t: now.toISOString(), m: msg });
  state.log = state.log.slice(0, MAX_LOG);
}

function findVideo(state, id) {
  for (let i = 0; i < state.videos.length; i++) if (state.videos[i].id === id) return state.videos[i];
  return null;
}

function inQueue(v) { return v.status === 'awaiting' && v.stage === 'edited'; }

function bestHourOf(videos) {
  const posted = (videos || []).filter(v => v && v.status === 'posted' && typeof v.views === 'number');
  const ins = computeInsights(posted);
  if (!ins || !ins.bestHour || !Number.isInteger(ins.bestHour.hour)) return null;
  const h = ins.bestHour.hour;
  return (h >= G.QUIET_END && h < G.QUIET_START) ? h : null;
}

/* The next planned posting time at least 30 minutes away, never in quiet hours.
   When existingVideos is supplied, skips taken slots, respects maxPerDay, and tries preferredHour first. */
function pickSlot(now, existingVideos, maxPerDay, preferredHour) {
  const floor = now.getTime() + 30 * 60000;
  const baseHours = Number.isInteger(preferredHour) && preferredHour >= G.QUIET_END && preferredHour < G.QUIET_START
    ? [preferredHour].concat(SLOT_HOURS.filter(h => h !== preferredHour))
    : SLOT_HOURS;
  if (!Array.isArray(existingVideos) || !existingVideos.length) {
    for (const h of baseHours) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, 0, 0, 0);
      if (c.getTime() >= floor) return c;
    }
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, baseHours[0], 0, 0, 0);
  }
  const limit = G.clampMaxPerDay(maxPerDay !== undefined ? maxPerDay : G.MAX_PER_DAY);
  const takenSlots = new Set();
  const reservedByDay = {};
  existingVideos.forEach(v => {
    if (!v || v.status === 'stopped') return;
    const t = v.postedAt || v.publishAt || v.scheduledAt;
    if (!t) return;
    const d = new Date(t);
    if (isNaN(d.getTime())) return;
    const dk = G.dayKey(d);
    takenSlots.add(dk + '@' + d.getHours());
    if (v.status === 'posted' || v.status === 'scheduled' || v.status === 'posting' || inQueue(v)) {
      reservedByDay[dk] = (reservedByDay[dk] || 0) + 1;
    }
  });
  for (let dayOffset = 0; dayOffset < 14; dayOffset++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, 0, 0, 0, 0);
    const dk = G.dayKey(day);
    if (Math.max(G.usedOnDay(existingVideos, day), reservedByDay[dk] || 0) >= limit) continue;
    for (const h of baseHours) {
      const c = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, 0, 0, 0);
      if (c.getTime() < floor) continue;
      if (G.isQuietHour(c)) continue;
      if (!takenSlots.has(dk + '@' + h)) return c;
    }
  }
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, baseHours[0], 0, 0, 0);
}

function whenText(iso, now) {
  const d = new Date(iso);
  return G.dayWord(d, now) + ' at ' + G.clock(d);
}

/* Checks whether an approved video can be uploaded right now with YouTube native publishAt. */
function evaluateSchedule(video, ctx) {
  const now = ctx.now || new Date();
  if (!video || video.status !== 'awaiting' || video.stage !== 'edited') {
    return { ready: false, reason: 'Video is not ready to schedule.' };
  }
  if (!G.isComplete(video)) return { ready: false, reason: 'Video, title and caption are required.' };
  if (video.ok !== 'yes') return { ready: false, reason: 'Needs your OK first.' };
  if (video.okMark !== G.fingerprint(video)) return { ready: false, reason: 'Changed after your OK. Approve again.' };
  if (ctx.paused) return { ready: false, reason: 'Factory is paused.' };
  const at = video.scheduledAt ? new Date(video.scheduledAt) : null;
  if (!at || isNaN(at.getTime())) return { ready: false, reason: 'No planned time set.' };
  if (at.getTime() < now.getTime() + MIN_SCHEDULE_LEAD_MS) return { ready: false, reason: 'Planned time is not in the future.' };
  if (G.isQuietHour(at)) return { ready: false, reason: 'Planned time is in quiet hours.' };
  const maxDay = ctx.maxPerDay !== undefined ? G.clampMaxPerDay(ctx.maxPerDay) : G.MAX_PER_DAY;
  const others = (ctx.videos || []).filter(x => x.id !== video.id);
  if (G.usedOnDay(others, at) >= maxDay) {
    return { ready: false, reason: 'Daily limit of ' + maxDay + ' posts is already filled for ' + G.dayWord(at, now) + '.' };
  }
  return { ready: true, publishAt: at.toISOString(), reason: '' };
}

/* Runs on every state request. Moves missed slots, promotes due scheduled videos, notes due
   call-backs, notes videos that have passed all five gates. Never marks an awaiting video posted. */
function tick(state, now, opts) {
  const o = opts || {};
  const s = clone(state);
  let changed = false;
  const maxPerDay = maxPerDayOf(s);

  // An upload that started but never reported back is not retried by itself: it may have gone up.
  s.videos.forEach(v => {
    if (v.status === 'posting' && now.getTime() - new Date(v.postingAt || 0).getTime() > STALE_POST_MS) {
      v.status = 'uncertain';
      note(s, 'Video ' + v.id + ' started uploading but never confirmed. Check YouTube Studio before trying again.', now);
      changed = true;
    }
    if (v.status === 'scheduled' && v.publishAt && now.getTime() >= new Date(v.publishAt).getTime()) {
      v.status = 'posted';
      v.postedAt = v.publishAt;
      v.publishDueChecked = false;
      note(s, 'Scheduled ' + (v.format === 'short' ? 'Short' : 'video') + ' ' + v.id + ' reached its publish time. Sync live views to confirm it went public.', now);
      changed = true;
    }
  });
  const ctx = () => ({ now, paused: s.paused, videos: s.videos, maxPerDay });

  s.videos = s.videos.map(v => {
    if (!inQueue(v)) return v;
    const r = G.rollSlot(v, now);
    if (r !== v) {
      changed = true;
      note(s, 'Video ' + v.id + ' moved to ' + whenText(r.scheduledAt, now) + '.', now);
    }
    return r;
  });

  s.videos.forEach(v => {
    if (!inQueue(v)) return;
    if (v.callbackAt && now.getTime() >= new Date(v.callbackAt).getTime() && v.ok !== 'yes') {
      note(s, 'Call-back due for video ' + v.id + (o.calls ? '. Tap Call me, or approve it here.' : '. Voice calls are not set up yet, so approve it here.'), now);
      v.callbackAt = null;
      v.callbackDue = true;
      changed = true;
    }
    const e = G.evaluate(v, ctx());
    if (e.ready && !v.readyNoted) {
      v.readyNoted = true;
      note(s, 'Video ' + v.id + ' has passed all five gates. ' + (o.upload ? (s.settings.autopilot ? 'Ready to upload automatically.' : 'Tap Post now to upload it.') : 'YouTube upload is not connected yet, so it was not posted.'), now);
      changed = true;
    } else if (!e.ready && v.readyNoted) {
      v.readyNoted = false;
      changed = true;
    }
  });
  return { state: s, changed };
}

function text(v, max) { return String(v == null ? '' : v).trim().slice(0, max); }

/* One action from the dashboard. Returns { state, ok, message }. */
function applyAct(state, act, now) {
  const s = clone(state);
  const fail = message => ({ state: s, ok: false, message });
  if (!act || typeof act !== 'object') return fail('Not understood. Nothing changed.');

  if (act.type === 'command') {
    const res = G.applyCommand(s, G.parseCommand(act.text), now);
    if (res.ok) note(res.state, res.message, now);
    return res;
  }

  if (act.type === 'caption') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    if (v.stage === 'idea') return fail('Write the script first.');
    const caption = text(act.caption, 2000);
    if (caption === v.caption) return { state: s, ok: true, message: 'Caption unchanged.' };
    v.caption = caption;
    const msg = 'Caption changed for video ' + v.id + (v.ok === 'yes' ? '. Your earlier OK no longer counts.' : '.');
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'take') {
    const t = s.topics.filter(x => x.id === act.topicId)[0];
    if (!t) return fail('That topic is gone.');
    if (t.taken) return fail('That topic is already a video.');
    t.taken = true;
    const id = s.nextId++;
    const format = cleanFormat(act.format, s.settings.defaultFormat || 'short');
    const categoryId = cleanCategoryId(act.categoryId, s.settings.categoryId || '28');
    s.videos.push({
      id, title: t.title, kind: format, format, categoryId, stage: 'idea', status: 'awaiting',
      caption: '', file: '', fileVersion: 0, thumbnailUrl: '', ok: 'no', okMark: null,
      scheduledAt: null, postedAt: null, callbackAt: null,
      topicId: t.id, sourceText: t.sourceText || '', urls: t.urls || []
    });
    const msg = (format === 'short' ? 'Short' : 'Video') + ' idea added: ' + t.title + ' (video ' + id + ').';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'new_video') {
    const title = text(act.title, 100);
    if (title.length < 3) return fail('Write a title for the video (at least 3 characters).');
    const format = cleanFormat(act.format, s.settings.defaultFormat || 'short');
    const categoryId = cleanCategoryId(act.categoryId, s.settings.categoryId || '28');
    const caption = text(act.caption, 2000) || (format === 'short' ? title + ' #Shorts' : title);
    const script = text(act.script, 8000);
    const file = text(act.file, 500);
    const thumbnailUrl = text(act.thumbnailUrl, 500);
    if (thumbnailUrl && !/^https:\/\//i.test(thumbnailUrl)) return fail('The thumbnail link must start with https://');
    const description = text(act.description, 5000);
    const id = s.nextId++;
    const hasFile = !!file;
    let scheduledAt = null;
    if (act.scheduledAt) {
      const dt = new Date(act.scheduledAt);
      if (isNaN(dt.getTime())) return fail('Pick a valid publish date and time.');
      if (G.isQuietHour(dt)) return fail('Choose a time outside quiet hours (7 am to 10 pm).');
      scheduledAt = dt.toISOString();
    } else if (hasFile) {
      scheduledAt = pickSlot(now, s.videos, maxPerDayOf(s), bestHourOf(s.videos)).toISOString();
    }
    const meta = ytTools.ensureShortsMeta({
      format, title, description: description || caption,
      tags: Array.isArray(act.tags) ? act.tags : (act.tags ? String(act.tags).split(',') : [])
    });
    const hookLine = act.hook ? text(act.hook, 140) : (script ? script.split(/(?<=[.!?])\s+/)[0].slice(0, 140) : '');
    const hooks = hookLine ? [hookLine] : [];
    s.videos.push({
      id, title: meta.title, kind: format, format, categoryId,
      stage: hasFile ? 'edited' : 'script', status: 'awaiting',
      hooks,
      hookScores: hooks.length ? ytTools.scoreHooks(hooks) : [],
      script: script || '', caption,
      description: meta.description, tags: meta.tags,
      thumbText: text(act.thumbText, 60),
      thumbnailUrl,
      file, fileVersion: hasFile ? 1 : 0, ok: 'no', okMark: null,
      scheduledAt, postedAt: null, callbackAt: null, urls: []
    });
    const msg = hasFile
      ? (format === 'short' ? 'Short' : 'Video') + ' #' + id + ' added and ready for your OK. Planned ' + whenText(scheduledAt, now) + '.'
      : (format === 'short' ? 'Short' : 'Video') + ' #' + id + ' created. Attach the finished .mp4 link when ready.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'format') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    const format = cleanFormat(act.format, v.format === 'short' ? 'video' : 'short');
    if (v.format === format) return { state: s, ok: true, message: 'Already set to ' + (format === 'short' ? 'Short' : 'Video') + '.' };
    v.format = format;
    v.kind = format;
    const hadOk = v.ok === 'yes';
    if (hadOk) { v.ok = 'no'; v.okMark = null; v.okAt = null; }
    const msg = 'Video ' + v.id + ' set to ' + (format === 'short' ? 'Short (9:16)' : 'Video (16:9)') + (hadOk ? '. Please approve again.' : '.');
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'category') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    v.categoryId = cleanCategoryId(act.categoryId, '28');
    const label = (ytTools.YOUTUBE_CATEGORIES.filter(c => c.id === v.categoryId)[0] || {}).label || v.categoryId;
    const msg = 'Category for video ' + v.id + ' set to ' + label + '.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'thumbnail') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    const url = text(act.thumbnailUrl, 500);
    if (url && !/^https:\/\//i.test(url)) return fail('The thumbnail link must start with https://');
    if (url === (v.thumbnailUrl || '')) return { state: s, ok: true, message: 'Thumbnail link unchanged.' };
    v.thumbnailUrl = url;
    const hadOk = v.ok === 'yes';
    if (hadOk) { v.ok = 'no'; v.okMark = null; v.okAt = null; }
    const msg = (url ? 'Custom thumbnail link saved for video ' + v.id : 'Custom thumbnail removed for video ' + v.id) + (hadOk ? '. Please approve again.' : '.');
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'schedule_time') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    const dt = new Date(act.scheduledAt);
    if (!act.scheduledAt || isNaN(dt.getTime())) return fail('Pick a valid date and time.');
    if (G.isQuietHour(dt)) return fail('Choose a time outside quiet hours (7 am to 10 pm).');
    v.scheduledAt = dt.toISOString();
    const msg = 'Video ' + v.id + ' planned for ' + whenText(v.scheduledAt, now) + '.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'promote_short') {
    const parent = findVideo(s, Number(act.id));
    if (!parent) return fail('There is no video ' + act.id + '.');
    const idx = Number(act.index);
    const sh = Array.isArray(parent.shorts) ? parent.shorts[idx] : null;
    if (!sh) return fail('That extracted Short does not exist.');
    if (sh.promotedVideoId) return fail('That Short is already queued as video #' + sh.promotedVideoId + '.');
    const id = s.nextId++;
    const title = text(sh.hook, 100) || (text(parent.title, 85) + ' (Short)');
    const baseTags = Array.isArray(parent.tags) ? parent.tags : [];
    const meta = ytTools.ensureShortsMeta({
      format: 'short',
      title,
      description: text(sh.script, 4500),
      tags: baseTags
    });
    const hs = sh.hookScore || ytTools.scoreHook(title);
    s.videos.push({
      id, title: meta.title, kind: 'short', format: 'short',
      categoryId: cleanCategoryId(parent.categoryId, s.settings.categoryId || '28'),
      stage: 'script', status: 'awaiting',
      hooks: [title], hookScores: [hs],
      script: text(sh.script, 4000),
      caption: (text(sh.hook, 240) + ' #Shorts').trim(),
      description: meta.description,
      tags: meta.tags,
      thumbText: text(sh.thumbText, 60),
      thumbnailUrl: '',
      file: '', fileVersion: 0, ok: 'no', okMark: null,
      scheduledAt: null, postedAt: null, callbackAt: null,
      sourceVideoId: parent.id, urls: parent.urls || []
    });
    sh.promotedVideoId = id;
    const msg = 'Queued Short #' + id + ' from video #' + parent.id + '. Attach the vertical 9:16 .mp4 link to auto-post.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'target') {
    if (act.targetViews !== undefined) s.settings.targetViews = clampTargetViews(act.targetViews);
    if (act.autoSchedule !== undefined) s.settings.autoSchedule = !!act.autoSchedule;
    if (act.defaultFormat !== undefined) s.settings.defaultFormat = cleanFormat(act.defaultFormat, s.settings.defaultFormat);
    if (act.maxPerDay !== undefined) s.settings.maxPerDay = G.clampMaxPerDay(act.maxPerDay);
    if (act.categoryId !== undefined) s.settings.categoryId = cleanCategoryId(act.categoryId, s.settings.categoryId);
    const msg = 'Goal settings saved: ' + ytTools.formatCompact(s.settings.targetViews) + ' views/video, max ' + s.settings.maxPerDay + '/day, default ' + (s.settings.defaultFormat === 'short' ? 'Short' : 'Video') + (s.settings.autoSchedule ? ', Auto-schedule ON.' : ', Auto-schedule OFF.');
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'attach') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    if (v.stage === 'idea') return fail('Write the script first.');
    const file = text(act.file, 500);
    if (!file) return fail('Type the file name or link of the edited video.');
    if (!String(v.title || '').trim() || !String(v.caption || '').trim()) return fail('The video needs a title and a caption first.');
    v.file = file;
    v.fileVersion = (v.fileVersion || 0) + 1;
    v.autoCalledVersion = null;
    v.callbackDue = false;
    const first = v.stage !== 'edited';
    v.stage = 'edited';
    if (first || !v.scheduledAt) v.scheduledAt = pickSlot(now, s.videos, maxPerDayOf(s), bestHourOf(s.videos)).toISOString();
    const msg = first
      ? 'Video ' + v.id + ' is ready for your OK. Planned ' + whenText(v.scheduledAt, now) + '.'
      : 'New file for video ' + v.id + '.' + (v.ok === 'yes' ? ' Your earlier OK no longer counts.' : '');
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'title') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    const pick = (v.titleOptions || [])[Number(act.index)];
    if (!pick) return fail('That title is not one of the options.');
    if (pick === v.title) return { state: s, ok: true, message: 'Title unchanged.' };
    v.title = pick;
    const msg = 'Title changed for video ' + v.id + (v.ok === 'yes' ? '. Your earlier OK no longer counts.' : '.');
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'settings') {
    const niche = text(act.niche, 200);
    if (niche.length < 3) return fail('Write a few words about what the channel is about.');
    s.settings.niche = niche;
    note(s, 'Channel topic set to: ' + niche, now);
    return { state: s, ok: true, message: 'Saved.' };
  }

  if (act.type === 'autopilot') {
    s.settings.autopilot = !!act.enabled;
    const msg = s.settings.autopilot
      ? 'Autopilot is ON. The factory runs automatically and phones you for final approval.'
      : 'Autopilot is OFF. Steps run only when you tap them.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'ring_setup') {
    if (act.enabled === false || act.topic === '') {
      s.settings.ringTopic = '';
      note(s, 'Free Manager Ring turned off.', now);
      return { state: s, ok: true, message: 'Free Manager Ring disconnected.' };
    }
    const clean = ring.cleanTopic(act.topic);
    if (!clean) return fail('Topic must be 6 to 64 letters, numbers, - or _.');
    s.settings.ringTopic = clean;
    note(s, 'Free Manager Ring connected to ntfy topic: ' + clean, now);
    return { state: s, ok: true, message: 'Free Manager Ring saved.' };
  }

  if (act.type === 'ring_decision') {
    return applyRingDecision(s, {
      videoId: Number(act.id),
      decision: String(act.decision || 'none').toLowerCase(),
      minutes: Number(act.minutes) || 30
    }, now);
  }

  if (act.type === 'voice') {
    const v = act.voice && typeof act.voice === 'object' ? act.voice : {};
    s.settings.voice = {
      audience: text(v.audience, 400),
      tone: text(v.tone, 600),
      avoid: text(v.avoid, 400),
      keep: text(v.keep, 400),
      noClaim: text(v.noClaim, 400),
      format: text(v.format, 400)
    };
    note(s, 'Creator voice profile updated.', now);
    return { state: s, ok: true, message: 'Voice profile saved.' };
  }

  if (act.type === 'seo') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    if (act.description !== undefined) v.description = text(act.description, 5000);
    if (act.thumbText !== undefined) v.thumbText = text(act.thumbText, 60);
    if (act.thumbnailUrl !== undefined) {
      const tUrl = text(act.thumbnailUrl, 500);
      if (tUrl && !/^https:\/\//i.test(tUrl)) return fail('The thumbnail link must start with https://');
      if (tUrl !== (v.thumbnailUrl || '')) {
        v.thumbnailUrl = tUrl;
        if (v.ok === 'yes') { v.ok = 'no'; v.okMark = null; v.okAt = null; }
      }
    }
    if (act.tags !== undefined) {
      const list = Array.isArray(act.tags)
        ? act.tags
        : String(act.tags || '').split(',');
      v.tags = [...new Set(list.map(t => text(t, 30)).filter(Boolean))].slice(0, 15);
    }
    note(s, 'SEO metadata updated for video ' + v.id + '.', now);
    return { state: s, ok: true, message: 'SEO details saved.' };
  }

  return fail('Not understood. Nothing changed.');
}

/* ---------- agent results ---------- */

function sourceTextFor(urls, sources) {
  const byUrl = new Map();
  sources.forEach(x => { const k = _internals.normUrl(x.url); if (k) byUrl.set(k, x); });
  const lines = [];
  urls.forEach(u => {
    const x = byUrl.get(u);
    if (!x) return;
    lines.push(text(x.title, 200) + (x.snippet ? '. ' + text(x.snippet, 300) : '') + ' (' + (x.site || _internals.hostOf(u)) + ')');
  });
  return lines.join('\n').slice(0, 3000);
}

function applyResearch(state, found, sources, now) {
  const s = clone(state);
  const have = new Set(s.topics.map(t => t.title.toLowerCase()).concat(s.videos.map(v => String(v.title).toLowerCase())));
  let added = 0;
  found.forEach(t => {
    if (have.has(t.title.toLowerCase())) return;
    have.add(t.title.toLowerCase());
    s.topics.push({
      id: 't' + (s.nextTopic++), title: t.title, why: t.why,
      stories: t.stories, sites: t.sites, recent: t.recent, score: t.score, basis: t.basis,
      urls: t.urls, sourceText: sourceTextFor(t.urls, sources), addedAt: now.toISOString(), taken: false
    });
    added++;
  });
  const keep = s.topics.filter(t => t.taken).concat(
    s.topics.filter(t => !t.taken).sort((a, b) => b.score - a.score).slice(0, MAX_TOPICS));
  s.topics = keep.sort((a, b) => (a.taken === b.taken ? b.score - a.score : a.taken ? 1 : -1));
  note(s, added ? 'Research found ' + added + (added === 1 ? ' new topic.' : ' new topics.') : 'Research found no new topics.', now);
  return { state: s, added };
}

function applyScript(state, id, value, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'awaiting') return { state: s, ok: false, message: 'That video changed while the script was being written.' };
  v.hooks = value.hooks;
  v.hookScores = value.hookScores || ytTools.scoreHooks(value.hooks || []);
  v.script = value.script;
  v.caption = value.caption;
  v.needsCheck = value.needsCheck;
  v.flagged = value.flagged;
  if (v.stage === 'idea') v.stage = 'script';
  note(s, 'Script written for video ' + v.id + (value.needsCheck ? '. Some numbers are marked [CHECK] because the source does not contain them.' : '.'), now);
  return { state: s, ok: true };
}

function applyTitle(state, id, value, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'awaiting') return { state: s, ok: false, message: 'That video changed while the title was being written.' };
  v.titleOptions = value.titles;
  v.title = value.titles[0];
  v.thumbText = value.thumbText || v.thumbText || '';
  v.thumbnail = value.thumbnail;
  v.description = value.description;
  v.titleChecks = value.titleChecks || (value.titles || []).map(t => ytTools.checkTitle(t, v.thumbText));
  note(s, 'Title and thumbnail brief written for video ' + v.id + (v.ok === 'yes' ? '. Your earlier OK no longer counts.' : '.'), now);
  return { state: s, ok: true };
}

function applySeo(state, id, value, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'awaiting') return { state: s, ok: false, message: 'That video changed while SEO was being written.' };
  v.description = value.description;
  v.tags = value.tags || [];
  v.seoQueries = value.queries || [];
  v.queryChecks = value.queryChecks || [];
  note(s, 'SEO description and ' + (v.tags.length) + ' tags written for video ' + v.id + '.', now);
  return { state: s, ok: true };
}

function applyShorts(state, id, value, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status === 'stopped') return { state: s, ok: false, message: 'That video changed while Shorts were extracted.' };
  v.shorts = value.shorts || [];
  note(s, 'Found ' + v.shorts.length + ' Short' + (v.shorts.length === 1 ? '' : 's') + ' inside video ' + v.id + '.', now);
  return { state: s, ok: true };
}

/* ---------- posting ---------- */

/* Step 1 of an upload: check the gates again on the server, then mark the video as uploading
   so a second tap or device cannot start another copy.
   When opts.publishAt is set, uses evaluateSchedule (future slot upload to YouTube). */
function claimPost(state, id, now, opts) {
  const o = opts || {};
  const s = clone(state);
  const fail = message => ({ state: s, ok: false, message });
  const v = findVideo(s, id);
  if (!v) return fail('There is no video ' + id + '.');
  if (v.status === 'posting') return fail('Video ' + v.id + ' is already uploading.');
  if (v.status === 'scheduled') return fail('Video ' + v.id + ' is already scheduled on YouTube.');
  if (v.status === 'uncertain') return fail('Video ' + v.id + ' may already be on YouTube. Check YouTube Studio first.');
  if (v.status !== 'awaiting' || v.stage !== 'edited') return fail('Video ' + v.id + ' is not ready to post.');
  const maxPerDay = maxPerDayOf(s);
  if (o.publishAt) {
    const se = evaluateSchedule(v, { now, paused: s.paused, videos: s.videos, maxPerDay });
    if (!se.ready) return fail('Not yet: ' + se.reason);
    v.status = 'posting';
    v.postingAt = now.toISOString();
    v.postingPublishAt = se.publishAt;
    note(s, 'Uploading ' + (v.format === 'short' ? 'Short' : 'video') + ' ' + v.id + ' to YouTube (scheduled for ' + whenText(se.publishAt, now) + ').', now);
    return { state: s, ok: true, message: 'Scheduling.', publishAt: se.publishAt };
  }
  const e = G.evaluate(v, { now, paused: s.paused, videos: s.videos, maxPerDay });
  if (!e.ready) return fail('Not yet: ' + e.blockers.map(b => b.label.toLowerCase() + ' (' + b.detail.toLowerCase() + ')').join('; ') + '.');
  v.status = 'posting';
  v.postingAt = now.toISOString();
  v.postingPublishAt = null;
  note(s, 'Uploading ' + (v.format === 'short' ? 'Short' : 'video') + ' ' + v.id + ' to YouTube.', now);
  return { state: s, ok: true, message: 'Uploading.' };
}

/* Step 2: record what happened. Only a confirmed upload ever becomes "scheduled" or "posted". */
function finishPost(state, id, result, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'posting') return { state: s, ok: false, message: 'That video is no longer uploading.' };
  if (result.ok) {
    v.youtubeId = result.id;
    v.youtubeUrl = result.url;
    v.privacy = result.privacy;
    if (result.format) { v.format = cleanFormat(result.format, v.format); v.kind = v.format; }
    if (result.thumbStatus) v.thumbStatus = result.thumbStatus;
    v.postingPublishAt = null;
    const isSched = result.publishAt && new Date(result.publishAt).getTime() > now.getTime();
    const label = v.format === 'short' ? 'Short' : 'Video';
    if (isSched) {
      v.status = 'scheduled';
      v.publishAt = result.publishAt;
      v.scheduledAt = result.publishAt;
      v.scheduledUploadedAt = now.toISOString();
      v.heldPrivate = false;
      const msg = label + ' ' + v.id + ' scheduled on YouTube for ' + whenText(result.publishAt, now) + '.' + (result.thumbNote ? ' ' + result.thumbNote : '');
      note(s, msg + ' ' + result.url, now);
      return { state: s, ok: true, message: msg };
    }
    v.status = 'posted';
    v.postedAt = now.toISOString();
    v.publishAt = null;
    const msg = label + ' ' + v.id + ' uploaded to YouTube as ' + result.privacy + '.' + (result.thumbNote ? ' ' + result.thumbNote : '');
    note(s, label + ' ' + v.id + ' is on YouTube (' + result.privacy + '): ' + result.url + (result.thumbNote ? ' (' + result.thumbNote + ')' : ''), now);
    return { state: s, ok: true, message: msg };
  }
  if (result.maybePosted) {
    v.status = 'uncertain';
    note(s, 'Video ' + v.id + ': ' + result.message + ' Check YouTube Studio before trying again.', now);
    return { state: s, ok: false, message: result.message + ' Check YouTube Studio before trying again.' };
  }
  v.status = 'awaiting'; v.postingAt = null; v.postingPublishAt = null;
  note(s, 'Video ' + v.id + ' was not uploaded: ' + result.message, now);
  return { state: s, ok: false, message: result.message };
}

/* Updates live YouTube statistics (views, likes, comments, privacy) and tracks 1M target milestones. */
function applyStats(state, items, now) {
  const s = clone(state);
  const byId = new Map();
  (items || []).forEach(it => { if (it && it.id) byId.set(String(it.id), it); });
  const target = clampTargetViews(s.settings && s.settings.targetViews);
  let updated = 0;
  let reachedNew = 0;
  let heldPrivateCount = 0;
  s.videos.forEach(v => {
    if (!v.youtubeId) return;
    const it = byId.get(String(v.youtubeId));
    if (!it) return;
    v.views = Math.max(0, Math.round(Number(it.views) || 0));
    v.likes = Math.max(0, Math.round(Number(it.likes) || 0));
    v.comments = Math.max(0, Math.round(Number(it.comments) || 0));
    if (it.privacy) v.privacy = it.privacy;
    if (it.uploadStatus) v.uploadStatus = it.uploadStatus;
    v.statsAt = now.toISOString();
    v.publishDueChecked = true;
    if (v.status === 'scheduled' && it.privacy === 'public') {
      v.status = 'posted';
      v.postedAt = it.publishAt || v.publishAt || now.toISOString();
      v.heldPrivate = false;
      note(s, (v.format === 'short' ? 'Short' : 'Video') + ' ' + v.id + ' is now public on YouTube.', now);
    } else if (v.status === 'posted' && it.privacy === 'private' && v.publishAt &&
               now.getTime() >= new Date(v.publishAt).getTime() + HELD_PRIVATE_GRACE_MS) {
      if (!v.heldPrivate) {
        heldPrivateCount++;
        note(s, (v.format === 'short' ? 'Short' : 'Video') + ' ' + v.id + ' is still private 15+ min after its scheduled time. Open YouTube Studio to switch visibility to Public.', now);
      }
      v.heldPrivate = true;
    } else if (it.privacy === 'public') {
      v.heldPrivate = false;
    }
    if (v.views >= target && !v.targetReachedAt) {
      v.targetReachedAt = now.toISOString();
      reachedNew++;
      note(s, 'Milestone! ' + (v.format === 'short' ? 'Short' : 'Video') + ' ' + v.id + ' reached ' + ytTools.formatCompact(target) + ' views!', now);
    }
    updated++;
  });
  s.settings.statsSyncedAt = now.toISOString();
  if (updated) {
    note(s, 'Synced live YouTube stats for ' + updated + (updated === 1 ? ' video.' : ' videos.'), now);
  }
  return { state: s, updated, reachedNew, heldPrivateCount };
}

/* ---------- phone calls ---------- */

function markCall(state, id, conversationId, now, isAuto) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v) return { state: s, ok: false, message: 'There is no video ' + id + '.' };
  v.callId = conversationId;
  v.callAt = now.toISOString();
  v.autoCalledVersion = v.fileVersion || 1;
  v.callbackDue = false;
  note(s, (isAuto ? 'Autopilot: the' : 'The') + ' manager is calling you about video ' + v.id + '.', now);
  return { state: s, ok: true, message: 'Calling you now.' };
}

/* What you said on the call. It gives your OK (which auto-posts when autopilot is on and all gates pass)
   or asks for a call-back. A "no" leaves the video unapproved. Only a tap can stop one for good. */
function applyCallDecision(state, d, now) {
  const s = clone(state);
  const v = findVideo(s, d.videoId);
  const skip = message => ({ state: s, ok: false, message });
  if (!v || !v.callId || v.callId !== d.conversationId) return skip('That call does not match a call we started.');
  if (v.status !== 'awaiting') return skip('Video ' + v.id + ' is already ' + v.status + '.');
  v.callId = null; // a call counts once
  v.callbackDue = false;
  if (d.decision === 'approve') {
    const r = G.applyCommand(s, { type: 'ok', id: v.id }, now);
    const auto = !!(r.state.settings && r.state.settings.autopilot);
    note(r.state, 'You said OK on the call for video ' + v.id + (auto ? '. Posting or scheduling automatically when ready.' : '. It still has to pass every gate, then you tap Post now.'), now);
    return { state: r.state, ok: true, message: 'ok', videoId: v.id };
  }
  if (d.decision === 'wait') {
    const mins = d.minutes && d.minutes > 0 ? d.minutes : 30;
    const r = G.applyCommand(s, { type: 'wait', id: v.id, minutes: mins }, now);
    note(r.state, 'You asked the manager to call back about video ' + v.id + ' in ' + Math.min(Math.max(mins, 1), 1440) + ' minutes.', now);
    return { state: r.state, ok: true, message: 'wait' };
  }
  note(s, d.decision === 'reject' ? 'You said no on the call for video ' + v.id + '. It stays unapproved.' : 'The call about video ' + v.id + ' ended without a clear answer. Nothing was approved.', now);
  return { state: s, ok: true, message: d.decision };
}

function markRing(state, id, now, isAuto) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v) return { state: s, ok: false, message: 'There is no video ' + id + '.' };
  v.ringAt = now.toISOString();
  v.callAt = now.toISOString();
  v.autoCalledVersion = v.fileVersion || 1;
  v.callbackDue = false;
  note(s, (isAuto ? 'Autopilot: the' : 'The') + ' manager is ringing your phone about video ' + v.id + '.', now);
  return { state: s, ok: true, message: 'Ringing your phone now.' };
}

function applyRingDecision(state, d, now) {
  const s = clone(state);
  const v = findVideo(s, d.videoId);
  const fail = message => ({ state: s, ok: false, message });
  if (!v) return fail('There is no video ' + d.videoId + '.');
  if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
  v.ringAt = null;
  v.callbackDue = false;
  if (d.decision === 'approve') {
    const r = G.applyCommand(s, { type: 'ok', id: v.id }, now);
    const auto = !!(r.state.settings && r.state.settings.autopilot);
    note(r.state, 'You approved video ' + v.id + ' on the Manager call' + (auto ? '. Posting or scheduling automatically.' : '.'), now);
    return { state: r.state, ok: true, message: 'Approved video ' + v.id + '.', videoId: v.id };
  }
  if (d.decision === 'wait') {
    const mins = d.minutes && d.minutes > 0 ? d.minutes : 30;
    const r = G.applyCommand(s, { type: 'wait', id: v.id, minutes: mins }, now);
    note(r.state, 'Manager will ring back about video ' + v.id + ' in ' + Math.min(Math.max(mins, 1), 1440) + ' minutes.', now);
    return { state: r.state, ok: true, message: 'Calling back in ' + Math.min(Math.max(mins, 1), 1440) + ' minutes.' };
  }
  note(s, 'You declined video ' + v.id + ' on the Manager call. It stays unapproved.', now);
  return { state: s, ok: true, message: 'Video ' + v.id + ' left unapproved.' };
}

module.exports = {
  SLOT_HOURS, DEFAULT_TARGET_VIEWS, HELD_PRIVATE_GRACE_MS, maxPerDayOf, bestHourOf, emptyState, normalize, tick, applyAct,
  applyResearch, applyScript, applyTitle, applySeo, applyShorts, applyStats,
  pickSlot, evaluateSchedule, findVideo, inQueue, note, claimPost, finishPost,
  markCall, applyCallDecision, markRing, applyRingDecision
};
