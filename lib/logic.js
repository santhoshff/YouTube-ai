/* The factory's rules, as pure functions over the state document.
   Nothing here touches the network or the clock: the caller passes `now`.
   The upload gates themselves live in ../gates.js and are reused as they are. */
'use strict';
const G = require('../gates.js');
const { _internals } = require('../agents/agents.js');
const ytTools = require('../yt-tools.js');
const ring = require('./ring.js');

const SLOT_HOURS = [9, 12, 15, 19, 21];
const MAX_TOPICS = 30;
const MAX_LOG = 40;
const STALE_POST_MS = 15 * 60000;
const DEFAULT_TARGET_VIEWS = 1000000;
const MIN_SCHEDULE_LEAD_MS = 5 * 60000;

function clone(x) { return JSON.parse(JSON.stringify(x)); }

function cleanFormat(f, fallback) {
  const s = String(f || '').toLowerCase();
  if (s === 'short' || s === 'shorts') return 'short';
  if (s === 'video' || s === 'long') return 'video';
  return fallback || 'video';
}

function clampTargetViews(n) {
  const x = Math.round(Number(n));
  if (!Number.isFinite(x)) return DEFAULT_TARGET_VIEWS;
  return Math.min(1000000000, Math.max(1000, x));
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
      defaultFormat: 'video',
      targetViews: DEFAULT_TARGET_VIEWS,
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
  s.settings.defaultFormat = cleanFormat(s.settings.defaultFormat, 'video');
  s.settings.targetViews = clampTargetViews(s.settings.targetViews);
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

function usedOnDay(videos, dayDate) {
  const key = G.dayKey(dayDate);
  let n = 0;
  (videos || []).forEach(v => {
    if (v.status === 'posted' && v.postedAt && G.dayKey(new Date(v.postedAt)) === key) n++;
    else if (v.status === 'scheduled' && (v.publishAt || v.scheduledAt) && G.dayKey(new Date(v.publishAt || v.scheduledAt)) === key) n++;
    else if (v.status === 'posting') {
      const ref = v.postingPublishAt || v.scheduledAt || v.postingAt;
      if (ref && G.dayKey(new Date(ref)) === key) n++;
    }
  });
  return n;
}

/* The next planned posting time at least 30 minutes away, never in quiet hours.
   When existingVideos is supplied, skips slots already used and respects MAX_PER_DAY. */
function pickSlot(now, existingVideos) {
  const floor = now.getTime() + 30 * 60000;
  if (!Array.isArray(existingVideos) || !existingVideos.length) {
    for (const h of SLOT_HOURS) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, 0, 0, 0);
      if (c.getTime() >= floor) return c;
    }
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, SLOT_HOURS[0], 0, 0, 0);
  }
  const takenSlots = new Set();
  existingVideos.forEach(v => {
    if (!v || v.status === 'stopped') return;
    const t = v.postedAt || v.publishAt || v.scheduledAt;
    if (!t) return;
    const d = new Date(t);
    if (!isNaN(d.getTime())) takenSlots.add(G.dayKey(d) + '@' + d.getHours());
  });
  for (let dayOffset = 0; dayOffset < 14; dayOffset++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, 0, 0, 0, 0);
    if (usedOnDay(existingVideos, day) >= G.MAX_PER_DAY) continue;
    for (const h of SLOT_HOURS) {
      const c = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, 0, 0, 0);
      if (c.getTime() < floor) continue;
      if (G.isQuietHour(c)) continue;
      if (!takenSlots.has(G.dayKey(c) + '@' + h)) return c;
    }
  }
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, SLOT_HOURS[0], 0, 0, 0);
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
  const others = (ctx.videos || []).filter(x => x.id !== video.id);
  if (usedOnDay(others, at) >= G.MAX_PER_DAY) {
    return { ready: false, reason: 'Daily limit of ' + G.MAX_PER_DAY + ' posts is already filled for ' + G.dayWord(at, now) + '.' };
  }
  return { ready: true, publishAt: at.toISOString(), reason: '' };
}

