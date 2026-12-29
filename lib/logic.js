/* The factory's rules, as pure functions over the state document.
   Nothing here touches the network or the clock: the caller passes `now`.
   The upload gates themselves live in ../gates.js and are reused as they are. */
'use strict';
const G = require('../gates.js');
const { _internals } = require('../agents/agents.js');
const ytTools = require('../yt-tools.js');
const ring = require('./ring.js');

const SLOT_HOURS = [9, 12, 15, 19, 21];
const SHORT_SLOT_HOURS = [9, 12, 17, 19, 21];
const VIDEO_SLOT_HOURS = [12, 19];
const VALID_CATEGORIES = new Set(['1', '2', '10', '15', '17', '19', '20', '22', '23', '24', '25', '26', '27', '28', '29']);
const VIEW_TARGET = ytTools.VIEW_TARGET || 1000000;
const MAX_TOPICS = 30;
const MAX_LOG = 40;
const STALE_POST_MS = 15 * 60000;

function clone(x) { return JSON.parse(JSON.stringify(x)); }

function defaultVoice() {
  return { audience: '', tone: '', avoid: '', keep: '', noClaim: '', format: '' };
}

function formatOf(v) {
  return v && v.format === 'video' ? 'video' : 'short';
}

function cleanFormat(val) {
  return String(val || '').toLowerCase() === 'video' ? 'video' : 'short';
}

function cleanMaxPerDay(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 1) return G.MAX_PER_DAY;
  return Math.min(10, Math.floor(n));
}

function cleanMinViralScore(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(95, Math.floor(n));
}

function cleanCategoryId(val) {
  const s = String(val || '').trim();
  return VALID_CATEGORIES.has(s) ? s : '28';
}

function emptyState(now) {
  return {
    v: 2,
    paused: false,
    nextId: 1,
    nextTopic: 1,
    lastStatsSyncAt: null,
    settings: {
      niche: 'free AI tools and tips for people who make short videos',
      autopilot: true,
      autoSchedule: true,
      maxPerDay: G.MAX_PER_DAY,
      minViralScore: 0,
      categoryId: '28',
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
  s.lastStatsSyncAt = s.lastStatsSyncAt || null;
  s.settings = Object.assign({ niche: emptyState(now).settings.niche }, s.settings || {});
  s.settings.autopilot = s.settings.autopilot !== false;
  s.settings.autoSchedule = s.settings.autoSchedule !== false;
  s.settings.maxPerDay = cleanMaxPerDay(s.settings.maxPerDay);
  s.settings.minViralScore = cleanMinViralScore(s.settings.minViralScore);
  s.settings.categoryId = cleanCategoryId(s.settings.categoryId);
  s.settings.ringTopic = ring.cleanTopic(s.settings.ringTopic);
  s.settings.voice = Object.assign(defaultVoice(), s.settings.voice || {});
  return s;
}

function gateCtx(state, now, v) {
  const maxPerDay = cleanMaxPerDay(state && state.settings && state.settings.maxPerDay);
  const minViralScore = cleanMinViralScore(state && state.settings && state.settings.minViralScore);
  const ctx = { now, paused: !!(state && state.paused), videos: (state && state.videos) || [], maxPerDay, minViralScore };
  if (v && minViralScore > 0) {
    ctx.viralScore = ytTools.scoreViralReadiness(Object.assign({}, v, { format: formatOf(v) })).score;
  }
  return ctx;
}

function refreshViral(v) {
  v.viral = ytTools.scoreViralReadiness(Object.assign({}, v, { format: formatOf(v) }));
  return v;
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

/* The next planned posting time at least 30 minutes away, never in quiet hours.
   When existingVideos is supplied, skips already-taken slots and days at maxPerDay. */
function pickSlot(now, format, existingVideos, maxPerDay) {
  const floor = now.getTime() + 30 * 60000;
  const hours = format === 'video' ? VIDEO_SLOT_HOURS : format === 'short' ? SHORT_SLOT_HOURS : SLOT_HOURS;
  if (!Array.isArray(existingVideos) || !existingVideos.length) {
    for (const h of hours) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, 0, 0, 0);
      if (c.getTime() >= floor) return c;
    }
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hours[0], 0, 0, 0);
  }
  const cap = cleanMaxPerDay(maxPerDay);
  const busyMs = existingVideos
    .filter(x => x && (x.status === 'scheduled' || x.status === 'awaiting') && (x.publishAt || x.scheduledAt))
    .map(x => new Date(x.publishAt || x.scheduledAt).getTime())
    .filter(Number.isFinite);
  for (let dayOffset = 0; dayOffset < 14; dayOffset++) {
    const dayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, 12, 0, 0, 0);
    if (G.usedOnDay(existingVideos, dayDate) >= cap) continue;
    for (const h of hours) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, h, 0, 0, 0);
      if (c.getTime() < floor) continue;
      if (busyMs.some(ms => Math.abs(ms - c.getTime()) < 45 * 60000)) continue;
      return c;
    }
  }
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hours[0], 0, 0, 0);
}

