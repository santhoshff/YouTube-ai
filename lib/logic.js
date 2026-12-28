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

function clone(x) { return JSON.parse(JSON.stringify(x)); }

function defaultVoice() {
  return { audience: '', tone: '', avoid: '', keep: '', noClaim: '', format: '' };
}

function cleanCategory(v) { return /^\d{1,3}$/.test(String(v || '').trim()) ? String(v).trim() : '28'; }

function emptyState(now) {
  return {
    v: 2,
    paused: false,
    nextId: 1,
    nextTopic: 1,
    settings: {
      niche: 'free AI tools and tips for people who make short videos',
      autopilot: true,
      autoSchedule: false,
      targetViews: 1000000,
      categoryId: '28',
      lastStatsSyncAt: null,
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
  s.settings.autoSchedule = s.settings.autoSchedule === true;
  const tv = Number(s.settings.targetViews);
  s.settings.targetViews = Number.isFinite(tv) && tv >= 100 ? Math.min(1000000000, Math.round(tv)) : 1000000;
  s.settings.categoryId = cleanCategory(s.settings.categoryId);
  s.settings.lastStatsSyncAt = s.settings.lastStatsSyncAt || null;
  s.settings.ringTopic = ring.cleanTopic(s.settings.ringTopic);
  s.settings.voice = Object.assign(defaultVoice(), s.settings.voice || {});
  s.videos.forEach(v => {
    v.format = v.format === 'short' ? 'short' : 'video';
  });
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
   Uses an analytics-learned preferredHour when provided and valid. */
function pickSlot(now, preferredHour) {
  const floor = now.getTime() + 30 * 60000;
  const hours = SLOT_HOURS.slice();
  const ph = Number(preferredHour);
  if (Number.isInteger(ph) && ph >= G.QUIET_END && ph < G.QUIET_START && hours.indexOf(ph) < 0) {
    hours.push(ph);
    hours.sort((a, b) => a - b);
  }
  if (Number.isInteger(ph) && ph >= G.QUIET_END && ph < G.QUIET_START) {
    const pref = new Date(now.getFullYear(), now.getMonth(), now.getDate(), ph, 0, 0, 0);
    if (pref.getTime() >= floor) return pref;
  }
  for (const h of hours) {
    const c = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, 0, 0, 0);
    if (c.getTime() >= floor) return c;
  }
  const tomorrowHour = Number.isInteger(ph) && ph >= G.QUIET_END && ph < G.QUIET_START ? ph : SLOT_HOURS[0];
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, tomorrowHour, 0, 0, 0);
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
    const fmt = act.format === 'short' ? 'short' : 'video';
    const id = s.nextId++;
    s.videos.push({
      id, title: t.title, kind: fmt === 'short' ? 'short' : 'general', format: fmt, stage: 'idea', status: 'awaiting',
      caption: '', file: '', fileVersion: 0, ok: 'no', okMark: null,
      scheduledAt: null, postedAt: null, callbackAt: null,
      topicId: t.id, sourceText: t.sourceText || '', urls: t.urls || []
    });
    const msg = (fmt === 'short' ? 'Short idea added: ' : 'Idea added: ') + t.title + ' (video ' + id + ').';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'new_video') {
    const fmt = act.format === 'short' ? 'short' : 'video';
    let title = text(act.title, 100);
    if (!title) return fail('Enter a title for the ' + (fmt === 'short' ? 'Short.' : 'video.'));
    const caption = text(act.caption, 2000);
    const script = text(act.script, 10000);
    const hook = text(act.hook, 200);
    const thumbText = text(act.thumbText, 60);
    let description = text(act.description, 5000);
    let tags = Array.isArray(act.tags)
      ? act.tags.map(x => text(x, 30)).filter(Boolean)
      : String(act.tags || '').split(',').map(x => text(x, 30)).filter(Boolean);
    tags = [...new Set(tags)].slice(0, 15);
    if (fmt === 'short') {
      if (!ytTools.hasShortsTag(title) && !ytTools.hasShortsTag(description)) {
        description = ytTools.ensureShortsTag(description || caption || title, 5000);
      }
      if (!tags.some(x => /^shorts?$/i.test(x))) tags = ['shorts'].concat(tags).slice(0, 15);
    }
    const rawFile = text(act.file, 500);
    const norm = rawFile ? ytTools.normalizeVideoUrl(rawFile) : { url: '', converted: false };
    const file = norm.url;
    const readyForOk = !!(file && (caption || description));
    const finalCaption = caption || (description ? description.slice(0, 300) : '');
    const stage = readyForOk ? 'edited' : (script ? 'script' : 'idea');
    const id = s.nextId++;
    const hooks = hook ? [hook] : [];
    const v = {
      id, title, kind: fmt === 'short' ? 'short' : 'general', format: fmt, stage, status: 'awaiting',
      caption: finalCaption, description, tags, thumbText,
      hooks, hookScores: hooks.length ? ytTools.scoreHooks(hooks) : [],
      script, sourceText: script || description || title,
      file, fileVersion: file ? 1 : 0, ok: 'no', okMark: null,
      scheduledAt: readyForOk ? pickSlot(now, act.preferredHour).toISOString() : null,
      postedAt: null, callbackAt: null, urls: []
    };
    s.videos.push(v);
    const msg = (fmt === 'short' ? 'Short' : 'Video') + ' #' + id + (readyForOk ? ' added and ready for your OK.' : ' added to Scripts.') +
      (norm.converted ? ' Google Drive link converted to direct download.' : '');
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'promote_short') {
    const src = findVideo(s, Number(act.id));
    if (!src) return fail('There is no video ' + act.id + '.');
    const idx = Number(act.index);
    const sh = Array.isArray(src.shorts) ? src.shorts[idx] : null;
    if (!sh) return fail('That Short was not found.');
    const promoted = Array.isArray(src.promotedShorts) ? src.promotedShorts : [];
    if (promoted.indexOf(idx) >= 0) return fail('That Short is already in your queue.');
    const titleBase = text(sh.hook || src.title, 90);
    const title = ytTools.ensureShortsTag(titleBase, 100);
    const descBase = text((sh.hook ? sh.hook + '\n\n' : '') + (src.description || src.caption || ''), 4990);
    const description = ytTools.ensureShortsTag(descBase, 5000);
    const tags = [...new Set(['shorts'].concat(Array.isArray(src.tags) ? src.tags : []))].slice(0, 15);
    const hookScores = sh.hook ? ytTools.scoreHooks([sh.hook]) : [];
    const id = s.nextId++;
    s.videos.push({
      id, title, kind: 'short', format: 'short', stage: 'script', status: 'awaiting',
      caption: text(sh.hook || sh.script, 300),
      description, tags, thumbText: text(sh.thumbText, 60),
      hooks: sh.hook ? [sh.hook] : [], hookScores,
      script: text(sh.script, 5000), sourceText: text(sh.script, 3000),
      file: '', fileVersion: 0, ok: 'no', okMark: null,
      scheduledAt: null, postedAt: null, callbackAt: null,
      parentId: src.id, shortIndex: idx, urls: src.urls || []
    });
    src.promotedShorts = promoted.concat([idx]);
    const msg = 'Queued Short #' + id + ' from video #' + src.id + '. Attach its vertical .mp4 to ring & post.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'set_format') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    const fmt = act.format === 'short' ? 'short' : 'video';
    v.format = fmt;
    if (fmt === 'short') v.kind = 'short';
    else if (v.kind === 'short') v.kind = 'general';
    const msg = 'Video #' + v.id + ' set as ' + (fmt === 'short' ? 'YouTube Short.' : 'standard Video.');
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'attach') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    if (v.stage === 'idea') return fail('Write the script first.');
    const rawFile = text(act.file, 500);
    if (!rawFile) return fail('Type the file name or link of the edited video.');
    const norm = ytTools.normalizeVideoUrl(rawFile);
    const file = norm.url;
    if (!String(v.title || '').trim() || !String(v.caption || '').trim()) return fail('The video needs a title and a caption first.');
    v.file = file;
    v.fileVersion = (v.fileVersion || 0) + 1;
    v.autoCalledVersion = null;
    v.callbackDue = false;
    const first = v.stage !== 'edited';
    v.stage = 'edited';
    if (first || !v.scheduledAt) v.scheduledAt = pickSlot(now, act.preferredHour).toISOString();
    const msg = (first
      ? 'Video ' + v.id + ' is ready for your OK. Planned ' + whenText(v.scheduledAt, now) + '.'
      : 'New file for video ' + v.id + '.' + (v.ok === 'yes' ? ' Your earlier OK no longer counts.' : '')) +
      (norm.converted ? ' Google Drive link converted to direct download.' : '');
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
    if (act.tags !== undefined) {
      const list = Array.isArray(act.tags)
        ? act.tags
        : String(act.tags || '').split(',');
      v.tags = [...new Set(list.map(t => text(t, 30)).filter(Boolean))].slice(0, 15);
    }
    note(s, 'SEO metadata updated for video ' + v.id + '.', now);
    return { state: s, ok: true, message: 'SEO details saved.' };
  }

  if (act.type === 'growth_settings') {
    if (act.targetViews !== undefined) {
      const tv = Number(act.targetViews);
      if (!Number.isFinite(tv) || tv < 100) return fail('Target views must be at least 100.');
      s.settings.targetViews = Math.min(1000000000, Math.round(tv));
    }
    if (act.autoSchedule !== undefined) s.settings.autoSchedule = !!act.autoSchedule;
    if (act.categoryId !== undefined) s.settings.categoryId = cleanCategory(act.categoryId);
    const msg = 'Growth settings saved (target ' + s.settings.targetViews.toLocaleString('en-IN') + ' views/video' +
      (s.settings.autoSchedule ? ', YouTube scheduling ON' : '') + ').';
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'set_views') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'posted') return fail('Only posted videos have view counts.');
    const views = Number(act.views);
    if (!Number.isFinite(views) || views < 0) return fail('Enter a valid view count.');
    v.views = Math.round(views);
    if (act.likes !== undefined && Number.isFinite(Number(act.likes)) && Number(act.likes) >= 0) v.likes = Math.round(Number(act.likes));
    if (act.comments !== undefined && Number.isFinite(Number(act.comments)) && Number(act.comments) >= 0) v.comments = Math.round(Number(act.comments));
    v.statsAt = now.toISOString();
    const msg = 'Updated stats for video #' + v.id + ' (' + v.views.toLocaleString('en-IN') + ' views).';
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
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

