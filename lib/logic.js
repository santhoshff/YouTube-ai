/* The factory's rules, as pure functions over the state document.
   Nothing here touches the network or the clock: the caller passes `now`.
   The upload gates themselves live in ../gates.js and are reused as they are. */
'use strict';
const G = require('../gates.js');
const { _internals } = require('../agents/agents.js');
const ytTools = require('../yt-tools.js');
const ring = require('./ring.js');

const SLOT_HOURS = [9, 12, 15, 19, 21];
const VIDEO_SLOTS = [9, 18, 21];
const SHORT_SLOTS = [12, 17, 20];
const MAX_TOPICS = 30;
const MAX_LOG = 40;
const STALE_POST_MS = 15 * 60000;

function clone(x) { return JSON.parse(JSON.stringify(x)); }

function defaultVoice() {
  return { audience: '', tone: '', avoid: '', keep: '', noClaim: '', format: '' };
}

function limitsFrom(state) {
  const st = (state && state.settings) || {};
  const video = Number.isInteger(st.dailyVideoLimit) ? Math.max(0, Math.min(4, st.dailyVideoLimit)) : G.MAX_PER_DAY;
  const short = Number.isInteger(st.dailyShortsLimit) ? Math.max(0, Math.min(5, st.dailyShortsLimit)) : G.MAX_SHORTS_PER_DAY;
  const total = Math.max(1, Math.min(6, video + short));
  return { video, short, total };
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
      dailyVideoLimit: G.MAX_PER_DAY,
      dailyShortsLimit: G.MAX_SHORTS_PER_DAY,
      scheduleAhead: true,
      autoPromoteShorts: true,
      targetViews: ytTools.TARGET_VIEWS,
      categoryId: '28',
      defaultLanguage: 'en',
      channelStats: null,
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
  const d = emptyState(now).settings;
  s.settings = Object.assign(d, s.settings || {});
  s.settings.autopilot = s.settings.autopilot !== false;
  s.settings.scheduleAhead = s.settings.scheduleAhead !== false;
  s.settings.autoPromoteShorts = s.settings.autoPromoteShorts !== false;
  s.settings.dailyVideoLimit = Number.isInteger(s.settings.dailyVideoLimit) ? Math.max(0, Math.min(4, s.settings.dailyVideoLimit)) : G.MAX_PER_DAY;
  s.settings.dailyShortsLimit = Number.isInteger(s.settings.dailyShortsLimit) ? Math.max(0, Math.min(5, s.settings.dailyShortsLimit)) : G.MAX_SHORTS_PER_DAY;
  if (s.settings.dailyVideoLimit + s.settings.dailyShortsLimit > 6) {
    s.settings.dailyShortsLimit = Math.max(0, 6 - s.settings.dailyVideoLimit);
  }
  s.settings.targetViews = Number.isFinite(Number(s.settings.targetViews)) && Number(s.settings.targetViews) > 0 ? Number(s.settings.targetViews) : ytTools.TARGET_VIEWS;
  s.settings.categoryId = /^\d{1,3}$/.test(String(s.settings.categoryId || '')) ? String(s.settings.categoryId) : '28';
  s.settings.defaultLanguage = /^[a-z]{2}(-[A-Za-z0-9]{2,4})?$/.test(String(s.settings.defaultLanguage || '')) ? String(s.settings.defaultLanguage) : 'en';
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
   When format/videos are supplied, picks a non-colliding peak slot within the next 7 days,
   prioritizing any learned bestHour from live analytics. */
function pickSlot(now, format, videos, opts) {
  const floor = now.getTime() + 30 * 60000;
  if (!format) {
    for (const h of SLOT_HOURS) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, 0, 0, 0);
      if (c.getTime() >= floor) return c;
    }
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, SLOT_HOURS[0], 0, 0, 0);
  }
  const fmt = format === 'short' ? 'short' : 'video';
  const baseHours = fmt === 'short' ? SHORT_SLOTS.slice() : VIDEO_SLOTS.slice();
  const learned = opts && Number.isInteger(opts.bestHour) ? opts.bestHour : null;
  if (learned !== null && !G.isQuietHour(new Date(now.getFullYear(), now.getMonth(), now.getDate(), learned, 0, 0, 0))) {
    if (baseHours.indexOf(learned) < 0) baseHours.unshift(learned);
    baseHours.sort((a, b) => a - b);
  }
  const lim = (opts && opts.limits) || { video: G.MAX_PER_DAY, short: G.MAX_SHORTS_PER_DAY, total: G.MAX_TOTAL_PER_DAY };
  const fmtMax = Math.max(1, fmt === 'short' ? lim.short : lim.video);
  const booked = new Set();
  (videos || []).forEach(v => {
    if (v.status === 'stopped') return;
    const ts = v.publishAt || v.postedAt || (v.stage === 'edited' ? v.scheduledAt : null);
    if (!ts) return;
    const d = new Date(ts);
    if (!isNaN(d.getTime())) booked.add(G.dayKey(d) + '@' + d.getHours());
  });
  for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
    const dayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, 12, 0, 0, 0);
    if (G.usedOnDay(videos || [], dayDate, fmt) >= fmtMax || G.usedOnDay(videos || [], dayDate, null) >= lim.total) {
      continue;
    }
    const ordered = learned !== null
      ? [learned].concat(baseHours.filter(h => h !== learned))
      : baseHours;
    for (const h of ordered) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, h, 0, 0, 0);
      if (c.getTime() < floor || G.isQuietHour(c)) continue;
      if (!booked.has(G.dayKey(c) + '@' + c.getHours())) return c;
    }
  }
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, baseHours[0], 0, 0, 0);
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
  const lim = limitsFrom(s);
  let changed = false;

  // An upload that started but never reported back is not retried by itself: it may have gone up.
  s.videos.forEach(v => {
    if (v.status === 'posting' && now.getTime() - new Date(v.postingAt || 0).getTime() > STALE_POST_MS) {
      v.status = 'uncertain';
      note(s, 'Video ' + v.id + ' started uploading but never confirmed. Check YouTube Studio before trying again.', now);
      changed = true;
    }
    if (v.status === 'scheduled' && v.publishAt && !v.overdueNoted && now.getTime() - new Date(v.publishAt).getTime() > 10 * 60000) {
      v.overdueNoted = true;
      note(s, 'Scheduled ' + (G.formatOf(v) === 'short' ? 'Short' : 'video') + ' ' + v.id + ' passed its publish time. Sync YouTube stats to confirm it is live.', now);
      changed = true;
    }
  });
  const ctx = () => ({ now, paused: s.paused, videos: s.videos, limits: lim });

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
    const format = String(act.format || '').toLowerCase() === 'short' ? 'short' : 'video';
    const id = s.nextId++;
    s.videos.push({
      id, title: t.title, kind: 'general', format, stage: 'idea', status: 'awaiting',
      caption: '', file: '', fileVersion: 0, ok: 'no', okMark: null,
      scheduledAt: null, postedAt: null, callbackAt: null,
      topicId: t.id, sourceText: t.sourceText || '', urls: t.urls || []
    });
    const msg = (format === 'short' ? 'Short' : 'Video') + ' idea added: ' + t.title + ' (#' + id + ').';
    note(s, msg, now);
    return { state: s, ok: true, message: msg, id };
  }

  if (act.type === 'format') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    const format = String(act.format || '').toLowerCase() === 'short' ? 'short' : 'video';
    if (G.formatOf(v) === format) return { state: s, ok: true, message: 'Format unchanged.' };
    v.format = format;
    if (v.stage === 'edited') {
      v.scheduledAt = pickSlot(now, format, s.videos.filter(x => x.id !== v.id), { limits: limitsFrom(s) }).toISOString();
    }
    const msg = 'Video ' + v.id + ' set to ' + (format === 'short' ? 'Short (9:16)' : 'Video (16:9)') + '.';
    note(s, msg, now);
    return { state: s, ok: true, message: msg };
  }

  if (act.type === 'promote_short') {
    return promoteShort(s, Number(act.parentId), Number(act.index), now, act.opts);
  }

  if (act.type === 'attach') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'awaiting') return fail('Video ' + v.id + ' is already ' + v.status + '.');
    if (v.stage === 'idea') return fail('Write the script first.');
    const file = text(act.file, 500);
    if (!file) return fail('Type the file name or link of the edited video.');
    if (!String(v.title || '').trim() || !String(v.caption || '').trim()) return fail('The video needs a title and a caption first.');
    if (act.format !== undefined) v.format = String(act.format || '').toLowerCase() === 'short' ? 'short' : 'video';
    if (act.thumbnailUrl !== undefined) {
      const tu = text(act.thumbnailUrl, 500);
      if (tu && !/^https:\/\//.test(tu)) return fail('Custom thumbnail URL must start with https://');
      v.thumbnailUrl = tu;
    }
    v.file = file;
    v.fileVersion = (v.fileVersion || 0) + 1;
    v.autoCalledVersion = null;
    v.callbackDue = false;
    const first = v.stage !== 'edited';
    v.stage = 'edited';
    if (first || !v.scheduledAt) {
      const fmt = G.formatOf(v);
      v.scheduledAt = pickSlot(now, fmt, s.videos.filter(x => x.id !== v.id), { limits: limitsFrom(s) }).toISOString();
    }
    const msg = first
      ? (G.formatOf(v) === 'short' ? 'Short ' : 'Video ') + v.id + ' is ready for your OK. Planned ' + whenText(v.scheduledAt, now) + '.'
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

  if (act.type === 'autopilot_settings') {
    if (act.dailyVideoLimit !== undefined) {
      const vl = Math.round(Number(act.dailyVideoLimit));
      if (!Number.isFinite(vl) || vl < 0 || vl > 4) return fail('Daily video limit must be 0 to 4.');
      s.settings.dailyVideoLimit = vl;
    }
    if (act.dailyShortsLimit !== undefined) {
      const sl = Math.round(Number(act.dailyShortsLimit));
      if (!Number.isFinite(sl) || sl < 0 || sl > 5) return fail('Daily Shorts limit must be 0 to 5.');
      s.settings.dailyShortsLimit = sl;
    }
    if (s.settings.dailyVideoLimit + s.settings.dailyShortsLimit > 6) {
      return fail('Combined daily limit cannot exceed 6 uploads (YouTube API free quota is 10,000 units/day at 1,600 per upload).');
    }
    if (act.scheduleAhead !== undefined) s.settings.scheduleAhead = !!act.scheduleAhead;
    if (act.autoPromoteShorts !== undefined) s.settings.autoPromoteShorts = !!act.autoPromoteShorts;
    if (act.categoryId !== undefined && /^\d{1,3}$/.test(String(act.categoryId))) s.settings.categoryId = String(act.categoryId);
    if (act.defaultLanguage !== undefined && /^[a-z]{2}(-[A-Za-z0-9]{2,4})?$/.test(String(act.defaultLanguage))) s.settings.defaultLanguage = String(act.defaultLanguage);
    note(s, 'Publishing settings updated (' + s.settings.dailyVideoLimit + ' videos + ' + s.settings.dailyShortsLimit + ' Shorts/day).', now);
    return { state: s, ok: true, message: 'Publishing settings saved.' };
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
    if (act.pinnedComment !== undefined) v.pinnedComment = text(act.pinnedComment, 220);
    if (act.thumbnailUrl !== undefined) {
      const tu = text(act.thumbnailUrl, 500);
      if (tu && !/^https:\/\//.test(tu)) return fail('Custom thumbnail URL must start with https://');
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

  if (act.type === 'resolve_uncertain') {
    const v = findVideo(s, Number(act.id));
    if (!v) return fail('There is no video ' + act.id + '.');
    if (v.status !== 'uncertain') return fail('Video ' + v.id + ' is not marked uncertain.');
    const how = String(act.resolution || '').toLowerCase();
    if (how === 'retry') {
      v.status = 'awaiting';
      v.postingAt = null;
      v.postingMode = null;
      note(s, 'Video ' + v.id + ' returned to the queue after Studio check.', now);
      return { state: s, ok: true, message: 'Returned to Approve queue.' };
    }
    if (how === 'posted') {
      v.status = 'posted';
      v.postedAt = now.toISOString();
      const rawUrl = text(act.youtubeUrl, 200);
      if (rawUrl && /^https:\/\/(youtu\.be|www\.youtube\.com|youtube\.com)\//.test(rawUrl)) v.youtubeUrl = rawUrl;
      note(s, 'Video ' + v.id + ' confirmed posted in YouTube Studio.', now);
      return { state: s, ok: true, message: 'Marked as posted.' };
    }
    return fail('Choose retry or posted.');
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
  v.hookFormula = value.hookFormula || (v.hookScores[0] ? v.hookScores[0].formula : '');
  v.script = value.script;
  v.caption = value.caption;
  v.needsCheck = value.needsCheck;
  v.flagged = value.flagged;
  if (v.stage === 'idea') v.stage = 'script';
  note(s, 'Script written for ' + (G.formatOf(v) === 'short' ? 'Short ' : 'video ') + v.id + (value.needsCheck ? '. Some numbers are marked [CHECK] because the source does not contain them.' : '.'), now);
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
  let pickIdx = 0;
  if (Number.isInteger(value.bestIndex) && value.titles[value.bestIndex]) {
    pickIdx = value.bestIndex;
  } else if (Array.isArray(value.titleChecks) && value.titleChecks.length === value.titles.length) {
    value.titleChecks.forEach((c, i) => { if (c && c.score > (value.titleChecks[pickIdx] ? value.titleChecks[pickIdx].score : -1)) pickIdx = i; });
  }
  v.title = value.titles[pickIdx];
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
  if (value.pinnedComment !== undefined && value.pinnedComment !== '') v.pinnedComment = text(value.pinnedComment, 220);
  note(s, 'SEO description and ' + (v.tags.length) + ' tags written for video ' + v.id + '.', now);
  return { state: s, ok: true };
}

function applyShorts(state, id, value, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'awaiting') return { state: s, ok: false, message: 'That video changed while Shorts were extracted.' };
  const prevByHook = new Map();
  (v.shorts || []).forEach(sh => {
    if (sh && sh.promotedVideoId) prevByHook.set(String(sh.hook || '').toLowerCase(), sh.promotedVideoId);
  });
  v.shorts = (value.shorts || []).map(sh => Object.assign({
    loopNote: '',
    caption: '',
    promotedVideoId: prevByHook.get(String((sh && sh.hook) || '').toLowerCase()) || null
  }, sh));
  note(s, 'Found ' + v.shorts.length + ' Short' + (v.shorts.length === 1 ? '' : 's') + ' inside video ' + v.id + '.', now);
  return { state: s, ok: true };
}

function promoteShort(state, parentId, index, now) {
  const s = clone(state);
  const fail = message => ({ state: s, ok: false, message });
  const parent = findVideo(s, parentId);
  if (!parent) return fail('There is no video ' + parentId + '.');
  const sh = (parent.shorts || [])[index];
  if (!sh) return fail('That extracted Short does not exist.');
  if (sh.promotedVideoId) return fail('That Short is already queued as #' + sh.promotedVideoId + '.');

  const id = s.nextId++;
  const cleanTitle = text(String(sh.hook || '').replace(/[.!?]+$/, ''), 60) || text(parent.title, 60);
  const shortTitle = cleanTitle.slice(0, 62);
  const hs = sh.hookScore || ytTools.scoreHook(sh.hook || shortTitle);
  const rawCap = text(sh.caption || (sh.hook + ' — full breakdown on the channel.'), 285);
  const caption = /#shorts\b/i.test(rawCap) ? rawCap : (rawCap + ' #Shorts').slice(0, 300);
  const parentRef = parent.youtubeUrl ? ('\nFull video: ' + parent.youtubeUrl) : '';
  const description = text(caption + parentRef + '\n\n#Shorts', 5000);

  s.videos.push({
    id,
    title: shortTitle,
    kind: parent.kind || 'general',
    format: 'short',
    parentVideoId: parent.id,
    stage: 'script',
    status: 'awaiting',
    hooks: [sh.hook],
    hookScores: [hs],
    hookFormula: hs.formula || '',
    script: text(sh.script, 2500),
    loopNote: text(sh.loopNote || '', 200),
    caption,
    description,
    thumbText: text(sh.thumbText || '', 60),
    thumbnail: 'Vertical 9:16 frame, high contrast, overlay "' + text(sh.thumbText || '', 30) + '".',
    tags: [...new Set(['Shorts'].concat((parent.tags || []).slice(0, 12)))].slice(0, 15),
    pinnedComment: text(parent.pinnedComment || '', 220),
    file: '',
    fileVersion: 0,
    ok: 'no',
    okMark: null,
    scheduledAt: null,
    postedAt: null,
    callbackAt: null,
    topicId: parent.topicId || null,
    sourceText: parent.sourceText || '',
    urls: parent.urls || []
  });
  sh.promotedVideoId = id;
  const msg = 'Short #' + id + ' queued from video #' + parent.id + '.';
  note(s, msg, now);
  return { state: s, ok: true, message: msg, id };
}

/* ---------- posting ---------- */

/* Step 1 of an upload: check the five gates again, here on the server, then mark the video as
   uploading so a second tap or a second device cannot start another copy.
   Pass opts.schedule = true to allow uploading a future-slotted video using YouTube publishAt. */
function claimPost(state, id, now, opts) {
  const s = clone(state);
  const schedule = !!(opts && opts.schedule);
  const fail = message => ({ state: s, ok: false, message });
  const v = findVideo(s, id);
  if (!v) return fail('There is no video ' + id + '.');
  if (v.status === 'posting') return fail('Video ' + v.id + ' is already uploading.');
  if (v.status === 'scheduled') return fail('Video ' + v.id + ' is already scheduled on YouTube.');
  if (v.status === 'uncertain') return fail('Video ' + v.id + ' may already be on YouTube. Check YouTube Studio first.');
  if (v.status !== 'awaiting' || v.stage !== 'edited') return fail('Video ' + v.id + ' is not ready to post.');
  const lim = limitsFrom(s);
  const targetDay = schedule && v.scheduledAt && !isNaN(new Date(v.scheduledAt).getTime()) ? new Date(v.scheduledAt) : now;
  const fmt = G.formatOf(v);
  const fmtMax = fmt === 'short' ? lim.short : lim.video;
  if (G.usedOnDay(s.videos, targetDay, fmt) >= fmtMax || G.usedOnDay(s.videos, targetDay, null) >= lim.total) {
    return fail('The daily limit of ' + (G.usedOnDay(s.videos, targetDay, null) >= lim.total ? lim.total + ' total uploads' : fmtMax + ' ' + (fmt === 'short' ? 'Shorts' : 'posts')) + ' is used up.');
  }
  const e = G.evaluate(v, { now, paused: s.paused, videos: s.videos, limits: lim, schedule });
  if (!e.ready) return fail('Not yet: ' + e.blockers.map(b => b.label.toLowerCase() + ' (' + b.detail.toLowerCase() + ')').join('; ') + '.');
  v.status = 'posting';
  v.postingAt = now.toISOString();
  v.postingMode = schedule ? 'schedule' : 'post';
  note(s, (schedule ? 'Scheduling ' : 'Uploading ') + (fmt === 'short' ? 'Short ' : 'video ') + v.id + ' on YouTube.', now);
  return { state: s, ok: true, message: schedule ? 'Scheduling on YouTube.' : 'Uploading.', mode: v.postingMode };
}

/* Step 2: record what happened. Only a confirmed upload ever becomes "posted" or "scheduled". */
function finishPost(state, id, result, now) {
  const s = clone(state);
  const v = findVideo(s, id);
  if (!v || v.status !== 'posting') return { state: s, ok: false, message: 'That video is no longer uploading.' };
  const label = G.formatOf(v) === 'short' ? 'Short ' : 'Video ';
  if (result.ok) {
    v.youtubeId = result.id;
    v.youtubeUrl = result.url;
    if (result.shortsUrl) v.shortsUrl = result.shortsUrl;
    v.privacy = result.privacy;
    v.postingMode = null;
    if (result.thumbnailUploaded !== undefined) v.thumbnailUploaded = !!result.thumbnailUploaded;
    if (result.thumbnailNote) v.thumbnailNote = text(result.thumbnailNote, 160);
    if (result.scheduled && result.publishAt) {
      v.status = 'scheduled';
      v.publishAt = result.publishAt;
      v.postedAt = null;
      v.overdueNoted = false;
      const msg = label + v.id + ' scheduled on YouTube for ' + whenText(result.publishAt, now) + '.';
      note(s, msg + ' ' + result.url, now);
      return { state: s, ok: true, message: msg + (result.thumbnailNote ? ' (' + result.thumbnailNote + ')' : '') };
    }
    v.status = 'posted';
    v.postedAt = now.toISOString();
    v.publishAt = null;
    note(s, label + v.id + ' is on YouTube (' + result.privacy + '): ' + result.url, now);
    return { state: s, ok: true, message: 'Uploaded to YouTube as ' + result.privacy + '.' + (result.thumbnailNote ? ' (' + result.thumbnailNote + ')' : '') };
  }
  if (result.maybePosted) {
    v.status = 'uncertain';
    note(s, label + v.id + ': ' + result.message + ' Check YouTube Studio before trying again.', now);
    return { state: s, ok: false, message: result.message + ' Check YouTube Studio before trying again.' };
  }
  v.status = 'awaiting'; v.postingAt = null; v.postingMode = null;
  note(s, label + v.id + ' was not uploaded: ' + result.message, now);
  return { state: s, ok: false, message: result.message };
}

/* Updates posted and scheduled videos with live YouTube statistics and channel metrics. */
function applyStatsSync(state, statsById, channelStats, now) {
  const s = clone(state);
  let updated = 0;
  let promotedLive = 0;
  const isoNow = now.toISOString();
  s.videos.forEach(v => {
    if (!v.youtubeId || !statsById || !statsById[v.youtubeId]) return;
    const st = statsById[v.youtubeId];
    v.views = st.views;
    v.likes = st.likes;
    v.comments = st.comments;
    if (st.durationSec !== null && st.durationSec !== undefined) v.durationSec = st.durationSec;
    if (st.privacy) v.privacy = st.privacy;
    v.statsAt = isoNow;
    const hist = Array.isArray(v.viewHistory) ? v.viewHistory.slice(-11) : [];
    const last = hist[hist.length - 1];
    if (!last || now.getTime() - new Date(last.t).getTime() >= 15 * 60000 || last.v !== st.views) {
      hist.push({ t: isoNow, v: st.views });
      v.viewHistory = hist;
    }
    if (v.status === 'scheduled') {
      const pubTime = v.publishAt ? new Date(v.publishAt).getTime() : NaN;
      const futureOnYt = st.publishAt && new Date(st.publishAt).getTime() > now.getTime();
      if (st.privacy === 'public' || (!futureOnYt && Number.isFinite(pubTime) && now.getTime() >= pubTime)) {
        v.status = 'posted';
        v.postedAt = v.publishAt || isoNow;
        v.overdueNoted = false;
        promotedLive++;
        note(s, (G.formatOf(v) === 'short' ? 'Short ' : 'Video ') + v.id + ' is now live on YouTube (' + st.privacy + ').', now);
      }
    }
    updated++;
  });
  if (channelStats) {
    s.settings.channelStats = Object.assign({}, channelStats, { syncedAt: isoNow });
  }
  s.settings.lastStatsSyncAt = isoNow;
  if (updated || channelStats) {
    note(s, 'Synced live YouTube stats for ' + updated + ' video' + (updated === 1 ? '' : 's') + (promotedLive ? ' (' + promotedLive + ' newly live).' : '.'), now);
  }
  return { state: s, updated, promotedLive };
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
  SLOT_HOURS, VIDEO_SLOTS, SHORT_SLOTS, limitsFrom, emptyState, normalize, tick, applyAct, applyResearch,
  applyScript, applyTitle, applySeo, applyShorts, promoteShort, pickSlot, findVideo, inQueue, note,
  claimPost, finishPost, applyStatsSync, markCall, applyCallDecision, markRing, applyRingDecision
};
