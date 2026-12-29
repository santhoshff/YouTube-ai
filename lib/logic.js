/* The factory's rules, as pure functions over the state document.
   Nothing here touches the network or the clock: the caller passes `now`.
   The upload gates themselves live in ../gates.js and are reused as they are. */
'use strict';
const G = require('../gates.js');
const { _internals } = require('../agents/agents.js');
const ytTools = require('../yt-tools.js');
const ring = require('./ring.js');
const yt = require('./youtube.js');

const SLOT_HOURS = [9, 12, 15, 19, 21];
const VALID_KINDS = ['general', 'tutorial', 'news', 'comparison', 'list', 'story', 'short'];
const MAX_TOPICS = 30;
const MAX_LOG = 40;
const STALE_POST_MS = 15 * 60000;
const MILESTONES = [1000, 10000, 100000, 1000000];

function clone(x) { return JSON.parse(JSON.stringify(x)); }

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
      ringTopic: '',
      voice: defaultVoice(),
      dailyLimit: G.MAX_PER_DAY,
      goalViews: 1000000,
      categoryId: '28',
      defaultLanguage: 'en',
      autoSchedule: false,
      autoShorts: true,
      synthetic: false
    },
    videos: [],
    topics: [],
    log: [{ t: now.toISOString(), m: 'Factory created. Nothing is connected to YouTube yet.' }]
  };
}

function clampInt(v, lo, hi, fallback) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
}

/* Accepts whatever the database holds and returns a state the rest of the code can trust. */
function normalize(raw, now) {
  if (!raw || typeof raw !== 'object' || raw.v !== 2 || !Array.isArray(raw.videos) || !Array.isArray(raw.topics) || !Array.isArray(raw.log)) {
    return emptyState(now);
  }
  const s = clone(raw);
  const def = emptyState(now).settings;
  s.paused = !!s.paused;
  s.nextId = Number.isInteger(s.nextId) ? s.nextId : 1;
  s.nextTopic = Number.isInteger(s.nextTopic) ? s.nextTopic : 1;
  s.settings = Object.assign({}, def, s.settings || {});
  s.settings.autopilot = s.settings.autopilot !== false;
  s.settings.ringTopic = ring.cleanTopic(s.settings.ringTopic);
  s.settings.voice = Object.assign(defaultVoice(), s.settings.voice || {});
  s.settings.dailyLimit = clampInt(s.settings.dailyLimit, 1, 10, G.MAX_PER_DAY);
  s.settings.goalViews = clampInt(s.settings.goalViews, 1000, 100000000, 1000000);
  s.settings.categoryId = yt.VALID_CATEGORIES.has(String(s.settings.categoryId || '')) ? String(s.settings.categoryId) : '28';
  s.settings.defaultLanguage = /^[a-z]{2}(?:-[A-Z]{2})?$/.test(String(s.settings.defaultLanguage || '')) ? String(s.settings.defaultLanguage) : 'en';
  s.settings.autoSchedule = !!s.settings.autoSchedule;
  s.settings.autoShorts = s.settings.autoShorts !== false;
  s.settings.synthetic = !!s.settings.synthetic;
  return s;
}