function upcomingSlots(now, format, count) {
  const hours = format === 'video' ? VIDEO_SLOT_HOURS : SHORT_SLOT_HOURS;
  const floor = now.getTime() + 15 * 60000;
  const out = [];
  for (let d = 0; d < 7 && out.length < (count || 5); d++) {
    for (const h of hours) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate() + d, h, 0, 0, 0);
      if (c.getTime() >= floor) out.push(c.toISOString());
      if (out.length >= (count || 5)) break;
    }
  }
  return out;
}

function whenText(iso, now) {
  const d = new Date(iso);
  return G.dayWord(d, now) + ' at ' + G.clock(d);
}

/* Runs on every state request. Promotes due scheduled uploads, moves missed slots, notes due call-backs,
   and notes videos that have passed all gates. It never marks an un-uploaded video as posted. */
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
      v.privacy = v.targetPrivacy || 'public';
      note(s, (formatOf(v) === 'short' ? 'Short ' : 'Video ') + v.id + ' went live on schedule: ' + (v.youtubeUrl || ''), now);
      changed = true;
    }
  });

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
    const e = G.evaluate(v, gateCtx(s, now, v));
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

function parseTags(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
  return [...new Set(list.map(t => text(t, 30)).filter(Boolean))].slice(0, 15);
}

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
    refreshViral(v);
    const msg = 'Caption changed for video ' + v.id + (v.ok === 'yes' ? '. Your earlier OK no longer counts.' : '.');
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'take') {
    const t = s.topics.filter(x => x.id === act.topicId)[0];
    if (!t) return fail('That topic is gone.');
    if (t.taken) return fail('That topic is already a video.');
    t.taken = true;
    const fmt = cleanFormat(act.format);
    const id = s.nextId++;
    s.videos.push({
      id, title: t.title, format: fmt, kind: fmt, stage: 'idea', status: 'awaiting',
      caption: '', file: '', fileVersion: 0, ok: 'no', okMark: null,
      scheduledAt: null, postedAt: null, callbackAt: null,
      topicId: t.id, sourceText: t.sourceText || '', urls: t.urls || []
    });
    const msg = (fmt === 'short' ? 'Short idea added: ' : 'Video idea added: ') + t.title + ' (#' + id + ').';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'create_video') {
    const title = text(act.title, 100);
    if (!title) return fail('Enter a title for the video or Short.');
    const fmt = cleanFormat(act.format);
    const file = text(act.file, 500);
    const caption = text(act.caption, 2000) || (fmt === 'short' ? (title + ' #Shorts').slice(0, 300) : title);
    const description = text(act.description, 5000) || (fmt === 'short' && !/#shorts\b/i.test(caption) ? caption + '\n\n#Shorts' : caption);
    const tags = act.tags ? parseTags(act.tags) : (fmt === 'short' ? ['shorts'] : []);
    if (fmt === 'short' && !tags.some(x => /^shorts$/i.test(x))) {
      if (tags.length >= 15) tags[tags.length - 1] = 'shorts';
      else tags.push('shorts');
    }
    const thumbText = text(act.thumbText, 60);
    const scriptBody = text(act.script, 6000);
    let scheduledAt = null;
    if (act.scheduledAt) {
      const d = new Date(act.scheduledAt);
      if (isNaN(d.getTime())) return fail('Invalid schedule date/time.');
      if (G.isQuietHour(d)) return fail('Choose a time outside quiet hours (7 am to 10 pm).');
      scheduledAt = d.toISOString();
    } else if (file) {
      scheduledAt = pickSlot(now, fmt, s.videos, s.settings.maxPerDay).toISOString();
    }
    const id = s.nextId++;
    const v = {
      id, title, format: fmt, kind: fmt,
      stage: file ? 'edited' : (scriptBody ? 'script' : 'idea'),
      status: 'awaiting',
      caption, description, tags, thumbText,
      script: scriptBody, hooks: act.hook ? [text(act.hook, 120)] : [],
      file, fileVersion: file ? 1 : 0,
      ok: 'no', okMark: null,
      scheduledAt, postedAt: null, callbackAt: null,
      sourceText: text(act.sourceText, 3000), urls: []
    };
    refreshViral(v);
    s.videos.push(v);
    const msg = (fmt === 'short' ? 'Short #' : 'Video #') + id + ' added' + (file ? ' and ready for your OK.' : '.');
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'queue_short') {
    const parent = findVideo(s, Number(act.id));
    if (!parent) return fail('There is no video ' + act.id + '.');
    const idx = Number(act.index);
    const sh = Array.isArray(parent.shorts) ? parent.shorts[idx] : null;
    if (!sh) return fail('That Short was not found.');
    const hook = text(sh.hook, 120);
    const body = text(sh.script, 2000);
    const thumbText = text(sh.thumbText, 60);
    const tags = [...new Set([...(Array.isArray(parent.tags) ? parent.tags : []).slice(0, 10), 'shorts'])].slice(0, 15);
    const id = s.nextId++;
    const v = {
      id,
      parentId: parent.id,
      format: 'short',
      kind: 'short',
      title: text(hook, 70) || ('Short from #' + parent.id),
      hooks: hook ? [hook] : [],
      hookScores: sh.hookScore ? [sh.hookScore] : (hook ? ytTools.scoreHooks([hook]) : []),
      script: body,
      thumbText,
      caption: (hook + ' #Shorts').trim().slice(0, 300),
      description: ((hook || parent.title) + '\n\n' + body.replace(/\[ON SCREEN:[^\]]*\]/gi, '').trim() + '\n\n#Shorts').slice(0, 5000),
      tags,
      stage: 'script',
      status: 'awaiting',
      file: '',
      fileVersion: 0,
      ok: 'no',
      okMark: null,
      scheduledAt: pickSlot(now, 'short', s.videos, s.settings.maxPerDay).toISOString(),
      postedAt: null,
      callbackAt: null,
      sourceText: text(parent.sourceText || parent.script, 3000),
      urls: parent.urls || []
    };
    refreshViral(v);
    s.videos.push(v);
    sh.queuedId = id;
    const msg = 'Short #' + id + ' queued from video #' + parent.id + '. Attach its 9:16 .mp4 to approve & auto-post.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'format') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    const fmt = cleanFormat(act.format);
    v.format = fmt;
    v.kind = fmt;
    refreshViral(v);
    const msg = 'Item #' + v.id + ' set to ' + (fmt === 'short' ? 'YouTube Short' : 'Long-form Video') + '.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'schedule') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    const d = new Date(act.scheduledAt);
    if (isNaN(d.getTime())) return fail('Pick a valid date and time.');
    if (d.getTime() < now.getTime() + 5 * 60000) return fail('Pick a time at least 5 minutes from now.');
    if (G.isQuietHour(d)) return fail('Quiet hours are 10 pm to 7 am. Pick a daytime slot.');
    v.scheduledAt = d.toISOString();
    refreshViral(v);
    const msg = (formatOf(v) === 'short' ? 'Short #' : 'Video #') + v.id + ' scheduled for ' + whenText(v.scheduledAt, now) + '.';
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
    if (first || !v.scheduledAt) v.scheduledAt = pickSlot(now, formatOf(v), s.videos.filter(x => x.id !== v.id), s.settings.maxPerDay).toISOString();
    refreshViral(v);
    const msg = first
      ? (formatOf(v) === 'short' ? 'Short ' : 'Video ') + v.id + ' is ready for your OK. Planned ' + whenText(v.scheduledAt, now) + '.'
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
    refreshViral(v);
    const msg = 'Title changed for video ' + v.id + (v.ok === 'yes' ? '. Your earlier OK no longer counts.' : '.');
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'settings') {
    if (act.niche !== undefined) {
      const niche = text(act.niche, 200);
      if (niche.length < 3) return fail('Write a few words about what the channel is about.');
      s.settings.niche = niche;
    }
    if (act.maxPerDay !== undefined) s.settings.maxPerDay = cleanMaxPerDay(act.maxPerDay);
    if (act.autoSchedule !== undefined) s.settings.autoSchedule = !!act.autoSchedule;
    if (act.minViralScore !== undefined) s.settings.minViralScore = cleanMinViralScore(act.minViralScore);
    if (act.categoryId !== undefined) s.settings.categoryId = cleanCategoryId(act.categoryId);
    note(s, 'Channel settings saved (' + s.settings.maxPerDay + '/day, auto-schedule ' + (s.settings.autoSchedule ? 'ON' : 'OFF') + (s.settings.minViralScore ? ', min readiness ' + s.settings.minViralScore : '') + ').', now);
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
    if (act.tags !== undefined) v.tags = parseTags(act.tags);
    refreshViral(v);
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
  refreshViral(v);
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
  refreshViral(v);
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
  refreshViral(v);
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

/* ---------- stats & 1M view summary ---------- */

function applyStats(state, statsList, now) {
  const s = clone(state);
  const byId = new Map();
  (statsList || []).forEach(r => { if (r && r.id) byId.set(String(r.id), r); });
  let updated = 0;
  let promoted = 0;
  s.videos.forEach(v => {
    if (!v.youtubeId || !byId.has(String(v.youtubeId))) return;
    const r = byId.get(String(v.youtubeId));
    v.views = Math.max(0, Number(r.views) || 0);
    v.likes = Math.max(0, Number(r.likes) || 0);
    v.comments = Math.max(0, Number(r.comments) || 0);
    v.statsAt = now.toISOString();
    if (v.status === 'scheduled' && (r.privacyStatus === 'public' || (v.publishAt && now.getTime() >= new Date(v.publishAt).getTime()))) {
      v.status = 'posted';
      v.postedAt = v.publishAt || v.postedAt || now.toISOString();
      v.privacy = r.privacyStatus || v.targetPrivacy || 'public';
      promoted++;
    } else if (v.status === 'posted' && r.privacyStatus) {
      v.privacy = r.privacyStatus;
    }
    updated++;
  });
  s.lastStatsSyncAt = now.toISOString();
  if (updated) note(s, 'Synced YouTube stats for ' + updated + (updated === 1 ? ' video.' : ' videos.') + (promoted ? ' ' + promoted + ' scheduled post(s) went live.' : ''), now);
  return { state: s, updated, promoted };
}

function computeViralSummary(videos, now) {
  const ref = now || new Date();
  const list = (videos || []).filter(v => v.status === 'posted');
  const scheduled = (videos || []).filter(v => v.status === 'scheduled');
  const withViews = list.filter(v => typeof v.views === 'number' && Number.isFinite(v.views));
  const totalViews = withViews.reduce((acc, v) => acc + v.views, 0);
  const atTarget = withViews.filter(v => v.views >= VIEW_TARGET).length;
  const rows = withViews.map(v => {
    const ageMs = v.postedAt ? Math.max(3600000, ref.getTime() - new Date(v.postedAt).getTime()) : 3600000;
    const viewsPerHour = Math.round((v.views / (ageMs / 3600000)) * 10) / 10;
    const likes = Number(v.likes) || 0;
    const comments = Number(v.comments) || 0;
    const engagementRate = v.views > 0 ? Math.round(((likes + comments) / v.views) * 10000) / 100 : 0;
    return {
      id: v.id,
      title: v.title,
      format: formatOf(v),
      views: v.views,
      likes,
      comments,
      viewsPerHour,
      engagementRate,
      pct: Math.min(100, Math.round((v.views / VIEW_TARGET) * 10000) / 100),
      youtubeUrl: v.youtubeUrl || ''
    };
  }).sort((a, b) => b.views - a.views);
  return {
    target: VIEW_TARGET,
    postedCount: list.length,
    scheduledCount: scheduled.length,
    trackedCount: withViews.length,
    totalViews,
    avgViews: withViews.length ? Math.round(totalViews / withViews.length) : 0,
    atTarget,
    best: rows[0] || null,
    rows
  };
}

/* ---------- posting ---------- */

/* Step 1 of an upload: check all gates again, here on the server, then mark the video as
   uploading so a second tap or a second device cannot start another copy.
   When opts.schedule is true, validates for native YouTube publishAt scheduling instead. */
function claimPost(state, id, now, opts) {
  const s = clone(state);
  const fail = message => ({ state: s, ok: false, message });
  const v = findVideo(s, id);
  if (!v) return fail('There is no video ' + id + '.');
  if (v.status === 'posting') return fail('Video ' + v.id + ' is already uploading.');
  if (v.status === 'scheduled') return fail('Video ' + v.id + ' is already scheduled on YouTube.');
  if (v.status === 'uncertain') return fail('Video ' + v.id + ' may already be on YouTube. Check YouTube Studio first.');
  if (v.status !== 'awaiting' || v.stage !== 'edited') return fail('Video ' + v.id + ' is not ready to post.');
  const ctx = gateCtx(s, now, v);
  const wantSchedule = !!(opts && opts.schedule);
  const dayDate = (wantSchedule && v.scheduledAt && !isNaN(new Date(v.scheduledAt).getTime())) ? new Date(v.scheduledAt) : now;
  const flying = s.videos.filter(x => x.status === 'posting').length;
  if (flying + G.usedOnDay(s.videos, dayDate) >= ctx.maxPerDay) {
    return fail('The daily limit of ' + ctx.maxPerDay + ' posts is used up.');
  }
  const e = wantSchedule ? G.evaluateForSchedule(v, ctx) : G.evaluate(v, ctx);
  if (!e.ready) return fail('Not yet: ' + e.blockers.map(b => b.label.toLowerCase() + ' (' + b.detail.toLowerCase() + ')').join('; ') + '.');
  v.status = 'posting';
  v.postingAt = now.toISOString();
  v.postingMode = wantSchedule ? 'schedule' : 'now';
  v.postingPublishAt = wantSchedule ? e.publishAt : null;
  note(s, (wantSchedule ? 'Scheduling ' : 'Uploading ') + (formatOf(v) === 'short' ? 'Short ' : 'video ') + v.id + ' on YouTube.', now);
  return { state: s, ok: true, message: wantSchedule ? 'Scheduling on YouTube.' : 'Uploading.', publishAt: wantSchedule ? e.publishAt : null };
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
    if (result.publishAt) {
      v.status = 'scheduled';
      v.publishAt = result.publishAt;
      v.scheduledAt = result.publishAt;
      v.postedAt = null;
      v.privacy = 'scheduled';
      v.targetPrivacy = result.targetPrivacy || 'public';
      const label = (formatOf(v) === 'short' ? 'Short ' : 'Video ') + v.id + ' scheduled on YouTube for ' + whenText(result.publishAt, now) + ': ' + result.url;
      note(s, label, now);
      return { state: s, ok: true, message: 'Scheduled on YouTube for ' + whenText(result.publishAt, now) + '.' };
    }
    v.status = 'posted';
    v.postedAt = now.toISOString();
    v.privacy = result.privacy;
    note(s, (formatOf(v) === 'short' ? 'Short ' : 'Video ') + v.id + ' is on YouTube (' + result.privacy + '): ' + result.url, now);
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
    note(r.state, 'You said OK on the call for video ' + v.id + (auto ? '. Posting or scheduling automatically when all gates pass.' : '. It still has to pass every gate, then you tap Post now.'), now);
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
    note(r.state, 'You approved video ' + v.id + ' on the Manager call' + (auto ? '. Posting or scheduling automatically when all gates pass.' : '.'), now);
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
  SLOT_HOURS, SHORT_SLOT_HOURS, VIDEO_SLOT_HOURS, VIEW_TARGET,
  emptyState, normalize, formatOf, gateCtx, refreshViral, tick,
  applyAct, applyResearch, applyScript, applyTitle, applySeo, applyShorts,
  applyStats, computeViralSummary,
  pickSlot, upcomingSlots, findVideo, inQueue, note, claimPost, finishPost,
  markCall, applyCallDecision, markRing, applyRingDecision
};
