/* The factory's rules, as pure functions over the state document.
   Nothing here touches the network or the clock: the caller passes `now`.
   The upload gates themselves live in ../gates.js and are reused as they are. */
'use strict';
const G = require('../gates.js');
const { _internals } = require('../agents/agents.js');
const ytTools = require('../yt-tools.js');
const ring = require('./ring.js');

const SLOT_HOURS = [9, 12, 15, 19, 21];
const SHORTS_SLOT_HOURS = [9, 12, 15, 18, 21];
const VIDEO_SLOT_HOURS = [12, 19, 21];
const MAX_TOPICS = 30;
const MAX_LOG = 40;
const STALE_POST_MS = 15 * 60000;
const MILESTONES = [1000, 10000, 100000, 500000, 1000000];

function clone(x) { return JSON.parse(JSON.stringify(x)); }

function defaultVoice() {
  return { audience: '', tone: '', avoid: '', keep: '', noClaim: '', format: '' };
}

function cleanFormat(f) { return f === 'video' ? 'video' : 'short'; }
function cleanDailyLimit(n) {
  const x = Math.round(Number(n));
  if (!Number.isInteger(x)) return G.MAX_PER_DAY;
  return Math.min(Math.max(x, 1), G.HARD_MAX_PER_DAY);
}
function cleanViewTarget(n) {
  const x = Math.round(Number(n));
  if (!Number.isFinite(x) || x < 1000) return ytTools.DEFAULT_VIEW_TARGET;
  return Math.min(x, 100000000);
}
function cleanMinReadiness(n) {
  const x = Math.round(Number(n));
  if (!Number.isFinite(x) || x < 0) return 0;
  return Math.min(x, 100);
}
function cleanCategory(c) {
  const s = String(c || '').trim();
  return /^\d{1,2}$/.test(s) ? s : '28';
}
function cleanHttpsOrEmpty(u) {
  const s = text(u, 500);
  if (!s) return '';
  return /^https:\/\/[^\s]+$/i.test(s) ? s : null;
}
function formatLabel(v) { return (v && v.format === 'video') ? 'Video' : 'Short'; }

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
      dailyLimit: G.MAX_PER_DAY,
      viewTarget: ytTools.DEFAULT_VIEW_TARGET,
      minReadiness: 0,
      defaultCategory: '28',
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
  s.settings.dailyLimit = cleanDailyLimit(s.settings.dailyLimit);
  s.settings.viewTarget = cleanViewTarget(s.settings.viewTarget);
  s.settings.minReadiness = cleanMinReadiness(s.settings.minReadiness);
  s.settings.defaultCategory = cleanCategory(s.settings.defaultCategory);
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

/* The next planned posting time at least 30 minutes away, never in quiet hours.
   When videos/settings are passed, skips days at dailyLimit and already-booked slots. */
function pickSlot(now, format, settings, videos) {
  const floor = now.getTime() + 30 * 60000;
  const hours = format === 'video' ? VIDEO_SLOT_HOURS : format === 'short' ? SHORTS_SLOT_HOURS : SLOT_HOURS;
  const limit = settings ? cleanDailyLimit(settings.dailyLimit) : G.HARD_MAX_PER_DAY;
  const list = Array.isArray(videos) ? videos : [];

  for (let d = 0; d < 14; d++) {
    const dayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + d, 12, 0, 0, 0);
    if (list.length) {
      const key = G.dayKey(dayDate);
      const bookedCount = list.filter(v => {
        if (!v || v.status === 'stopped') return false;
        const t = v.postedAt || v.publishAt || (v.status === 'awaiting' && v.stage === 'edited' ? v.scheduledAt : null);
        return t && G.dayKey(new Date(t)) === key;
      }).length;
      if (bookedCount >= limit) continue;
    }
    for (const h of hours) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate() + d, h, 0, 0, 0);
      if (c.getTime() < floor) continue;
      if (G.isQuietHour(c)) continue;
      if (list.length) {
        const clash = list.some(v => {
          if (!v || v.status === 'stopped' || v.status === 'posted') return false;
          const t = v.publishAt || v.scheduledAt;
          return t && Math.abs(new Date(t).getTime() - c.getTime()) < 30 * 60000;
        });
        if (clash) continue;
      }
      return c;
    }
  }
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hours[0], 0, 0, 0);
}

function whenText(iso, now) {
  const d = new Date(iso);
  return G.dayWord(d, now) + ' at ' + G.clock(d);
}

