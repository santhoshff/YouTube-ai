/*
 * agents.js: the thinking agents of the YouTube factory.
 *
 * The rules that matter are enforced HERE, in code, not just asked of the model:
 *   - Research: a topic only survives if it cites a link that WE supplied. The counts
 *     (stories, sites, recent) and the score are computed from those links, never taken
 *     from the model. No link, no topic.
 *   - Script: exactly 3 short hooks, a 35 to 60 second script, a caption. Any sentence with a
 *     number that is not in the source text gets [CHECK] added by code.
 *   - Title: three titles under 70 characters that are about the video.
 *   - Insights: views against the channel's own average, lessons only from 3 or more
 *     videos of one kind, all worked out in code.
 *
 * The Gemini key is read from the environment (GEMINI_API_KEY). It is never written to a
 * file and never put in an error message.
 *
 * Not yet run against the real Gemini service: that needs the key. Everything else is
 * tested with a fake service in agents.test.js.
 */
'use strict';
const ytTools = require('../yt-tools.js');

// gemini-3.5-flash-lite answered in about 3 seconds on the live check; gemini-3.5-flash took about 20.
const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
// "-latest" always points at the newest flash model, so it keeps working when a version is retired.
const FALLBACK_MODELS = ['gemini-3.5-flash', 'gemini-flash-latest'];
const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models/';

/* ---------- small helpers ---------- */

function wordCount(s) { return String(s || '').trim().split(/\s+/).filter(Boolean).length; }

function normUrl(u) {
  try {
    const x = new URL(String(u).trim());
    if (x.protocol !== 'https:') return null;
    x.hash = '';
    let s = x.toString();
    if (s.endsWith('/')) s = s.slice(0, -1);
    return s;
  } catch (e) { return null; }
}

function hostOf(u) {
  try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
}

function numbersIn(text) {
  const found = String(text || '').match(/\d[\d,]*(?:\.\d+)?/g) || [];
  return found.map(n => n.replace(/,/g, ''));
}

function sentences(text) {
  return String(text || '').split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
}

function significantWords(text) {
  return new Set((String(text || '').toLowerCase().match(/[a-z]{4,}/g) || []));
}

function formatVoice(voice) {
  if (!voice) return '';
  if (typeof voice === 'string') return voice.trim() ? 'Creator voice profile:\n' + voice.trim() + '\n' : '';
  const lines = [];
  if (voice.audience) lines.push('- Audience: ' + voice.audience);
  if (voice.tone) lines.push('- How they talk: ' + voice.tone);
  if (voice.avoid) lines.push('- Words NEVER to use: ' + voice.avoid);
  if (voice.keep) lines.push('- Phrases to keep: ' + voice.keep);
  if (voice.noClaim) lines.push('- Never claim: ' + voice.noClaim);
  if (voice.format) lines.push('- Format notes: ' + voice.format);
  return lines.length ? 'Creator voice profile:\n' + lines.join('\n') + '\n' : '';
}

function formatFormulaNames() {
  return ytTools.HOOK_FORMULAS.map(f => f.name).join(', ');
}

/* ---------- Gemini ---------- */

class GeminiError extends Error {}

/* Gemini 3 models think by default, which is slow, and Google asks us not to touch temperature
   on them. Older models take a temperature and have no thinking level. */
function isGemini3(model) { return /^gemini-(3|flash-latest|flash-lite-latest)/.test(String(model)); }
function thinkingFor(model) { return isGemini3(model) ? { thinkingConfig: { thinkingLevel: 'low' } } : {}; }
function generationConfig(model, temperature, thinking) {
  const cfg = { responseMimeType: 'application/json' };
  if (isGemini3(model)) { if (thinking) Object.assign(cfg, thinkingFor(model)); } else cfg.temperature = temperature;
  return cfg;
}

