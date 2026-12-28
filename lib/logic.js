/* The factory's rules, as pure functions over the state document.
   Nothing here touches the network or the clock: the caller passes `now`.
   The upload gates themselves live in ../gates.js and are reused as they are. */
'use strict';
const G = require('../gates.js');
const { _internals } = require('../agents/agents.js');
const ytTools = require('../yt-tools.js');
const yt = require('./youtube.js');
const ring = require('./ring.js');

const SLOT_HOURS = [9, 12, 15, 19, 21];
const MAX_TOPICS = 30;
const MAX_LOG = 40;
const STALE_POST_MS = 15 * 60000;

function clone(x) { return JSON.parse(JSON.stringify(x)); }

function defaultVoice() {
  return { audience: '', tone: '', avoid: '', keep: '', noClaim: '', format: '' };
}

function clampInt(val, lo, hi, fallback) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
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
      ringTopic: '',
      maxPerDay: G.MAX_PER_DAY,
      targetViews: 1000000,
      autoApprove: false,
      scheduleMode: 'publishAt',
      minReadiness: 70,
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
  s.settings.ringTopic = ring.cleanTopic(s.settings.ringTopic);
  s.settings.maxPerDay = clampInt(s.settings.maxPerDay, 1, 10, G.MAX_PER_DAY);
  s.settings.targetViews = clampInt(s.settings.targetViews, 1000, 100000000, 1000000);
  s.settings.autoApprove = s.settings.autoApprove === true;
  s.settings.scheduleMode = s.settings.scheduleMode === 'slot' ? 'slot' : 'publishAt';
  s.settings.minReadiness = clampInt(s.settings.minReadiness, 50, 95, 70);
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

function maxPerDayOf(state) {
  return G.resolveMaxPerDay(state && state.settings && state.settings.maxPerDay);
}

/* The next planned posting time at least 30 minutes away, never in quiet hours.
   When `videos` is provided, skips days already full (maxPerDay) and slots already taken. */
function pickSlot(now, videos, maxPerDay, ignoreId) {
  const floor = now.getTime() + 30 * 60000;
  const list = Array.isArray(videos) ? videos.filter(v => v && v.id !== ignoreId && v.status !== 'stopped') : null;
  const cap = G.resolveMaxPerDay(maxPerDay);
  const taken = new Set();
  const byDay = {};
  if (list) {
    list.forEach(v => {
      const at = v.publishAt || v.postedAt || (v.stage === 'edited' ? v.scheduledAt : null);
      if (!at) return;
      const d = new Date(at);
      if (isNaN(d.getTime())) return;
      const key = G.dayKey(d);
      byDay[key] = (byDay[key] || 0) + 1;
      taken.add(key + '@' + d.getHours() + ':' + d.getMinutes());
    });
  }
  for (let dayOffset = 0; dayOffset < 14; dayOffset++) {
    const dayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, 12, 0, 0, 0);
    const dk = G.dayKey(dayDate);
    if (list && (byDay[dk] || 0) >= cap) continue;
    for (const h of SLOT_HOURS) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, h, 0, 0, 0);
      if (c.getTime() < floor) continue;
      if (list && taken.has(dk + '@' + h + ':0')) continue;
      return c;
    }
  }
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, SLOT_HOURS[0], 0, 0, 0);
}

function whenText(iso, now) {
  const d = new Date(iso);
  return G.dayWord(d, now) + ' at ' + G.clock(d);
}