/* Runs on every state request. Moves missed slots, promotes scheduled uploads once live,
   notes due call-backs, notes videos that have passed all five gates. Never marks an
   un-uploaded video as posted. */
function tick(state, now, opts) {
  const o = opts || {};
  const s = clone(state);
  let changed = false;
  const maxPerDay = cleanDailyLimit(s.settings && s.settings.dailyLimit);

  // An upload that started but never reported back is not retried by itself: it may have gone up.
  s.videos.forEach(v => {
    if (v.status === 'posting' && now.getTime() - new Date(v.postingAt || 0).getTime() > STALE_POST_MS) {
      v.status = 'uncertain';
      note(s, formatLabel(v) + ' ' + v.id + ' started uploading but never confirmed. Check YouTube Studio before trying again.', now);
      changed = true;
    }
    if (v.status === 'scheduled' && v.publishAt && now.getTime() >= new Date(v.publishAt).getTime()) {
      v.status = 'posted';
      if (!v.postedAt) v.postedAt = v.publishAt;
      note(s, formatLabel(v) + ' ' + v.id + ' is now live on YouTube' + (v.youtubeUrl ? ': ' + v.youtubeUrl : '.'), now);
      changed = true;
    }
  });
  const ctx = () => ({ now, paused: s.paused, videos: s.videos, maxPerDay });

  s.videos = s.videos.map(v => {
    if (!inQueue(v)) return v;
    const r = G.rollSlot(v, now);
    if (r !== v) {
      changed = true;
      note(s, formatLabel(v) + ' ' + v.id + ' moved to ' + whenText(r.scheduledAt, now) + '.', now);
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
    const se = (s.settings && s.settings.autoSchedule !== false) ? G.evaluateSchedule(v, ctx()) : e;
    const isReady = e.ready || se.ready;
    if (isReady && !v.readyNoted) {
      v.readyNoted = true;
      note(s, formatLabel(v) + ' ' + v.id + ' has passed all five gates. ' +
        (o.upload ? (s.settings.autopilot ? (se.mode === 'schedule' ? 'Ready to schedule on YouTube automatically.' : 'Ready to upload automatically.') : 'Tap Post now to upload it.') : 'YouTube upload is not connected yet, so it was not posted.'), now);
      changed = true;
    } else if (!isReady && v.readyNoted) {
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
    const format = cleanFormat(act.format);
    const id = s.nextId++;
    s.videos.push({
      id, title: t.title, kind: 'general', format, stage: 'idea', status: 'awaiting',
      caption: '', file: '', fileVersion: 0, thumbnailUrl: '', categoryId: cleanCategory(s.settings.defaultCategory),
      ok: 'no', okMark: null, scheduledAt: null, postedAt: null, publishAt: null, callbackAt: null,
      topicId: t.id, sourceText: t.sourceText || '', urls: t.urls || []
    });
    const msg = (format === 'video' ? 'Long-form video' : 'Short') + ' idea added: ' + t.title + ' (#' + id + ').';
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
    if (act.thumbnailUrl !== undefined) {
      const cleanedThumb = cleanHttpsOrEmpty(act.thumbnailUrl);
      if (cleanedThumb === null) return fail('Thumbnail link must start with https://');
      v.thumbnailUrl = cleanedThumb;
    }
    if (act.format !== undefined) v.format = cleanFormat(act.format);
    v.file = file;
    v.fileVersion = (v.fileVersion || 0) + 1;
    v.autoCalledVersion = null;
    v.callbackDue = false;
    const first = v.stage !== 'edited';
    v.stage = 'edited';
    if (first || !v.scheduledAt) v.scheduledAt = pickSlot(now, cleanFormat(v.format), s.settings, s.videos).toISOString();
    const msg = first
      ? formatLabel(v) + ' ' + v.id + ' is ready for your OK. Planned ' + whenText(v.scheduledAt, now) + '.'
      : 'New file for ' + formatLabel(v).toLowerCase() + ' ' + v.id + '.' + (v.ok === 'yes' ? ' Your earlier OK no longer counts.' : '');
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
      const cleanedThumb = cleanHttpsOrEmpty(act.thumbnailUrl);
      if (cleanedThumb === null) return fail('Thumbnail link must start with https://');
      v.thumbnailUrl = cleanedThumb;
    }
    if (act.tags !== undefined) {
      const list = Array.isArray(act.tags)
        ? act.tags
        : String(act.tags || '').split(',');
      v.tags = [...new Set(list.map(t => text(t, 30)).filter(Boolean))].slice(0, 15);
    }
    note(s, 'SEO metadata updated for ' + formatLabel(v).toLowerCase() + ' ' + v.id + '.', now);
    return { state: s, ok: true, message: 'SEO details saved.' };
  }

  if (act.type === 'pipeline_settings') {
    if (act.dailyLimit !== undefined) s.settings.dailyLimit = cleanDailyLimit(act.dailyLimit);
    if (act.viewTarget !== undefined) s.settings.viewTarget = cleanViewTarget(act.viewTarget);
    if (act.autoSchedule !== undefined) s.settings.autoSchedule = !!act.autoSchedule;
    if (act.minReadiness !== undefined) s.settings.minReadiness = cleanMinReadiness(act.minReadiness);
    if (act.defaultCategory !== undefined) s.settings.defaultCategory = cleanCategory(act.defaultCategory);
    const msg = 'Pipeline settings saved (' + s.settings.dailyLimit + '/day max, target ' + s.settings.viewTarget.toLocaleString('en-IN') + ' views, ' +
      (s.settings.autoSchedule ? 'native YouTube scheduling ON' : 'slot-time upload only') + ').';
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'format') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    if (act.format !== undefined) {
      v.format = cleanFormat(act.format);
      if (v.stage === 'edited') {
        v.scheduledAt = pickSlot(now, v.format, s.settings, s.videos.filter(x => x.id !== v.id)).toISOString();
      }
    }
    if (act.categoryId !== undefined) v.categoryId = cleanCategory(act.categoryId);
    if (act.thumbnailUrl !== undefined) {
      const cleanedThumb = cleanHttpsOrEmpty(act.thumbnailUrl);
      if (cleanedThumb === null) return fail('Thumbnail link must start with https://');
      v.thumbnailUrl = cleanedThumb;
    }
    if (act.scheduledAt) {
      const d = new Date(act.scheduledAt);
      if (isNaN(d.getTime())) return fail('Pick a valid date and time.');
      if (G.isQuietHour(d)) return fail('That time falls inside quiet hours (10 pm to 7 am IST).');
      v.scheduledAt = d.toISOString();
    }
    const msg = formatLabel(v) + ' ' + v.id + ' updated' + (v.scheduledAt ? ' (planned ' + whenText(v.scheduledAt, now) + ').' : '.');
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'new_video') {
    const title = text(act.title, 100);
    if (!title) return fail('Enter a title for the Short or video.');
    const format = cleanFormat(act.format);
    const scriptText = text(act.script, 6000);
    const caption = text(act.caption, 2000) || (format === 'short' ? title + ' #Shorts' : title);
    const file = text(act.file, 500);
    let thumbnailUrl = '';
    if (act.thumbnailUrl) {
      const ct = cleanHttpsOrEmpty(act.thumbnailUrl);
      if (ct === null) return fail('Thumbnail link must start with https://');
      thumbnailUrl = ct;
    }
    const sourceText = text(act.sourceText, 3000) || scriptText || title;
    const rawTags = Array.isArray(act.tags) ? act.tags : String(act.tags || '').split(',');
    let tags = [...new Set(rawTags.map(t => text(t, 30)).filter(Boolean))].slice(0, 15);
    if (format === 'short' && !tags.some(t => /^shorts?$/i.test(t))) {
      if (tags.length >= 15) tags = tags.slice(0, 14);
      tags.push('Shorts');
    }
    const id = s.nextId++;
    const stage = file ? 'edited' : (scriptText ? 'script' : 'idea');
    const scheduledAt = stage === 'edited' ? pickSlot(now, format, s.settings, s.videos).toISOString() : null;
    const hookScores = scriptText ? ytTools.scoreHooks([title]) : [];
    const descBase = text(act.description, 5000) || caption;
    const description = format === 'short' && !/(^|[\s,(])#shorts?\b/i.test(title + ' ' + descBase)
      ? (descBase + '\n\n#Shorts').trim() : descBase;
    s.videos.push({
      id, title, kind: 'general', format, stage, status: 'awaiting',
      hooks: hookScores.length ? [title] : [], hookScores,
      script: scriptText, caption, description, tags,
      file, fileVersion: file ? 1 : 0, thumbnailUrl,
      categoryId: cleanCategory(act.categoryId || s.settings.defaultCategory),
      ok: 'no', okMark: null, scheduledAt, postedAt: null, publishAt: null, callbackAt: null,
      sourceText, urls: []
    });
    const msg = formatLabel({ format }) + ' #' + id + ' added' + (stage === 'edited' ? ' and queued for approval.' : ' to Scripts.');
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'promote_short') {
    const parent = findVideo(s, Number(act.id));
    if (!parent) return fail('There is no video ' + act.id + '.');
    const idx = Number(act.index);
    const sh = parent.shorts && parent.shorts[idx];
    if (!sh) return fail('That extracted Short was not found.');
    if (sh.promotedId) return fail('That Short is already queued as #' + sh.promotedId + '.');
    const id = s.nextId++;
    const title = text(sh.hook, 100);
    const caption = text(sh.hook + ' #Shorts', 300);
    const description = text(sh.hook + '\n\n' + (sh.script || '').replace(/\[ON SCREEN:[^\]]*\]/gi, '').trim() + '\n\n#Shorts', 5000);
    const tags = ['Shorts'].concat((parent.tags || []).filter(t => !/^shorts?$/i.test(t))).slice(0, 15);
    const hs = sh.hookScore || ytTools.scoreHook(sh.hook);
    s.videos.push({
      id, title, kind: parent.kind || 'general', format: 'short', stage: 'script', status: 'awaiting',
      parentVideoId: parent.id,
      hooks: [sh.hook], hookScores: [hs],
      script: text(sh.script, 4000), caption, description,
      thumbText: text(sh.thumbText, 60), tags,
      file: '', fileVersion: 0, thumbnailUrl: '',
      categoryId: cleanCategory(parent.categoryId || s.settings.defaultCategory),
      ok: 'no', okMark: null, scheduledAt: null, postedAt: null, publishAt: null, callbackAt: null,
      sourceText: text(parent.sourceText || sh.script, 3000), urls: parent.urls || []
    });
    sh.promotedId = id;
    const msg = 'Extracted Short promoted to #' + id + '. Paste its 9:16 .mp4 link to queue for auto-posting.';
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
function claimPost(state, id, now, opts) {
  const o = opts || {};
  const s = clone(state);
  const fail = message => ({ state: s, ok: false, message });
  const v = findVideo(s, id);
  if (!v) return fail('There is no video ' + id + '.');
  if (v.status === 'posting') return fail('Video ' + v.id + ' is already uploading.');
  if (v.status === 'uncertain') return fail('Video ' + v.id + ' may already be on YouTube. Check YouTube Studio first.');
  if (v.status === 'scheduled') return fail(formatLabel(v) + ' ' + v.id + ' is already scheduled on YouTube.');
  if (v.status !== 'awaiting' || v.stage !== 'edited') return fail('Video ' + v.id + ' is not ready to post.');
  const maxPerDay = cleanDailyLimit(s.settings && s.settings.dailyLimit);
  const ctx = { now, paused: s.paused, videos: s.videos, maxPerDay };
  const flying = s.videos.filter(x => x.status === 'posting').length;

  let evalRes = G.evaluate(v, ctx);
  let publishAt = null;
  if (!evalRes.ready && o.allowSchedule) {
    const schedRes = G.evaluateSchedule(v, ctx);
    if (schedRes.ready && schedRes.mode === 'schedule') {
      evalRes = schedRes;
      publishAt = schedRes.publishAt;
    }
  }
  const targetDay = publishAt ? new Date(publishAt) : now;
  const usedDay = G.countForDay(s.videos, targetDay);
  if (publishAt ? usedDay >= maxPerDay : flying + usedDay >= maxPerDay) {
    return fail('The daily limit of ' + maxPerDay + ' posts is used up.');
  }
  if (!evalRes.ready) {
    return fail('Not yet: ' + evalRes.blockers.map(b => b.label.toLowerCase() + ' (' + b.detail.toLowerCase() + ')').join('; ') + '.');
  }
  const minReadiness = cleanMinReadiness(s.settings && s.settings.minReadiness);
  if (minReadiness > 0 && !o.bypassReadiness) {
    const rd = ytTools.checkReadiness(v, { targetViews: s.settings && s.settings.viewTarget });
    if (rd.score < minReadiness) {
      return fail('1M-view readiness is ' + rd.score + '/100 (minimum ' + minReadiness + '). Fix: ' + (rd.fixes[0] || 'improve hook, title, or SEO.'));
    }
  }
  v.status = 'posting';
  v.postingAt = now.toISOString();
  v.pendingPublishAt = publishAt;
  note(s, (publishAt ? 'Scheduling ' : 'Uploading ') + formatLabel(v).toLowerCase() + ' ' + v.id + ' on YouTube' + (publishAt ? ' for ' + whenText(publishAt, now) : '') + '.', now);
  return { state: s, ok: true, message: publishAt ? 'Scheduling on YouTube.' : 'Uploading.', publishAt };
}

/* Step 2: record what happened. Only a confirmed upload ever becomes "posted" or "scheduled". */
function finishPost(state, id, result, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'posting') return { state: s, ok: false, message: 'That video is no longer uploading.' };
  if (result.ok) {
    v.youtubeId = result.id;
    v.youtubeUrl = result.url;
    v.privacy = result.privacy;
    v.pendingPublishAt = null;
    if (result.thumbWarning) v.thumbWarning = String(result.thumbWarning).slice(0, 160);
    else delete v.thumbWarning;
    const warnSuffix = result.thumbWarning ? ' (Thumbnail skipped: ' + result.thumbWarning + ')' : '';
    if (result.publishAt) {
      v.status = 'scheduled';
      v.publishAt = result.publishAt;
      note(s, formatLabel(v) + ' ' + v.id + ' scheduled on YouTube for ' + whenText(result.publishAt, now) + ': ' + result.url + warnSuffix, now);
      return { state: s, ok: true, message: formatLabel(v) + ' scheduled on YouTube for ' + whenText(result.publishAt, now) + '.' + warnSuffix };
    }
    v.status = 'posted';
    v.postedAt = now.toISOString();
    v.publishAt = null;
    note(s, formatLabel(v) + ' ' + v.id + ' is on YouTube (' + result.privacy + '): ' + result.url + warnSuffix, now);
    return { state: s, ok: true, message: 'Uploaded to YouTube as ' + result.privacy + '.' + warnSuffix };
  }
  if (result.maybePosted) {
    v.status = 'uncertain';
    v.pendingPublishAt = null;
    note(s, formatLabel(v) + ' ' + v.id + ': ' + result.message + ' Check YouTube Studio before trying again.', now);
    return { state: s, ok: false, message: result.message + ' Check YouTube Studio before trying again.' };
  }
  v.status = 'awaiting'; v.postingAt = null; v.pendingPublishAt = null;
  note(s, formatLabel(v) + ' ' + v.id + ' was not uploaded: ' + result.message, now);
  return { state: s, ok: false, message: result.message };
}

/* Updates live view, like, comment, duration, and privacy stats synced from YouTube Data API v3. */
function applyStats(state, statsMap, now) {
  const s = clone(state);
  const map = statsMap || {};
  let updated = 0;
  let milestones = 0;
  s.videos.forEach(v => {
    if (!v || !v.youtubeId || !map[v.youtubeId]) return;
    const st = map[v.youtubeId];
    v.views = Number.isFinite(st.views) ? Math.max(0, Math.round(st.views)) : (v.views || 0);
    v.likes = Number.isFinite(st.likes) ? Math.max(0, Math.round(st.likes)) : (v.likes || 0);
    v.comments = Number.isFinite(st.comments) ? Math.max(0, Math.round(st.comments)) : (v.comments || 0);
    if (st.privacy) v.privacy = st.privacy;
    if (Number.isFinite(st.durationSec)) v.durationSec = st.durationSec;
    v.statsAt = now.toISOString();
    if (v.status === 'scheduled' && (st.privacy === 'public' || (v.publishAt && now.getTime() >= new Date(v.publishAt).getTime()))) {
      v.status = 'posted';
      if (!v.postedAt) v.postedAt = st.publishedAt || v.publishAt || now.toISOString();
      note(s, formatLabel(v) + ' ' + v.id + ' is now live on YouTube: ' + (v.youtubeUrl || ''), now);
    }
    const prevMs = Number(v.milestoneNoted || 0);
    let hit = 0;
    MILESTONES.forEach(m => { if (v.views >= m) hit = m; });
    if (hit > prevMs) {
      v.milestoneNoted = hit;
      milestones++;
      const label = hit >= 1000000 ? '1M' : hit >= 1000 ? (hit / 1000) + 'K' : String(hit);
      note(s, 'Milestone: ' + formatLabel(v) + ' #' + v.id + ' passed ' + label + ' views!', now);
    }
    updated++;
  });
  if (updated > 0) {
    note(s, 'Synced live YouTube stats for ' + updated + (updated === 1 ? ' video.' : ' videos.'), now);
  }
  return { state: s, updated, milestones };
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
  SLOT_HOURS, SHORTS_SLOT_HOURS, VIDEO_SLOT_HOURS,
  emptyState, normalize, tick, applyAct, applyResearch, applyScript, applyTitle, applySeo, applyShorts,
  applyStats, pickSlot, findVideo, inQueue, note, claimPost, finishPost, markCall, applyCallDecision, markRing, applyRingDecision
};