function gateCtx(state, now) {
  return {
    now,
    paused: state.paused,
    videos: state.videos,
    maxPerDay: (state.settings && state.settings.dailyLimit) || G.MAX_PER_DAY
  };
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
   When `videos` is provided, skips full days and tries to spread slots out (preferring `bestHour`). */
function pickSlot(now, videos, bestHour, dailyLimit) {
  const floor = now.getTime() + 30 * 60000;
  const limit = clampInt(dailyLimit, 1, 10, G.MAX_PER_DAY);
  if (!Array.isArray(videos)) {
    for (const h of SLOT_HOURS) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, 0, 0, 0);
      if (c.getTime() >= floor) return c;
    }
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, SLOT_HOURS[0], 0, 0, 0);
  }
  const baseHours = SLOT_HOURS.slice();
  if (Number.isInteger(bestHour) && bestHour >= G.QUIET_END && bestHour < G.QUIET_START && !baseHours.includes(bestHour)) {
    baseHours.unshift(bestHour);
  } else if (Number.isInteger(bestHour) && baseHours.includes(bestHour)) {
    baseHours.sort((a, b) => (a === bestHour ? -1 : b === bestHour ? 1 : a - b));
  }
  const dayCount = {};
  const takenHours = {};
  videos.forEach(v => {
    if (v.status === 'stopped') return;
    const ref = v.status === 'posted' ? (v.publishAt || v.postedAt) : (v.stage === 'edited' ? v.scheduledAt : null);
    if (!ref) return;
    const d = new Date(ref);
    if (isNaN(d.getTime())) return;
    const k = G.dayKey(d);
    dayCount[k] = (dayCount[k] || 0) + 1;
    takenHours[k + '@' + d.getHours()] = true;
  });
  for (let offset = 0; offset < 14; offset++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 0, 0, 0, 0);
    const dk = G.dayKey(day);
    if ((dayCount[dk] || 0) >= limit) continue;
    const ordered = baseHours.slice().sort((a, b) => a - b);
    const future = ordered.filter(h => new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, 0, 0, 0).getTime() >= floor);
    const free = future.filter(h => !takenHours[dk + '@' + h]);
    if (free.length) {
      const pick = (Number.isInteger(bestHour) && free.includes(bestHour)) ? bestHour : free[0];
      return new Date(day.getFullYear(), day.getMonth(), day.getDate(), pick, 0, 0, 0);
    }
    if (future.length) return new Date(day.getFullYear(), day.getMonth(), day.getDate(), future[0], 0, 0, 0);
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
  const ctx = () => gateCtx(s, now);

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
    const format = act.format === 'long' ? 'long' : 'short';
    const kind = VALID_KINDS.includes(act.kind) ? act.kind : 'general';
    s.videos.push({
      id, title: t.title, kind, format, stage: 'idea', status: 'awaiting',
      caption: '', file: '', fileVersion: 0, ok: 'no', okMark: null,
      scheduledAt: null, postedAt: null, callbackAt: null,
      topicId: t.id, sourceText: t.sourceText || '', urls: t.urls || []
    });
    const msg = 'Idea added: ' + t.title + ' (video ' + id + ').';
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
    if (first || !v.scheduledAt) {
      v.scheduledAt = pickSlot(now, s.videos, act.bestHour, s.settings && s.settings.dailyLimit).toISOString();
    }
    const msg = first
      ? 'Video ' + v.id + ' is ready for your OK. Planned ' + whenText(v.scheduledAt, now) + '.'
      : 'New file for video ' + v.id + '.' + (v.ok === 'yes' ? ' Your earlier OK no longer counts.' : '');
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'promote_short') {
    const parent = findVideo(s, Number(act.id));
    if (!parent) return fail('There is no video ' + act.id + '.');
    const idx = Number(act.index);
    const sh = Array.isArray(parent.shorts) ? parent.shorts[idx] : null;
    if (!sh) return fail('That Short does not exist.');
    if (sh.queuedVideoId) return fail('That Short is already queued as video ' + sh.queuedVideoId + '.');
    const id = s.nextId++;
    const title = text(sh.title || sh.hook, 70);
    const fullScript = sh.hook + ' ' + sh.script + (sh.loopLine ? ' ' + sh.loopLine : '');
    const caption = text(sh.hook + ' #Shorts', 300);
    const parentRef = parent.youtubeUrl ? ('Watch the full video: ' + parent.youtubeUrl + '\n\n') : '';
    const desc = text(sh.hook + '\n' + parentRef + '#Shorts', 5000);
    const baseTags = Array.isArray(parent.tags) ? parent.tags.slice(0, 13) : [];
    const tags = [...new Set(baseTags.concat(['shorts']))].slice(0, 15);
    sh.queuedVideoId = id;
    s.videos.push({
      id,
      title,
      kind: 'short',
      format: 'short',
      parentId: parent.id,
      stage: 'script',
      status: 'awaiting',
      hooks: [sh.hook],
      hookScores: [sh.hookScore || ytTools.scoreHook(sh.hook)],
      script: fullScript,
      caption,
      thumbText: text(sh.thumbText || '', 60),
      description: desc,
      tags,
      file: '',
      fileVersion: 0,
      ok: 'no',
      okMark: null,
      scheduledAt: null,
      postedAt: null,
      callbackAt: null,
      sourceText: parent.sourceText || '',
      urls: parent.urls || []
    });
    const msg = 'Queued Short "' + title + '" as video ' + id + ' (from #' + parent.id + '). Attach its .mp4 to approve & post.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'video_meta') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    if (act.format === 'short' || act.format === 'long') v.format = act.format;
    if (act.kind && VALID_KINDS.includes(act.kind)) v.kind = act.kind;
    if (act.scheduledAt) {
      const dt = new Date(act.scheduledAt);
      if (isNaN(dt.getTime())) return fail('Choose a valid date and time.');
      if (G.isQuietHour(dt)) return fail('Quiet hours are 10 pm to 7 am. Pick a time between 7 am and 9:59 pm.');
      v.scheduledAt = dt.toISOString();
    }
    note(s, 'Updated format/slot for video ' + v.id + '.', now);
    return { state: s, ok: true, message: 'Video settings saved.' };
  }

  if (act.type === 'growth_settings') {
    if (act.dailyLimit !== undefined) s.settings.dailyLimit = clampInt(act.dailyLimit, 1, 10, s.settings.dailyLimit || G.MAX_PER_DAY);
    if (act.goalViews !== undefined) s.settings.goalViews = clampInt(act.goalViews, 1000, 100000000, s.settings.goalViews || 1000000);
    if (act.categoryId !== undefined && yt.VALID_CATEGORIES.has(String(act.categoryId))) s.settings.categoryId = String(act.categoryId);
    if (act.defaultLanguage !== undefined && /^[a-z]{2}(?:-[A-Z]{2})?$/.test(String(act.defaultLanguage))) s.settings.defaultLanguage = String(act.defaultLanguage);
    if (act.autoSchedule !== undefined) s.settings.autoSchedule = !!act.autoSchedule;
    if (act.autoShorts !== undefined) s.settings.autoShorts = !!act.autoShorts;
    if (act.synthetic !== undefined) s.settings.synthetic = !!act.synthetic;
    note(s, 'Growth settings updated (max ' + s.settings.dailyLimit + '/day, target ' + s.settings.goalViews.toLocaleString('en-US') + ' views).', now);
    return { state: s, ok: true, message: 'Growth settings saved.' };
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
  if (!v || v.status !== 'awaiting') return { state: s, ok: false, message: 'That video changed while Shorts were extracted.' };
  v.shorts = value.shorts || [];
  note(s, 'Found ' + v.shorts.length + ' Short' + (v.shorts.length === 1 ? '' : 's') + ' inside video ' + v.id + '.', now);
  return { state: s, ok: true };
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
  const limit = (s.settings && s.settings.dailyLimit) || G.MAX_PER_DAY;
  const flying = s.videos.filter(x => x.status === 'posting').length;
  if (flying + G.postedToday(s.videos, now) >= limit) return fail('The daily limit of ' + limit + ' posts is used up.');
  const e = G.evaluate(v, gateCtx(s, now));
  if (!e.ready) return fail('Not yet: ' + e.blockers.map(b => b.label.toLowerCase() + ' (' + b.detail.toLowerCase() + ')').join('; ') + '.');
  v.status = 'posting';
  v.postingAt = now.toISOString();
  v.plannedPublishAt = null;
  note(s, 'Uploading video ' + v.id + ' to YouTube.', now);
  return { state: s, ok: true, message: 'Uploading.' };
}

