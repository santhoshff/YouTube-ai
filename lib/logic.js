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

const DEFAULT_VIEW_TARGET = 1000000;

function clone(x) { return JSON.parse(JSON.stringify(x)); }

function clampMaxPerDay(n) {
  const x = Math.round(Number(n));
  return Number.isFinite(x) ? Math.min(6, Math.max(1, x)) : G.MAX_PER_DAY;
}

function clampViewTarget(n) {
  const x = Math.round(Number(n));
  return Number.isFinite(x) && x >= 1000 ? Math.min(100000000, x) : DEFAULT_VIEW_TARGET;
}

function normFormat(f, fallback) {
  if (f === 'short' || f === 'video') return f;
  return fallback === 'video' ? 'video' : 'short';
}

function maxPerDayOf(state) {
  return clampMaxPerDay(state && state.settings && state.settings.maxPerDay);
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
      autoPromoteShorts: true,
      defaultFormat: 'short',
      maxPerDay: G.MAX_PER_DAY,
      viewTarget: DEFAULT_VIEW_TARGET,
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
  s.settings.autoPromoteShorts = s.settings.autoPromoteShorts !== false;
  s.settings.defaultFormat = normFormat(s.settings.defaultFormat, 'short');
  s.settings.maxPerDay = clampMaxPerDay(s.settings.maxPerDay);
  s.settings.viewTarget = clampViewTarget(s.settings.viewTarget);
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
   When existingVideos is passed, avoids colliding on the same hour or exceeding maxPerDay. */
function pickSlot(now, existingVideos, maxPerDay) {
  const floor = now.getTime() + 30 * 60000;
  if (!Array.isArray(existingVideos) || !existingVideos.length) {
    for (const h of SLOT_HOURS) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, 0, 0, 0);
      if (c.getTime() >= floor) return c;
    }
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, SLOT_HOURS[0], 0, 0, 0);
  }
  const limit = clampMaxPerDay(maxPerDay);
  const takenHours = new Set();
  const byDay = {};
  existingVideos.forEach(v => {
    if (!v || v.status === 'stopped') return;
    const at = v.status === 'posted' ? v.postedAt : v.scheduledAt;
    if (!at) return;
    const d = new Date(at);
    if (isNaN(d.getTime())) return;
    const dk = G.dayKey(d);
    byDay[dk] = (byDay[dk] || 0) + 1;
    takenHours.add(dk + '|' + d.getHours());
  });
  for (let dayOff = 0; dayOff < 30; dayOff++) {
    const dayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOff, 0, 0, 0, 0);
    const dk = G.dayKey(dayDate);
    if ((byDay[dk] || 0) >= limit) continue;
    for (const h of SLOT_HOURS) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOff, h, 0, 0, 0);
      if (c.getTime() < floor) continue;
      if (takenHours.has(dk + '|' + h)) continue;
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
  const limit = maxPerDayOf(s);
  const ctx = () => ({ now, paused: s.paused, videos: s.videos, maxPerDay: limit });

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
    const fmt = normFormat(act.format, s.settings.defaultFormat);
    const id = s.nextId++;
    s.videos.push({
      id, title: t.title, kind: fmt, format: fmt, stage: 'idea', status: 'awaiting',
      caption: '', file: '', fileVersion: 0, ok: 'no', okMark: null,
      scheduledAt: null, postedAt: null, callbackAt: null,
      topicId: t.id, sourceText: t.sourceText || '', urls: t.urls || []
    });
    const msg = (fmt === 'short' ? 'Short' : 'Video') + ' idea added: ' + t.title + ' (#' + id + ').';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'attach') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    if (v.stage === 'idea') return fail('Write the script first.');
    const rawFile = text(act.file, 500);
    if (!rawFile) return fail('Type the file name or link of the edited video.');
    if (!String(v.title || '').trim() || !String(v.caption || '').trim()) return fail('The video needs a title and a caption first.');
    const checked = ytTools.normalizeMediaUrl(rawFile);
    const file = checked.changed ? checked.url : rawFile;
    v.file = file;
    v.fileVersion = (v.fileVersion || 0) + 1;
    v.autoCalledVersion = null;
    v.callbackDue = false;
    const first = v.stage !== 'edited';
    v.stage = 'edited';
    if (first || !v.scheduledAt) v.scheduledAt = pickSlot(now, s.videos.filter(x => x.id !== v.id), maxPerDayOf(s)).toISOString();
    let msg = first
      ? 'Video ' + v.id + ' is ready for your OK. Planned ' + whenText(v.scheduledAt, now) + '.'
      : 'New file for video ' + v.id + '.' + (v.ok === 'yes' ? ' Your earlier OK no longer counts.' : '');
    if (checked.changed) msg += ' Link converted to direct download.';
    else if (!checked.direct && checked.warning && /^https:\/\//i.test(file)) msg += ' Warning: ' + checked.warning;
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'format') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    const fmt = normFormat(act.format, v.format === 'short' ? 'video' : 'short');
    v.format = fmt;
    if (v.kind === 'general' || v.kind === 'short' || v.kind === 'video') v.kind = fmt;
    const msg = 'Item #' + v.id + ' set to ' + (fmt === 'short' ? 'YouTube Short' : 'YouTube Video') + '.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'growth_settings') {
    if (act.viewTarget !== undefined) s.settings.viewTarget = clampViewTarget(act.viewTarget);
    if (act.maxPerDay !== undefined) s.settings.maxPerDay = clampMaxPerDay(act.maxPerDay);
    if (act.autoPromoteShorts !== undefined) s.settings.autoPromoteShorts = !!act.autoPromoteShorts;
    if (act.defaultFormat !== undefined) s.settings.defaultFormat = normFormat(act.defaultFormat, s.settings.defaultFormat);
    const msg = 'Growth settings saved: ' + s.settings.maxPerDay + '/day limit, ' + s.settings.viewTarget.toLocaleString('en-IN') + ' views target.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'create_video') {
    const title = text(act.title, 100);
    if (title.length < 3) return fail('Enter a title (at least 3 characters).');
    const fmt = normFormat(act.format, s.settings.defaultFormat);
    const scriptText = text(act.script, 4000);
    const caption = text(act.caption, 2000) || title;
    const rawFile = text(act.file, 500);
    const checked = rawFile ? ytTools.normalizeMediaUrl(rawFile) : { url: '', direct: false, changed: false, warning: '' };
    const file = checked.changed ? checked.url : rawFile;
    const tagList = Array.isArray(act.tags) ? act.tags : String(act.tags || '').split(',');
    const tags = [...new Set(tagList.map(t => text(t, 30)).filter(Boolean))].slice(0, 15);
    const id = s.nextId++;
    const hasFile = !!file;
    const scheduledAt = hasFile ? pickSlot(now, s.videos, maxPerDayOf(s)).toISOString() : null;
    const desc = fmt === 'short' && !/#shorts?\b/i.test(caption) ? (caption + '\n\n#Shorts').slice(0, 5000) : caption;
    s.videos.push({
      id, title, kind: fmt, format: fmt, stage: hasFile ? 'edited' : 'script', status: 'awaiting',
      hooks: [title], hookScores: ytTools.scoreHooks([title]),
      script: scriptText || title, caption, description: text(act.description, 5000) || desc,
      tags, thumbText: text(act.thumbText, 60),
      file, fileVersion: hasFile ? 1 : 0, ok: 'no', okMark: null,
      scheduledAt, postedAt: null, callbackAt: null, urls: []
    });
    let msg = (fmt === 'short' ? 'Short #' : 'Video #') + id + (hasFile ? ' queued for your OK. Planned ' + whenText(scheduledAt, now) + '.' : ' added to Scripts.');
    if (checked.changed) msg += ' Link converted to direct download.';
    else if (hasFile && !checked.direct && checked.warning && /^https:\/\//i.test(file)) msg += ' Warning: ' + checked.warning;
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'promote_short') {
    const res = promoteShort(s, Number(act.id), Number(act.index), now);
    return res;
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

function promoteShort(state, parentId, index, now) {
  const s = clone(state);
  const fail = message => ({ state: s, ok: false, message });
  const parent = findVideo(s, parentId);
  if (!parent) return fail('There is no video ' + parentId + '.');
  const list = Array.isArray(parent.shorts) ? parent.shorts : [];
  const sh = list[index];
  if (!sh) return fail('That Short does not exist.');
  if (sh.promotedId) return fail('That Short is already queued as #' + sh.promotedId + '.');
  const id = s.nextId++;
  const shortTitle = text(sh.hook || parent.title, 70);
  const shortTags = [...new Set((Array.isArray(parent.tags) ? parent.tags : []).concat(['Shorts']).map(t => text(t, 30)).filter(Boolean))].slice(0, 15);
  const shortDesc = text((sh.hook || '') + '\n\n' + (parent.caption || parent.title || '') + '\n\n#Shorts', 5000);
  s.videos.push({
    id,
    title: shortTitle,
    kind: 'short',
    format: 'short',
    parentId: parent.id,
    stage: 'script',
    status: 'awaiting',
    hooks: [sh.hook],
    hookScores: sh.hookScore ? [sh.hookScore] : ytTools.scoreHooks([sh.hook]),
    script: text(sh.script, 4000),
    caption: text(sh.hook || parent.caption, 300),
    description: shortDesc,
    tags: shortTags,
    thumbText: text(sh.thumbText, 60),
    titleOptions: [shortTitle],
    titleChecks: [ytTools.checkTitle(shortTitle, sh.thumbText || '')],
    file: '', fileVersion: 0, ok: 'no', okMark: null,
    scheduledAt: null, postedAt: null, callbackAt: null,
    sourceText: parent.sourceText || '', urls: parent.urls || []
  });
  sh.promotedId = id;
  const msg = 'Short #' + id + ' queued from video #' + parent.id + '. Attach its 9:16 .mp4 to auto-post.';
  note(s, msg, now);
  return { state: s, ok: true, message: msg, id };
}

function promoteUnqueuedShorts(state, parentId, maxCount, now) {
  let s = clone(state);
  const parent = findVideo(s, parentId);
  if (!parent || !Array.isArray(parent.shorts)) return { state: s, added: 0 };
  const cap = maxCount || 2;
  let added = 0;
  for (let i = 0; i < parent.shorts.length && added < cap; i++) {
    if (parent.shorts[i] && !parent.shorts[i].promotedId) {
      const r = promoteShort(s, parentId, i, now);
      if (r.ok) { s = r.state; added++; }
    }
  }
  return { state: s, added };
}

function applyStats(state, statsById, now) {
  const s = clone(state);
  const map = statsById || {};
  const target = clampViewTarget(s.settings && s.settings.viewTarget);
  let updated = 0;
  let newlyHitTarget = 0;
  let totalViews = 0;
  s.videos.forEach(v => {
    if (!v || v.status !== 'posted' || !v.youtubeId) return;
    const st = map[v.youtubeId];
    if (!st) return;
    const prev = typeof v.views === 'number' ? v.views : 0;
    v.views = st.views;
    v.likes = st.likes;
    v.comments = st.comments;
    if (st.privacy) v.privacy = st.privacy;
    v.statsAt = now.toISOString();
    updated++;
    if (prev < target && st.views >= target) newlyHitTarget++;
  });
  s.videos.forEach(v => {
    if (v && v.status === 'posted' && typeof v.views === 'number') totalViews += v.views;
  });
  s.lastStatsSync = now.toISOString();
  let msg = updated
    ? 'Synced YouTube views for ' + updated + (updated === 1 ? ' video' : ' videos') + ' (' + totalViews.toLocaleString('en-IN') + ' total views).'
    : 'No posted YouTube videos had new stats to sync.';
  if (newlyHitTarget) msg += ' Target hit: ' + newlyHitTarget + ' video' + (newlyHitTarget === 1 ? '' : 's') + ' crossed ' + target.toLocaleString('en-IN') + ' views!';
  note(s, msg, now);
  return { state: s, updated, totalViews, newlyHitTarget, message: msg };
}

function buildLesson(state, insight) {
  const target = clampViewTarget(state && state.settings && state.settings.viewTarget);
  const g = ytTools.summarizeGrowth((state && state.videos) || [], target);
  const parts = [];
  if (insight && insight.lesson) parts.push(insight.lesson.kind + ' videos average ' + insight.lesson.mean.toFixed(1) + 'x views.');
  if (g.bestFormat) parts.push((g.bestFormat === 'short' ? 'Shorts' : 'Long videos') + ' beat the other format (' + g.shortsAvg + ' vs ' + g.videosAvg + ' avg views).');
  if (g.bestViews > 0) parts.push('Best video so far: ' + g.bestViews.toLocaleString('en-IN') + ' views toward ' + target.toLocaleString('en-IN') + ' target.');
  return parts.join(' ');
}

/* ---------- posting ---------- */

/* Step 1 of an upload: check the five gates again, here on the server, then mark the video as
   uploading so a second tap or a second device cannot start another copy.
   When opts.allowSchedule is true, allows uploading ahead of scheduledAt so YouTube publishes it at publishAt. */
function claimPost(state, id, now, opts) {
  const o = opts || {};
  const s = clone(state);
  const fail = message => ({ state: s, ok: false, message });
  const v = findVideo(s, id);
  if (!v) return fail('There is no video ' + id + '.');
  if (v.status === 'posting') return fail('Video ' + v.id + ' is already uploading.');
  if (v.status === 'uncertain') return fail('Video ' + v.id + ' may already be on YouTube. Check YouTube Studio first.');
  if (v.status !== 'awaiting' || v.stage !== 'edited') return fail('Video ' + v.id + ' is not ready to post.');
  const limit = maxPerDayOf(s);
  const flying = s.videos.filter(x => x.status === 'posting').length;
  if (flying + G.postedToday(s.videos, now) >= limit) return fail('The daily limit of ' + limit + ' posts is used up.');
  const e = G.evaluate(v, { now, paused: s.paused, videos: s.videos, maxPerDay: limit });
  if (o.allowSchedule) {
    const nonTime = e.blockers.filter(b => b.id !== 'time');
    if (nonTime.length) return fail('Not yet: ' + nonTime.map(b => b.label.toLowerCase() + ' (' + b.detail.toLowerCase() + ')').join('; ') + '.');
    const at = v.scheduledAt ? new Date(v.scheduledAt) : null;
    if (!at || isNaN(at.getTime()) || at.getTime() <= now.getTime() + 10 * 60000) {
      return fail('That slot is already due or too close. Use Post now instead.');
    }
    if (G.isQuietHour(at)) return fail('Cannot schedule inside quiet hours.');
  } else if (!e.ready) {
    return fail('Not yet: ' + e.blockers.map(b => b.label.toLowerCase() + ' (' + b.detail.toLowerCase() + ')').join('; ') + '.');
  }
  v.status = 'posting';
  v.postingAt = now.toISOString();
  note(s, (o.allowSchedule ? 'Scheduling ' : 'Uploading ') + (v.format === 'short' ? 'Short ' : 'video ') + v.id + ' on YouTube.', now);
  return { state: s, ok: true, message: o.allowSchedule ? 'Scheduling.' : 'Uploading.' };
}

/* Step 2: record what happened. Only a confirmed upload ever becomes "posted". */
function finishPost(state, id, result, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'posting') return { state: s, ok: false, message: 'That video is no longer uploading.' };
  if (result.ok) {
    v.status = 'posted'; v.postedAt = now.toISOString(); v.youtubeId = result.id; v.youtubeUrl = result.url; v.privacy = result.privacy;
    if (result.shortsUrl) v.shortsUrl = result.shortsUrl;
    if (result.publishAt) v.publishAt = result.publishAt;
    const label = v.format === 'short' ? 'Short ' : 'Video ';
    const msg = result.publishAt
      ? label + v.id + ' scheduled on YouTube for ' + whenText(result.publishAt, now) + ': ' + (result.shortsUrl || result.url)
      : label + v.id + ' is on YouTube (' + result.privacy + '): ' + (result.shortsUrl || result.url);
    note(s, msg, now);
    return {
      state: s, ok: true,
      message: result.publishAt ? 'Scheduled on YouTube for ' + whenText(result.publishAt, now) + '.' : 'Uploaded to YouTube as ' + result.privacy + '.'
    };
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
  SLOT_HOURS, DEFAULT_VIEW_TARGET, maxPerDayOf, emptyState, normalize, tick, applyAct, applyResearch, applyScript, applyTitle, applySeo, applyShorts,
  promoteShort, promoteUnqueuedShorts, applyStats, buildLesson,
  pickSlot, findVideo, inQueue, note, claimPost, finishPost, markCall, applyCallDecision, markRing, applyRingDecision
};