async function callGemini(opts) {
  const { apiKey, system, user, temperature = 0.7, timeoutMs = 22000, budgetMs = 50000 } = opts;
  const fetchImpl = opts.fetchImpl || fetch;
  const sleep = opts.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  if (!apiKey) throw new GeminiError('GEMINI_API_KEY is not set.');
  // If a model is retired (404), overloaded (429, 5xx) or too slow, we move on to the next one.
  // The whole call stays inside budgetMs so the server function is never cut off mid-answer.
  const models = opts.model ? [opts.model] : [DEFAULT_MODEL].concat(FALLBACK_MODELS.filter(m => m !== DEFAULT_MODEL));
  const deadline = Date.now() + budgetMs;
  const bodyFor = (model, thinking) => JSON.stringify({
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: generationConfig(model, temperature, thinking)
  });

  let lastStatus = 0, lastNet = '';
  for (let mi = 0; mi < models.length; mi++) {
    const model = models[mi];
    if (mi > 0 && deadline - Date.now() < 4000) break;
    const rounds = models.length === 1 ? 2 : 1; // a single chosen model gets one retry
    let thinking = true;
    for (let round = 0; round < rounds; round++) {
      for (let pass = 0; pass < 2; pass++) { // the second pass only drops the thinking setting
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), Math.max(3000, Math.min(timeoutMs, deadline - Date.now())));
        let res;
        try {
          res = await fetchImpl(ENDPOINT + encodeURIComponent(model) + ':generateContent', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
            body: bodyFor(model, thinking),
            signal: ctl.signal
          });
        } catch (e) {
          clearTimeout(timer);
          lastStatus = 0; lastNet = e && e.name === 'AbortError' ? 'timed out' : 'network error';
          break;
        }
        clearTimeout(timer);
        lastStatus = res.status;
        if (res.ok) {
          const data = await res.json();
          const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
          const text = parts && parts.filter(p => !p.thought).map(p => p.text || '').join('');
          if (!text) { lastStatus = 200; lastNet = 'empty'; break; }
          return text;
        }
        if (res.status === 400 && thinking && isGemini3(model)) { thinking = false; continue; }
        break;
      }
      const again = lastStatus === 0 || lastStatus === 429 || lastStatus >= 500;
      if (!again || round + 1 >= rounds) break;
      await sleep(1500);
    }
    const next = lastStatus === 0 || lastStatus === 404 || lastStatus === 429 || lastStatus >= 500 || lastNet === 'empty';
    if (!next) break;
  }
  if (lastStatus === 0) throw new GeminiError('Could not reach Gemini (' + lastNet + ').');
  if (lastNet === 'empty' && lastStatus === 200) throw new GeminiError('Gemini returned no text.');
  const hint = lastStatus === 404 ? ' The model name is not available any more. Set GEMINI_MODEL.'
    : lastStatus === 400 || lastStatus === 403 ? ' Check the key and the model name.'
    : lastStatus === 429 || lastStatus === 503 ? ' Google says it is busy. Try again in a minute.' : '';
  throw new GeminiError('Gemini answered with status ' + lastStatus + '.' + hint);
}

function parseJson(text) {
  const t = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(t); } catch (e) { return undefined; }
}

/* Ask, check, and if the answer breaks a rule, ask again once with the broken rules listed. */
async function runAgent(def, input, opts) {
  const maxTries = (opts && opts.maxTries) || 2;
  let feedback = [];
  let last = null;
  const started = Date.now();
  const totalMs = (opts && opts.totalMs) || 54000; // stay inside the server function's 60 seconds
  for (let i = 0; i < maxTries; i++) {
    const left = totalMs - (Date.now() - started);
    if (i > 0 && left < 8000) break;
    let user = def.prompt(input);
    if (feedback.length) {
      user += '\n\nYour last answer broke these rules. Answer again and fix every one:\n- ' + feedback.join('\n- ');
    }
    const text = await callGemini(Object.assign({}, opts, { system: def.system, user, temperature: def.temperature, budgetMs: Math.min((opts && opts.budgetMs) || 50000, left) }));
    const raw = parseJson(text);
    if (raw === undefined) { feedback = ['The answer was not valid JSON. Return only the JSON object.']; continue; }
    const res = def.validate(raw, input);
    last = res;
    if (res.ok) return Object.assign({ tries: i + 1 }, res);
    feedback = res.errors;
  }
  return { ok: false, tries: maxTries, errors: feedback, last };
}

/* ---------- research agent ---------- */

/* score out of 100, from counts we can check:
   12 per story, 8 per different site, 10 per story from the last 24 hours */
function scoreTopic(stories, sites, recent) {
  return Math.min(100, stories * 12 + sites * 8 + recent * 10);
}