/* Native YouTube scheduled upload: enforces OK, unchanged fingerprint, daily limit on the target slot day,
   factory running, complete metadata, and a future non-quiet slot (so YouTube publishes at the exact slot minute). */
function claimScheduledPost(state, id, now) {
  const s = clone(state);
  const fail = message => ({ state: s, ok: false, message });
  const v = findVideo(s, id);
  if (!v) return fail('There is no video ' + id + '.');
  if (v.status === 'posting') return fail('Video ' + v.id + ' is already uploading.');
  if (v.status === 'uncertain') return fail('Video ' + v.id + ' may already be on YouTube. Check YouTube Studio first.');
  if (v.status !== 'awaiting' || v.stage !== 'edited') return fail('Video ' + v.id + ' is not ready to schedule.');
  if (s.paused) return fail('Factory is paused. Resume before scheduling.');
  if (!G.isComplete(v)) return fail('Video, title and caption must all be present.');
  if (v.ok !== 'yes' || v.okMark !== G.fingerprint(v)) return fail('Needs your OK on the latest file and caption first.');
  const at = v.scheduledAt ? new Date(v.scheduledAt) : null;
  if (!at || isNaN(at.getTime())) return fail('No valid slot time is set.');
  if (at.getTime() <= now.getTime() + 2 * 60000) return fail('Slot is now or past. Use Post now instead.');
  if (G.isQuietHour(at)) return fail('Planned slot falls in quiet hours (10 pm to 7 am).');
  const limit = (s.settings && s.settings.dailyLimit) || G.MAX_PER_DAY;
  const targetDay = G.dayKey(at);
  const flyingSameDay = s.videos.filter(x => x.status === 'posting' && x.plannedPublishAt && G.dayKey(new Date(x.plannedPublishAt)) === targetDay).length;
  if (flyingSameDay + G.postedOnDay(s.videos, at) >= limit) return fail('The daily limit of ' + limit + ' posts for that day is used up.');
  v.status = 'posting';
  v.postingAt = now.toISOString();
  v.plannedPublishAt = at.toISOString();
  note(s, 'Uploading video ' + v.id + ' to YouTube scheduled for ' + whenText(at.toISOString(), now) + '.', now);
  return { state: s, ok: true, message: 'Scheduling on YouTube.', publishAt: at.toISOString() };
}

