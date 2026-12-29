/* The factory's rules, as pure functions over the state document.
   Nothing here touches the network or the clock: the caller passes `now`.
   The upload gates themselves live in ../gates.js and are reused as they are. */
'use strict';
const G = require('../gates.js');
const { _internals } = require('../agents/agents.js');
const ytTools = require('../yt-tools.js');
const ring = require('./ring.js');

const SLOT_HOURS = [9, 12, 15, 19, 21];
const SHORT_SLOT_HOURS = [9, 13, 18, 21];
const VIDEO_SLOT_HOURS = [12, 19];
const MAX_TOPICS = 30;
const MAX_LOG = 40;
const STALE_POST_MS = 15 * 60000;
const MILESTONES = [1000000, 100000, 10000];

function clone(x) { return JSON.parse(JSON.stringify(x)); }
function clampInt(val, min, max, fallback) {
  const n = Math.round(Number(val));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
function formatOf(v) { return ytTools.normalizeFormat(v && v.format); }

function defaultVoice() {
  return { audience: '', tone: '', avoid: '', keep: '', noClaim: '', format: '' };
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
      autoScheduleYoutube: true,
      maxVideosPerDay: 2,
      maxShortsPerDay: 3,
      viewTarget: 1000000,
      minViralScore: 0,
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
  s.settings.autoScheduleYoutube = s.settings.autoScheduleYoutube !== false;
  s.settings.maxVideosPerDay = clampInt(s.settings.maxVideosPerDay, 1, 5, 2);
  s.settings.maxShortsPerDay = clampInt(s.settings.maxShortsPerDay, 1, 6, 3);
  s.settings.viewTarget = clampInt(s.settings.viewTarget, 1000, 100000000, 1000000);
  s.settings.minViralScore = clampInt(s.settings.minViralScore, 0, 95, 0);
  s.settings.ringTopic = ring.cleanTopic(s.settings.ringTopic);
  s.settings.voice = Object.assign(defaultVoice(), s.settings.voice || {});
  s.videos = s.videos.map(v => Object.assign({}, v, { format: formatOf(v) }));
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

function dailyLimitFor(state, format) {
  const st = (state && state.settings) || {};
  return format === 'short' ? clampInt(st.maxShortsPerDay, 1, 6, 3) : clampInt(st.maxVideosPerDay, 1, 5, 2);
}

function usedTodayForFormat(videos, targetDate, format) {
  const key = G.dayKey(targetDate);
  let n = 0;
  (videos || []).forEach(v => {
    if (formatOf(v) !== format) return;
    if (v.status === 'posted' && v.postedAt && G.dayKey(new Date(v.postedAt)) === key) n++;
    else if (v.status === 'scheduled' && (v.publishAt || v.scheduledAt) && G.dayKey(new Date(v.publishAt || v.scheduledAt)) === key) n++;
    else if (v.status === 'posting' && (v.targetPublishAt || v.postingAt) && G.dayKey(new Date(v.targetPublishAt || v.postingAt)) === key) n++;
  });
  return n;
}

function gateCtx(state, video, now) {
  const fmt = formatOf(video);
  return {
    now,
    paused: state.paused,
    videos: state.videos,
    format: fmt,
    usedToday: usedTodayForFormat(state.videos, now, fmt),
    maxPerDay: dailyLimitFor(state, fmt)
  };
}

/* The next planned posting time at least 30 minutes away, never in quiet hours.
   When format is given, uses peak slots for Shorts vs Videos and skips occupied slots. */
function pickSlot(now, format, existingVideos) {
  const floor = now.getTime() + 30 * 60000;
  const hours = format === 'short' ? SHORT_SLOT_HOURS : format === 'video' ? VIDEO_SLOT_HOURS : SLOT_HOURS;
  const taken = new Set();
  if (format && Array.isArray(existingVideos)) {
    existingVideos.forEach(v => {
      if (formatOf(v) !== format) return;
      if (v.status !== 'awaiting' && v.status !== 'scheduled' && v.status !== 'posting') return;
      const t = v.publishAt || v.scheduledAt;
      if (t) {
        const d = new Date(t);
        if (!isNaN(d.getTime())) taken.add(G.dayKey(d) + '@' + d.getHours());
      }
    });
  }
  for (let dayOffset = 0; dayOffset < 14; dayOffset++) {
    for (const h of hours) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, h, 0, 0, 0);
      if (c.getTime() < floor) continue;
      if (G.isQuietHour(c)) continue;
      if (!taken.has(G.dayKey(c) + '@' + h)) return c;
    }
  }
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hours[0], 0, 0, 0);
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

  s.videos = s.videos.map(v => {
    if (!inQueue(v)) return v;
    const r = G.rollSlot(v, now);
    if (r !== v) {
      changed = true;
      note(s, (formatOf(v) === 'short' ? 'Short ' : 'Video ') + v.id + ' moved to ' + whenText(r.scheduledAt, now) + '.', now);
    }
    return r;
  });

  s.videos.forEach(v => {
    if (!inQueue(v)) return;
    const label = formatOf(v) === 'short' ? 'Short ' : 'Video ';
    if (v.callbackAt && now.getTime() >= new Date(v.callbackAt).getTime() && v.ok !== 'yes') {
      note(s, 'Call-back due for ' + label.toLowerCase() + v.id + (o.calls ? '. Tap Call me, or approve it here.' : '. Voice calls are not set up yet, so approve it here.'), now);
      v.callbackAt = null;
      v.callbackDue = true;
      changed = true;
    }
    const e = G.evaluate(v, gateCtx(s, v, now));
    if (e.ready && !v.readyNoted) {
      v.readyNoted = true;
      note(s, label + v.id + ' has passed all five gates. ' + (o.upload ? (s.settings.autopilot ? 'Ready to upload automatically.' : 'Tap Post now to upload it.') : 'YouTube upload is not connected yet, so it was not posted.'), now);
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
    const format = ytTools.normalizeFormat(act.format);
    const id = s.nextId++;
    s.videos.push({
      id, title: t.title, format, kind: format === 'short' ? 'short' : 'general', stage: 'idea', status: 'awaiting',
      caption: '', file: '', fileVersion: 0, ok: 'no', okMark: null,
      scheduledAt: null, postedAt: null, callbackAt: null,
      topicId: t.id, sourceText: t.sourceText || '', urls: t.urls || []
    });
    const msg = (format === 'short' ? 'Short idea' : 'Idea') + ' added: ' + t.title + ' (' + format + ' ' + id + ').';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'create_item') {
    const format = ytTools.normalizeFormat(act.format);
    const title = text(act.title, 100);
    if (!title) return fail('Enter a title first.');
    const caption = text(act.caption, 2000) || title;
    const script = text(act.script, 6000);
    const rawDesc = text(act.description, 5000) || caption;
    const description = format === 'short' ? ytTools.ensureShortsTag(rawDesc, 5000) : rawDesc;
    const thumbText = text(act.thumbText, 60);
    const tagList = Array.isArray(act.tags) ? act.tags : String(act.tags || '').split(',');
    const tags = [...new Set(tagList.map(t => text(t, 30)).filter(Boolean))].slice(0, 15);
    if (format === 'short' && !tags.some(t => /^#?shorts$/i.test(t)) && tags.length < 15) tags.push('shorts');
    const file = text(act.file, 500);
    const hasFile = !!file;
    let scheduledAt = null;
    if (hasFile) {
      const requested = act.scheduledAt ? new Date(act.scheduledAt) : null;
      if (requested && !isNaN(requested.getTime()) && requested.getTime() >= now.getTime() + 5 * 60000 && !G.isQuietHour(requested)) {
        scheduledAt = requested.toISOString();
      } else {
        scheduledAt = pickSlot(now, format, s.videos).toISOString();
      }
    }
    const id = s.nextId++;
    const label = format === 'short' ? 'Short ' : 'Video ';
    s.videos.push({
      id,
      title,
      titleOptions: [title],
      format,
      kind: format === 'short' ? 'short' : 'general',
      stage: hasFile ? 'edited' : (script ? 'script' : 'idea'),
      status: 'awaiting',
      manual: true,
      script,
      caption,
      description,
      thumbText,
      thumbnail: text(act.thumbnail, 200),
      tags,
      file,
      fileVersion: hasFile ? 1 : 0,
      ok: 'no',
      okMark: null,
      scheduledAt,
      postedAt: null,
      callbackAt: null,
      sourceText: text(act.sourceText, 3000),
      urls: []
    });
    const msg = hasFile
      ? label + id + ' added and ready for your OK. Planned ' + whenText(scheduledAt, now) + '.'
      : label + id + ' added to Scripts.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'promote_short') {
    const out = promoteShorts(s, Number(act.id), act.index, now);
    return out;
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
    if (first || !v.scheduledAt) v.scheduledAt = pickSlot(now, formatOf(v), s.videos).toISOString();
    const label = formatOf(v) === 'short' ? 'Short ' : 'Video ';
    const msg = first
      ? label + v.id + ' is ready for your OK. Planned ' + whenText(v.scheduledAt, now) + '.'
      : 'New file for ' + label.toLowerCase() + v.id + '.' + (v.ok === 'yes' ? ' Your earlier OK no longer counts.' : '');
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

  if (act.type === 'target_settings') {
    if (act.maxVideosPerDay !== undefined) s.settings.maxVideosPerDay = clampInt(act.maxVideosPerDay, 1, 5, 2);
    if (act.maxShortsPerDay !== undefined) s.settings.maxShortsPerDay = clampInt(act.maxShortsPerDay, 1, 6, 3);
    if (act.autoScheduleYoutube !== undefined) s.settings.autoScheduleYoutube = !!act.autoScheduleYoutube;
    if (act.viewTarget !== undefined) s.settings.viewTarget = clampInt(act.viewTarget, 1000, 100000000, 1000000);
    if (act.minViralScore !== undefined) s.settings.minViralScore = clampInt(act.minViralScore, 0, 95, 0);
    const msg = 'Target saved: ' + s.settings.maxShortsPerDay + ' Shorts/day, ' + s.settings.maxVideosPerDay + ' videos/day, ' +
      s.settings.viewTarget.toLocaleString('en-IN') + ' view goal' + (s.settings.autoScheduleYoutube ? ', YouTube publishAt ON.' : '.');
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

function promoteShorts(state, parentId, index, now) {
  const s = clone(state);
  const fail = message => ({ state: s, ok: false, message, createdIds: [] });
  const parent = findVideo(s, parentId);
  if (!parent) return fail('There is no video ' + parentId + '.');
  if (!Array.isArray(parent.shorts) || !parent.shorts.length) return fail('Extract Shorts from this video first.');
  const indices = index === 'all'
    ? parent.shorts.map((_, i) => i)
    : [Number(index)];
  const createdIds = [];
  indices.forEach(i => {
    const sh = parent.shorts[i];
    if (!sh || sh.promotedVideoId) return;
    const id = s.nextId++;
    const title = text(sh.hook, 100) || (text(parent.title, 85) + ' #Shorts');
    const caption = text(sh.hook, 280);
    const desc = ytTools.ensureShortsTag(
      (caption ? caption + '\n\n' : '') + 'From: ' + text(parent.title, 100),
      5000
    );
    const baseTags = Array.isArray(parent.tags) ? parent.tags.slice(0, 12) : [];
    if (!baseTags.some(t => /^#?shorts$/i.test(t))) baseTags.push('shorts');
    const hookScore = sh.hookScore || ytTools.scoreHook(sh.hook || title);
    s.videos.push({
      id,
      parentId: parent.id,
      format: 'short',
      kind: 'short',
      title,
      titleOptions: [title],
      hooks: [text(sh.hook, 200)],
      hookScores: [hookScore],
      script: text(sh.script, 4000),
      caption,
      description: desc,
      thumbText: text(sh.thumbText, 40),
      thumbnail: 'Vertical 9:16 frame with bold 1-3 word text: ' + text(sh.thumbText, 40),
      tags: [...new Set(baseTags.map(t => text(t, 30)).filter(Boolean))].slice(0, 15),
      stage: 'script',
      status: 'awaiting',
      file: '',
      fileVersion: 0,
      ok: 'no',
      okMark: null,
      scheduledAt: null,
      postedAt: null,
      callbackAt: null,
      sourceText: parent.sourceText || '',
      urls: Array.isArray(parent.urls) ? parent.urls.slice() : []
    });
    sh.promotedVideoId = id;
    createdIds.push(id);
  });
  if (!createdIds.length) return fail('All extracted Shorts from video ' + parent.id + ' are already queued.');
  const msg = 'Queued ' + createdIds.length + ' Short' + (createdIds.length === 1 ? '' : 's') + ' from video ' + parent.id + '. Attach vertical .mp4 file(s) to send for approval.';
  note(s, msg, now);
  return { state: s, ok: true, message: msg, createdIds };
}

function applyStats(state, statsMap, now) {
  const s = clone(state);
  const map = statsMap || {};
  let updated = 0;
  let totalViews = 0;
  let publishedNow = 0;
  s.videos.forEach(v => {
    if ((v.status !== 'posted' && v.status !== 'scheduled') || !v.youtubeId) return;
    const st = map[v.youtubeId];
    if (!st) return;
    const prevViews = typeof v.views === 'number' ? v.views : 0;
    v.views = Math.max(0, Number(st.views) || 0);
    v.likes = Math.max(0, Number(st.likes) || 0);
    v.comments = Math.max(0, Number(st.comments) || 0);
    if (st.privacy) v.privacy = st.privacy;
    v.statsAt = now.toISOString();
    totalViews += v.views;
    updated++;
    if (v.status === 'scheduled') {
      const pubAt = v.publishAt || st.publishAt || v.scheduledAt;
      if (st.privacy === 'public' || (pubAt && now.getTime() >= new Date(pubAt).getTime())) {
        v.status = 'posted';
        v.postedAt = pubAt || now.toISOString();
        publishedNow++;
        note(s, (formatOf(v) === 'short' ? 'Short ' : 'Video ') + v.id + ' is now live on YouTube: ' + (v.youtubeUrl || ''), now);
      }
    }
    const label = formatOf(v) === 'short' ? 'Short ' : 'Video ';
    for (const m of MILESTONES) {
      if (v.views >= m && prevViews < m && !(v.milestonesHit || []).includes(m)) {
        v.milestonesHit = (v.milestonesHit || []).concat(m);
        note(s, 'Milestone! ' + label + v.id + ' crossed ' + m.toLocaleString('en-IN') + ' views!', now);
        break;
      }
    }
  });
  s.lastStatsSyncAt = now.toISOString();
  if (updated > 0) {
    note(s, 'Synced live YouTube stats for ' + updated + ' item' + (updated === 1 ? '' : 's') + ' (' + totalViews.toLocaleString('en-IN') + ' total views).', now);
  }
  return { state: s, updated, totalViews, publishedNow };
}

/* ---------- posting ---------- */

/* Step 1 of an upload: check the five gates again, here on the server, then mark the video as
   uploading so a second tap or a second device cannot start another copy.
   When opts.schedule is true, allows a future scheduledAt (uploading privately with YouTube publishAt). */
function claimPost(state, id, now, opts) {
  const o = opts || {};
  const s = clone(state);
  const fail = message => ({ state: s, ok: false, message });
  const v = findVideo(s, id);
  if (!v) return fail('There is no video ' + id + '.');
  const fmt = formatOf(v);
  const label = fmt === 'short' ? 'Short ' : 'Video ';
  if (v.status === 'posting') return fail(label + v.id + ' is already uploading.');
  if (v.status === 'scheduled') return fail(label + v.id + ' is already scheduled on YouTube.');
  if (v.status === 'uncertain') return fail(label + v.id + ' may already be on YouTube. Check YouTube Studio first.');
  if (v.status !== 'awaiting' || v.stage !== 'edited') return fail(label + v.id + ' is not ready to post.');

  const limit = dailyLimitFor(s, fmt);
  const wantSchedule = !!o.schedule;
  const schedDate = v.scheduledAt ? new Date(v.scheduledAt) : null;
  const isFuture = !!(schedDate && !isNaN(schedDate.getTime()) && schedDate.getTime() > now.getTime() + 60000);
  const targetDay = (wantSchedule && isFuture) ? schedDate : now;
  const used = usedTodayForFormat(s.videos, targetDay, fmt);
  if (used >= limit) {
    return fail('The daily limit of ' + limit + ' ' + (fmt === 'short' ? 'Shorts' : 'videos') + ' is used up.');
  }

  const ctx = Object.assign(gateCtx(s, v, now), { usedToday: used, maxPerDay: limit });
  const e = G.evaluate(v, ctx);
  const blockers = (wantSchedule && isFuture) ? e.blockers.filter(b => b.id !== 'time') : e.blockers;
  if (blockers.length) {
    return fail('Not yet: ' + blockers.map(b => b.label.toLowerCase() + ' (' + b.detail.toLowerCase() + ')').join('; ') + '.');
  }
  const minScore = clampInt(s.settings && s.settings.minViralScore, 0, 95, 0);
  if (o.autopilot && minScore > 0) {
    const vr = ytTools.scoreViralReadiness(v);
    if (vr.score < minScore) {
      return fail('Viral readiness ' + vr.score + '/100 is below your minimum of ' + minScore + '/100. Polish packaging first.');
    }
  }

  v.status = 'posting';
  v.postingAt = now.toISOString();
  v.postingMode = (wantSchedule && isFuture) ? 'schedule' : 'now';
  v.targetPublishAt = (wantSchedule && isFuture) ? schedDate.toISOString() : now.toISOString();
  note(s, (v.postingMode === 'schedule' ? 'Scheduling ' : 'Uploading ') + label.toLowerCase() + v.id + ' to YouTube.', now);
  return { state: s, ok: true, message: v.postingMode === 'schedule' ? 'Scheduling on YouTube.' : 'Uploading.', mode: v.postingMode, publishAt: v.postingMode === 'schedule' ? schedDate.toISOString() : null };
}

/* Step 2: record what happened. Only a confirmed upload ever becomes "posted" or "scheduled". */
function finishPost(state, id, result, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'posting') return { state: s, ok: false, message: 'That video is no longer uploading.' };
  const label = formatOf(v) === 'short' ? 'Short ' : 'Video ';
  if (result.ok) {
    v.youtubeId = result.id;
    v.youtubeUrl = result.url;
    v.privacy = result.privacy;
    v.postingAt = null;
    if (result.scheduled && result.publishAt) {
      v.status = 'scheduled';
      v.publishAt = result.publishAt;
      v.scheduledAt = result.publishAt;
      v.scheduledOnYoutube = true;
      v.postingMode = null;
      note(s, label + v.id + ' scheduled on YouTube for ' + whenText(result.publishAt, now) + ': ' + result.url, now);
      return { state: s, ok: true, message: label + v.id + ' scheduled on YouTube for ' + whenText(result.publishAt, now) + '.' };
    }
    v.status = 'posted';
    v.postedAt = now.toISOString();
    v.postingMode = null;
    note(s, label + v.id + ' is on YouTube (' + result.privacy + '): ' + result.url, now);
    return { state: s, ok: true, message: 'Uploaded to YouTube as ' + result.privacy + '.' };
  }
  if (result.maybePosted) {
    v.status = 'uncertain';
    note(s, label + v.id + ': ' + result.message + ' Check YouTube Studio before trying again.', now);
    return { state: s, ok: false, message: result.message + ' Check YouTube Studio before trying again.' };
  }
  v.status = 'awaiting'; v.postingAt = null; v.postingMode = null; v.targetPublishAt = null;
  note(s, label + v.id + ' was not uploaded: ' + result.message, now);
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
  SLOT_HOURS, SHORT_SLOT_HOURS, VIDEO_SLOT_HOURS, emptyState, normalize, tick, applyAct, applyResearch, applyScript, applyTitle, applySeo, applyShorts,
  promoteShorts, applyStats, formatOf, dailyLimitFor, usedTodayForFormat, gateCtx,
  pickSlot, findVideo, inQueue, note, claimPost, finishPost, markCall, applyCallDecision, markRing, applyRingDecision
};
