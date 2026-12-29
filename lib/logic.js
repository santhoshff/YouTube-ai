/* The factory's rules, as pure functions over the state document.
   Nothing here touches the network or the clock: the caller passes `now`.
   The upload gates themselves live in ../gates.js and are reused as they are. */
'use strict';
const G = require('../gates.js');
const { _internals } = require('../agents/agents.js');
const ytTools = require('../yt-tools.js');
const ring = require('./ring.js');

const SLOT_HOURS = [9, 12, 15, 19, 21];
const SHORTS_SLOT_HOURS = [9, 12, 15, 18, 20, 21];
const VIDEO_SLOT_HOURS = [11, 17, 19];
const MAX_TOPICS = 30;
const MAX_LOG = 40;
const STALE_POST_MS = 15 * 60000;

function clone(x) { return JSON.parse(JSON.stringify(x)); }

function defaultVoice() {
  return { audience: '', tone: '', avoid: '', keep: '', noClaim: '', format: '' };
}

function clampReadiness(n) {
  const x = Math.round(Number(n));
  if (!Number.isFinite(x) || x <= 0) return 0;
  return Math.min(x, 95);
}

function cleanFormat(fmt) {
  return String(fmt || '').toLowerCase() === 'short' ? 'short' : 'video';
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
      maxPerDay: G.MAX_PER_DAY,
      nativeSchedule: true,
      minReadiness: 0,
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
  s.lastStatsSyncAt = typeof s.lastStatsSyncAt === 'string' ? s.lastStatsSyncAt : null;
  s.settings = Object.assign({ niche: emptyState(now).settings.niche }, s.settings || {});
  s.settings.autopilot = s.settings.autopilot !== false;
  s.settings.maxPerDay = G.clampMaxPerDay(s.settings.maxPerDay);
  s.settings.nativeSchedule = s.settings.nativeSchedule !== false;
  s.settings.minReadiness = clampReadiness(s.settings.minReadiness);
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

function pickNextFormat(videos) {
  const awaiting = (videos || []).filter(v => v.status === 'awaiting');
  const shorts = awaiting.filter(v => cleanFormat(v.format) === 'short').length;
  const longs = awaiting.filter(v => cleanFormat(v.format) === 'video').length;
  return shorts <= longs ? 'short' : 'video';
}

/* The next planned posting time at least 30 minutes away, never in quiet hours.
   When opts.videos is provided, avoids slot collisions and respects opts.maxPerDay. */
function pickSlot(now, opts) {
  const o = opts || {};
  const floor = now.getTime() + 30 * 60000;
  const hours = o.format === 'short' ? SHORTS_SLOT_HOURS : o.format === 'video' ? VIDEO_SLOT_HOURS : SLOT_HOURS;
  const videos = Array.isArray(o.videos) ? o.videos : null;
  const limit = G.clampMaxPerDay(o.maxPerDay);
  const taken = [];
  if (videos) {
    videos.forEach(v => {
      if (o.excludeId != null && v.id === o.excludeId) return;
      if (v.status === 'stopped') return;
      const stamp = v.publishAt || (v.status === 'posted' ? v.postedAt : v.scheduledAt);
      if (stamp) {
        const ms = new Date(stamp).getTime();
        if (Number.isFinite(ms)) taken.push(ms);
      }
    });
  }
  for (let d = 0; d < 14; d++) {
    const dayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + d, 12, 0, 0, 0);
    if (videos && G.scheduledOnDay(videos, dayDate, o.excludeId) >= limit) continue;
    for (const h of hours) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate() + d, h, 0, 0, 0);
      if (c.getTime() < floor || G.isQuietHour(c)) continue;
      if (videos && taken.some(ms => Math.abs(ms - c.getTime()) < 20 * 60000)) continue;
      return c;
    }
  }
  for (const h of hours) {
    const c = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, 0, 0, 0);
    if (c.getTime() >= floor && !G.isQuietHour(c)) return c;
  }
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hours[0], 0, 0, 0);
}

function whenText(iso, now) {
  const d = new Date(iso);
  return G.dayWord(d, now) + ' at ' + G.clock(d);
}

function checkMinReadiness(v, state) {
  const min = clampReadiness(state && state.settings && state.settings.minReadiness);
  if (min <= 0) return { ok: true, min: 0, score: null, fixes: [] };
  const r = ytTools.checkReadiness(v);
  return { ok: r.score >= min, min, score: r.score, band: r.band, fixes: r.fixes };
}