/* ---------- analytics sync ---------- */

function applyStats(state, statsMap, now) {
  const s = clone(state);
  const map = statsMap || {};
  let updated = 0;
  s.videos.forEach(v => {
    if (v.status !== 'posted' || !v.youtubeId) return;
    const st = map[v.youtubeId];
    if (!st) return;
    v.views = Number.isFinite(Number(st.views)) ? Math.round(Number(st.views)) : (v.views || 0);
    v.likes = Number.isFinite(Number(st.likes)) ? Math.round(Number(st.likes)) : (v.likes || 0);
    v.comments = Number.isFinite(Number(st.comments)) ? Math.round(Number(st.comments)) : (v.comments || 0);
    if (st.privacy) v.privacy = st.privacy;
    if (st.publishAt) v.publishAt = st.publishAt;
    if (Number.isFinite(st.durationSec)) {
      v.durationSec = st.durationSec;
    }
    v.statsAt = now.toISOString();
    updated++;
  });
  s.settings.lastStatsSyncAt = now.toISOString();
  if (updated) note(s, 'Synced live YouTube stats for ' + updated + (updated === 1 ? ' video.' : ' videos.'), now);
  return { state: s, updated };
}

/* ---------- posting ---------- */

/* Step 1 of an upload: check the five gates again, here on the server, then mark the video as
   uploading so a second tap or a second device cannot start another copy.
   When opts.allowScheduled is true (for YouTube native publishAt), a future planned time is accepted
   while ok, same, limit, complete, and running are still strictly enforced. */