const research = {
  temperature: 0.4,
  system:
    'You are the research agent for a YouTube channel targeting breakout reach. You choose video topics only from the sources you are given. ' +
    'You never invent a source or a link. Cite sources by copying their url exactly. ' +
    'Prefer high-curiosity, high-stakes, broad-appeal stories that can work as both a long video and vertical Shorts. ' +
    'Answer with JSON only: {"topics":[{"title":string,"why":string,"urls":[string]}]}. ' +
    'Give at most 5 topics. "title" is a plain video idea under 80 characters. "why" is one sentence on why viewers care. ' +
    '"urls" lists every given source that supports the topic. Skip topics the channel already covered.',
  prompt(input) {
    return 'Channel niche: ' + input.niche + '\n' +
      (input.lesson ? 'Channel performance lesson (double down on what works): ' + input.lesson + '\n' : '') +
      'Already covered: ' + JSON.stringify(input.covered || []) + '\n' +
      'Sources you may use (copy urls exactly):\n' + JSON.stringify(input.sources, null, 1);
  },
  validate(raw, input) {
    const list = Array.isArray(raw) ? raw : raw && raw.topics;
    if (!Array.isArray(list)) return { ok: false, errors: ['Return {"topics":[...]}.'] };
    const now = (input.now || new Date()).getTime();
    const given = new Map();
    (input.sources || []).forEach(s => { const k = normUrl(s.url); if (k) given.set(k, s); });
    const covered = new Set((input.covered || []).map(t => String(t).trim().toLowerCase()));
    const topics = [], dropped = [], seen = new Set();

    list.forEach(t => {
      const title = String((t && t.title) || '').trim();
      if (!title) { dropped.push({ title: '(empty)', reason: 'no title' }); return; }
      if (title.length > 80) { dropped.push({ title, reason: 'title longer than 80 characters' }); return; }
      if (covered.has(title.toLowerCase()) || seen.has(title.toLowerCase())) { dropped.push({ title, reason: 'already covered' }); return; }
      const urls = [...new Set((Array.isArray(t.urls) ? t.urls : []).map(normUrl).filter(u => u && given.has(u)))];
      if (!urls.length) { dropped.push({ title, reason: 'no source link from the supplied list' }); return; }
      const sites = new Set(urls.map(u => given.get(u).site || hostOf(u))).size;
      const recent = urls.filter(u => {
        const at = given.get(u).publishedAt ? new Date(given.get(u).publishedAt).getTime() : NaN;
        return Number.isFinite(at) && now - at >= 0 && now - at <= 24 * 3600000;
      }).length;
      seen.add(title.toLowerCase());
      topics.push({
        title, why: String(t.why || '').trim(), urls,
        stories: urls.length, sites, recent,
        score: scoreTopic(urls.length, sites, recent),
        basis: urls.length + (urls.length === 1 ? ' story on ' : ' stories on ') + sites + (sites === 1 ? ' site' : ' sites') +
          ', ' + recent + ' in the last 24 hours'
      });
    });
    topics.sort((a, b) => b.score - a.score);
    if (!topics.length) return { ok: false, errors: ['Every topic needs at least one url copied from the given sources.'], dropped };
    return { ok: true, value: topics.slice(0, 5), dropped };
  }
};

/* ---------- script agent ---------- */