/* Runs on every state request. Moves missed slots, promotes due scheduled videos, notes due
   call-backs, notes videos that have passed all five gates. Never marks an awaiting video posted. */
function tick(state, now, opts) {
  const o = opts || {};
  const s = clone(state);
  let changed = false;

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
      note(s, 'Scheduled ' + (v.format === 'short' ? 'Short' : 'video') + ' ' + v.id + ' reached its publish time on YouTube.', now);
      changed = true;
    }
  });
  const ctx = () => ({ now, paused: s.paused, videos: s.videos });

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
    s.videos.push({
      id, title: t.title, kind: format, format, stage: 'idea', status: 'awaiting',
      caption: '', file: '', fileVersion: 0, ok: 'no', okMark: null,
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
    const caption = text(act.caption, 2000) || (format === 'short' ? title + ' #Shorts' : title);
    const script = text(act.script, 8000);
    const file = text(act.file, 500);
    const description = text(act.description, 5000);
    const id = s.nextId++;
    const hasFile = !!file;
    const scheduledAt = hasFile ? pickSlot(now, s.videos).toISOString() : null;
    const meta = ytTools.ensureShortsMeta({
      format, title, description: description || caption,
      tags: Array.isArray(act.tags) ? act.tags : (act.tags ? String(act.tags).split(',') : [])
    });
    s.videos.push({
      id, title: meta.title, kind: format, format,
      stage: hasFile ? 'edited' : 'script', status: 'awaiting',
      hooks: act.hook ? [text(act.hook, 140)] : (script ? [script.split(/(?<=[.!?])\s+/)[0].slice(0, 140)] : []),
      script: script || '', caption,
      description: meta.description, tags: meta.tags,
      thumbText: text(act.thumbText, 60),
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

  if (act.type === 'promote_short') {
    const parent = findVideo(s, Number(act.id));
    if (!parent) return fail('There is no video ' + act.id + '.');
    const idx = Number(act.index);
    const sh = Array.isArray(parent.shorts) ? parent.shorts[idx] : null;
    if (!sh) return fail('That extracted Short does not exist.');
    if (sh.promotedVideoId) return fail('That Short is already queued as video #' + sh.promotedVideoId + '.');
    const id = s.nextId++;
    const rawTitle = text(sh.hook || parent.title, 90);
    const meta = ytTools.ensureShortsMeta({
      format: 'short',
      title: rawTitle,
      description: sh.hook + '\n\n' + String(sh.script || '').slice(0, 400) + '\n\n#Shorts',
      tags: ['Shorts', 'YouTube Shorts'].concat(Array.isArray(parent.tags) ? parent.tags : [])
    });
    const hookScore = sh.hookScore || ytTools.scoreHook(sh.hook);
    s.videos.push({
      id, title: meta.title, kind: 'short', format: 'short',
      stage: 'script', status: 'awaiting',
      hooks: [sh.hook], hookScores: [hookScore],
      script: String(sh.script || ''),
      caption: text(sh.hook + ' #Shorts', 300),
      description: meta.description,
      tags: meta.tags,
      thumbText: text(sh.thumbText || '', 60),
      file: '', fileVersion: 0, ok: 'no', okMark: null,
      scheduledAt: null, postedAt: null, callbackAt: null,
      parentVideoId: parent.id, urls: parent.urls || []
    });
    sh.promotedVideoId = id;
    const msg = 'Queued extracted Short as video #' + id + '. Attach the vertical .mp4 link to post it.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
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
    if (first || !v.scheduledAt) v.scheduledAt = pickSlot(now, s.videos.filter(x => x.id !== v.id)).toISOString();
    const msg = first
      ? 'Video ' + v.id + ' is ready for your OK. Planned ' + whenText(v.scheduledAt, now) + '.'
      : 'New file for video ' + v.id + '.' + (v.ok === 'yes' ? ' Your earlier OK no longer counts.' : '');
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'schedule_time') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    const at = new Date(act.scheduledAt);
    if (isNaN(at.getTime())) return fail('Pick a valid date and time.');
    if (at.getTime() < now.getTime() + MIN_SCHEDULE_LEAD_MS) return fail('Choose a time at least 5 minutes from now.');
    if (G.isQuietHour(at)) return fail('That time is inside quiet hours (10 pm to 7 am).');
    v.scheduledAt = at.toISOString();
    const msg = 'Video ' + v.id + ' rescheduled for ' + whenText(v.scheduledAt, now) + '.';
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

  if (act.type === 'target') {
    if (act.targetViews !== undefined) s.settings.targetViews = clampTargetViews(act.targetViews);
    if (act.autoSchedule !== undefined) s.settings.autoSchedule = !!act.autoSchedule;
    if (act.defaultFormat !== undefined) s.settings.defaultFormat = cleanFormat(act.defaultFormat, 'short');
    const msg = 'Target set to ' + s.settings.targetViews.toLocaleString('en-IN') + ' views/video · default ' +
      (s.settings.defaultFormat === 'short' ? 'Shorts' : 'Videos') +
      ' · auto-schedule ' + (s.settings.autoSchedule ? 'ON' : 'OFF') + '.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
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
  const prepared = ytTools.ensureShortsMeta({
    format: v.format || 'video',
    title: v.title,
    description: value.description,
    tags: value.tags || []
  });
  v.description = prepared.description;
  v.tags = prepared.tags;
  v.seoQueries = value.queries || [];
  v.queryChecks = value.queryChecks || [];
  note(s, 'SEO description and ' + (v.tags.length) + ' tags written for video ' + v.id + '.', now);
  return { state: s, ok: true };
}

function applyShorts(state, id, value, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'awaiting') return { state: s, ok: false, message: 'That video changed while Shorts were extracted.' };
  v.shorts = value.shorts || [];
  note(s, 'Found ' + v.shorts.length + ' Short' + (v.shorts.length === 1 ? '' : 's') + ' inside video ' + v.id + '.', now);
  return { state: s, ok: true };
}

function applyStats(state, items, now) {
  const s = clone(state);
  const byId = new Map();
  (items || []).forEach(x => { if (x && x.id) byId.set(String(x.id), x); });
  let updated = 0;
  let reachedNew = 0;
  const target = (s.settings && s.settings.targetViews) || DEFAULT_TARGET_VIEWS;
  s.videos.forEach(v => {
    if (!v.youtubeId || !byId.has(String(v.youtubeId))) return;
    const st = byId.get(String(v.youtubeId));
    const prevViews = Number(v.views) || 0;
    v.views = Math.max(0, Math.round(Number(st.views) || 0));
    v.likes = Math.max(0, Math.round(Number(st.likes) || 0));
    v.comments = Math.max(0, Math.round(Number(st.comments) || 0));
    if (st.privacy) v.youtubePrivacy = st.privacy;
    v.statsAt = now.toISOString();
    if (v.status === 'scheduled' && st.privacy === 'public') {
      v.status = 'posted';
      v.postedAt = st.publishAt || v.publishAt || now.toISOString();
    }
    if (prevViews < target && v.views >= target) reachedNew++;
    updated++;
  });
  s.statsSyncedAt = now.toISOString();
  note(s, 'Synced live YouTube stats for ' + updated + (updated === 1 ? ' video.' : ' videos.') +
    (reachedNew ? ' Hit target views on ' + reachedNew + '!' : ''), now);
  return { state: s, updated, reachedNew };
}

/* ---------- posting ---------- */

/* Step 1 of an upload: check the five gates again, here on the server, then mark the video as
   uploading so a second tap or a second device cannot start another copy.
   When opts.schedule is true, uploads immediately with YouTube native publishAt instead of waiting. */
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

  if (o.schedule) {
    const sc = evaluateSchedule(v, { now, paused: s.paused, videos: s.videos });
    if (!sc.ready) return fail('Not yet: ' + sc.reason);
    v.status = 'posting';
    v.postingAt = now.toISOString();
    v.postingMode = 'schedule';
    v.postingPublishAt = sc.publishAt;
    note(s, 'Scheduling ' + (v.format === 'short' ? 'Short' : 'video') + ' ' + v.id + ' on YouTube for ' + whenText(sc.publishAt, now) + '.', now);
    return { state: s, ok: true, message: 'Scheduling.', publishAt: sc.publishAt };
  }

  const flying = s.videos.filter(x => x.status === 'posting').length;
  if (flying + G.postedToday(s.videos, now) >= G.MAX_PER_DAY) return fail('The daily limit of ' + G.MAX_PER_DAY + ' posts is used up.');
  const e = G.evaluate(v, { now, paused: s.paused, videos: s.videos });
  if (!e.ready) return fail('Not yet: ' + e.blockers.map(b => b.label.toLowerCase() + ' (' + b.detail.toLowerCase() + ')').join('; ') + '.');
  v.status = 'posting';
  v.postingAt = now.toISOString();
  v.postingMode = 'post';
  v.postingPublishAt = null;
  note(s, 'Uploading ' + (v.format === 'short' ? 'Short' : 'video') + ' ' + v.id + ' to YouTube.', now);
  return { state: s, ok: true, message: 'Uploading.', publishAt: null };
}

/* Step 2: record what happened. Only a confirmed upload ever becomes "posted" or "scheduled". */
function finishPost(state, id, result, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'posting') return { state: s, ok: false, message: 'That video is no longer uploading.' };
  v.postingMode = null;
  v.postingPublishAt = null;
  if (result.ok) {
    v.youtubeId = result.id;
    v.youtubeUrl = result.url;
    v.privacy = result.privacy;
    if (result.format) { v.format = result.format; v.kind = result.format; }
    if (result.scheduled && result.publishAt) {
      v.status = 'scheduled';
      v.publishAt = result.publishAt;
      note(s, (v.format === 'short' ? 'Short' : 'Video') + ' ' + v.id + ' scheduled on YouTube for ' + whenText(result.publishAt, now) + ': ' + result.url, now);
      return { state: s, ok: true, message: 'Scheduled on YouTube for ' + whenText(result.publishAt, now) + '.' };
    }
    v.status = 'posted';
    v.postedAt = now.toISOString();
    note(s, (v.format === 'short' ? 'Short' : 'Video') + ' ' + v.id + ' is on YouTube (' + result.privacy + '): ' + result.url, now);
    return { state: s, ok: true, message: 'Uploaded to YouTube as ' + result.privacy + '.' };
  }
  if (result.maybePosted) {
    v.status = 'uncertain';
    note(s, 'Video ' + v.id + ': ' + result.message + ' Check YouTube Studio before trying again.', now);
    return { state: s, ok: false, message: result.message + ' Check YouTube Studio before trying again.' };
  }
  v.status = 'awaiting'; v.postingAt = null;
  note(s, 'Video ' + v.id + ' was not uploaded: ' + result.message, now);
  return { state: s, ok: false, message: result.message };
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
    note(r.state, 'You said OK on the call for video ' + v.id + (auto ? '. Posting or scheduling automatically on YouTube.' : '. It still has to pass every gate, then you tap Post now.'), now);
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
    note(r.state, 'You approved video ' + v.id + ' on the Manager call' + (auto ? '. Posting or scheduling automatically on YouTube.' : '.'), now);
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
  SLOT_HOURS, DEFAULT_TARGET_VIEWS, emptyState, normalize, tick, applyAct, applyResearch, applyScript, applyTitle, applySeo, applyShorts, applyStats,
  pickSlot, usedOnDay, evaluateSchedule, findVideo, inQueue, note, claimPost, finishPost, markCall, applyCallDecision, markRing, applyRingDecision
};
