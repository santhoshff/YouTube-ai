/*
 * yt-tools.js: deterministic YouTube creator tools ported from youtube-agent-skill.
 *
 * Pure functions, zero dependencies, UMD-compatible (Node.js + browser).
 * Includes:
 *   - HOOK_FORMULAS: 21 YouTube hook formulas
 *   - scoreHook / scoreHooks: 5-property hook panel & formula classifier
 *   - checkTitle: title + thumbnail pairing linter (desktop 60 / mobile 40 / duplication)
 *   - parseTranscript: .srt, .vtt, and Whisper .json parser
 *   - analyzeDeadAir: Edit Decision List (DEAD gaps, FILLER cues, REPEAT retakes)
 *   - generateChapters: YouTube-validated timestamp chapters from transcript
 *   - analyzeRetention: YouTube Studio audience-retention CSV analyzer
 *   - analyzeOutliers: niche outlier analyzer by own-channel median multiple
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.YtTools = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------- 21 Hook Formulas ---------- */

  var HOOK_FORMULAS = [
    {
      id: 'the-statistic',
      name: 'The Statistic',
      shape: 'A number the viewer did not know, stated flat, then the consequence.',
      example: '97% of the people who start a channel quit before video 30. Here is what the other 3% do differently.',
      failsWhen: 'Dies if the number is vague or unverifiable. Say the source out loud.',
      match: ['\\b\\d+(\\.\\d+)?\\s?%', '\\b\\d+ (out of|in) \\d+\\b', '\\b\\d{2,}(,\\d{3})+\\b']
    },
    {
      id: 'someone-elses-result',
      name: "Someone Else's Result",
      shape: 'A named person\'s outcome, then the mechanism.',
      example: 'This channel went from 400 subscribers to 200,000 in seven months on one format. I mapped it.',
      failsWhen: 'Do not invent the number. If you cannot name the channel, use a different formula.',
      match: ['\\bthis (channel|guy|creator|account)\\b', '\\bwent from .* to\\b', '\\bin (a|one|two|three|\\d+) (week|month|year)s?\\b']
    },
    {
      id: 'the-mistake',
      name: 'The Mistake',
      shape: 'Name the error the viewer is probably making right now.',
      example: 'Your first 30 seconds are why nobody finishes your videos. It is not the topic.',
      failsWhen: 'Only works if the mistake is common and the viewer can check it in one second.',
      match: ["\\byou('re| are) (probably |still )?(doing|making)\\b", '\\bthe (mistake|reason) (everyone|most people|nobody)\\b', '\\bstop (doing )?\\b']
    },
    {
      id: 'contrarian-flip',
      name: 'Contrarian Flip',
      shape: 'State the accepted advice, then reject it.',
      example: 'Everyone says post daily. I posted once a week for a year and tripled the channel.',
      failsWhen: 'Needs evidence in the next 15 seconds or it reads as contrarian for its own sake.',
      match: ['\\beveryone (says|thinks|tells you)\\b', '\\bis (actually )?wrong\\b', '\\bnobody (tells|talks about)\\b']
    },
    {
      id: 'the-reveal',
      name: 'The Reveal',
      shape: 'Promise a specific thing will be shown, then show it.',
      example: 'I am going to show you the exact prompt, on screen, that wrote this video.',
      failsWhen: 'You have to actually show it, early. A reveal at 8:00 is a retention cliff at 1:00.',
      match: ["\\bI('m| am) going to show you\\b", "\\bhere('s| is) (the|exactly)\\b", '\\bon screen\\b']
    },
    {
      id: 'the-superlative',
      name: 'The Superlative',
      shape: 'The single best/worst/fastest of a category.',
      example: 'This is the fastest way to turn one long video into thirty Shorts.',
      failsWhen: 'Superlatives are cheap. Earn it by naming what it beat.',
      match: ['\\bthe (best|worst|fastest|easiest|only)\\b', '\\bnumber one\\b']
    },
    {
      id: 'the-clock',
      name: 'The Clock',
      shape: 'Bound the payoff in time.',
      example: 'In the next six minutes you will have a working title, thumbnail and script for your next video.',
      failsWhen: "The clock has to be true. Overrun it and the next video's hook is not believed.",
      match: ['\\bin (the next )?\\d+ (seconds|minutes|hours)\\b', '\\bby the end of this video\\b', '\\bunder \\d+\\b']
    },
    {
      id: 'i-tried-it',
      name: 'I Tried It',
      shape: 'First-person experiment with a stated cost.',
      example: 'I let an AI run my channel for 30 days. I did not touch the uploads.',
      failsWhen: 'Needs a real cost - time, money, risk - or there is no stake.',
      match: ['\\bI (tried|spent|tested|let|gave)\\b', '\\bfor \\d+ (days|weeks|months)\\b', "\\bso you don'?t have to\\b"]
    },
    {
      id: 'the-question',
      name: 'The Question',
      shape: 'Ask the exact question the viewer typed into search.',
      example: 'Why do your videos die at 30 seconds when the topic is fine?',
      failsWhen: "Must be the viewer's question, not yours. Pull it from your own comments.",
      match: ['^(why|how|what|when|should|can|do|does|is)\\b', '\\?\\s*$']
    },
    {
      id: 'the-before-after',
      name: 'Before and After',
      shape: 'Two states, one cut between them.',
      example: 'This was my thumbnail. This is my thumbnail now. Same video, four times the click-through.',
      failsWhen: 'Only works with a visual. Do not use it on a talking-head-only video.',
      match: ['\\bbefore\\b.*\\bafter\\b', '\\bthis was\\b.*\\bthis is\\b', '\\bused to\\b']
    },
    {
      id: 'the-teardown',
      name: 'The Teardown',
      shape: 'Take a real thing apart in public.',
      example: 'I pulled the nine most-viewed AI videos of the month and broke down what the titles share.',
      failsWhen: 'Name what you pulled and how many. A teardown of one example is an anecdote.',
      match: ['\\b(broke|break|breaking) (it )?down\\b', '\\bteardown\\b', '\\banalys(ed|is|e)\\b', '\\bI pulled\\b']
    },
    {
      id: 'the-stack',
      name: 'The Stack',
      shape: 'Two named tools combined into one outcome.',
      example: "Claude plus your YouTube Studio export gives you next week's upload schedule in one prompt.",
      failsWhen: 'Both tools must be nameable and the outcome must need both.',
      match: ['\\b\\w+ (plus|\\+) \\w+\\b', '\\bcombine\\b', '\\btogether\\b']
    },
    {
      id: 'the-warning',
      name: 'The Warning',
      shape: 'A cost the viewer is about to pay.',
      example: 'Do not upload another video until you check this one setting.',
      failsWhen: 'If the cost is small the hook is a lie. Reserve it.',
      match: ['\\bdo not\\b', "\\bdon'?t (upload|post|publish|start)\\b", '\\bbefore you\\b', '\\bstop\\b']
    },
    {
      id: 'the-list',
      name: 'The List',
      shape: 'A counted set, with the count in the first line.',
      example: 'Seven things I would do differently if I started a channel in 2026.',
      failsWhen: 'The count must be exact and every item must be different in kind.',
      match: ['^\\d+ \\w+', '\\b(here are|these are) \\d+\\b']
    },
    {
      id: 'the-receipt',
      name: 'The Receipt',
      shape: 'Show the artifact first, explain second.',
      example: "This is the analytics page. This video did 40% of the channel's watch time. Here is why.",
      failsWhen: 'Requires a real screenshot. A described receipt is not a receipt.',
      match: ['\\bthis is (the|my)\\b', '\\bscreenshot\\b', '\\bproof\\b', '\\breceipts?\\b']
    },
    {
      id: 'the-insider',
      name: 'The Insider',
      shape: 'Information from inside a system.',
      example: 'YouTube tells you which videos are underperforming. Almost nobody opens the report.',
      failsWhen: 'Do not claim insider access you do not have.',
      match: ['\\b(nobody|almost nobody|most people) (knows?|opens?|uses?)\\b', '\\bhidden\\b', '\\bburied\\b']
    },
    {
      id: 'the-impossible',
      name: 'The Impossible Claim',
      shape: 'State something that sounds untrue, then prove it.',
      example: 'You can write, title, thumbnail and schedule a week of videos without opening a single editor.',
      failsWhen: 'The proof has to start within 20 seconds or it reads as clickbait.',
      match: ['\\bwithout\\b', '\\bnever\\b', '\\bin one\\b', '\\bzero\\b']
    },
    {
      id: 'the-comparison',
      name: 'The Comparison',
      shape: 'Two named options, one winner.',
      example: 'I wrote the same video three ways. One of them held 62% and the other two did not.',
      failsWhen: 'Say the losing option out loud. A comparison with no loser is an advert.',
      match: ['\\bvs\\.?\\b', '\\bversus\\b', '\\bwhich (one )?(is|wins)\\b', '\\bsame .* (three|two) ways\\b']
    },
    {
      id: 'the-origin',
      name: 'The Origin',
      shape: 'Where a result actually came from.',
      example: 'Every video on this channel starts in the same 12-line file. Here it is.',
      failsWhen: 'Works once per channel. It is a reveal about you, and you only have one.',
      match: ['\\bevery (video|post) .* starts\\b', '\\bit all (starts|started)\\b', '\\bthe (real )?reason\\b']
    },
    {
      id: 'the-deadline',
      name: 'The Deadline',
      shape: 'Something is changing on a date.',
      example: 'The old description format stops mattering this month. Here is what replaces it.',
      failsWhen: 'Only use with a real, checkable date. This is the fastest formula to lose trust with.',
      match: ['\\b(this|next) (week|month|year)\\b', '\\bis changing\\b', '\\bno longer\\b', '\\bas of\\b']
    },
    {
      id: 'the-direct-address',
      name: 'The Direct Address',
      shape: 'Name the exact viewer in the first six words.',
      example: 'If you have under a thousand subscribers, this is the only video you need this week.',
      failsWhen: "Narrow beats broad. 'If you make videos' addresses nobody.",
      match: ['^if you\\b', '\\bfor (anyone|everyone|people) who\\b', '\\byou specifically\\b']
    }
  ];

  /* ---------- 1. Hook Scorer (hookscore.py) ---------- */

  var HOOK_FILLER = new Set([
    'basically', 'actually', 'literally', 'just', 'really', 'very', 'so', 'kind', 'sort', 'like',
    'guys', 'hey', 'welcome', 'today', 'video', 'subscribe', 'channel'
  ]);
  var HOOK_VAGUE = new Set([
    'amazing', 'incredible', 'insane', 'crazy', 'huge', 'massive', 'game', 'changer', 'secret',
    'powerful', 'ultimate', 'best', 'revolutionary', 'mind', 'blowing', 'unbelievable'
  ]);
  var HOOK_CONCRETE = /\b(\d[\d,.]*\s?(%|k|m|x|s|h)?|\$\d|\d+\s?(second|minute|hour|day|week|month|year)s?)\b/gi;
  var HOOK_YOU = /\b(you|your|you're|youre|yourself)\b/gi;
  var HOOK_STAKE = /\b(lose|lost|wasting|waste|quit|fail|broke|cost|risk|before|stop|never|die|dying|dead)\b/gi;
  var HOOK_CURIOSITY = /\b(why|how|what|which|until|before|but|nobody|almost|except|reason|actually)\b/gi;

  var HOOK_FIX = {
    SPECIFICITY: 'swap one adjective for a number, a name or a date',
    ADDRESS: "say 'you' in the first six words",
    STAKES: 'name what it costs them to keep doing it the current way',
    CURIOSITY: 'cut the half of the sentence that answers itself',
    BREVITY: '9 to 24 words. Read it out loud and stop where you run out of breath'
  };

  function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
  function hookWords(t) { return String(t || '').toLowerCase().match(/[a-z0-9'%$.]+/g) || []; }

  function propSpecificity(t) {
    var w = hookWords(t);
    if (!w.length) return 0;
    var nums = (t.match(HOOK_CONCRETE) || []).length;
    var vague = w.filter(function (x) { return HOOK_VAGUE.has(x); }).length;
    var filler = w.filter(function (x) { return HOOK_FILLER.has(x); }).length;
    var s = 34 + nums * 22 - vague * 16 - filler * 5;
    var toks = String(t).trim().split(/\s+/).slice(1);
    var caps = toks.filter(function (x) { return x && /^[A-Z]/.test(x[0]); }).length;
    s += Math.min(18, 6 * caps);
    return clamp(s, 0, 100);
  }

  function propAddress(t) {
    var n = (t.match(HOOK_YOU) || []).length;
    var firstSix = String(t).trim().split(/\s+/).slice(0, 6).join(' ');
    var first = new RegExp(HOOK_YOU.source, 'i').test(firstSix) ? 30 : 0;
    return clamp(26 + n * 20 + first, 0, 100);
  }

  function propStakes(t) {
    var n = (t.match(HOOK_STAKE) || []).length;
    var hasConcrete = new RegExp(HOOK_CONCRETE.source, 'i').test(t) ? 14 : 0;
    return clamp(22 + n * 26 + hasConcrete, 0, 100);
  }

  function propCuriosity(t) {
    var n = (t.match(HOOK_CURIOSITY) || []).length;
    var q = String(t).trim().endsWith('?') ? 18 : 0;
    var closed = /\b(because|so that|which means)\b/i.test(t) ? -18 : 0;
    return clamp(24 + n * 17 + q + closed, 0, 100);
  }

  function propBrevity(t) {
    var n = hookWords(t).length;
    if (n === 0) return 0;
    if (n >= 9 && n <= 24) return 100;
    if (n < 9) return Math.max(30, 100 - (9 - n) * 11);
    return Math.max(10, 100 - (n - 24) * 7);
  }

  function classifyHook(text) {
    var t = String(text || '').trim();
    var best = null;
    var hits = 0;
    HOOK_FORMULAS.forEach(function (f) {
      var n = 0;
      f.match.forEach(function (p) {
        if (new RegExp(p, 'i').test(t)) n++;
      });
      if (n > hits) { best = f; hits = n; }
    });
    return { formula: best ? best.name : 'Unclassified', formulaId: best ? best.id : null, matched: hits };
  }

  function hookBand(v) {
    return v >= 72 ? 'STRONG' : v >= 55 ? 'WORKABLE' : 'WEAK';
  }

  function scoreHook(text) {
    var t = String(text || '').trim();
    var parts = {
      SPECIFICITY: propSpecificity(t),
      ADDRESS: propAddress(t),
      STAKES: propStakes(t),
      CURIOSITY: propCuriosity(t),
      BREVITY: propBrevity(t)
    };
    var keys = Object.keys(parts);
    var vals = keys.map(function (k) { return parts[k]; });
    var mean = vals.reduce(function (a, b) { return a + b; }, 0) / vals.length;
    var minVal = Math.min.apply(null, vals);
    var verdict = Math.round(0.6 * mean + 0.4 * minVal);
    var weakest = keys.reduce(function (a, b) { return parts[b] < parts[a] ? b : a; }, keys[0]);
    var cls = classifyHook(t);
    return {
      hook: t,
      properties: parts,
      verdict: verdict,
      band: hookBand(verdict),
      formula: cls.formula,
      formulaId: cls.formulaId,
      matched: cls.matched,
      weakest: weakest,
      fix: HOOK_FIX[weakest]
    };
  }

  function scoreHooks(lines) {
    return (lines || [])
      .map(function (l) { return String(l || '').trim(); })
      .filter(Boolean)
      .map(scoreHook)
      .sort(function (a, b) { return b.verdict - a.verdict; });
  }

  /* ---------- 2. Title & Thumbnail Linter (title.py) ---------- */

  var TITLE_DESKTOP = 60;
  var TITLE_MOBILE = 40;
  var TITLE_HARD = 100;
  var TITLE_VAGUE = new Set([
    'amazing', 'incredible', 'insane', 'crazy', 'huge', 'massive', 'ultimate', 'best', 'powerful',
    'secret', 'revolutionary', 'mindblowing', 'epic', 'perfect', 'complete', 'everything'
  ]);
  var TITLE_STOP = new Set([
    'the', 'a', 'an', 'of', 'for', 'to', 'in', 'on', 'and', 'or', 'is', 'are', 'with',
    'your', 'you', 'my', 'i', 'this', 'that', 'it', 'how', 'what', 'why'
  ]);

  function titleWords(t) { return String(t || '').toLowerCase().match(/[a-z0-9']+/g) || []; }

  function checkTitle(title, thumb) {
    var t = String(title || '').trim();
    var n = t.length;
    var issues = [];
    var good = [];

    if (n > TITLE_HARD) {
      issues.push({ code: 'length', message: n + " characters - YouTube's hard limit is " + TITLE_HARD });
    } else if (n > TITLE_DESKTOP) {
      issues.push({ code: 'length', message: n + ' characters - desktop search cuts near ' + TITLE_DESKTOP });
    } else if (n > 0) {
      good.push(n + ' characters, inside the ' + TITLE_DESKTOP + '-character desktop cut');
    } else {
      issues.push({ code: 'empty', message: 'title is empty' });
    }

    if (n > TITLE_MOBILE) {
      var slice = t.slice(0, TITLE_MOBILE);
      var lastSpace = slice.lastIndexOf(' ');
      var head = lastSpace > 0 ? slice.slice(0, lastSpace) : slice;
      issues.push({ code: 'mobile', message: 'a mobile feed shows about "' + head + '..." - check the subject survives' });
    }

    var caps = t.split(/\s+/).filter(function (w) { return w.length > 2 && w === w.toUpperCase() && /[A-Z]/.test(w); });
    if (caps.length > 2) {
      issues.push({ code: 'shouting', message: caps.length + ' all-caps words - two is the ceiling before it reads as spam' });
    } else if (caps.length) {
      good.push(caps.length + ' all-caps word for emphasis');
    }

    var twAll = titleWords(t);
    var vMap = {};
    twAll.forEach(function (w) { if (TITLE_VAGUE.has(w)) vMap[w] = true; });
    var vList = Object.keys(vMap).sort();
    if (vList.length) {
      issues.push({ code: 'vague', message: vList.join(', ') + ' - swap for a number, a name or a date' });
    }

    var nums = t.match(/\d[\d,.]*%?/g) || [];
    if (nums.length) good.push('carries a concrete figure (' + nums.slice(0, 3).join(', ') + ')');
    else issues.push({ code: 'no-number', message: 'no number, date or name - the most reliable single fix' });

    if (t.endsWith('?')) good.push('open question in the title');

    var front = twAll.slice(0, 3).filter(function (w) { return !TITLE_STOP.has(w); });
    if (twAll.length && !front.length) {
      issues.push({ code: 'front-load', message: 'the first three words are all filler - move the subject forward' });
    }

    var th = String(thumb || '').trim();
    if (th) {
      var twSet = new Set(twAll.filter(function (w) { return !TITLE_STOP.has(w); }));
      var hwList = titleWords(th);
      var hwSet = new Set(hwList.filter(function (w) { return !TITLE_STOP.has(w); }));
      var shared = [];
      twSet.forEach(function (w) { if (hwSet.has(w)) shared.push(w); });
      shared.sort();
      if (shared.length) {
        issues.push({
          code: 'duplicate',
          message: 'thumbnail repeats the title on ' + shared.join(', ') + ' - the thumbnail should say what the title does not'
        });
      } else {
        good.push('thumbnail and title carry different words');
      }
      if (hwList.length > 4) {
        issues.push({ code: 'thumb-length', message: hwList.length + ' words on the thumbnail - three is the ceiling at feed size' });
      }
    }

    var score = clamp(100 - 14 * issues.length + 4 * good.length, 0, 100);
    return {
      title: t,
      thumb: th,
      chars: n,
      score: score,
      formula: classifyHook(t).formula,
      issues: issues,
      good: good
    };
  }

  /* ---------- 3. Transcript Parser & Dead-Air EDL (deadair.py) ---------- */

  var FILLER_ONLY = /^[\s,.-]*((um+|uh+|er+|ah+|so|okay|ok|right|yeah|like|anyway|basically|actually|you know|i mean|let me see|hold on)[\s,.-]*)+$/i;

  function parseTs(s) {
    var p = String(s || '').trim().replace(',', '.').split(':');
    if (p.length === 3) return parseInt(p[0], 10) * 3600 + parseInt(p[1], 10) * 60 + parseFloat(p[2]);
    if (p.length === 2) return parseInt(p[0], 10) * 60 + parseFloat(p[1]);
    return parseFloat(p[0]) || 0;
  }

  function parseTranscript(raw) {
    if (Array.isArray(raw)) return raw;
    var text = String(raw || '').trim();
    if (!text) return [];
    if (text[0] === '{' || text[0] === '[') {
      try {
        var d = JSON.parse(text);
        var segs = Array.isArray(d) ? d : (d.segments || []);
        return segs
          .map(function (s) {
            return { start: Number(s.start) || 0, end: Number(s.end) || 0, text: String(s.text || '').trim() };
          })
          .filter(function (c) { return c.text || c.end > c.start; });
      } catch (e) { /* fall back to SRT/VTT */ }
    }
    var cues = [];
    var cur = null;
    text.split(/\r?\n/).forEach(function (line) {
      var m = line.match(/^\s*(\d[\d:.,]+)\s*-->\s*(\d[\d:.,]+)/);
      if (m) {
        cur = { start: parseTs(m[1]), end: parseTs(m[2]), parts: [] };
        cues.push(cur);
      } else if (cur && line.trim() && !/^\d+$/.test(line.trim())) {
        cur.parts.push(line.trim());
      }
    });
    return cues
      .map(function (c) { return { start: c.start, end: c.end, text: c.parts.join(' ') }; })
      .filter(function (c) { return c.text.length > 0; });
  }

  function normSpeech(t) {
    return String(t || '').toLowerCase().replace(/[^a-z ]/g, '').trim().split(/\s+/).filter(Boolean);
  }

  function analyzeDeadAir(rawOrCues, floorSec) {
    var floor = Number.isFinite(Number(floorSec)) && Number(floorSec) > 0 ? Number(floorSec) : 0.45;
    var cues = parseTranscript(rawOrCues);
    if (!cues.length) return { ok: false, error: 'No cues found. Paste .srt, .vtt, or Whisper .json.', cuts: [] };
    var dur = cues[cues.length - 1].end;
    var cuts = [];
    for (var i = 0; i < cues.length; i++) {
      var c = cues[i];
      if (FILLER_ONLY.test(c.text)) {
        cuts.push({ kind: 'FILLER', start: c.start, end: c.end, why: c.text.trim().slice(0, 48) });
      }
      if (i > 0) {
        var gap = c.start - cues[i - 1].end;
        if (gap > floor) {
          var keep = floor / 2;
          cuts.push({
            kind: 'DEAD',
            start: Math.round((cues[i - 1].end + keep) * 1000) / 1000,
            end: Math.round((c.start - keep) * 1000) / 1000,
            why: gap.toFixed(2) + 's gap'
          });
        }
      }
      if (c.text.trim() && !FILLER_ONLY.test(c.text)) {
        var j = i - 1;
        while (j >= 0 && (FILLER_ONLY.test(cues[j].text) || !cues[j].text.trim())) j--;
        if (j >= 0) {
          var a1 = normSpeech(cues[j].text).slice(0, 5);
          var b1 = normSpeech(c.text).slice(0, 5);
          if (a1.length >= 3 && a1.join(' ') === b1.join(' ')) {
            cuts.push({ kind: 'REPEAT', start: cues[j].start, end: cues[j].end, why: 'restart of "' + a1.join(' ') + '"' });
          }
        }
      }
    }
    cuts = cuts.filter(function (x) { return x.end > x.start; }).sort(function (a, b) { return a.start - b.start; });
    var removed = cuts.reduce(function (s, x) { return s + (x.end - x.start); }, 0);
    return {
      ok: true,
      cuesCount: cues.length,
      duration: Math.round(dur * 100) / 100,
      floor: floor,
      cuts: cuts,
      removed: Math.round(removed * 1000) / 1000,
      out: Math.round((dur - removed) * 1000) / 1000,
      pctShorter: dur > 0 ? Math.round((removed / dur) * 1000) / 10 : 0
    };
  }

  /* ---------- 4. Chapters Generator (chapters.py) ---------- */

  var CH_STOP = new Set((
    'the a an of for to in on and or is are was were be been with this that it as at by from ' +
    'you your i my we our they them he she but so if then than there here what which who how ' +
    'when where why not no yes do does did just really very like about into over out up down ' +
    'can could will would should have has had get got make made go going went one two'
  ).split(/\s+/));

  function chKeywords(text) {
    var set = new Set();
    (String(text || '').toLowerCase().match(/[a-z']{4,}/g) || []).forEach(function (w) {
      if (!CH_STOP.has(w)) set.add(w);
    });
    return set;
  }

  function mmss(t) {
    var n = Math.floor(t);
    var h = Math.floor(n / 3600);
    var m = Math.floor((n % 3600) / 60);
    var s = n % 60;
    var p2 = function (x) { return x < 10 ? '0' + x : '' + x; };
    return h ? (h + ':' + p2(m) + ':' + p2(s)) : (m + ':' + p2(s));
  }

  function generateChapters(rawOrCues, targetCount) {
    var target = Number.isFinite(Number(targetCount)) && Number(targetCount) >= 3 ? Number(targetCount) : 7;
    var cues = parseTranscript(rawOrCues);
    if (cues.length < 6) return { ok: false, error: 'Too few cues to generate chapters (need at least 6).', chapters: [] };
    var dur = cues[cues.length - 1].end;
    var cand = [];
    for (var i = 1; i < cues.length; i++) {
      var gap = cues[i].start - cues[i - 1].end;
      var before = cues.slice(Math.max(0, i - 12), i).map(function (c) { return c.text; }).join(' ');
      var after = cues.slice(i, i + 12).map(function (c) { return c.text; }).join(' ');
      var kb = chKeywords(before);
      var ka = chKeywords(after);
      var inter = 0;
      kb.forEach(function (w) { if (ka.has(w)) inter++; });
      var unionSize = kb.size + ka.size - inter;
      var shift = unionSize > 0 ? 1 - (inter / unionSize) : 0;
      cand.push({ score: gap * 1.6 + shift * 3.2, time: cues[i].start });
    }
    cand.sort(function (a, b) { return b.score - a.score; });
    var MIN_LEN = 10.0;
    var picked = [0.0];
    for (var k = 0; k < cand.length; k++) {
      if (picked.length >= target) break;
      var t = cand[k].time;
      if (picked.every(function (p) { return Math.abs(t - p) >= MIN_LEN; }) && dur - t >= MIN_LEN) {
        picked.push(t);
      }
    }
    picked.sort(function (a, b) { return a - b; });
    var chapters = picked.map(function (start, idx) {
      var end = idx + 1 < picked.length ? picked[idx + 1] : dur;
      var chunk = cues.filter(function (c) { return c.start >= start && c.end <= end; }).map(function (c) { return c.text; }).join(' ');
      var lower = chunk.toLowerCase();
      var kw = [];
      chKeywords(chunk).forEach(function (w) { kw.push(w); });
      kw.sort(function (a, b) {
        var ca = lower.split(a).length - 1;
        var cb = lower.split(b).length - 1;
        return cb - ca;
      });
      var draftTitle = kw.slice(0, 3).map(function (w) { return w.charAt(0).toUpperCase() + w.slice(1); }).join(' ') || 'Section';
      return {
        start: Math.round(start * 100) / 100,
        label: mmss(start),
        draftTitle: draftTitle,
        seconds: Math.round((end - start) * 100) / 100
      };
    });
    var valid = chapters.length >= 3 && chapters[0].start === 0 && chapters.every(function (c) { return c.seconds >= MIN_LEN; });
    var block = chapters.map(function (c) { return c.label + ' ' + c.draftTitle; }).join('\n');
    return { ok: true, valid: valid, chapters: chapters, block: block };
  }

  /* ---------- 5. Audience Retention Analyzer (retention.py) ---------- */

  function analyzeRetention(csvText, transcriptRaw, durationSec) {
    var rows = [];
    String(csvText || '').split(/\r?\n/).forEach(function (line) {
      if (!line.trim()) return;
      var cols = line.split(',').map(function (c) {
        var s = c.trim().replace(/^"|"$/g, '').replace(/%/g, '');
        if (!s || isNaN(Number(s))) return null;
        return Number(s);
      }).filter(function (n) { return n !== null; });
      if (cols.length >= 2) rows.push([cols[0], cols[1]]);
    });
    if (rows.length < 8) return { ok: false, error: 'Could not read at least 8 numeric data points from that CSV.' };
    var xs = rows.map(function (r) { return r[0]; });
    var ys = rows.map(function (r) { return r[1]; });
    var pctAxis = Math.max.apply(null, xs) <= 100.5;
    var dur = Number.isFinite(Number(durationSec)) && Number(durationSec) > 0 ? Number(durationSec) : null;
    var at = function (x) { return (pctAxis && dur) ? (x / 100.0 * dur) : x; };
    var start = ys[0] || 100.0;
    var cutoff = !pctAxis ? 30.0 : (dur ? (30.0 / dur * 100) : 10.0);
    var hookEnd = ys.reduce(function (minY, y, idx) { return xs[idx] <= cutoff && y < minY ? y : minY; }, start);
    var hookLeak = start - hookEnd;

    var drops = [];
    for (var i = 1; i < rows.length; i++) {
      var d = ys[i - 1] - ys[i];
      var span = (xs[i] - xs[i - 1]) || 1;
      drops.push({ slope: d / span, from: xs[i - 1], to: xs[i], lost: d });
    }
    var sortedDrops = drops.slice().sort(function (a, b) { return b.slope - a.slope; });
    var cliffs = sortedDrops.slice(0, 5).filter(function (c) { return c.lost > 0.8; }).map(function (c) {
      return {
        from: Math.round(c.from * 100) / 100,
        to: Math.round(c.to * 100) / 100,
        lost: Math.round(c.lost * 100) / 100,
        atSeconds: (!pctAxis || dur) ? Math.round(at(c.from) * 10) / 10 : null
      };
    });
    var mid = drops.filter(function (c) { return c.from > cutoff; }).map(function (c) { return c.slope; });
    var slide = mid.length ? mid.reduce(function (a, b) { return a + b; }, 0) / mid.length : 0;

    var cues = transcriptRaw ? parseTranscript(transcriptRaw) : [];
    if (cues.length) {
      cliffs.forEach(function (c) {
        if (c.atSeconds === null) return;
        var t = c.atSeconds;
        var near = cues.filter(function (q) { return q.start <= t + 4 && q.end >= t - 4; }).map(function (q) { return q.text; });
        c.said = near.join(' ').slice(0, 140);
      });
    }
    var hookVerdict = hookLeak < 25 ? 'healthy' : hookLeak < 40 ? 'leaking' : 'severe';
    return {
      ok: true,
      points: rows.length,
      start: Math.round(start * 10) / 10,
      end: Math.round(ys[ys.length - 1] * 10) / 10,
      hookLeak: Math.round(hookLeak * 100) / 100,
      hookVerdict: hookVerdict,
      cliffs: cliffs,
      slidePerUnit: Math.round(slide * 1000) / 1000
    };
  }

  /* ---------- 6. Niche Outlier Analyzer (swipe.py) ---------- */

  function median(nums) {
    if (!nums.length) return 0;
    var a = nums.slice().sort(function (x, y) { return x - y; });
    var mid = Math.floor(a.length / 2);
    return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
  }

  function analyzeOutliers(input, minMultiple) {
    var lo = Number.isFinite(Number(minMultiple)) && Number(minMultiple) > 0 ? Number(minMultiple) : 1.5;
    var rows = input;
    if (typeof input === 'string') {
      try { rows = JSON.parse(input); } catch (e) { return { ok: false, error: 'Invalid JSON input.' }; }
    }
    if (rows && !Array.isArray(rows) && Array.isArray(rows.videos)) rows = rows.videos;
    if (!Array.isArray(rows)) return { ok: false, error: 'Expected a JSON array of video objects.' };

    var by = {};
    rows.forEach(function (r) {
      var ch = String((r && r.channel) || '?');
      if (!by[ch]) by[ch] = [];
      by[ch].push(r || {});
    });

    var out = [];
    var thin = [];
    Object.keys(by).forEach(function (ch) {
      var vids = by[ch];
      if (vids.length < 4) {
        thin.push({ channel: ch, count: vids.length });
        return;
      }
      var views = vids.map(function (v) { return Number(v.views) || 0; });
      var med = median(views);
      vids.forEach(function (v) {
        var vw = Number(v.views) || 0;
        var m = med > 0 ? vw / med : 0;
        if (m >= lo) {
          out.push({
            channel: ch,
            title: String(v.title || ''),
            views: Math.round(vw),
            median: Math.round(med),
            multiple: Math.round(m * 100) / 100,
            formula: classifyHook(v.title || '').formula,
            url: String(v.url || '')
          });
        }
      });
    });

    out.sort(function (a, b) { return b.multiple - a.multiple; });
    var formulas = {};
    out.forEach(function (r) { formulas[r.formula] = (formulas[r.formula] || 0) + 1; });

    return {
      ok: true,
      totalVideos: rows.length,
      channelCount: Object.keys(by).length,
      minMultiple: lo,
      outliers: out,
      skippedThinChannels: thin,
      formulas: Object.keys(formulas).map(function (f) { return { formula: f, count: formulas[f] }; }).sort(function (a, b) { return b.count - a.count; })
    };
  }

  /* ---------- 7. 1M-View Readiness & Goal Progress ---------- */

  var DEFAULT_VIEW_TARGET = 1000000;

  function parseIsoDuration(iso) {
    var m = String(iso || '').match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
    if (!m) return null;
    var h = Number(m[1] || 0);
    var min = Number(m[2] || 0);
    var sec = Number(m[3] || 0);
    var total = h * 3600 + min * 60 + sec;
    return total >= 0 ? total : null;
  }

  function hasShortsTag(text) {
    return /(^|[\s,(])#shorts?\b/i.test(String(text || ''));
  }

  function hasChapters(desc) {
    var lines = String(desc || '').split(/\r?\n/).filter(function (l) {
      return /^\s*\d{1,2}:\d{2}(?::\d{2})?\s+\S/.test(l);
    });
    return lines.length >= 3 && /^\s*0?0:00\s+/.test(lines[0]);
  }

  function checkReadiness(video, opts) {
    var v = video || {};
    var o = opts || {};
    var format = v.format === 'video' ? 'video' : 'short';
    var targetViews = Number.isFinite(Number(o.targetViews)) && Number(o.targetViews) > 0
      ? Math.round(Number(o.targetViews)) : DEFAULT_VIEW_TARGET;
    var checks = [];
    var score = 0;

    // 1. Hook strength (25 pts)
    var bestHook = null;
    if (v.hookScores && v.hookScores.length) {
      bestHook = v.hookScores.slice().sort(function (a, b) { return (b.verdict || 0) - (a.verdict || 0); })[0];
    } else if (v.hooks && v.hooks.length) {
      bestHook = scoreHooks(v.hooks)[0];
    }
    if (bestHook && bestHook.verdict >= 72) {
      score += 25;
      checks.push({ id: 'hook', label: 'Opening hook', status: 'pass', detail: 'STRONG (' + bestHook.verdict + '/100, ' + bestHook.formula + ')', fix: '' });
    } else if (bestHook && bestHook.verdict >= 55) {
      score += 15;
      checks.push({ id: 'hook', label: 'Opening hook', status: 'warn', detail: 'WORKABLE (' + bestHook.verdict + '/100)', fix: bestHook.fix || 'Sharpen the opening line with a concrete number and stakes.' });
    } else {
      checks.push({ id: 'hook', label: 'Opening hook', status: 'fail', detail: bestHook ? ('WEAK (' + bestHook.verdict + '/100)') : 'No scored hook yet', fix: (bestHook && bestHook.fix) || 'Write hooks with a number, "you", stakes, and curiosity.' });
    }

    // 2. Title + thumbnail pairing (25 pts)
    var titleText = String(v.title || '').trim();
    var thumbText = String(v.thumbText || '').trim();
    var tc = titleText ? checkTitle(titleText, thumbText) : null;
    if (tc && tc.score >= 75) {
      score += 25;
      checks.push({ id: 'title', label: 'Title & thumbnail', status: 'pass', detail: tc.score + '/100 (' + tc.chars + ' chars)', fix: '' });
    } else if (tc && tc.score >= 55) {
      score += 15;
      checks.push({ id: 'title', label: 'Title & thumbnail', status: 'warn', detail: tc.score + '/100 (' + tc.chars + ' chars)', fix: (tc.issues[0] && tc.issues[0].message) || 'Tighten title under 60 chars and avoid duplicating thumbnail words.' });
    } else {
      checks.push({ id: 'title', label: 'Title & thumbnail', status: 'fail', detail: tc ? (tc.score + '/100') : 'Missing title', fix: (tc && tc.issues[0] && tc.issues[0].message) || 'Write a concrete title under 60 chars paired with a 1-3 word thumb overlay.' });
    }

    // 3. SEO & format discovery metadata (20 pts)
    var desc = String(v.description || v.caption || '').trim();
    var tags = Array.isArray(v.tags) ? v.tags.filter(Boolean) : [];
    var seoPts = 0;
    var seoIssues = [];
    if (desc.length >= 60) seoPts += 7;
    else seoIssues.push('Write a fuller description (top 2 lines act as search snippet).');
    if (tags.length >= 3 && tags.length <= 15) seoPts += 7;
    else seoIssues.push('Add 3 to 15 disambiguating tags.');
    if (format === 'short') {
      if (hasShortsTag(titleText + ' ' + desc) || tags.some(function (t) { return /^shorts?$/i.test(t); })) seoPts += 6;
      else seoIssues.push('Add #Shorts tag/hashtag for Shorts feed indexing.');
    } else {
      if (hasChapters(desc)) seoPts += 6;
      else if (desc.length >= 150) { seoPts += 3; seoIssues.push('Add 0:00 YouTube chapters (3+ sections) to boost watch time and search.'); }
      else seoIssues.push('Expand description and add 0:00 YouTube chapters (3+ sections).');
    }
    score += seoPts;
    checks.push({
      id: 'seo',
      label: format === 'short' ? 'Shorts SEO & #Shorts' : 'Long-form SEO & chapters',
      status: seoPts >= 18 ? 'pass' : seoPts >= 10 ? 'warn' : 'fail',
      detail: seoPts + '/20 pts (' + tags.length + ' tags)',
      fix: seoIssues[0] || ''
    });

    // 4. Fact grounding / no unresolved [CHECK] flags (15 pts)
    var hasFlag = !!v.needsCheck || /\[CHECK\]/.test(String(v.script || ''));
    if (!hasFlag && String(v.script || '').trim()) {
      score += 15;
      checks.push({ id: 'grounding', label: 'Fact check', status: 'pass', detail: 'Zero unresolved [CHECK] flags', fix: '' });
    } else if (!hasFlag) {
      score += 8;
      checks.push({ id: 'grounding', label: 'Fact check', status: 'warn', detail: 'No script attached for fact verification', fix: 'Attach or generate the script to verify numbers.' });
    } else {
      checks.push({ id: 'grounding', label: 'Fact check', status: 'fail', detail: 'Unverified [CHECK] numbers remain', fix: 'Verify or remove every [CHECK] line before publishing.' });
    }

    // 5. Media & format spec ready (15 pts)
    var fileUrl = String(v.file || '').trim();
    var hasHttps = /^https:\/\//i.test(fileUrl);
    var thumbOk = format === 'short' || /^https:\/\//i.test(String(v.thumbnailUrl || '').trim());
    var mediaPts = 0;
    var mediaFixes = [];
    if (hasHttps) mediaPts += 10;
    else mediaFixes.push('Attach a direct https:// .mp4 video download link.');
    if (thumbOk) mediaPts += 5;
    else { mediaPts += 2; mediaFixes.push('Attach a custom 16:9 thumbnail image link (.jpg/.png) for higher CTR.'); }
    score += mediaPts;
    checks.push({
      id: 'media',
      label: format === 'short' ? 'Vertical video link' : 'Video & thumbnail links',
      status: mediaPts >= 15 ? 'pass' : mediaPts >= 10 ? 'warn' : 'fail',
      detail: hasHttps ? (thumbOk ? 'Direct https media ready' : 'Video ready, custom thumbnail optional') : 'No direct https video link',
      fix: mediaFixes[0] || ''
    });

    score = clamp(score, 0, 100);
    var band = score >= 80 ? 'READY' : score >= 55 ? 'NEEDS WORK' : 'WEAK';
    var fixes = checks.filter(function (c) { return c.fix; }).map(function (c) { return c.fix; });
    return {
      score: score,
      band: band,
      format: format,
      targetViews: targetViews,
      checks: checks,
      fixes: fixes
    };
  }

  function milestoneFor(views) {
    if (views >= 1000000) return '1M+';
    if (views >= 500000) return '500K+';
    if (views >= 100000) return '100K+';
    if (views >= 10000) return '10K+';
    if (views >= 1000) return '1K+';
    return 'Growing';
  }

  function videoGoal(video, targetViews, nowMs) {
    var v = video || {};
    var target = Number.isFinite(Number(targetViews)) && Number(targetViews) > 0
      ? Math.round(Number(targetViews)) : DEFAULT_VIEW_TARGET;
    var views = Number.isFinite(Number(v.views)) && Number(v.views) >= 0 ? Math.round(Number(v.views)) : 0;
    var likes = Number.isFinite(Number(v.likes)) && Number(v.likes) >= 0 ? Math.round(Number(v.likes)) : 0;
    var comments = Number.isFinite(Number(v.comments)) && Number(v.comments) >= 0 ? Math.round(Number(v.comments)) : 0;
    var postedMs = v.postedAt ? new Date(v.postedAt).getTime() : NaN;
    var refMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    var hoursLive = Number.isFinite(postedMs) && refMs > postedMs ? Math.max(0.25, (refMs - postedMs) / 3600000) : null;
    var viewsPerHour = hoursLive ? Math.round(views / hoursLive) : null;
    var pct = Math.min(100, Math.round((views / target) * 10000) / 100);
    var engagementPct = views > 0 ? Math.round(((likes + comments) / views) * 1000) / 10 : 0;
    return {
      views: views,
      likes: likes,
      comments: comments,
      targetViews: target,
      pct: pct,
      milestone: milestoneFor(views),
      viewsPerHour: viewsPerHour,
      engagementPct: engagementPct
    };
  }

  function goalProgress(videos, targetViews, nowMs) {
    var target = Number.isFinite(Number(targetViews)) && Number(targetViews) > 0
      ? Math.round(Number(targetViews)) : DEFAULT_VIEW_TARGET;
    var posted = (videos || []).filter(function (v) { return v && v.status === 'posted'; });
    var synced = posted.filter(function (v) { return typeof v.views === 'number' && Number.isFinite(v.views); });
    var totalViews = synced.reduce(function (s, v) { return s + Math.max(0, Math.round(v.views)); }, 0);
    var avgViews = synced.length ? Math.round(totalViews / synced.length) : 0;
    var countMillion = synced.filter(function (v) { return v.views >= target; }).length;
    var count100k = synced.filter(function (v) { return v.views >= 100000; }).length;
    var count10k = synced.filter(function (v) { return v.views >= 10000; }).length;
    var count1k = synced.filter(function (v) { return v.views >= 1000; }).length;
    var best = synced.slice().sort(function (a, b) { return b.views - a.views; })[0] || null;

    var byFormat = { short: { count: 0, totalViews: 0, avgViews: 0 }, video: { count: 0, totalViews: 0, avgViews: 0 } };
    synced.forEach(function (v) {
      var fmt = v.format === 'video' ? 'video' : 'short';
      byFormat[fmt].count += 1;
      byFormat[fmt].totalViews += Math.max(0, Math.round(v.views));
    });
    ['short', 'video'].forEach(function (k) {
      byFormat[k].avgViews = byFormat[k].count ? Math.round(byFormat[k].totalViews / byFormat[k].count) : 0;
    });

    var rows = synced.map(function (v) {
      return Object.assign({ id: v.id, title: v.title, format: v.format === 'video' ? 'video' : 'short', youtubeUrl: v.youtubeUrl || '' }, videoGoal(v, target, nowMs));
    }).sort(function (a, b) { return b.views - a.views; });

    return {
      targetViews: target,
      countPosted: posted.length,
      countSynced: synced.length,
      totalViews: totalViews,
      avgViews: avgViews,
      countMillion: countMillion,
      count100k: count100k,
      count10k: count10k,
      count1k: count1k,
      bestVideo: best ? { id: best.id, title: best.title, views: best.views, format: best.format === 'video' ? 'video' : 'short' } : null,
      byFormat: byFormat,
      rows: rows
    };
  }

  return {
    DEFAULT_VIEW_TARGET: DEFAULT_VIEW_TARGET,
    HOOK_FORMULAS: HOOK_FORMULAS,
    scoreHook: scoreHook,
    scoreHooks: scoreHooks,
    classifyHook: classifyHook,
    checkTitle: checkTitle,
    parseTranscript: parseTranscript,
    analyzeDeadAir: analyzeDeadAir,
    generateChapters: generateChapters,
    analyzeRetention: analyzeRetention,
    analyzeOutliers: analyzeOutliers,
    parseIsoDuration: parseIsoDuration,
    checkReadiness: checkReadiness,
    milestoneFor: milestoneFor,
    videoGoal: videoGoal,
    goalProgress: goalProgress
  };
});