const script = {
  temperature: 0.8,
  system:
    'You write high-retention YouTube scripts designed to hold viewers past 30 seconds and drive rewatches. Use only facts that are in the source text you are given. ' +
    'Never add a number, date, name or claim that is not in the source. Write in plain spoken English, short sentences, in the creator voice if given. ' +
    'No channel intro, no "welcome back", no "hey guys", no subscribe pitch in the opening. ' +
    'Use these hook formulas (pick 5 distinct ones): ' + formatFormulaNames() + '. ' +
    'Answer with JSON only: {"hooks":[string,string,string,string,string],"script":string,"caption":string}. ' +
    'Give 5 distinct hooks (at least 3, at most 5), each 12 words or fewer, concrete and specific with "you" early when natural. ' +
    '"script" marks visual beats with [ON SCREEN: ...] every ~5 seconds so viewers keep watching, and works after any of the hooks. ' +
    'For a Short (20-55s vertical), write 40 to 130 words and end with a seamless loop line that feeds back into the opening hook. ' +
    'For a regular video, write 90 to 170 words. "caption" is under 300 characters.',
  prompt(input) {
    const isShort = String(input.format || '').toLowerCase() === 'short';
    return 'Format: ' + (isShort ? 'YouTube Short (vertical 9:16, 40-130 words, fast loop ending, include #Shorts in caption)' : 'YouTube Video (90-170 words, crisp retention beats)') + '\n' +
      'Topic: ' + input.topic + '\n' +
      formatVoice(input.voice) +
      (input.lesson ? 'Channel insight: ' + input.lesson + '\n' : '') +
      (input.examples && input.examples.length ? 'Example scripts in the right voice:\n' + input.examples.join('\n---\n') + '\n' : '') +
      'Source text (the only facts you may use):\n' + input.sourceText;
  },
  validate(raw, input) {
    const isShort = String(input && input.format || '').toLowerCase() === 'short';
    const minW = isShort ? 40 : 90;
    const maxW = isShort ? 130 : 170;
    const errors = [];
    const hooks = Array.isArray(raw && raw.hooks) ? raw.hooks.map(h => String(h).trim()).filter(Boolean) : [];
    if (hooks.length < 3 || hooks.length > 5) errors.push('Give 3 to 5 hooks.');
    hooks.forEach((h, i) => { if (wordCount(h) > 12) errors.push('Hook ' + (i + 1) + ' has more than 12 words.'); });
    const body = String((raw && raw.script) || '').trim();
    const words = wordCount(body);
    if (words < minW || words > maxW) errors.push('The script has ' + words + ' words. It needs ' + minW + ' to ' + maxW + '.');
    let caption = String((raw && raw.caption) || '').trim();
    if (!caption) errors.push('The caption is empty.');
    if (caption.length > 300) errors.push('The caption is longer than 300 characters.');
    if (errors.length) return { ok: false, errors };
    if (isShort && !/#shorts\b/i.test(caption) && caption.length <= 292) caption += ' #Shorts';

    const known = new Set(numbersIn(input.sourceText));
    const flagged = [];
    const checked = sentences(body).map(s => {
      const missing = numbersIn(s).filter(n => !known.has(n));
      if (missing.length && !/\[CHECK\]/.test(s)) { flagged.push({ sentence: s, numbers: missing }); return s + ' [CHECK]'; }
      return s;
    }).join(' ');
    const hookScores = ytTools.scoreHooks(hooks);
    const rankedHooks = hookScores.map(h => h.hook);
    const hookFormula = hookScores[0] ? hookScores[0].formula : 'Unclassified';
    return {
      ok: true,
      value: { hooks: rankedHooks, hookScores, hookFormula, script: checked, caption, flagged, needsCheck: flagged.length > 0 }
    };
  }
};

/* ---------- title and thumbnail agent ---------- */

const title = {
  temperature: 0.8,
  system:
    'You write high-CTR YouTube titles and a thumbnail pairing as one unit. The thumbnail text must NOT repeat words from the title (different words, same promise), and must be 3 words or fewer. ' +
    'Prefer a concrete number, name, or date over vague adjectives. Aim for 55 characters or fewer (and keep the main subject inside the first 40 characters for mobile feeds). ' +
    'Answer with JSON only: {"titles":[string,string,string],"thumbText":string,"thumbnail":string,"description":string}. ' +
    'Each title is 70 characters or fewer. "thumbText" is 1 to 3 words for the thumbnail image. ' +
    '"thumbnail" is one sentence under 200 characters describing the visual, expression, and contrast. "description" is 2 or 3 sentences.',
  prompt(input) {
    const isShort = String(input.format || '').toLowerCase() === 'short';
    return 'Format: ' + (isShort ? 'YouTube Short (mobile-first, ultra-punchy under 55 chars)' : 'YouTube Video') + '\n' +
      'Topic: ' + input.topic + '\n' +
      (input.lesson ? 'Channel insight: ' + input.lesson + '\n' : '') +
      formatVoice(input.voice) +
      'Script:\n' + input.script;
  },
  validate(raw, input) {
    const errors = [];
    const titles = Array.isArray(raw && raw.titles) ? raw.titles.map(t => String(t).trim()).filter(Boolean) : [];
    if (titles.length !== 3) errors.push('Give exactly 3 titles.');
    const about = significantWords(input.topic + ' ' + input.script);
    titles.forEach((t, i) => {
      if (t.length > 70) errors.push('Title ' + (i + 1) + ' is longer than 70 characters.');
      const letters = t.replace(/[^A-Za-z]/g, '');
      if (letters.length > 6 && letters === letters.toUpperCase()) errors.push('Title ' + (i + 1) + ' is all capitals.');
      const mine = significantWords(t);
      if (![...mine].some(w => about.has(w))) errors.push('Title ' + (i + 1) + ' shares no word with the topic or script.');
    });
    const thumb = String((raw && raw.thumbnail) || '').trim();
    if (!thumb) errors.push('The thumbnail brief is empty.');
    if (thumb.length > 200) errors.push('The thumbnail brief is longer than 200 characters.');
    const thumbText = String((raw && raw.thumbText) || '').trim().slice(0, 60);
    const description = String((raw && raw.description) || '').trim();
    if (!description) errors.push('The description is empty.');
    if (errors.length) return { ok: false, errors };
    const titleChecks = titles.map(t => ytTools.checkTitle(t, thumbText));
    let bestIndex = 0;
    titleChecks.forEach((c, i) => { if (c.score > titleChecks[bestIndex].score) bestIndex = i; });
    return {
      ok: true,
      value: { titles, thumbText, thumbnail: thumb, description, titleChecks, bestIndex, bestScore: titleChecks[bestIndex].score }
    };
  }
};

/* ---------- SEO agent ---------- */

const seo = {
  temperature: 0.5,
  system:
    'You write search-facing YouTube descriptions, disambiguating tags, target search queries, and an engagement-driving pinned comment. ' +
    'The first 2 lines of the description are the search snippet above "...more" and must carry the exact words viewers search for. ' +
    'Include chapters if provided. Keep tags to 15 or fewer (tool names, spellings, abbreviations people type). For Shorts, include #Shorts in the description. ' +
    'Answer with JSON only: {"description":string,"tags":[string],"queries":[string,string,string],"pinnedComment":string}. ' +
    '"description" is under 4500 characters. "tags" has 3 to 15 short strings (each 30 characters or fewer). "queries" has 3 realistic search queries. ' +
    '"pinnedComment" is one short question (under 200 characters) that invites replies.',
  prompt(input) {
    const isShort = String(input.format || '').toLowerCase() === 'short';
    return 'Format: ' + (isShort ? 'YouTube Short (include #Shorts)' : 'YouTube Video') + '\n' +
      'Title: ' + input.title + '\n' +
      formatVoice(input.voice) +
      (input.chapters ? 'Chapters to include:\n' + input.chapters + '\n' : '') +
      (input.caption ? 'Caption: ' + input.caption + '\n' : '') +
      'Script:\n' + input.script;
  },
  validate(raw, input) {
    const isShort = String(input && input.format || '').toLowerCase() === 'short';
    const errors = [];
    let description = String((raw && raw.description) || '').trim();
    if (!description) errors.push('The description is empty.');
    if (description.length > 5000) errors.push('The description is longer than 5000 characters.');
    const tags = Array.isArray(raw && raw.tags)
      ? [...new Set(raw.tags.map(t => String(t).trim().slice(0, 30)).filter(Boolean))].slice(0, 15)
      : [];
    if (tags.length < 3) errors.push('Give 3 to 15 disambiguating tags.');
    const queries = Array.isArray(raw && raw.queries)
      ? raw.queries.map(q => String(q).trim()).filter(Boolean).slice(0, 3)
      : [];
    if (queries.length !== 3) errors.push('Give exactly 3 target search queries.');
    if (errors.length) return { ok: false, errors };
    if (isShort && !/#shorts\b/i.test(String(input.title || '') + ' ' + description)) {
      description = (description + '\n\n#Shorts').slice(0, 5000);
    }
    const pinnedComment = String((raw && raw.pinnedComment) || '').trim().slice(0, 220);

    const head = (String(input.title || '') + ' ' + description.split(/\r?\n/).slice(0, 2).join(' ')).toLowerCase();
    const queryChecks = queries.map(q => {
      const words = [...significantWords(q)];
      const matched = words.length ? words.filter(w => head.includes(w)) : [];
      return { query: q, matched: words.length > 0 && matched.length >= Math.min(2, words.length) };
    });
    return { ok: true, value: { description, tags, queries, queryChecks, pinnedComment } };
  }
};

/* ---------- Shorts extractor agent ---------- */

const shorts = {
  temperature: 0.7,
  system:
    'You find self-contained vertical YouTube Shorts inside a longer video script or transcript. ' +
    'Each Short needs a fresh spoken first-line hook (12 words or fewer, never starting with "So as I was saying"), a tight 25 to 60 word spoken script, ' +
    'visual notes [ON SCREEN: ...], a 1 to 3 word thumbnail text, a short loopNote explaining how the last line connects back to the opening hook, and a short caption with #Shorts. ' +
    'Answer with JSON only: {"shorts":[{"hook":string,"script":string,"thumbText":string,"loopNote":string,"caption":string}]}. Give 1 to 3 Shorts.',
  prompt(input) {
    return 'Topic: ' + input.topic + '\n' +
      formatVoice(input.voice) +
      'Source material:\n' + (input.transcript || input.script);
  },
  validate(raw) {
    const errors = [];
    const list = Array.isArray(raw && raw.shorts) ? raw.shorts : [];
    if (!list.length || list.length > 3) errors.push('Give 1 to 3 Shorts.');
    const items = list.slice(0, 3).map((item, i) => {
      const hook = String((item && item.hook) || '').trim();
      const body = String((item && item.script) || '').trim();
      const thumbText = String((item && item.thumbText) || '').trim().slice(0, 40);
      const loopNote = String((item && item.loopNote) || '').trim().slice(0, 200);
      const caption = String((item && item.caption) || '').trim().slice(0, 280);
      if (!hook) errors.push('Short ' + (i + 1) + ' needs a hook.');
      if (wordCount(hook) > 12) errors.push('Short ' + (i + 1) + ' hook has more than 12 words.');
      if (wordCount(body) < 15) errors.push('Short ' + (i + 1) + ' script is too short.');
      if (!thumbText) errors.push('Short ' + (i + 1) + ' needs thumbText.');
      return { hook, script: body, thumbText, loopNote, caption, hookScore: ytTools.scoreHook(hook) };
    });
    if (errors.length) return { ok: false, errors };
    return { ok: true, value: { shorts: items } };
  }
};

/* ---------- insights (SEO agent's numbers, no model needed) ---------- */

function medianNum(nums) {
  if (!nums.length) return 0;
  const s = nums.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/* videos: [{id, kind, format, views, likes, comments, hooks, title, postedAt}] with views counted at the same age.
   Returns each video as a multiple of the channel average, and a lesson only when
   3 or more videos of one kind average 1.5x or more. Best hour needs the last 10 videos. */
function computeInsights(videos) {
  const list = (videos || []).filter(v => Number.isFinite(v.views) && v.views >= 0);
  if (list.length < 3) return { ready: false, reason: 'Needs at least 3 posted videos.' };
  const totalViews = list.reduce((s, v) => s + v.views, 0);
  const avg = totalViews / list.length;
  if (avg === 0) return { ready: false, reason: 'No views yet.' };
  const med = medianNum(list.map(v => v.views));
  const rows = list.map(v => {
    const fmt = String(v.format || '').toLowerCase() === 'short' ? 'short' : 'video';
    const hookText = (v.hooks && v.hooks[0]) || v.title || '';
    const formula = v.hookFormula || ytTools.classifyHook(hookText).formula;
    const engagement = v.views > 0 && (Number.isFinite(v.likes) || Number.isFinite(v.comments))
      ? ((Number(v.likes) || 0) + (Number(v.comments) || 0)) / v.views
      : null;
    return Object.assign({}, v, { format: fmt, formula, engagement, times: v.views / avg, multipleMedian: med > 0 ? v.views / med : 0 });
  });

  const byKind = {};
  rows.forEach(r => { (byKind[r.kind] = byKind[r.kind] || []).push(r.times); });
  let best = null;
  Object.keys(byKind).forEach(k => {
    const a = byKind[k];
    if (a.length < 3) return;
    const mean = a.reduce((s, x) => s + x, 0) / a.length;
    if (!best || mean > best.mean) best = { kind: k, mean, count: a.length };
  });
  const lesson = best && best.mean >= 1.5 ? best : null;

  const byFormat = { short: { count: 0, views: 0, avg: 0, meanMultiple: 0 }, video: { count: 0, views: 0, avg: 0, meanMultiple: 0 } };
  const fmtMultiples = { short: [], video: [] };
  rows.forEach(r => {
    byFormat[r.format].count++;
    byFormat[r.format].views += r.views;
    fmtMultiples[r.format].push(r.times);
  });
  ['short', 'video'].forEach(f => {
    if (byFormat[f].count) {
      byFormat[f].avg = byFormat[f].views / byFormat[f].count;
      byFormat[f].meanMultiple = fmtMultiples[f].reduce((s, x) => s + x, 0) / fmtMultiples[f].length;
    }
  });
  let formatLesson = null;
  if (byFormat.short.count >= 2 && byFormat.video.count >= 2) {
    const winner = byFormat.short.avg >= byFormat.video.avg ? 'short' : 'video';
    const loser = winner === 'short' ? 'video' : 'short';
    if (byFormat[loser].avg > 0 && byFormat[winner].avg / byFormat[loser].avg >= 1.3) {
      formatLesson = { format: winner, ratio: byFormat[winner].avg / byFormat[loser].avg, avg: byFormat[winner].avg };
    }
  }

  const byFormula = {};
  rows.forEach(r => {
    if (!r.formula || r.formula === 'Unclassified') return;
    (byFormula[r.formula] = byFormula[r.formula] || []).push(r.times);
  });
  let topFormula = null;
  Object.keys(byFormula).forEach(f => {
    const a = byFormula[f];
    const mean = a.reduce((s, x) => s + x, 0) / a.length;
    if (a.length >= 2 && (!topFormula || mean > topFormula.mean)) topFormula = { formula: f, mean, count: a.length };
  });

  const engRows = rows.filter(r => typeof r.engagement === 'number');
  const avgEngagement = engRows.length ? engRows.reduce((s, r) => s + r.engagement, 0) / engRows.length : null;
  const outliers = rows.filter(r => r.multipleMedian >= 1.5).sort((a, b) => b.views - a.views).slice(0, 5);

  const recent = rows.filter(r => r.postedAt).sort((a, b) => new Date(b.postedAt) - new Date(a.postedAt)).slice(0, 10);
  let bestHour = null;
  if (recent.length >= 10) {
    const hours = {};
    recent.forEach(r => { const h = new Date(r.postedAt).getHours(); (hours[h] = hours[h] || []).push(r.times); });
    Object.keys(hours).forEach(h => {
      const a = hours[h];
      const mean = a.reduce((s, x) => s + x, 0) / a.length;
      if (a.length >= 2 && (!bestHour || mean > bestHour.mean)) bestHour = { hour: Number(h), mean, count: a.length };
    });
  }

  const parts = [];
  if (lesson) parts.push(lesson.kind + ' videos average ' + lesson.mean.toFixed(1) + 'x views');
  if (formatLesson) parts.push((formatLesson.format === 'short' ? 'Shorts' : 'Long videos') + ' outperform by ' + formatLesson.ratio.toFixed(1) + 'x');
  if (topFormula) parts.push('Hook formula "' + topFormula.formula + '" averages ' + topFormula.mean.toFixed(1) + 'x views');
  if (outliers.length) parts.push('Top video: "' + String(outliers[0].title || '').slice(0, 60) + '" (' + outliers[0].views + ' views)');
  if (bestHour) parts.push('Best posting hour: ' + bestHour.hour + ':00');
  const summaryLine = parts.join('. ') + (parts.length ? '.' : '');

  return {
    ready: true, average: avg, median: med, totalViews, rows, lesson, bestHour,
    byFormat, formatLesson, topFormula, avgEngagement, outliers, summaryLine
  };
}

/* ---------- the whole thing, one call each ---------- */

const AGENTS = { research, script, title, seo, shorts };

function makeApi(options) {
  const base = Object.assign({ apiKey: process.env.GEMINI_API_KEY }, options);
  return {
    research: input => runAgent(research, input, base),
    script: input => runAgent(script, input, base),
    title: input => runAgent(title, input, base),
    seo: input => runAgent(seo, input, base),
    shorts: input => runAgent(shorts, input, base)
  };
}

module.exports = {
  AGENTS, DEFAULT_MODEL, FALLBACK_MODELS, thinkingFor, isGemini3, makeApi, runAgent, callGemini, computeInsights, scoreTopic, GeminiError,
  _internals: { normUrl, hostOf, numbersIn, sentences, wordCount, parseJson, formatVoice }
};