function claimPost(state, id, now, opts) {
  const o = opts || {};
  const s = clone(state);
  const fail = message => ({ state: s, ok: false, message });
  const v = findVideo(s, id);
  if (!v) return fail('There is no video ' + id + '.');
  if (v.status === 'posting') return fail('Video ' + v.id + ' is already uploading.');
  if (v.status === 'uncertain') return fail('Video ' + v.id + ' may already be on YouTube. Check YouTube Studio first.');
  if (v.status !== 'awaiting' || v.stage !== 'edited') return fail('Video ' + v.id + ' is not ready to post.');
  const flying = s.videos.filter(x => x.status === 'posting').length;
  if (flying + G.postedToday(s.videos, now) >= G.MAX_PER_DAY) return fail('The daily limit of ' + G.MAX_PER_DAY + ' posts is used up.');
  const e = G.evaluate(v, { now, paused: s.paused, videos: s.videos });
  let publishAt = null;
  if (!e.ready) {
    const onlyTime = e.blockers.length === 1 && e.blockers[0].id === 'time';
    const slot = v.scheduledAt ? new Date(v.scheduledAt) : null;
    if (o.allowScheduled && onlyTime && slot && !isNaN(slot.getTime())) {
      const target = e.nextSlot || slot;
      if (target.getTime() > now.getTime() + 60000) {
        publishAt = target.toISOString();
      }
    }
    if (!publishAt) {
      return fail('Not yet: ' + e.blockers.map(b => b.label.toLowerCase() + ' (' + b.detail.toLowerCase() + ')').join('; ') + '.');
    }
  }
  v.status = 'posting';
  v.postingAt = now.toISOString();
  v.scheduledPublishAt = publishAt;
  note(s, (publishAt ? 'Scheduling ' : 'Uploading ') + (v.format === 'short' ? 'Short ' : 'video ') + v.id + ' to YouTube' + (publishAt ? ' for ' + whenText(publishAt, now) : '') + '.', now);
  return { state: s, ok: true, message: publishAt ? 'Scheduling.' : 'Uploading.', publishAt };
}