/* Step 2: record what happened. Only a confirmed upload ever becomes "posted". */
function finishPost(state, id, result, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'posting') return { state: s, ok: false, message: 'That video is no longer uploading.' };
  if (result.ok) {
    v.status = 'posted'; v.postedAt = now.toISOString(); v.youtubeId = result.id; v.youtubeUrl = result.url; v.privacy = result.privacy;
    v.postingAt = null; v.plannedPublishAt = null;
    if (result.publishAt) {
      v.publishAt = result.publishAt;
      v.scheduledPublish = true;
      note(s, 'Video ' + v.id + ' scheduled on YouTube for ' + whenText(result.publishAt, now) + ': ' + result.url, now);
      return { state: s, ok: true, message: 'Scheduled on YouTube for ' + whenText(result.publishAt, now) + '.' };
    }
    note(s, 'Video ' + v.id + ' is on YouTube (' + result.privacy + '): ' + result.url, now);
    return { state: s, ok: true, message: 'Uploaded to YouTube as ' + result.privacy + '.' };
  }
  if (result.maybePosted) {
    v.status = 'uncertain';
    note(s, 'Video ' + v.id + ': ' + result.message + ' Check YouTube Studio before trying again.', now);
    return { state: s, ok: false, message: result.message + ' Check YouTube Studio before trying again.' };
  }
  v.status = 'awaiting'; v.postingAt = null; v.plannedPublishAt = null;
  note(s, 'Video ' + v.id + ' was not uploaded: ' + result.message, now);
  return { state: s, ok: false, message: result.message };
}

/* Updates live view/like/comment stats from YouTube Data API v3 videos.list. */
function applyStats(state, statsMap, now) {
  const s = clone(state);
  const map = statsMap || {};
  let updated = 0;
  const crossed = [];
  s.videos.forEach(v => {
    if (v.status !== 'posted' || !v.youtubeId || !map[v.youtubeId]) return;
    const prevViews = typeof v.views === 'number' ? v.views : 0;
    const st = map[v.youtubeId];
    v.views = Math.max(0, Number(st.views) || 0);
    v.likes = Math.max(0, Number(st.likes) || 0);
    v.comments = Math.max(0, Number(st.comments) || 0);
    v.statsAt = now.toISOString();
    if (st.privacy && v.privacy === 'scheduled' && st.privacy === 'public') {
      v.privacy = 'public';
    }
    MILESTONES.forEach(m => {
      if (prevViews < m && v.views >= m) crossed.push('Video ' + v.id + ' hit ' + m.toLocaleString('en-US') + ' views!');
    });
    updated++;
  });
  s.lastStatsSyncAt = now.toISOString();
  if (updated) {
    note(s, 'Synced YouTube stats for ' + updated + (updated === 1 ? ' video.' : ' videos.') + (crossed.length ? ' ' + crossed.join(' ') : ''), now);
  }
  return { state: s, updated, crossed };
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
  SLOT_HOURS, VALID_KINDS, emptyState, normalize, gateCtx, tick, applyAct, applyResearch, applyScript, applyTitle, applySeo, applyShorts, applyStats,
  pickSlot, findVideo, inQueue, note, claimPost, claimScheduledPost, finishPost, markCall, applyCallDecision, markRing, applyRingDecision
};