/* Runs on every state request. Moves missed slots, notes due call-backs, notes videos that
   have passed all five gates. It never marks anything as posted: only a real upload can do that. */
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
  });
  const ctx = () => ({ now, paused: s.paused, videos: s.videos, maxPerDay: maxPerDayOf(s) });

  for (let i = 0; i < s.videos.length; i++) {
    const v = s.videos[i];
    if (!inQueue(v)) continue;
    const r = G.rollSlot(v, now);
    if (r !== v) {
      const next = clone(v);
      next.scheduledAt = pickSlot(now, s.videos, maxPerDayOf(s), v.id).toISOString();
      s.videos[i] = next;
      changed = true;
      note(s, ((v.format === 'short' || v.kind === 'short') ? 'Short ' : 'Video ') + v.id + ' moved to ' + whenText(next.scheduledAt, now) + '.', now);
    }
  }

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
    const fmt = act.format === 'short' ? 'short' : 'video';
    const id = s.nextId++;
    s.videos.push({
      id, title: t.title, kind: fmt === 'short' ? 'short' : 'general', format: fmt, stage: 'idea', status: 'awaiting',
      caption: '', file: '', fileVersion: 0, ok: 'no', okMark: null,
      scheduledAt: null, postedAt: null, callbackAt: null,
      topicId: t.id, sourceText: t.sourceText || '', urls: t.urls || []
    });
    const msg = 'Idea added as ' + (fmt === 'short' ? 'Short' : 'video') + ': ' + t.title + ' (' + (fmt === 'short' ? 'S' : '#') + id + ').';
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
    if (first || !v.scheduledAt) v.scheduledAt = pickSlot(now, s.videos, maxPerDayOf(s), v.id).toISOString();
    const label = (v.format === 'short' || v.kind === 'short') ? 'Short' : 'Video';
    const msg = first
      ? label + ' ' + v.id + ' is ready for your OK. Planned ' + whenText(v.scheduledAt, now) + '.'
      : 'New file for ' + label.toLowerCase() + ' ' + v.id + '.' + (v.ok === 'yes' ? ' Your earlier OK no longer counts.' : '');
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
      const tu = text(act.thumbnailUrl, 500);
      if (tu) { try { yt.safeSourceUrl(yt.normalizeSourceUrl(tu)); } catch (e) { return fail(e.message.replace(/video/gi, 'thumbnail')); } }
      v.thumbnailUrl = tu;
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

  if (act.type === 'reschedule') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting' || v.stage !== 'edited') return fail('Attach a video file first before changing the slot.');
    const at = act.scheduledAt ? new Date(act.scheduledAt) : null;
    if (!at || isNaN(at.getTime())) return fail('Pick a valid date and time.');
    if (at.getTime() < now.getTime() + 5 * 60000) return fail('Pick a time at least 5 minutes from now.');
    if (G.isQuietHour(at)) return fail('Quiet hours are 10 pm to 7 am IST. Pick a daytime slot.');
    v.scheduledAt = at.toISOString();
    v.readyNoted = false;
    const label = (v.format === 'short' || v.kind === 'short') ? 'Short' : 'Video';
    const msg = label + ' ' + v.id + ' rescheduled to ' + whenText(v.scheduledAt, now) + '.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'posting_settings') {
    if (act.maxPerDay !== undefined) s.settings.maxPerDay = clampInt(act.maxPerDay, 1, 10, s.settings.maxPerDay);
    if (act.targetViews !== undefined) s.settings.targetViews = clampInt(act.targetViews, 1000, 100000000, s.settings.targetViews);
    if (act.autoApprove !== undefined) s.settings.autoApprove = !!act.autoApprove;
    if (act.scheduleMode !== undefined) s.settings.scheduleMode = act.scheduleMode === 'slot' ? 'slot' : 'publishAt';
    if (act.minReadiness !== undefined) s.settings.minReadiness = clampInt(act.minReadiness, 50, 95, s.settings.minReadiness);
    const msg = 'Posting settings saved (' + s.settings.maxPerDay + '/day, target ' + s.settings.targetViews.toLocaleString('en-US') + ' views' +
      (s.settings.autoApprove ? ', auto-approve ON at ' + s.settings.minReadiness + '+' : ', manager OK required') + ').';
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'create_video') {
    const format = String(act.format || 'video').toLowerCase() === 'short' ? 'short' : 'video';
    const title = text(act.title, 100);
    if (!title) return fail('Enter a title for the ' + format + '.');
    const script = text(act.script, 8000);
    const rawCaption = text(act.caption, 2000) || (format === 'short' ? title : '');
    const caption = format === 'short' && rawCaption ? ytTools.ensureShortsTag(rawCaption, 2000) : rawCaption;
    const rawDesc = text(act.description, 5000) || caption;
    const description = format === 'short' && rawDesc ? ytTools.ensureShortsTag(rawDesc, 5000) : rawDesc;
    const tagList = Array.isArray(act.tags) ? act.tags : String(act.tags || '').split(',');
    const tags = [...new Set(tagList.map(t => text(t, 30)).filter(Boolean))].slice(0, 15);
    if (format === 'short' && !tags.some(t => /^shorts?$/i.test(t)) && tags.length < 15) tags.push('shorts');
    const thumbText = text(act.thumbText, 60);
    const thumbnailUrl = text(act.thumbnailUrl, 500);
    if (thumbnailUrl) {
      try { yt.safeSourceUrl(yt.normalizeSourceUrl(thumbnailUrl)); } catch (e) { return fail(e.message.replace(/video/gi, 'thumbnail')); }
    }
    const file = text(act.file, 500);
    if (file && !caption) return fail('Add a caption before queuing a video file.');
    let scheduledAt = null;
    if (file) {
      const want = act.scheduledAt ? new Date(act.scheduledAt) : null;
      if (want && !isNaN(want.getTime()) && want.getTime() >= now.getTime() + 5 * 60000 && !G.isQuietHour(want)) {
        scheduledAt = want.toISOString();
      } else {
        scheduledAt = pickSlot(now, s.videos, maxPerDayOf(s)).toISOString();
      }
    }
    const id = s.nextId++;
    const hookScore = ytTools.scoreHook(title);
    const item = {
      id, title, kind: format === 'short' ? 'short' : 'video', format,
      stage: file ? 'edited' : 'script', status: 'awaiting',
      hooks: [title], hookScores: [hookScore], hookFormula: hookScore.formula,
      script, caption, description, tags, thumbText, thumbnailUrl,
      titleOptions: [title],
      titleChecks: [ytTools.checkTitle(title, thumbText)],
      file, fileVersion: file ? 1 : 0, autoCalledVersion: null,
      ok: 'no', okMark: null, scheduledAt, postedAt: null, callbackAt: null
    };
    s.videos.push(item);
    const label = format === 'short' ? 'Short' : 'Video';
    const msg = file
      ? label + ' ' + id + ' queued for approval. Planned ' + whenText(scheduledAt, now) + '.'
      : label + ' ' + id + ' created. Attach the finished .mp4 link to queue it.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'promote_short') {
    const parent = findVideo(s, Number(act.id));
    if (!parent) return fail('There is no video ' + act.id + '.');
    const idx = Number(act.index);
    const sh = Array.isArray(parent.shorts) ? parent.shorts[idx] : null;
    if (!sh) return fail('That Short was not found on video ' + parent.id + '.');
    if (sh.queuedVideoId && findVideo(s, sh.queuedVideoId)) {
      return fail('That Short is already queued as #' + sh.queuedVideoId + '.');
    }
    const hook = text(sh.hook, 100);
    if (!hook) return fail('That Short has no hook.');
    const caption = ytTools.ensureShortsTag(hook, 2000);
    const parentLink = (parent.youtubeUrl && /^https:\/\//.test(parent.youtubeUrl)) ? ('\n\nFull video: ' + parent.youtubeUrl) : '';
    const description = ytTools.ensureShortsTag(hook + '\n\n' + text(sh.script, 1000) + parentLink, 5000);
    const tags = [...new Set((Array.isArray(parent.tags) ? parent.tags : []).concat(['shorts']).map(t => text(t, 30)).filter(Boolean))].slice(0, 15);
    const hs = sh.hookScore || ytTools.scoreHook(hook);
    const id = s.nextId++;
    sh.queuedVideoId = id;
    const loopLine = text(sh.loopLine, 200);
    s.videos.push({
      id, title: hook, kind: 'short', format: 'short', parentId: parent.id,
      stage: 'script', status: 'awaiting',
      hooks: [hook], hookScores: [hs], hookFormula: hs.formula || '',
      script: text(sh.script, 4000), loopLine, caption, description, tags,
      thumbText: text(sh.thumbText, 60),
      titleOptions: [hook],
      titleChecks: [ytTools.checkTitle(hook, sh.thumbText || '')],
      file: '', fileVersion: 0, autoCalledVersion: null,
      ok: 'no', okMark: null, scheduledAt: null, postedAt: null, callbackAt: null,
      sourceText: parent.sourceText || '', urls: parent.urls || []
    });
    const msg = 'Queued Short #' + id + ' from video #' + parent.id + '. Attach its vertical .mp4 link to auto-post.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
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
  v.hookFormula = v.hookScores && v.hookScores[0] ? v.hookScores[0].formula : '';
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
  v.thumbText = value.thumbText || v.thumbText || '';
  v.thumbnail = value.thumbnail;
  v.description = value.description;
  v.titleChecks = value.titleChecks || (value.titles || []).map(t => ytTools.checkTitle(t, v.thumbText));
  let bestIdx = 0;
  for (let i = 1; i < v.titleChecks.length; i++) {
    if ((v.titleChecks[i] && v.titleChecks[i].score || 0) > (v.titleChecks[bestIdx] && v.titleChecks[bestIdx].score || 0)) {
      bestIdx = i;
    }
  }
  v.title = value.titles[bestIdx] || value.titles[0];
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
  if (!v || v.status !== 'awaiting') return { state: s, ok: false, message: 'That video changed while Shorts were extracted.' };
  v.shorts = value.shorts || [];
  note(s, 'Found ' + v.shorts.length + ' Short' + (v.shorts.length === 1 ? '' : 's') + ' inside video ' + v.id + '.', now);
  return { state: s, ok: true };
}

/* ---------- opt-in auto-approve & live stats ---------- */

/* Only approves when owner explicitly enabled autoApprove AND the video clears the 1M readiness bar. */
function applyAutoApprove(state, id, now) {
  const s = clone(state);
  const fail = message => ({ state: s, ok: false, message });
  if (!s.settings || !s.settings.autoApprove) return fail('Auto-approve is off.');
  if (s.paused) return fail('Factory is paused.');
  const v = findVideo(s, id);
  if (!v || !inQueue(v)) return fail('Video is not ready in the queue.');
  if (v.ok === 'yes' && v.okMark === G.fingerprint(v)) return fail('Already approved.');
  if (!G.isComplete(v)) return fail('Missing file, title, or caption.');
  try {
    const parsed = yt.safeSourceUrl(yt.normalizeSourceUrl(v.file));
    if (/(^|\.)(youtube\.com|youtu\.be)$/i.test(parsed.hostname)) {
      return fail('That is a YouTube page link, not a downloadable .mp4 file. Use a direct file, Google Drive, or Dropbox link.');
    }
  } catch (e) { return fail(e.message); }
  const r = ytTools.scoreReadiness(v);
  const minScore = clampInt(s.settings.minReadiness, 50, 95, 70);
  if (v.needsCheck || /\[CHECK\]/.test(String(v.script || ''))) return fail('Unverified [CHECK] flags remain.');
  if (r.score < minScore) return fail('Readiness ' + r.score + '/100 is below the ' + minScore + ' auto-approve bar.');
  const idx = s.videos.indexOf(v);
  s.videos[idx] = G.approve(v, now);
  s.videos[idx].okBy = 'autopilot';
  s.videos[idx].readinessScore = r.score;
  const label = (v.format === 'short' || v.kind === 'short') ? 'Short' : 'Video';
  note(s, 'Autopilot approved ' + label + ' ' + v.id + ' (readiness ' + r.score + '/100).', now);
  return { state: s, ok: true, message: 'Auto-approved at ' + r.score + '/100.', score: r.score };
}

function applyStats(state, statsById, now) {
  const s = clone(state);
  const target = clampInt(s.settings && s.settings.targetViews, 1000, 100000000, 1000000);
  let updated = 0;
  let milestones = 0;
  s.videos.forEach(v => {
    if (v.status !== 'posted' || !v.youtubeId) return;
    const st = statsById && statsById[v.youtubeId];
    if (!st) return;
    v.views = Number.isFinite(st.views) ? st.views : 0;
    v.likes = Number.isFinite(st.likes) ? st.likes : 0;
    v.comments = Number.isFinite(st.comments) ? st.comments : 0;
    if (st.duration) v.duration = st.duration;
    if (st.publishAt) v.publishAt = st.publishAt;
    const pubMs = v.publishAt ? new Date(v.publishAt).getTime() : NaN;
    const stillScheduled = Number.isFinite(pubMs) && pubMs > now.getTime();
    if (stillScheduled) {
      v.privacy = 'scheduled';
      v.scheduledOnYouTube = true;
    } else {
      v.scheduledOnYouTube = false;
      if (st.privacy) v.privacy = st.privacy;
    }
    const liveAt = v.publishAt || v.postedAt;
    if (stillScheduled) {
      v.viewsPerHour = 0;
    } else {
      const hrs = liveAt ? Math.max(0.25, (now.getTime() - new Date(liveAt).getTime()) / 3600000) : 1;
      v.viewsPerHour = Math.round(v.views / hrs);
    }
    v.statsAt = now.toISOString();
    if (v.views >= target && !v.targetReachedAt) {
      v.targetReachedAt = now.toISOString();
      milestones++;
      note(s, 'Video ' + v.id + ' reached the ' + target.toLocaleString('en-US') + ' view target (' + v.views.toLocaleString('en-US') + ' views)!', now);
    }
    updated++;
  });
  if (updated) note(s, 'Synced live YouTube stats for ' + updated + (updated === 1 ? ' upload.' : ' uploads.'), now);
  return { state: s, updated, milestones };
}

/* Picks the top-performing posted scripts by view count so the AI writer learns from winners;
   falls back to the most recent scripts before live views are synced. */
function pickTopExamples(videos, count) {
  const limit = Math.max(1, Number(count) || 2);
  const posted = (videos || []).filter(x => x && x.status === 'posted' && String(x.script || '').trim());
  const withViews = posted.filter(x => Number.isFinite(x.views) && x.views > 0);
  if (withViews.length >= limit) {
    return withViews.slice().sort((a, b) => b.views - a.views).slice(0, limit).map(x => x.script);
  }
  return posted.slice(-limit).map(x => x.script);
}

/* ---------- posting ---------- */

/* Step 1 of an upload: check the five gates again, here on the server, then mark the video as
   uploading so a second tap or a second device cannot start another copy. */
function claimPost(state, id, now) {
  const s = clone(state);
  const fail = message => ({ state: s, ok: false, message });
  const v = findVideo(s, id);
  if (!v) return fail('There is no video ' + id + '.');
  if (v.status === 'posting') return fail('Video ' + v.id + ' is already uploading.');
  if (v.status === 'uncertain') return fail('Video ' + v.id + ' may already be on YouTube. Check YouTube Studio first.');
  if (v.status !== 'awaiting' || v.stage !== 'edited') return fail('Video ' + v.id + ' is not ready to post.');
  const cap = maxPerDayOf(s);
  const flying = s.videos.filter(x => x.status === 'posting').length;
  if (flying + G.postedToday(s.videos, now) >= cap) return fail('The daily limit of ' + cap + ' posts is used up.');
  const e = G.evaluate(v, { now, paused: s.paused, videos: s.videos, maxPerDay: cap });
  if (!e.ready) return fail('Not yet: ' + e.blockers.map(b => b.label.toLowerCase() + ' (' + b.detail.toLowerCase() + ')').join('; ') + '.');
  v.status = 'posting';
  v.postingAt = now.toISOString();
  v.pendingPublishAt = null;
  note(s, 'Uploading ' + ((v.format === 'short' || v.kind === 'short') ? 'Short ' : 'video ') + v.id + ' to YouTube.', now);
  return { state: s, ok: true, message: 'Uploading.', publishAt: null };
}

/* Step 1 (scheduled variant): uploads an approved video/Short early with YouTube native publishAt
   so it publishes accurately at its planned slot even if cron only runs once per day. */
function claimScheduledPost(state, id, now) {
  const s = clone(state);
  const fail = message => ({ state: s, ok: false, message });
  const v = findVideo(s, id);
  if (!v) return fail('There is no video ' + id + '.');
  if (v.status === 'posting') return fail('Video ' + v.id + ' is already uploading.');
  if (v.status === 'uncertain') return fail('Video ' + v.id + ' may already be on YouTube. Check YouTube Studio first.');
  if (v.status !== 'awaiting' || v.stage !== 'edited') return fail('Video ' + v.id + ' is not ready to schedule.');
  if (s.paused) return fail('Not yet: factory running (paused).');
  if (!G.isComplete(v)) return fail('Not yet: missing video file, title, or caption.');
  if (v.ok !== 'yes' || v.okMark !== G.fingerprint(v)) return fail('Not yet: needs your OK for the current version.');
  const at = v.scheduledAt ? new Date(v.scheduledAt) : null;
  if (!at || isNaN(at.getTime())) return fail('Not yet: no planned slot set.');
  if (at.getTime() <= now.getTime() + 5 * 60000) return fail('Slot is already due; use immediate posting.');
  if (G.isQuietHour(at)) return fail('Not yet: planned slot falls inside quiet hours.');
  const cap = maxPerDayOf(s);
  const dayKey = G.dayKey(at);
  const flying = s.videos.filter(x => x.status === 'posting' && G.dayKey(new Date(x.pendingPublishAt || x.postingAt || now)) === dayKey).length;
  if (flying + G.postsOnDay(s.videos, at) >= cap) return fail('The daily limit of ' + cap + ' posts for ' + G.dayWord(at, now) + ' is used up.');
  v.status = 'posting';
  v.postingAt = now.toISOString();
  v.pendingPublishAt = at.toISOString();
  note(s, 'Uploading ' + ((v.format === 'short' || v.kind === 'short') ? 'Short ' : 'video ') + v.id + ' scheduled for ' + whenText(at.toISOString(), now) + '.', now);
  return { state: s, ok: true, message: 'Scheduling on YouTube.', publishAt: at.toISOString() };
}

/* Step 2: record what happened. Only a confirmed upload ever becomes "posted". */
function finishPost(state, id, result, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'posting') return { state: s, ok: false, message: 'That video is no longer uploading.' };
  const label = (v.format === 'short' || v.kind === 'short') ? 'Short' : 'Video';
  if (result.ok) {
    v.status = 'posted'; v.postedAt = now.toISOString(); v.postingAt = null; v.pendingPublishAt = null;
    v.youtubeId = result.id; v.youtubeUrl = result.url; v.privacy = result.privacy;
    v.scheduledOnYouTube = !!result.scheduled;
    v.publishAt = result.publishAt || null;
    const msg = result.scheduled && result.publishAt
      ? label + ' ' + v.id + ' scheduled on YouTube for ' + whenText(result.publishAt, now) + '.'
      : 'Uploaded ' + label.toLowerCase() + ' to YouTube as ' + result.privacy + '.';
    note(s, msg + ' ' + result.url, now);
    return { state: s, ok: true, message: msg };
  }
  if (result.maybePosted) {
    v.status = 'uncertain';
    note(s, label + ' ' + v.id + ': ' + result.message + ' Check YouTube Studio before trying again.', now);
    return { state: s, ok: false, message: result.message + ' Check YouTube Studio before trying again.' };
  }
  v.status = 'awaiting'; v.postingAt = null; v.pendingPublishAt = null;
  note(s, label + ' ' + v.id + ' was not uploaded: ' + result.message, now);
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
    note(r.state, 'You said OK on the call for video ' + v.id + (auto ? '. Posting automatically when all gates pass.' : '. It still has to pass every gate, then you tap Post now.'), now);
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
    note(r.state, 'You approved video ' + v.id + ' on the Manager call' + (auto ? '. Posting automatically when all gates pass.' : '.'), now);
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
  SLOT_HOURS, emptyState, normalize, tick, applyAct, applyResearch, applyScript, applyTitle, applySeo, applyShorts,
  applyAutoApprove, applyStats, pickTopExamples, maxPerDayOf,
  pickSlot, findVideo, inQueue, note, claimPost, claimScheduledPost, finishPost, markCall, applyCallDecision, markRing, applyRingDecision
};