/* Step 2: record what happened. Only a confirmed upload ever becomes "posted". */
function finishPost(state, id, result, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'posting') return { state: s, ok: false, message: 'That video is no longer uploading.' };
  if (result.ok) {
    v.status = 'posted'; v.postedAt = now.toISOString(); v.youtubeId = result.id; v.youtubeUrl = result.url; v.privacy = result.privacy;
    v.publishAt = result.publishAt || null;
    v.scheduledPublishAt = null;
    const label = v.format === 'short' ? 'Short ' : 'Video ';
    const statusDesc = result.publishAt ? ('scheduled for ' + whenText(result.publishAt, now)) : ('as ' + result.privacy);
    note(s, label + v.id + ' is on YouTube (' + statusDesc + '): ' + result.url, now);
    return { state: s, ok: true, message: 'Uploaded ' + label.toLowerCase() + 'to YouTube ' + statusDesc + '.' };
  }
  if (result.maybePosted) {
    v.status = 'uncertain';
    note(s, 'Video ' + v.id + ': ' + result.message + ' Check YouTube Studio before trying again.', now);
    return { state: s, ok: false, message: result.message + ' Check YouTube Studio before trying again.' };
  }
  v.status = 'awaiting'; v.postingAt = null; v.scheduledPublishAt = null;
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
  SLOT_HOURS, emptyState, normalize, tick, applyAct, applyResearch, applyScript, applyTitle, applySeo, applyShorts, applyStats,
  pickSlot, cleanCategory, findVideo, inQueue, note, claimPost, finishPost, markCall, applyCallDecision, markRing, applyRingDecision
};