/* Runs on every state request. Moves missed slots, notes due call-backs, notes videos that
   have passed all five gates. It never marks anything as posted: only a real upload can do that. */
function tick(state, now, opts) {
  const o = opts || {};
  const s = clone(state);
  let changed = false;
  const maxPerDay = G.clampMaxPerDay(o.maxPerDay != null ? o.maxPerDay : (s.settings && s.settings.maxPerDay));

  // An upload that started but never reported back is not retried by itself: it may have gone up.
  s.videos.forEach(v => {
    if (v.status === 'posting' && now.getTime() - new Date(v.postingAt || 0).getTime() > STALE_POST_MS) {
      v.status = 'uncertain';
      note(s, 'Video ' + v.id + ' started uploading but never confirmed. Check YouTube Studio before trying again.', now);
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
    const format = act.format ? cleanFormat(act.format) : 'video';
    s.videos.push({
      id, title: t.title, kind: format === 'short' ? 'short' : 'general', format, stage: 'idea', status: 'awaiting',
      caption: '', file: '', fileVersion: 0, ok: 'no', okMark: null,
      scheduledAt: null, postedAt: null, callbackAt: null,
      topicId: t.id, sourceText: t.sourceText || '', urls: t.urls || []
    });
    const label = format === 'short' ? 'Short' : 'Video';
    const msg = label + ' idea added: ' + t.title + ' (video ' + id + ').';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'new_video') {
    const title = text(act.title, 100);
    if (title.length < 3) return fail('Give the video a title (at least 3 characters).');
    const format = cleanFormat(act.format);
    const script = text(act.script, 8000);
    const caption = text(act.caption, 2000);
    const file = text(act.file, 500);
    const thumbnailUrl = text(act.thumbnailUrl, 500);
    if (thumbnailUrl && !/^https:\/\//i.test(thumbnailUrl)) return fail('Thumbnail URL must start with https://');
    const description = text(act.description, 5000);
    const thumbText = text(act.thumbText, 60);
    const tags = parseTags(act.tags);
    if (format === 'short' && !tags.some(t => t.toLowerCase() === 'shorts') && tags.length < 15) tags.unshift('shorts');
    const sourceText = text(act.sourceText, 3000) || script;
    const readyToEdit = !!(file && caption);
    const stage = readyToEdit ? 'edited' : (script || caption) ? 'script' : 'idea';
    const id = s.nextId++;
    const scheduledAt = readyToEdit
      ? pickSlot(now, { format, videos: s.videos, maxPerDay: s.settings.maxPerDay }).toISOString()
      : null;
    const hooks = script ? [script.split(/(?<=[.!?])\s+/)[0].slice(0, 120)].filter(Boolean) : undefined;
    const hookScores = hooks ? ytTools.scoreHooks(hooks) : undefined;
    s.videos.push({
      id, title, kind: text(act.kind, 40) || (format === 'short' ? 'short' : 'general'), format, stage, status: 'awaiting',
      hooks, hookScores, hookFormula: hookScores && hookScores[0] ? hookScores[0].formula : undefined,
      script, caption, description, tags, thumbText, thumbnailUrl,
      file, fileVersion: file ? 1 : 0, ok: 'no', okMark: null,
      scheduledAt, postedAt: null, callbackAt: null,
      sourceText, urls: []
    });
    const label = format === 'short' ? 'Short' : 'Video';
    const msg = readyToEdit
      ? label + ' #' + id + ' added and ready for your OK. Planned ' + whenText(scheduledAt, now) + '.'
      : label + ' #' + id + ' added to Scripts.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'promote_short') {
    const parent = findVideo(s, Number(act.id));
    if (!parent) return fail('There is no video ' + act.id + '.');
    const idx = Number(act.index);
    const sh = Array.isArray(parent.shorts) ? parent.shorts[idx] : null;
    if (!sh) return fail('That Short does not exist.');
    if (sh.queuedVideoId) return fail('That Short is already queued as video #' + sh.queuedVideoId + '.');
    const id = s.nextId++;
    const title = text(sh.hook || parent.title, 70);
    const hookScore = sh.hookScore || ytTools.scoreHook(sh.hook || title);
    const caption = text((sh.hook || title) + ' #Shorts', 300);
    const description = text((sh.hook || title) + '\n\n' + (sh.script || '').slice(0, 300) + '\n\n#Shorts', 5000);
    const tags = ['shorts'].concat((parent.tags || []).filter(t => String(t).toLowerCase() !== 'shorts')).slice(0, 15);
    s.videos.push({
      id, title, kind: 'short', format: 'short', stage: 'script', status: 'awaiting',
      parentId: parent.id,
      hooks: [sh.hook || title],
      hookScores: [hookScore],
      hookFormula: hookScore.formula,
      script: sh.script || '',
      caption,
      thumbText: text(sh.thumbText, 60),
      description,
      tags,
      file: '', fileVersion: 0, ok: 'no', okMark: null,
      scheduledAt: null, postedAt: null, callbackAt: null,
      sourceText: parent.sourceText || sh.script || '',
      urls: parent.urls || []
    });
    sh.queuedVideoId = id;
    const msg = 'Queued extracted Short as video #' + id + ' from #' + parent.id + '.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'format') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    const format = cleanFormat(act.format);
    if (cleanFormat(v.format) === format) return { state: s, ok: true, message: 'Format unchanged.' };
    v.format = format;
    if (format === 'short' && (!v.kind || v.kind === 'general')) v.kind = 'short';
    if (format === 'video' && v.kind === 'short') v.kind = 'general';
    const msg = 'Video ' + v.id + ' set to ' + (format === 'short' ? 'YouTube Short' : 'Long-form Video') + '.';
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
    if (first || !v.scheduledAt) {
      v.scheduledAt = pickSlot(now, { format: v.format, videos: s.videos, maxPerDay: s.settings.maxPerDay, excludeId: v.id }).toISOString();
    }
    const shareWarn = ytTools.isSharePageUrl(file) ? ' Note: use a direct .mp4 link for server upload.' : '';
    const msg = (first
      ? 'Video ' + v.id + ' is ready for your OK. Planned ' + whenText(v.scheduledAt, now) + '.'
      : 'New file for video ' + v.id + '.' + (v.ok === 'yes' ? ' Your earlier OK no longer counts.' : '')) + shareWarn;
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

  if (act.type === 'config') {
    if (act.maxPerDay !== undefined) s.settings.maxPerDay = G.clampMaxPerDay(act.maxPerDay);
    if (act.nativeSchedule !== undefined) s.settings.nativeSchedule = !!act.nativeSchedule;
    if (act.minReadiness !== undefined) s.settings.minReadiness = clampReadiness(act.minReadiness);
    const msg = 'Auto-post settings saved: ' + s.settings.maxPerDay + '/day, ' +
      (s.settings.nativeSchedule ? 'YouTube publishAt ON' : 'YouTube publishAt OFF') +
      (s.settings.minReadiness > 0 ? ', min readiness ' + s.settings.minReadiness + '/100.' : ', readiness gate off.');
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
    if (act.thumbnailUrl !== undefined) {
      const tu = text(act.thumbnailUrl, 500);
      if (tu && !/^https:\/\//i.test(tu)) return fail('Thumbnail URL must start with https://');
      v.thumbnailUrl = tu;
    }
    if (act.tags !== undefined) v.tags = parseTags(act.tags);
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
  v.hookFormula = v.hookScores && v.hookScores[0] ? v.hookScores[0].formula : v.hookFormula;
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
  if (v.status === 'scheduled') return fail('Video ' + v.id + ' is already scheduled on YouTube.');
  if (v.status === 'uncertain') return fail('Video ' + v.id + ' may already be on YouTube. Check YouTube Studio first.');
  if (v.status !== 'awaiting' || v.stage !== 'edited') return fail('Video ' + v.id + ' is not ready to post.');
  const limit = G.clampMaxPerDay(s.settings && s.settings.maxPerDay);
  const flying = s.videos.filter(x => x.status === 'posting').length;
  if (flying + G.postedToday(s.videos, now) >= limit) return fail('The daily limit of ' + limit + ' posts is used up.');
  const useSchedule = !!(o.schedule && s.settings && s.settings.nativeSchedule !== false);
  const ctx = { now, paused: s.paused, videos: s.videos, maxPerDay: limit };
  const e = useSchedule ? G.evaluateSchedule(v, ctx) : G.evaluate(v, ctx);
  if (!e.ready) return fail('Not yet: ' + e.blockers.map(b => b.label.toLowerCase() + ' (' + b.detail.toLowerCase() + ')').join('; ') + '.');
  const rg = checkMinReadiness(v, s);
  if (!rg.ok) return fail('Readiness score is ' + rg.score + '/100 (minimum ' + rg.min + '). ' + (rg.fixes[0] || 'Improve packaging before posting.'));
  v.status = 'posting';
  v.postingAt = now.toISOString();
  v.pendingPublishAt = e.mode === 'schedule' ? e.publishAt : null;
  note(s, (v.pendingPublishAt ? 'Scheduling video ' + v.id + ' on YouTube for ' + whenText(v.pendingPublishAt, now) + '.' : 'Uploading video ' + v.id + ' to YouTube.'), now);
  return { state: s, ok: true, message: v.pendingPublishAt ? 'Scheduling.' : 'Uploading.', publishAt: v.pendingPublishAt };
}

/* Step 2: record what happened. Only a confirmed upload ever becomes "posted" or "scheduled". */
function finishPost(state, id, result, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'posting') return { state: s, ok: false, message: 'That video is no longer uploading.' };
  const pendingAt = v.pendingPublishAt || null;
  v.pendingPublishAt = null;
  if (result.ok) {
    v.uploadedAt = now.toISOString();
    v.youtubeId = result.id;
    v.youtubeUrl = result.url;
    v.privacy = result.privacy;
    if (result.publishAt || pendingAt) {
      v.status = 'scheduled';
      v.publishAt = result.publishAt || pendingAt;
      v.postedAt = null;
      v.needsPublicCheck = false;
      const warn = result.thumbnailWarning ? ' (Thumbnail skipped: ' + result.thumbnailWarning + ')' : '';
      note(s, 'Video ' + v.id + ' scheduled on YouTube for ' + whenText(v.publishAt, now) + ': ' + result.url + warn, now);
      return { state: s, ok: true, message: 'Scheduled on YouTube for ' + whenText(v.publishAt, now) + '.' + warn };
    }
    v.status = 'posted';
    v.postedAt = now.toISOString();
    v.needsPublicCheck = false;
    const warn = result.thumbnailWarning ? ' (Thumbnail skipped: ' + result.thumbnailWarning + ')' : '';
    note(s, 'Video ' + v.id + ' is on YouTube (' + result.privacy + '): ' + result.url + warn, now);
    return { state: s, ok: true, message: 'Uploaded to YouTube as ' + result.privacy + '.' + warn };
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

/* ---------- YouTube live stats sync ---------- */

function applyStats(state, statsMap, now) {
  const s = clone(state);
  let updated = 0;
  let promoted = 0;
  const map = statsMap || {};
  s.videos.forEach(v => {
    if (!v.youtubeId || (v.status !== 'posted' && v.status !== 'scheduled')) return;
    const st = map[v.youtubeId];
    if (!st) return;
    v.views = Math.max(0, Number(st.views) || 0);
    v.likes = Math.max(0, Number(st.likes) || 0);
    v.comments = Math.max(0, Number(st.comments) || 0);
    if (st.privacy) v.privacy = st.privacy;
    v.statsAt = now.toISOString();
    updated++;

    if (v.status === 'scheduled') {
      const pubTime = v.publishAt ? new Date(v.publishAt).getTime() : 0;
      const pastPub = pubTime > 0 && now.getTime() >= pubTime;
      if (st.privacy === 'public' || (st.privacy === 'unlisted' && pastPub)) {
        v.status = 'posted';
        v.postedAt = v.publishAt || now.toISOString();
        v.needsPublicCheck = false;
        promoted++;
        note(s, 'Video ' + v.id + ' is now live (' + st.privacy + ') on YouTube.', now);
      } else if (pastPub && st.privacy === 'private' && !v.needsPublicCheck) {
        v.needsPublicCheck = true;
        note(s, 'Video ' + v.id + ' passed its publishAt slot but is still private. Check YouTube Studio (unaudited API projects stay private).', now);
      }
    }
  });
  s.lastStatsSyncAt = now.toISOString();
  note(s, 'Synced YouTube stats for ' + updated + ' video' + (updated === 1 ? '' : 's') + (promoted ? ' (' + promoted + ' newly live).' : '.'), now);
  return { state: s, updated, promoted };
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
  SLOT_HOURS, SHORTS_SLOT_HOURS, VIDEO_SLOT_HOURS, emptyState, normalize, tick, applyAct,
  applyResearch, applyScript, applyTitle, applySeo, applyShorts, applyStats,
  pickSlot, pickNextFormat, checkMinReadiness, findVideo, inQueue, note,
  claimPost, finishPost, markCall, applyCallDecision, markRing, applyRingDecision
};
