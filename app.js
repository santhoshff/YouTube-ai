/* Reelworks dashboard.
   The server holds the real state and enforces every rule. This file shows that state, sends
   the buttons to the server, and uses gates.js only to draw the five lamps.
   Nothing is uploaded to YouTube yet. */
(function () {
  'use strict';

  var G = window.Gates;
  var YT = window.YtTools;
  var TOKEN_KEY = 'reelworks.token';
  var MIN = 60000;
  var TABS = [
    { id: 'approve', label: 'Approve', icon: 'check' },
    { id: 'office', label: 'Office', icon: 'office' },
    { id: 'topics', label: 'Topics', icon: 'spark' },
    { id: 'scripts', label: 'Scripts', icon: 'page' },
    { id: 'calendar', label: 'Calendar', icon: 'cal' },
    { id: 'report', label: 'Report', icon: 'chart' }
  ];

  /* ---------- small helpers ---------- */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  function atLocal(now, dayOffset, h, m) {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, h, m || 0, 0, 0);
  }
  function fmtDate(d) {
    return d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
  }
  function whenText(iso, now) {
    var d = new Date(iso);
    return G.dayWord(d, now) + ' at ' + G.clock(d);
  }
  function hueOf(id) { return (id * 47 + 200) % 360; }

  var ICONS = {
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/>',
    page: '<path d="M7 3.5h7l4 4V20a.5.5 0 0 1-.5.5h-10A.5.5 0 0 1 7 20z"/><path d="M14 3.5V8h4M9.5 13h5M9.5 16.5h5"/>',
    cal: '<rect x="4" y="5.5" width="16" height="14.5" rx="2"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>',
    chart: '<path d="M5 19.5V11M12 19.5V5M19 19.5v-6"/>',
    office: '<path d="M4 20.5V9.5L12 4l8 5.5v11"/><path d="M9.5 20.5v-6h5v6M3 20.5h18"/>'
  };
  function icon(name) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICONS[name] + '</svg>';
  }
  var LAMP_ICON = {
    go: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    hold: '<circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/>',
    stop: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>'
  };
  function lamp(kind, label) {
    return '<span class="lamp ' + kind + '" role="img" aria-label="' + esc(label) + '">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">' + LAMP_ICON[kind] + '</svg></span>';
  }
  function lampKind(g) {
    if (g.pass) return 'go';
    return (g.id === 'running' || g.id === 'complete') ? 'stop' : 'hold';
  }

  var TEAM = [
    ['Manager', 'Automatically phones you for final approval & posts on OK', 'Voice call is not set up'],
    ['Research', 'Finds topics and scores them', 'Ready'],
    ['Source video', 'Extracts Shorts & beats from transcripts', 'Tools ready'],
    ['Editor', 'Finds dead air, filler, retakes & chapters', 'Tools ready'],
    ['Thumbnail and title', 'Lints title + thumbnail pairing', 'Ready'],
    ['SEO', 'Writes search descriptions, tags, queries', 'Ready'],
    ['Uploader', 'Posts only after every gate passes', 'Not connected']
  ];

  /* ---------- state and server ---------- */

  var state = null;        // the server's copy, or null before the first load
  var token = readToken();
  var openKeys = {};
  var pendingStop = null;
  var say = { text: '', bad: false };
  var notice = null;       // a message shown at the top of the page: { text, bad }
  var tab = 'approve';
  var previewAll = false;  // Office page: show every agent at work (a picture only)
  var offline = false;
  var busy = {};           // agent buttons that are waiting for an answer
  var inflight = 0;        // requests that change things
  var animateNext = true;  // play the entrance only when the page changes, not on every refresh
  var updateReady = false; // a newer version of the app is on the server
  var myBuild = window.__BUILD__ || '';
  var conn = { youtube: { configured: false, connected: false, uploadOn: false, channel: '', privacy: 'private' }, calls: { configured: false }, ring: { configured: false, topic: '' } };
  var posting = {};
  var hookLabText = '';
  var studioTranscript = '';
  var studioFloor = 0.45;
  var studioChaptersCount = 7;
  var retentionCsv = '';
  var retentionTranscript = '';
  var retentionDuration = '';
  var swipeJson = '';
  var swipeMin = 1.5;
  var thumbDrafts = {};
  var activeCall = null;
  var pendingCallId = null;
  var dismissedRings = {};
  var ringTimer = null;
  var speechRec = null;

  function syncTeamStatuses() {
    TEAM[0][2] = (conn.calls && conn.calls.configured) || (conn.ring && conn.ring.configured) ? 'Ready' : 'Not connected';
    TEAM[6][2] = (conn.youtube && conn.youtube.connected && conn.youtube.uploadOn) ? 'Ready' : 'Not connected';
  }

  function readToken() { try { return window.localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; } }
  function writeToken(t) {
    token = t || '';
    try { if (t) window.localStorage.setItem(TOKEN_KEY, t); else window.localStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignore */ }
  }

  /* Returns { status, body }. Throws only when the network itself fails. */
  function api(path, method, body) {
    var headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = 'Bearer ' + token;
    return window.fetch(path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (b) {
          if (res.status === 401 && path !== '/api/login') { writeToken(''); state = null; }
          if (b && b.conn) { conn = b.conn; syncTeamStatuses(); }
          return { status: res.status, body: b };
        });
      });
  }

  function findVideo(id) {
    if (!state) return null;
    for (var i = 0; i < state.videos.length; i++) if (state.videos[i].id === id) return state.videos[i];
    return null;
  }
  function formatOf(v) { return v && v.format === 'video' ? 'video' : 'short'; }
  function maxPerDayNow() {
    var n = state && state.settings ? Number(state.settings.maxPerDay) : G.MAX_PER_DAY;
    return (Number.isFinite(n) && n >= 1) ? Math.min(10, Math.floor(n)) : G.MAX_PER_DAY;
  }
  function minViralNow() {
    var n = state && state.settings ? Number(state.settings.minViralScore) : 0;
    return (Number.isFinite(n) && n > 0) ? Math.min(95, Math.floor(n)) : 0;
  }
  function viralOf(v) {
    if (!YT || typeof YT.scoreViralReadiness !== 'function') return null;
    return YT.scoreViralReadiness(Object.assign({}, v, { format: formatOf(v) }));
  }
  function ctxFor(now, v) {
    var ctx = { now: now, paused: state.paused, videos: state.videos, maxPerDay: maxPerDayNow(), minViralScore: minViralNow() };
    if (v && ctx.minViralScore > 0) {
      var vr = viralOf(v);
      if (vr) ctx.viralScore = vr.score;
    }
    return ctx;
  }
  function formatPill(v) {
    var isShort = formatOf(v) === 'short';
    return '<span class="chip fmt ' + (isShort ? 'fmt-short' : 'fmt-video') + '">' + (isShort ? 'SHORT' : 'VIDEO') + '</span>';
  }
  function viralBadge(vr) {
    if (!vr) return '';
    var cls = vr.score >= 80 ? 'go' : vr.score >= 65 ? 'go' : vr.score >= 45 ? 'hold' : 'stop';
    return '<span class="chip ' + cls + '">' + vr.score + '/100 · ' + esc(vr.tier) + '</span>';
  }
  function viralChecklist(vr, key) {
    if (!vr) return '';
    var items = vr.checks.map(function (c) {
      return '<li class="' + (c.pass ? 'ok' : 'bad') + '">' + (c.pass ? '✓ ' : '✕ ') +
        '<b>' + esc(c.label) + '</b> (' + c.pts + '/' + c.max + ') — ' + esc(c.detail) + '</li>';
    }).join('');
    var fixes = vr.topFixes && vr.topFixes.length
      ? '<p class="help" style="margin-top:8px"><b>Top fixes for 1M readiness:</b> ' + esc(vr.topFixes.join(' · ')) + '</p>'
      : '<p class="help" style="margin-top:8px">Packaging passes every deterministic 1M-readiness check.</p>';
    return '<details class="gates viral-box" data-key="' + esc(key) + '"' + (openKeys[key] ? ' open' : '') + '>' +
      '<summary>1M readiness: ' + vr.score + '/100 (' + esc(vr.tier) + ')</summary>' +
      '<ul class="lint-list">' + items + '</ul>' + fixes + '</details>';
  }
  function toLocalInput(iso) {
    var d = iso ? new Date(iso) : null;
    if (!d || isNaN(d.getTime())) return '';
    var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function inQueue(v) { return v.status === 'awaiting' && v.stage === 'edited'; }
  function gate(e, id) {
    for (var i = 0; i < e.gates.length; i++) if (e.gates[i].id === id) return e.gates[i];
    return { pass: false };
  }
  function needsYou(e) { return !(gate(e, 'ok').pass && gate(e, 'same').pass); }

  function applyLiveUpdate() {
    if (window.ReelworksNative && typeof window.ReelworksNative.clearCacheAndReload === 'function') {
      window.ReelworksNative.clearCacheAndReload();
    } else {
      window.location.reload();
    }
  }

  /* Compares the version this page was built from with the one on the server. */
  function checkUpdate(manual) {
    if (!myBuild && !manual) return Promise.resolve();
    if (updateReady && !manual) return Promise.resolve();
    return window.fetch('/version.json?t=' + Date.now(), { cache: 'no-store' }).then(function (res) {
      return res.ok ? res.json() : null;
    }).then(function (b) {
      if (b && b.v && myBuild && b.v !== myBuild) {
        updateReady = true;
        if (manual || (!typing() && inflight === 0)) {
          applyLiveUpdate();
          return;
        }
        render();
      } else if (manual) {
        notice = { text: 'You are already on the latest version (' + (myBuild || 'live') + ').', bad: false };
        render();
      }
    }).catch(function () {
      if (manual) {
        notice = { text: 'Could not check for updates right now.', bad: true };
        render();
      }
    });
  }

  function updateBanner() {
    return updateReady
      ? '<div class="banner update" role="status"><span>A new version is ready.</span><button class="btn small primary" type="button" data-reload="1">Update now</button></div>'
      : '';
  }

  function typing() {
    var a = document.activeElement;
    return !!(a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT'));
  }

  function refresh() {
    if (!token || inflight > 0) return Promise.resolve();
    return api('/api/state', 'GET').then(function (r) {
      if (r.status === 200) { state = r.body.state; offline = false; checkIncomingRing(); }
      else if (r.status !== 401) { offline = true; }
      if (!typing()) render();
    }).catch(function () { offline = true; if (!typing()) render(); });
  }

  /* One change, sent to the server. The server decides; we show what it says. */
  function act(payload) {
    inflight++;
    return api('/api/act', 'POST', payload).then(function (r) {
      inflight--;
      if (r.status === 200) {
        state = r.body.state; offline = false;
        say = { text: r.body.message || '', bad: r.body.ok === false };
        if (r.body.ok === false) notice = { text: r.body.message, bad: true };
        else notice = null;
      } else if (r.status !== 401) {
        say = { text: 'The server had a problem. Nothing changed.', bad: true };
        notice = { text: say.text, bad: true };
      }
      pendingStop = null;
      render();
      return r;
    }).catch(function () {
      inflight--;
      say = { text: 'No connection. Nothing changed.', bad: true };
      notice = { text: say.text, bad: true };
      render();
    });
  }

  function run(text) { return act({ type: 'command', text: text }); }

  /* Post now, Call me, Connect YouTube: each is one request that the server checks again. */
  function door(path, payload, key, after) {
    if (busy[key]) return;
    busy[key] = true; notice = null; inflight++; render();
    api(path, 'POST', payload).then(function (r) {
      inflight--; delete busy[key];
      if (r.status === 200) {
        if (r.body.state) { state = r.body.state; offline = false; }
        if (after && after(r.body)) return;
        notice = { text: r.body.message || 'Done.', bad: r.body.ok === false };
      } else if (r.status !== 401) {
        notice = { text: r.body.message || 'The server had a problem. Nothing changed.', bad: true };
      }
      render();
    }).catch(function () {
      inflight--; delete busy[key];
      notice = { text: 'No connection. Nothing changed.', bad: true };
      render();
    });
  }

  function runAgent(name, id, extra) {
    var key = name + (id || '');
    if (busy[key]) return;
    busy[key] = true;
    notice = null;
    inflight++;
    render();
    var payload = Object.assign({ agent: name, id: id }, extra || {});
    api('/api/agent', 'POST', payload).then(function (r) {
      inflight--; delete busy[key];
      if (r.status === 200) { state = r.body.state; offline = false; notice = { text: r.body.message || 'Done.', bad: r.body.ok === false }; }
      else if (r.status !== 401) { notice = { text: r.body.message || 'The agent could not finish. Nothing changed.', bad: true }; }
      render();
    }).catch(function () {
      inflight--; delete busy[key];
      notice = { text: 'No connection. Nothing changed.', bad: true };
      render();
    });
  }

  function viewLogin() {
    return '<div class="login card"><h1>Open the factory</h1><p class="lede">Enter your passcode. This device remembers it for 30 days.</p>' +
      '<form class="edit" id="loginform"><label for="pc">Passcode</label>' +
      '<input id="pc" name="passcode" type="password" autocomplete="current-password" autocapitalize="off" spellcheck="false" required>' +
      '<button class="btn primary" type="submit">Open</button>' +
      '<p class="say' + (say.bad ? ' bad' : '') + '" role="status" aria-live="polite">' + esc(say.text) + '</p></form></div>';
  }

  /* ---------- views ---------- */

  function viewApprove(now) {
    var queue = state.videos.filter(inQueue).sort(function (a, b) {
      return new Date(a.scheduledAt) - new Date(b.scheduledAt);
    });
    var waiting = queue.filter(function (v) { return needsYou(G.evaluate(v, ctxFor(now, v))); }).length;

    var h = '<div class="page-head"><h1>Approve</h1><p class="lede">' +
      (queue.length === 0 ? 'Nothing is ready for a decision yet.'
        : waiting === 0 ? (conn.youtube.uploadOn && conn.youtube.connected ? 'Every video here has your OK. Autopilot posts or schedules them on YouTube automatically.' : 'Every video here has your OK. They are held until YouTube upload is connected.')
        : plural(waiting, 'item is', 'items are') + ' waiting for your OK. Nothing posts without it.') + '</p></div>';

    if (queue.length === 0) {
      h += '<div class="empty"><b>The queue is empty</b>Find a topic, write its script, or quick-add a finished Short/Video on the Scripts tab.</div>';
    } else {
      h += '<div class="stack">' + queue.map(function (v) { return approvalCard(v, now); }).join('') + '</div>';
    }

    var scheduled = state.videos.filter(function (v) { return v.status === 'scheduled'; }).sort(function (a, b) {
      return new Date(a.publishAt || a.scheduledAt) - new Date(b.publishAt || b.scheduledAt);
    });
    if (scheduled.length) {
      h += '<section class="section"><h2>Scheduled on YouTube <small>' + scheduled.length + ' queued</small></h2><div class="stack">' + scheduled.map(function (v) {
        var at = v.publishAt || v.scheduledAt;
        return '<article class="card"><div class="chip-row">' + formatPill(v) + '<span class="chip go">Scheduled</span></div>' +
          '<h3 class="vtitle" style="margin-top:8px">' + esc(v.title) + '</h3>' +
          '<p class="vmeta">Goes ' + esc(v.targetPrivacy || 'public') + ' ' + esc(whenText(at, now)) +
          (v.youtubeUrl ? ' · <a class="inline-link" href="' + esc(v.youtubeUrl) + '" target="_blank" rel="noopener noreferrer">Open on YouTube</a>' : '') + '</p></article>';
      }).join('') + '</div></section>';
    }

    var inflight_ = state.videos.filter(function (v) { return v.status === 'posting' || v.status === 'uncertain'; });
    if (inflight_.length) {
      h += '<section class="section"><h2>Uploads</h2><div class="stack">' + inflight_.map(function (v) {
        return '<article class="card"><h3 class="vtitle">' + esc(v.title) + '</h3><p class="vmeta">' +
          (v.status === 'posting' ? 'Uploading to YouTube now.' : 'Not confirmed. It may already be on YouTube. Open YouTube Studio to check before trying again.') + '</p></article>';
      }).join('') + '</div></section>';
    }

    h += autopilotCard(now);
    h += connectionsCard();

    h += '<section class="section" aria-labelledby="cmdh"><h2 id="cmdh">Type a command</h2>' +
      '<form class="card cmd" id="cmdform" autocomplete="off">' +
      '<div class="field"><label class="sr-only" for="cmdin">Command</label>' +
      '<input id="cmdin" name="cmd" inputmode="text" autocapitalize="off" spellcheck="false" placeholder="OK 8">' +
      '<button class="btn primary" type="submit">Send</button></div>' +
      '<p class="help">OK 8, STOP 8, UNDO 8, WAIT 8 45, PAUSE, RESUME. Anything else does nothing.</p>' +
      '<p class="say' + (say.bad ? ' bad' : '') + '" id="say" role="status" aria-live="polite">' + esc(say.text) + '</p>' +
      '</form></section>';

    h += '<section class="section" aria-labelledby="logh"><h2 id="logh">Activity</h2><div class="card"><ul class="log">' +
      state.log.slice(0, 6).map(function (x) {
        return '<li><time datetime="' + esc(x.t) + '">' + esc(G.clock(new Date(x.t))) + '</time><span>' + esc(x.m) + '</span></li>';
      }).join('') + '</ul></div></section>';

    var appVer = (window.ReelworksNative && typeof window.ReelworksNative.version === 'function')
      ? 'Android v' + window.ReelworksNative.version() + (myBuild ? ' · build ' + myBuild : '')
      : (myBuild ? 'Build ' + myBuild : 'Live');
    h += '<section class="section"><details class="card gates" data-key="team"' + (openKeys.team ? ' open' : '') + '>' +
      '<summary>Team of 7 agents, ' + readyCount() + ' ready</summary><ul class="team">' +
      TEAM.map(function (t) {
        return '<li><div><b>' + esc(t[0]) + '</b><span>' + esc(t[1]) + '</span></div><span>' + esc(t[2]) + '</span></li>';
      }).join('') + '</ul>' +
      '<p class="help" style="margin-top:10px">Direct live updates active (' + esc(appVer) + ').</p>' +
      '<div class="actions"><button class="btn small" type="button" data-check-update="1">Check for updates</button>' +
      '<button class="btn small" type="button" data-signout="1">Sign out on this device</button></div></details></section>';
    return h;
  }

  var CATEGORIES = [
    ['28', 'Science & Technology'], ['27', 'Education'], ['24', 'Entertainment'],
    ['22', 'People & Blogs'], ['20', 'Gaming'], ['26', 'Howto & Style'],
    ['10', 'Music'], ['17', 'Sports'], ['25', 'News & Politics']
  ];

  function autopilotCard(now) {
    var s = state.settings || {};
    var on = s.autopilot !== false;
    var autoSched = s.autoSchedule !== false;
    var maxDay = maxPerDayNow();
    var minViral = minViralNow();
    var catId = String(s.categoryId || '28');
    var used = G.usedOnDay(state.videos, now);
    var catOpts = CATEGORIES.map(function (c) {
      return '<option value="' + c[0] + '"' + (c[0] === catId ? ' selected' : '') + '>' + esc(c[1]) + '</option>';
    }).join('');
    var gateOpts = [0, 60, 70, 75, 80, 85].map(function (n) {
      return '<option value="' + n + '"' + (n === minViral ? ' selected' : '') + '>' + (n === 0 ? 'Off (warn only)' : n + '+ / 100 required') + '</option>';
    }).join('');
    return '<section class="section" aria-labelledby="autoh"><h2 id="autoh">Autopilot</h2><div class="card">' +
      '<div class="day-head"><div><b>Hands-free Shorts &amp; Videos</b><p class="vmeta">Researches topics, writes scripts/titles/SEO, extracts Shorts, rings for approval, posts or schedules natively via YouTube publishAt, and syncs live views toward 1M.</p></div>' +
      '<span class="chip ' + (on ? 'go' : 'hold') + '">' + (on ? 'ON' : 'OFF') + '</span></div>' +
      '<p class="facts" style="margin-top:8px">Today: <b>' + used + '/' + maxDay + '</b> used · Auto-schedule: <b>' + (autoSched ? 'ON' : 'OFF') + '</b> · 1M gate: <b>' + (minViral ? minViral + '+' : 'Off') + '</b></p>' +
      '<div class="actions" style="margin-top:12px">' +
      '<button class="btn small primary' + (busy.cron ? ' working' : '') + '" type="button" data-cron="1"' + (busy.cron ? ' disabled aria-busy="true"' : '') + '>' + (busy.cron ? 'Running autopilot' : 'Run autopilot now') + '</button>' +
      '<button class="btn small" type="button" data-autopilot="1">' + (on ? 'Turn Autopilot off' : 'Turn Autopilot on') + '</button>' +
      '</div>' +
      '<details class="gates" style="margin-top:12px" data-key="autosettings"' + (openKeys.autosettings ? ' open' : '') + '>' +
      '<summary>Auto-post &amp; 1M gate settings</summary>' +
      '<form class="edit" id="autosetform">' +
      '<div class="row"><div><label for="set-maxday">Daily post cap (1–10)</label><input id="set-maxday" name="maxPerDay" type="number" min="1" max="10" value="' + maxDay + '"></div>' +
      '<div><label for="set-minviral">Min 1M readiness gate</label><select id="set-minviral" name="minViralScore" class="sel">' + gateOpts + '</select></div></div>' +
      '<label for="set-cat">YouTube category</label><select id="set-cat" name="categoryId" class="sel">' + catOpts + '</select>' +
      '<label class="check-row"><input type="checkbox" name="autoSchedule"' + (autoSched ? ' checked' : '') + '><span>Auto-schedule approved future posts via YouTube publishAt</span></label>' +
      '<button class="btn small" type="submit">Save auto-post settings</button>' +
      '</form></details></div></section>';
  }

  function connectionsCard() {
    var y = conn.youtube, c = conn.calls, r = conn.ring || { configured: false, topic: '' };
    var yLine = !y.configured ? 'Not set up on the server yet.'
      : !y.connected ? 'Not connected.'
      : 'Connected' + (y.channel ? ' to ' + esc(y.channel) : '') + (y.uploadOn ? '. Uploads go up as ' + esc(y.privacy) + '.' : '. Uploading is switched off on the server.');
    var yBtn = !y.configured ? ''
      : y.connected ? '<div class="file-row"><button class="btn small' + (busy.ytsync ? ' working' : '') + '" type="button" data-yt="sync"' + (busy.ytsync ? ' disabled' : '') + '>Sync stats</button><button class="btn small" type="button" data-yt="disconnect">Disconnect</button></div>'
      : '<button class="btn small primary' + (busy.ytconnect ? ' working' : '') + '" type="button" data-yt="connect"' + (busy.ytconnect ? ' disabled' : '') + '>Connect YouTube</button>';

    var rLine = r.configured
      ? 'Ready ($0 forever). Topic: ' + esc(r.topic) + '. Subscribe in the free ntfy Android app so your phone rings loudly.'
      : 'Off ($0 forever via ntfy.sh + in-app Voice Call).';
    var rBtns = r.configured
      ? '<div class="file-row">' +
          '<button class="btn small" type="button" data-copy-text="' + esc(r.topic) + '">Copy topic</button>' +
          '<button class="btn small" type="button" data-ring-test="1">Test ring</button>' +
          '<button class="btn small" type="button" data-ring-disable="1">Turn off</button>' +
        '</div>'
      : '<button class="btn small primary" type="button" data-ring-enable="1">Turn on Free Ring</button>';

    return '<section class="section" aria-labelledby="conh"><h2 id="conh">Connections</h2><div class="card">' +
      '<ul class="team"><li><div><b>YouTube</b><span>' + yLine + '</span></div>' + yBtn + '</li>' +
      '<li><div><b>Free Manager Ring (ntfy.sh)</b><span>' + rLine + '</span></div>' + rBtns + '</li>' +
      '<li><div><b>ElevenLabs SIM Calls (optional)</b><span>' + (c.configured ? 'Ready. Calling your phone via ElevenLabs.' : 'Optional paid SIM calling is not configured.') + '</span></div></li></ul></div></section>';
  }

  function approvalCard(v, now) {
    var ctx = ctxFor(now, v);
    var e = G.evaluate(v, ctx);
    var schedEval = G.evaluateForSchedule(v, ctx);
    var vr = viralOf(v);
    var need = needsYou(e);
    var first = e.blockers[0];
    var tgate = gate(e, 'time');
    var chip, status, statusKind;

    if (need) {
      chip = '<span class="chip hold">Needs your OK</span>';
      status = gate(e, 'ok').pass ? gate(e, 'same').detail : 'Waiting for your OK';
      statusKind = 'hold';
    } else if (state.paused) {
      chip = '<span class="chip stop">On hold</span>';
      status = 'Approved, but the factory is paused';
      statusKind = 'stop';
    } else if (first) {
      chip = '<span class="chip ' + (first.id === 'running' ? 'stop' : 'go') + '">Approved</span>';
      status = first.id === 'time' && schedEval.ready ? 'Ready to schedule on YouTube (' + whenText(v.scheduledAt, now) + ')' : first.detail;
      statusKind = first.id === 'time' ? 'go' : 'hold';
    } else {
      chip = '<span class="chip go">Posting</span>'; status = 'Posting now'; statusKind = 'go';
    }

    var SHORT = { complete: 'Complete', ok: 'Your OK', same: 'Same file', limit: 'Limit', time: 'Time', running: 'Running', viral: '1M gate' };
    var lamps = e.gates.map(function (g) {
      return '<span class="lamp-col">' + lamp(lampKind(g), g.label + ': ' + (g.pass ? 'passed' : 'blocked')) + '<small>' + (SHORT[g.id] || g.label) + '</small></span>';
    }).join('');
    var list = e.gates.map(function (g) {
      return '<li>' + lamp(lampKind(g), g.pass ? 'passed' : 'blocked') +
        '<div><b>' + esc(g.label) + '</b><span>' + esc(g.detail) + '</span></div></li>';
    }).join('');

    var actions;
    var stopLabel = pendingStop === v.id ? 'Tap again to stop it for good' : 'Stop this video';
    var stopBtn = '<button class="btn danger' + (pendingStop === v.id ? ' armed' : '') + '" type="button" data-stop="' + v.id + '">' + stopLabel + '</button>';
    if (need) {
      actions = '<button class="btn primary" type="button" data-cmd="ok ' + v.id + '">' + (gate(e, 'ok').pass ? 'Approve the new version' : 'OK, post / schedule it') + '</button>' +
        '<div class="row"><button class="btn" type="button" data-cmd="wait ' + v.id + ' 30">Wait 30 min</button>' + stopBtn + '</div>';
    } else {
      var canPost = e.ready && conn.youtube.uploadOn && conn.youtube.connected;
      var canSchedule = !e.ready && schedEval.ready && conn.youtube.uploadOn && conn.youtube.connected;
      actions = (canPost ? '<button class="btn primary' + (busy['post' + v.id] ? ' working' : '') + '" type="button" data-post="' + v.id + '"' + (busy['post' + v.id] ? ' disabled aria-busy="true"' : '') + '>' +
          (busy['post' + v.id] ? 'Uploading, please wait' : 'Post now (' + esc(conn.youtube.privacy) + ' on YouTube)') + '</button>' : '') +
        (canSchedule ? '<button class="btn primary' + (busy['post' + v.id] ? ' working' : '') + '" type="button" data-post="' + v.id + '" data-schedule="1"' + (busy['post' + v.id] ? ' disabled aria-busy="true"' : '') + '>' +
          (busy['post' + v.id] ? 'Scheduling, please wait' : 'Schedule on YouTube (' + esc(whenText(v.scheduledAt, now)) + ')') + '</button>' : '') +
        '<button class="btn" type="button" data-cmd="undo ' + v.id + '">Take back my OK</button>' + stopBtn;
    }
    if (need && (conn.calls.configured || (conn.ring && conn.ring.configured))) {
      var callLabel = conn.calls.configured ? 'Call me about this' : 'Ring my phone now';
      actions += '<button class="btn' + (busy['call' + v.id] ? ' working' : '') + '" type="button" data-call="' + v.id + '"' + (busy['call' + v.id] ? ' disabled aria-busy="true"' : '') + '>' + (busy['call' + v.id] ? 'Ringing phone' : callLabel) + '</button>';
    }
    if (need) {
      actions += '<button class="btn" type="button" data-voice-call="' + v.id + '">Answer Voice Call</button>';
    }

    var call = v.callbackAt ? '<p class="vmeta">The manager calls back at ' + esc(G.clock(new Date(v.callbackAt))) + '.</p>' : '';

    return '<article class="card' + (state.paused ? ' paused' : '') + '" aria-labelledby="v' + v.id + '">' +
      '<div class="vhead"><div class="thumb" style="--h:' + hueOf(v.id) + '" aria-hidden="true">#' + v.id + '</div>' +
      '<div><h2 class="vtitle" id="v' + v.id + '">' + esc(v.title) + '</h2>' +
      '<p class="vmeta">Planned ' + esc(whenText(tgate.next ? tgate.next.toISOString() : v.scheduledAt, now)) + '</p></div></div>' +
      '<div class="chip-row" style="margin-top:12px">' + formatPill(v) + chip + viralBadge(vr) + '</div>' +
      '<p class="caption">' + esc(v.caption) + '</p>' + call +
      viralChecklist(vr, 'vr-ap-' + v.id) +
      '<div class="panel-lamps"><div class="lamps' + (e.gates.length >= 7 ? ' seven' : e.gates.length === 6 ? ' six' : '') + '" role="group" aria-label="Gates before posting">' + lamps + '</div>' +
      '<p class="status-line ' + statusKind + '">' + esc(status) + '</p>' +
      '<details class="gates" data-key="g' + v.id + '"' + (openKeys['g' + v.id] ? ' open' : '') + '><summary>See all gates (' + e.gates.length + ')</summary><ul class="gate-list">' + list + '</ul></details></div>' +
      '<div class="actions">' + actions + '</div></article>';
  }

  function sourceLinks(urls) {
    var items = (urls || []).filter(function (u) { return /^https:\/\//.test(u); }).slice(0, 4).map(function (u) {
      var host = u; try { host = new URL(u).hostname.replace(/^www\./, ''); } catch (e) { /* keep */ }
      return '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(host) + '</a>';
    });
    return items.length ? '<p class="sources">Sources: ' + items.join(', ') + '</p>' : '';
  }

  function agentBtn(label, busyLabel, name, id, primary) {
    var key = name + (id || '');
    var on = !!busy[key];
    return '<button class="btn' + (primary ? ' primary' : '') + (on ? ' working' : '') + '" type="button" data-agent="' + name + '"' +
      (id ? ' data-id="' + id + '"' : '') + (on ? ' disabled aria-busy="true"' : '') + '>' + esc(on ? busyLabel : label) + '</button>';
  }

  function voiceCard() {
    var v = (state.settings && state.settings.voice) || {};
    var filled = ['audience', 'tone', 'avoid', 'keep', 'noClaim', 'format'].filter(function (k) { return String(v[k] || '').trim(); }).length;
    return '<section class="section"><details class="card gates" data-key="voice"' + (openKeys.voice ? ' open' : '') + '>' +
      '<summary>Creator voice profile (' + filled + ' of 6 filled)</summary>' +
      '<form class="edit" id="voiceform" autocomplete="off">' +
      '<p class="help">Every script, title, SEO description, and Short reads this profile so the words sound like you.</p>' +
      '<label for="v-aud">Who I am talking to</label><input id="v-aud" name="audience" maxlength="400" placeholder="e.g. creators under 1,000 subs trying to hit 400+ views" value="' + esc(v.audience || '') + '">' +
      '<label for="v-tone">How I actually talk (or paste sample lines)</label><textarea id="v-tone" name="tone" maxlength="600" placeholder="Short, direct sentences. No fluff.">' + esc(v.tone || '') + '</textarea>' +
      '<label for="v-avoid">Words I never use</label><input id="v-avoid" name="avoid" maxlength="400" placeholder="unlock, game-changer, dive in, let\'s get into it" value="' + esc(v.avoid || '') + '">' +
      '<label for="v-keep">Words & phrases I do use</label><input id="v-keep" name="keep" maxlength="400" placeholder="your signature phrases" value="' + esc(v.keep || '') + '">' +
      '<label for="v-noclaim">What I will not claim</label><input id="v-noclaim" name="noClaim" maxlength="400" placeholder="unverified numbers, tools I have not used" value="' + esc(v.noClaim || '') + '">' +
      '<label for="v-fmt">My format & camera notes</label><input id="v-fmt" name="format" maxlength="400" placeholder="45s vertical, cold open, no channel intro" value="' + esc(v.format || '') + '">' +
      '<button class="btn small primary" type="submit">Save voice profile</button>' +
      '</form></details></section>';
  }

  function viewTopics() {
    var h = '<div class="page-head"><h1>Topics</h1><p class="lede">Ideas from the research agent. Each one comes from real news links you can open. The score is worked out from those links, not guessed.</p></div>';
    h += '<form class="card edit" id="nicheform" autocomplete="off"><label for="niche">What is the channel about?</label>' +
      '<input id="niche" name="niche" maxlength="200" value="' + esc(state.settings.niche) + '">' +
      '<div class="row"><button class="btn small" type="submit">Save</button>' + agentBtn('Find topics', 'Looking for topics', 'research', '', true) + '</div>' +
      '<p class="help">Research reads the last two days of Google News India and Hacker News, then keeps only topics it can show a link for.</p></form>';
    h += voiceCard();
    var items = state.topics.slice().sort(function (a, b) { return (a.taken ? 1 : 0) - (b.taken ? 1 : 0) || b.score - a.score; });
    if (!items.length) {
      return h + '<div class="empty" style="margin-top:14px"><b>No topics yet</b>Tap Find topics. It takes about 20 seconds.</div>';
    }
    h += '<div class="stack" style="margin-top:14px">' + items.map(function (t) {
      return '<article class="card topic"><div class="topic-top"><div class="score">' + t.score + '<small>out of 100</small></div>' +
        '<div><h2>' + esc(t.title) + '</h2><p class="vmeta">' + esc(t.why) + '</p></div></div>' +
        '<div class="bar" aria-hidden="true"><i style="width:' + t.score + '%"></i></div>' +
        '<p class="facts">' + esc(t.basis) + '</p>' + sourceLinks(t.urls) +
        (t.taken ? '<p><span class="chip go">Added to Scripts</span></p>'
          : '<div class="row"><button class="btn primary" type="button" data-take="' + esc(t.id) + '" data-format="short">Make Short</button>' +
            '<button class="btn" type="button" data-take="' + esc(t.id) + '" data-format="video">Make Video</button></div>') +
        '</article>';
    }).join('') + '</div>';
    return h;
  }

  var STAGE = { idea: 'Idea', script: 'Script', filmed: 'Filmed', edited: 'Edited', posted: 'Posted' };

  function marked(text) { return esc(text).replace(/\[CHECK\]/g, '<mark>[CHECK]</mark>'); }

  function hookChipClass(band) {
    return band === 'STRONG' ? 'go' : band === 'WORKABLE' ? 'hold' : 'stop';
  }

  function renderHookPanels(scores) {
    return '<ul class="hooks">' + scores.map(function (s) {
      var props = ['SPECIFICITY', 'ADDRESS', 'STAKES', 'CURIOSITY', 'BREVITY'].map(function (k) {
        var val = s.properties[k] || 0;
        return '<div class="prop-line"><span>' + k.slice(0, 5) + '</span><div class="bar"><i style="width:' + val + '%"></i></div><span>' + val + '</span></div>';
      }).join('');
      return '<li class="hook-item"><div class="hook-top"><span class="hook-text">' + esc(s.hook) + '</span>' +
        '<span class="chip ' + hookChipClass(s.band) + '">' + esc(s.band) + ' ' + s.verdict + '</span></div>' +
        '<div class="hook-meta"><span>Formula: <b>' + esc(s.formula) + '</b></span><span>· Weakest: ' + esc(s.weakest) + ' — ' + esc(s.fix) + '</span></div>' +
        '<div class="prop-grid">' + props + '</div></li>';
    }).join('') + '</ul>';
  }

  function renderTitleLint(title, thumbText) {
    if (!YT || !title) return '';
    var r = YT.checkTitle(title, thumbText);
    var cls = r.score >= 75 ? 'go' : r.score >= 55 ? 'hold' : 'stop';
    return '<div class="hook-item" style="margin-top:8px"><div class="hook-top"><b>Title + Thumbnail Lint (' + r.chars + ' chars · ' + esc(r.formula) + ')</b>' +
      '<span class="chip ' + cls + '">' + r.score + '/100</span></div>' +
      '<ul class="lint-list">' +
      r.issues.map(function (x) { return '<li class="bad">✕ ' + esc(x.message) + '</li>'; }).join('') +
      r.good.map(function (m) { return '<li class="ok">✓ ' + esc(m) + '</li>'; }).join('') +
      '</ul></div>';
  }

  function hookLabCard() {
    var lines = hookLabText.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
    var scores = YT && lines.length ? YT.scoreHooks(lines) : [];
    return '<section class="section"><details class="card gates" data-key="hooklab"' + (openKeys.hooklab ? ' open' : '') + '>' +
      '<summary>Hook Scorer Lab (21 formulas)</summary>' +
      '<div class="edit"><p class="help">Paste one or more hook lines below to score them against the 5-property panel (Specificity, Address, Stakes, Curiosity, BreVITY) and 21 YouTube hook formulas.</p>' +
      '<textarea id="hooklab-in" maxlength="2000" placeholder="97% of channels quit before video 30. Here is what the other 3% do.">' + esc(hookLabText) + '</textarea>' +
      '<button class="btn small primary" type="button" data-run-hooklab="1">Score hooks</button>' +
      (scores.length ? renderHookPanels(scores) : '') +
      '</div></details></section>';
  }

  function studioCard(vids) {
    var edl = YT && studioTranscript.trim() ? YT.analyzeDeadAir(studioTranscript, studioFloor) : null;
    var chap = YT && studioTranscript.trim() ? YT.generateChapters(studioTranscript, studioChaptersCount) : null;
    var applyBtns = (chap && chap.ok && vids.length)
      ? '<div class="file-row" style="margin-top:8px">' + vids.filter(function (v) { return v.stage !== 'idea'; }).slice(0, 3).map(function (v) {
          return '<button class="btn small" type="button" data-apply-chapters="' + v.id + '">Add chapters to #' + v.id + '</button>';
        }).join('') + '</div>'
      : '';
    return '<section class="section"><details class="card gates" data-key="studio"' + (openKeys.studio ? ' open' : '') + '>' +
      '<summary>Transcript Studio: Edit Decision List & YouTube Chapters</summary>' +
      '<div class="edit"><p class="help">Paste or load an .srt, .vtt, or Whisper .json transcript to detect dead air, filler cues, and retakes, and generate YouTube-validated chapters.</p>' +
      '<div class="file-row"><label class="btn small file-pick">Load .srt / .vtt / .json<input type="file" accept=".srt,.vtt,.json,.txt" data-fileload="studio"></label></div>' +
      '<textarea id="studio-tr" maxlength="60000" placeholder="1&#10;00:00:00,000 --> 00:00:03,200&#10;Here is the fastest way...">' + esc(studioTranscript) + '</textarea>' +
      '<div class="row"><div><label for="studio-floor">Dead-air floor (sec)</label><input id="studio-floor" type="number" step="0.05" min="0.1" max="5" value="' + esc(studioFloor) + '"></div>' +
      '<div><label for="studio-ch">Target chapters</label><input id="studio-ch" type="number" min="3" max="20" value="' + esc(studioChaptersCount) + '"></div></div>' +
      '<button class="btn small primary" type="button" data-run-studio="1">Analyze transcript</button>' +
      (edl ? (edl.ok
        ? '<div class="hook-item"><div class="hook-top"><b>Edit Decision List (' + edl.cuts.length + ' cuts)</b><span class="chip go">-' + edl.removed + 's (' + edl.pctShorter + '% shorter)</span></div>' +
          '<p class="help">' + edl.duration + 's in → ' + edl.out + 's out (' + edl.cuesCount + ' cues)</p>' +
          (edl.cuts.length
            ? '<pre class="codeblock">' + esc(edl.cuts.slice(0, 40).map(function (c) {
                return c.kind.padEnd(7) + ' ' + c.start.toFixed(2) + 's -> ' + c.end.toFixed(2) + 's  (' + (c.end - c.start).toFixed(2) + 's)  ' + c.why;
              }).join('\n')) + '</pre>'
            : '<p class="help">No dead air, filler cues, or restarts above ' + edl.floor + 's.</p>') + '</div>'
        : '<p class="warn">' + esc(edl.error) + '</p>') : '') +
      (chap ? (chap.ok
        ? '<div class="hook-item"><div class="hook-top"><b>YouTube Chapters (' + chap.chapters.length + ')</b>' +
          '<span class="chip ' + (chap.valid ? 'go' : 'stop') + '">' + (chap.valid ? 'Valid for YouTube' : 'Needs 3+ & >=10s each') + '</span></div>' +
          '<pre class="codeblock" id="studio-ch-block">' + esc(chap.block) + '</pre>' +
          '<div class="file-row"><button class="btn small" type="button" data-copy="studio-ch-block">Copy chapters</button>' + applyBtns + '</div></div>'
        : '<p class="warn">' + esc(chap.error) + '</p>') : '') +
      '</div></details></section>';
  }

  function quickAddCard() {
    return '<section class="section" style="margin-top:0;margin-bottom:14px"><details class="card gates" data-key="quickadd"' + (openKeys.quickadd ? ' open' : '') + '>' +
      '<summary>Quick add a finished Short or Video</summary>' +
      '<form class="edit" id="createform" autocomplete="off">' +
      '<div class="row"><div><label for="qa-fmt">Format</label><select id="qa-fmt" name="format" class="sel"><option value="short">YouTube Short (9:16, ≤60s)</option><option value="video">Long-form Video (16:9)</option></select></div>' +
      '<div><label for="qa-thumb">Thumbnail text (optional, ≤3 words)</label><input id="qa-thumb" name="thumbText" maxlength="60" placeholder="e.g. AI DID IT"></div></div>' +
      '<label for="qa-title">Title (≤60 chars recommended)</label><input id="qa-title" name="title" maxlength="100" required placeholder="e.g. 3 free AI tools that save 5 hours/week">' +
      '<label for="qa-file">Video link (direct .mp4, Google Drive, or Dropbox)</label><input id="qa-file" name="file" maxlength="500" placeholder="https://drive.google.com/file/d/.../view">' +
      '<label for="qa-cap">Caption / hook (optional)</label><textarea id="qa-cap" name="caption" maxlength="2000" placeholder="First 2 lines show above ...more on YouTube. #Shorts added automatically for Shorts."></textarea>' +
      '<label for="qa-tags">Tags (comma-separated, up to 15)</label><input id="qa-tags" name="tags" maxlength="500" placeholder="ai tools, youtube shorts, productivity">' +
      '<label for="qa-when">Schedule time (optional, 7 am – 10 pm IST)</label><input id="qa-when" name="scheduledAt" type="datetime-local">' +
      '<button class="btn small primary" type="submit">Add to queue</button>' +
      '<p class="help">If you paste a video link, it goes straight to Approve and rings your phone when Autopilot + Free Ring are on.</p>' +
      '</form></details></section>';
  }

  function viewScripts(now) {
    var vids = state.videos.filter(function (v) { return v.status === 'awaiting'; });
    var order = { idea: 0, script: 1, filmed: 2, edited: 3 };
    vids.sort(function (a, b) { return order[a.stage] - order[b.stage] || a.id - b.id; });
    var h = '<div class="page-head"><h1>Scripts</h1><p class="lede">Every Short and long-form video in progress. Hooks, title pairings, SEO, and 1M readiness are audited before upload.</p></div>';
    h += quickAddCard();
    if (!vids.length) {
      h += '<div class="empty"><b>No videos yet</b>Pick a topic on the Topics tab or use Quick add above.</div>';
    } else {
      h += '<div class="stack">' + vids.map(function (v) {
        var fmt = formatOf(v);
        var otherFmt = fmt === 'short' ? 'video' : 'short';
        var vr = viralOf(v);
        var changed = v.ok === 'yes' && v.okMark !== G.fingerprint(v);
        var hookScores = v.hookScores && v.hookScores.length ? v.hookScores : (YT && v.hooks ? YT.scoreHooks(v.hooks) : []);
        var hooks = hookScores.length ? renderHookPanels(hookScores) : (v.hooks ? '<ul class="hooks">' + v.hooks.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '');
        var script = v.script ? '<p class="script">' + marked(v.script) + '</p>' : '';
        var check = v.needsCheck ? '<p class="warn" style="margin-top:8px">Some numbers are marked [CHECK] because the source does not contain them. Fix or remove those lines before you film.</p>' : '';
        var body = '';
        if (v.stage === 'idea') {
          body = '<div class="actions">' + (String(v.sourceText || '').trim()
            ? agentBtn('Write the script', 'Writing the script', 'script', v.id, true)
            : '<p class="vmeta">This idea has no source text. Add a video file below or pick a researched topic.</p>') + '</div>';
        } else {
          body = '<form class="edit" data-capform="' + v.id + '"><label for="cap' + v.id + '">Caption</label>' +
            '<textarea id="cap' + v.id + '" name="caption" maxlength="2000">' + esc(v.caption) + '</textarea>' +
            (v.ok === 'yes' ? '<p class="warn">' + (changed ? 'Changed after your OK. Approve again on the Approve tab.' : 'You already said OK. Saving a different caption cancels it.') + '</p>' : '') +
            '<button class="btn small" type="submit">Save caption</button></form>';
          var titles = '';
          var curThumb = thumbDrafts[v.id] !== undefined ? thumbDrafts[v.id] : (v.thumbText || '');
          if (v.titleOptions && v.titleOptions.length) {
            titles = '<div class="edit"><label>Title</label><div class="choices" role="group" aria-label="Title options">' +
              v.titleOptions.map(function (t, i) {
                var tc = YT ? YT.checkTitle(t, curThumb) : null;
                return '<button class="choice" type="button" data-title="' + v.id + '" data-index="' + i + '"' + (t === v.title ? ' aria-pressed="true"' : ' aria-pressed="false"') + '>' +
                  esc(t) + (tc ? ' <small style="color:var(--ink-2);font-weight:500">(' + tc.score + '/100)</small>' : '') + '</button>';
              }).join('') + '</div>' +
              '<label for="thumbin-' + v.id + '">Thumbnail overlay text (max 3 words, no repeats from title)</label>' +
              '<input id="thumbin-' + v.id + '" data-thumbin="' + v.id + '" maxlength="60" placeholder="e.g. AI RAN IT" value="' + esc(curThumb) + '">' +
              '<div id="titlelint-' + v.id + '">' + renderTitleLint(v.title, curThumb) + '</div>' +
              (v.thumbnail ? '<p class="vmeta"><b>Thumbnail brief:</b> ' + esc(v.thumbnail) + '</p>' : '') + '</div>';
          }
          body += titles + '<div class="actions">' +
            agentBtn(v.titleOptions ? 'Write new titles' : 'Write titles and thumbnail', 'Writing titles', 'title', v.id, false) +
            agentBtn(v.tags && v.tags.length ? 'Rewrite SEO & tags' : 'Write SEO & tags', 'Writing SEO', 'seo', v.id, false) +
            agentBtn(v.shorts && v.shorts.length ? 'Refresh Shorts' : 'Find Shorts', 'Finding Shorts', 'shorts', v.id, false) +
            '</div>';

          var queriesHtml = (v.seoQueries && v.seoQueries.length)
            ? '<div class="hook-item" style="margin-top:10px"><b>Target search queries</b><ul class="lint-list">' +
              v.seoQueries.map(function (q, idx) {
                var chk = v.queryChecks && v.queryChecks[idx];
                var ok = chk ? chk.matched : true;
                return '<li class="' + (ok ? 'ok' : 'bad') + '">' + (ok ? '✓ ' : '✕ ') + esc(q) + '</li>';
              }).join('') + '</ul></div>'
            : '';

          var seoTagsHtml = (v.tags && v.tags.length)
            ? '<div class="tags">' + v.tags.map(function (tg) { return '<span class="tag">' + esc(tg) + '</span>'; }).join('') + '</div>'
            : '';

          if (v.description || (v.tags && v.tags.length) || curThumb) {
            body += queriesHtml +
              '<form class="edit" data-seoform="' + v.id + '">' +
              '<label for="desc-' + v.id + '">YouTube Description (first 2 lines = search snippet)</label>' +
              '<textarea id="desc-' + v.id + '" name="description" maxlength="5000">' + esc(v.description || '') + '</textarea>' +
              '<label for="tags-' + v.id + '">Tags (comma-separated, up to 15)</label>' +
              '<input id="tags-' + v.id + '" name="tags" maxlength="500" placeholder="ai tools, youtube automation, shorts" value="' + esc((v.tags || []).join(', ')) + '">' +
              seoTagsHtml +
              '<button class="btn small" type="submit">Save SEO &amp; thumbnail text</button></form>';
          }

          if (v.shorts && v.shorts.length) {
            body += '<div class="edit"><label>Extracted Shorts (' + v.shorts.length + ')</label><ul class="hooks">' +
              v.shorts.map(function (sh, sidx) {
                var hs = sh.hookScore || (YT ? YT.scoreHook(sh.hook) : null);
                var qBtn = sh.queuedId
                  ? '<span class="chip go">Queued as #' + sh.queuedId + '</span>'
                  : '<button class="btn small" type="button" data-queue-short="' + v.id + '" data-short-index="' + sidx + '">Queue as Short</button>';
                return '<li class="hook-item"><div class="hook-top"><span class="hook-text">' + esc(sh.hook) + '</span>' +
                  (hs ? '<span class="chip ' + hookChipClass(hs.band) + '">' + esc(hs.band) + ' ' + hs.verdict + '</span>' : '') + '</div>' +
                  '<p class="vmeta">' + esc(sh.script) + '</p>' +
                  '<div class="hook-meta"><span>Thumb: <b>' + esc(sh.thumbText) + '</b></span>' + (hs ? '<span>· Formula: ' + esc(hs.formula) + '</span>' : '') + qBtn + '</div></li>';
              }).join('') + '</ul></div>';
          }

          body += '<form class="edit" data-schedform="' + v.id + '"><label for="sched-' + v.id + '">Publish slot (IST, 7 am – 10 pm)</label>' +
            '<div class="file-row"><input id="sched-' + v.id + '" name="scheduledAt" type="datetime-local" value="' + esc(toLocalInput(v.scheduledAt)) + '">' +
            '<button class="btn small" type="submit">Save slot</button></div></form>';

          body += '<form class="edit" data-attachform="' + v.id + '"><label for="file' + v.id + '">' + (v.stage === 'edited' ? 'Edited video (change it to replace)' : 'Edited video: file link') + '</label>' +
            '<input id="file' + v.id + '" name="file" maxlength="500" placeholder="https://drive.google.com/file/d/.../view or .mp4 URL" value="' + esc(v.file || '') + '">' +
            '<button class="btn small primary" type="submit">' + (v.stage === 'edited' ? 'Save file' : 'Send for my OK') + '</button>' +
            '<p class="help">Paste a direct .mp4 URL, Google Drive share link, or Dropbox link (automatically converted to direct download on upload). Saving rings your phone when Autopilot is on.</p></form>';
        }
        return '<article class="card"><div class="vhead"><div class="thumb" style="--h:' + hueOf(v.id) + '" aria-hidden="true">#' + v.id + '</div>' +
          '<div><h2 class="vtitle">' + esc(v.title) + '</h2>' +
          '<div class="chip-row" style="margin-top:6px">' + formatPill(v) + '<span class="chip">' + esc(STAGE[v.stage]) + '</span>' + viralBadge(vr) +
          '<button class="btn-link" type="button" data-set-format="' + v.id + '" data-format="' + otherFmt + '">Switch to ' + (otherFmt === 'video' ? 'Video' : 'Short') + '</button></div></div></div>' +
          viralChecklist(vr, 'vr-sc-' + v.id) +
          hooks + script + check + body + '</article>';
      }).join('') + '</div>';
    }
    h += hookLabCard();
    h += studioCard(vids);
    return h;
  }

  function viewCalendar(now) {
    var maxDay = maxPerDayNow();
    var h = '<div class="page-head"><h1>Calendar</h1><p class="lede">The next seven days. At most ' + maxDay + ' posts a day, and nothing between ' +
      G.clock(new Date(2000, 0, 1, G.QUIET_START)) + ' and ' + G.clock(new Date(2000, 0, 1, G.QUIET_END)) + '.</p></div><div class="stack">';
    for (var d = 0; d < 7; d++) {
      var day = atLocal(now, d, 0);
      var key = G.dayKey(day);
      var items = state.videos.filter(function (v) {
        if (v.status === 'stopped') return false;
        if (v.status === 'posted') return v.postedAt && G.dayKey(new Date(v.postedAt)) === key;
        if (v.status === 'scheduled') return (v.publishAt || v.scheduledAt) && G.dayKey(new Date(v.publishAt || v.scheduledAt)) === key;
        return v.stage === 'edited' && v.scheduledAt && G.dayKey(new Date(v.scheduledAt)) === key;
      }).sort(function (a, b) {
        return new Date(a.postedAt || a.publishAt || a.scheduledAt) - new Date(b.postedAt || b.publishAt || b.scheduledAt);
      });
      var over = items.length > maxDay;
      h += '<section class="card day"><div class="day-head"><h2>' + esc(d === 0 ? 'Today' : d === 1 ? 'Tomorrow' : fmtDate(day)) + '</h2>' +
        '<span class="chip ' + (over ? 'stop' : '') + '">' + (over ? 'Too many posts' : items.length + ' of ' + maxDay + ' slots') + '</span></div><ul class="slots">';
      if (!items.length) h += '<li class="none">Nothing planned</li>';
      items.forEach(function (v) {
        var posted = v.status === 'posted';
        var sched = v.status === 'scheduled';
        var when = new Date(posted ? v.postedAt : (sched ? (v.publishAt || v.scheduledAt) : v.scheduledAt));
        var e = (posted || sched) ? null : G.evaluate(v, ctxFor(now, v));
        var chip = posted ? '<span class="chip go">Posted</span>'
          : sched ? '<span class="chip go">Scheduled</span>'
          : needsYou(e) ? '<span class="chip hold">Needs your OK</span>' : '<span class="chip go">Approved</span>';
        h += '<li><time>' + esc(G.clock(when)) + '</time><span class="t">' + formatPill(v) + ' ' + esc(v.title) + '</span>' + chip + '</li>';
      });
      h += '</ul></section>';
    }
    return h + '</div>';
  }

  function retentionCard() {
    var r = YT && retentionCsv.trim() ? YT.analyzeRetention(retentionCsv, retentionTranscript, retentionDuration) : null;
    var resHtml = '';
    if (r) {
      if (!r.ok) resHtml = '<p class="warn">' + esc(r.error) + '</p>';
      else {
        var vc = r.hookVerdict === 'healthy' ? 'go' : r.hookVerdict === 'leaking' ? 'hold' : 'stop';
        resHtml = '<div class="metric-row">' +
          '<div class="metric"><b>' + r.hookLeak + '%</b><small>Hook leak (' + esc(r.hookVerdict) + ')</small></div>' +
          '<div class="metric"><b>' + r.cliffs.length + '</b><small>Steep cliffs</small></div>' +
          '<div class="metric"><b>' + r.slidePerUnit + '%</b><small>Slide per unit</small></div></div>' +
          '<p style="margin-top:8px"><span class="chip ' + vc + '">Hook: ' + esc(r.hookVerdict) + ' (' + r.start + '% → ' + r.end + '%)</span></p>' +
          (r.cliffs.length ? '<ul class="hooks">' + r.cliffs.map(function (c) {
            var where = c.atSeconds !== null ? c.atSeconds + 's' : 'pos ' + c.from;
            return '<li class="hook-item"><div class="hook-top"><b>-' + c.lost + '% at ' + esc(where) + '</b></div>' +
              (c.said ? '<p class="vmeta">"' + esc(c.said) + '"</p>' : '') + '</li>';
          }).join('') + '</ul>' : '<p class="help">No single cliff steeper than 0.8% — the loss is steady pacing slide.</p>');
      }
    }
    return '<section class="section"><h2>Audience Retention Analyzer</h2><div class="card edit">' +
      '<p class="help">Export Audience Retention CSV from YouTube Studio (and optionally attach the .srt/.vtt transcript) to spot your hook leak, exact drop cliffs, and middle slide.</p>' +
      '<div class="file-row"><label class="btn small file-pick">Load retention .csv<input type="file" accept=".csv,.txt" data-fileload="retention"></label>' +
      '<label class="btn small file-pick">Optional transcript<input type="file" accept=".srt,.vtt,.json,.txt" data-fileload="retention-tr"></label></div>' +
      '<textarea id="ret-csv" maxlength="60000" placeholder="Video position (%),Absolute audience retention (%)&#10;0,100&#10;5,84...">' + esc(retentionCsv) + '</textarea>' +
      '<div class="row"><div><label for="ret-dur">Video length (sec, optional)</label><input id="ret-dur" type="number" min="1" placeholder="e.g. 420" value="' + esc(retentionDuration) + '"></div>' +
      '<div><label>&nbsp;</label><button class="btn small primary" type="button" data-run-retention="1">Analyze retention</button></div></div>' +
      resHtml + '</div></section>';
  }

  function swipeCard() {
    var r = YT && swipeJson.trim() ? YT.analyzeOutliers(swipeJson, swipeMin) : null;
    var resHtml = '';
    if (r) {
      if (!r.ok) resHtml = '<p class="warn">' + esc(r.error) + '</p>';
      else {
        resHtml = '<p class="help">' + r.totalVideos + ' videos across ' + r.channelCount + ' channel(s), showing ' + r.outliers.length + ' outlier(s) at ' + r.minMultiple + 'x+ own-channel median.</p>' +
          (r.skippedThinChannels.length ? '<p class="warn">Skipped ' + r.skippedThinChannels.length + ' thin channel(s) with under 4 videos: ' + esc(r.skippedThinChannels.slice(0, 5).map(function (c) { return c.channel + ' (' + c.count + ')'; }).join(', ')) + '</p>' : '') +
          (r.outliers.length ? '<ul class="hooks">' + r.outliers.slice(0, 15).map(function (o) {
            return '<li class="hook-item"><div class="hook-top"><span class="hook-text">' + esc(o.title) + '</span>' +
              '<span class="chip go">' + o.multiple + 'x median</span></div>' +
              '<div class="hook-meta"><span>' + esc(o.channel) + '</span><span>· ' + o.views.toLocaleString('en-IN') + ' vs ' + o.median.toLocaleString('en-IN') + ' median</span><span>· Formula: <b>' + esc(o.formula) + '</b></span></div></li>';
          }).join('') + '</ul>' : '<p class="help">No videos cleared ' + r.minMultiple + 'x median. Lower the threshold or collect more per channel.</p>') +
          (r.formulas.length ? '<div class="tags">' + r.formulas.map(function (f) { return '<span class="tag">' + f.count + 'x ' + esc(f.formula) + '</span>'; }).join('') + '</div>' : '');
      }
    }
    return '<section class="section"><h2>Niche Outlier Analyzer</h2><div class="card edit">' +
      '<p class="help">Paste or load collected niche videos JSON (at least 4 videos per channel) to rank outliers by multiple over each channel\'s own median and classify their hook formulas.</p>' +
      '<div class="file-row"><label class="btn small file-pick">Load videos .json<input type="file" accept=".json,.txt" data-fileload="swipe"></label></div>' +
      '<textarea id="swipe-json" maxlength="100000" placeholder=\'[{"channel":"Creator","title":"I tested 5 tools in 7 days","views":180000}]\' >' + esc(swipeJson) + '</textarea>' +
      '<div class="row"><div><label for="swipe-min">Min multiple</label><input id="swipe-min" type="number" step="0.1" min="1" value="' + esc(swipeMin) + '"></div>' +
      '<div><label>&nbsp;</label><button class="btn small primary" type="button" data-run-swipe="1">Find outliers</button></div></div>' +
      resHtml + '</div></section>';
  }

  function millionTrackerCard(now) {
    var TARGET = (YT && YT.VIEW_TARGET) ? YT.VIEW_TARGET : 1000000;
    var posted = state.videos.filter(function (v) { return v.status === 'posted'; });
    var scheduled = state.videos.filter(function (v) { return v.status === 'scheduled'; });
    var withViews = posted.filter(function (v) { return typeof v.views === 'number' && Number.isFinite(v.views); });
    var totalViews = withViews.reduce(function (s, v) { return s + v.views; }, 0);
    var atTarget = withViews.filter(function (v) { return v.views >= TARGET; }).length;
    var avgViews = withViews.length ? Math.round(totalViews / withViews.length) : 0;
    var y = conn.youtube || {};
    var syncBtn = y.connected
      ? '<button class="btn small primary' + (busy.ytsync ? ' working' : '') + '" type="button" data-yt="sync"' + (busy.ytsync ? ' disabled aria-busy="true"' : '') + '>' + (busy.ytsync ? 'Syncing stats' : 'Sync YouTube stats') + '</button>'
      : '<span class="chip hold">Connect YouTube to sync live views</span>';
    var syncNote = state.lastStatsSyncAt
      ? 'Last synced ' + whenText(state.lastStatsSyncAt, now)
      : 'Not synced yet (auto-syncs every 30 min in Autopilot).';

    var rowsHtml = '';
    if (withViews.length) {
      var sorted = withViews.slice().sort(function (a, b) { return b.views - a.views; });
      rowsHtml = '<div class="rows" style="margin-top:12px" role="list">' + sorted.map(function (v) {
        var pct = Math.min(100, (v.views / TARGET) * 100);
        var ageHrs = v.postedAt ? Math.max(1, (now.getTime() - new Date(v.postedAt).getTime()) / 3600000) : 1;
        var vph = Math.round((v.views / ageHrs) * 10) / 10;
        var likes = Number(v.likes) || 0;
        var comments = Number(v.comments) || 0;
        return '<div class="rrow" role="listitem"><div class="rrow-top"><b>' + formatPill(v) + ' ' + esc(v.title) + '</b><span>' +
          v.views.toLocaleString('en-IN') + ' / 1M (' + pct.toFixed(pct >= 1 ? 1 : 2) + '%)</span></div>' +
          '<div class="track"><div class="fill' + (v.views >= TARGET ? ' strong' : '') + '" style="width:' + Math.max(pct, v.views > 0 ? 1 : 0).toFixed(2) + '%"></div></div>' +
          '<p class="help">' + vph.toLocaleString('en-IN') + ' views/hr · ' + likes.toLocaleString('en-IN') + ' likes · ' + comments.toLocaleString('en-IN') + ' comments' +
          (v.youtubeUrl ? ' · <a class="inline-link" href="' + esc(v.youtubeUrl) + '" target="_blank" rel="noopener noreferrer">Open</a>' : '') + '</p></div>';
      }).join('') + '</div>';
    } else if (posted.length) {
      rowsHtml = '<p class="help" style="margin-top:10px">You have ' + plural(posted.length, 'posted video', 'posted videos') + '. Tap Sync YouTube stats to pull live views.</p>';
    }

    return '<section class="section" style="margin-top:0;margin-bottom:14px"><div class="card">' +
      '<div class="day-head"><div><h2>1M-View Target Tracker</h2><p class="vmeta">Tracks every posted Short and Video against 1,000,000 views. Readiness checks optimize hooks, packaging, SEO, and slots — YouTube decides distribution, so no tool can guarantee 1M views.</p></div></div>' +
      '<div class="metric-row metric-four">' +
        '<div class="metric"><b>' + totalViews.toLocaleString('en-IN') + '</b><small>Total views</small></div>' +
        '<div class="metric"><b>' + atTarget + '/' + posted.length + '</b><small>Hit 1M views</small></div>' +
        '<div class="metric"><b>' + avgViews.toLocaleString('en-IN') + '</b><small>Avg views</small></div>' +
        '<div class="metric"><b>' + scheduled.length + '</b><small>Scheduled</small></div>' +
      '</div>' +
      '<div class="file-row" style="margin-top:12px">' + syncBtn + '<span class="help">' + esc(syncNote) + '</span></div>' +
      rowsHtml + '</div></section>';
  }

  function viewReport() {
    var now = new Date();
    var posted = state.videos.filter(function (v) { return v.status === 'posted' && typeof v.views === 'number'; });
    var h = '<div class="page-head"><h1>Report</h1><p class="lede">Live 1M-view tracking, views vs your average, retention diagnostics, and niche outlier analysis.</p></div>';
    h += millionTrackerCard(now);
    if (posted.length < 3) {
      h += '<div class="empty"><b>Not enough posted videos yet</b>After three posted videos this section compares each one with your average.</div>';
    } else {
      var avg = posted.reduce(function (s, v) { return s + v.views; }, 0) / posted.length;
      var rows = posted.map(function (v) { return { v: v, r: v.views / avg }; });
      var top = Math.max(2, Math.ceil(Math.max.apply(null, rows.map(function (x) { return x.r; })) * 2) / 2);
      h += '<div class="card"><div class="rows" role="list">' + rows.map(function (x) {
        var strong = x.r >= 1.5;
        return '<div class="rrow" role="listitem"><div class="rrow-top"><b>' + esc(x.v.title) + '</b><span>' +
          x.v.views.toLocaleString('en-IN') + ' views, ' + x.r.toFixed(1) + 'x</span></div>' +
          '<div class="track"><div class="fill' + (strong ? ' strong' : '') + '" style="width:' + (x.r / top * 100).toFixed(1) + '%"></div>' +
          '<div class="mark" style="left:' + (1 / top * 100).toFixed(1) + '%"></div></div></div>';
      }).join('') + '</div><div class="legend"><span><i style="background:var(--go-lamp)"></i>Strong, 1.5x or more</span>' +
        '<span><i style="background:var(--ink)"></i>Below</span><span><i style="background:var(--ink-2);width:2px"></i>Your average, ' +
        Math.round(avg).toLocaleString('en-IN') + ' views</span></div></div>';

      var groups = {};
      rows.forEach(function (x) { (groups[x.v.kind] = groups[x.v.kind] || []).push(x.r); });
      var best = null;
      Object.keys(groups).forEach(function (k) {
        var arr = groups[k];
        if (arr.length < 3) return;
        var m = arr.reduce(function (a, b) { return a + b; }, 0) / arr.length;
        if (!best || m > best.m) best = { k: k, m: m, n: arr.length };
      });
      h += '<section class="section"><h2>This week\u2019s lesson</h2><div class="card">';
      if (best && best.m >= 1.5) {
        h += '<p class="lesson">' + esc(best.k.charAt(0).toUpperCase() + best.k.slice(1)) + ' videos average ' + best.m.toFixed(1) + 'x your usual views across ' + best.n + ' videos. Make more of them next week.</p>' +
          '<p class="help" style="margin-top:8px">A lesson needs at least 3 videos of the same kind. This one goes to the top of the next script prompt.</p>';
      } else {
        h += '<p class="lesson">No lesson yet.</p><p class="help" style="margin-top:8px">A lesson needs 3 videos of one kind that beat your average by 1.5x or more.</p>';
      }
      h += '</div></section>';
    }
    h += retentionCard();
    h += swipeCard();
    return h;
  }


  /* ---------- the office ---------- */

  function viewOffice() {
    var h = '<div class="page-head"><h1>Office</h1><p class="lede">Evening shift. Agents that are built sit at their desks and work. The rest are standing by.</p></div>';
    h += '<section class="section" aria-labelledby="offh"><h2 id="offh">Who is at work</h2><div class="card"><ul class="team">' +
      TEAM.map(function (t) {
        var built = t[2] === 'Ready';
        return '<li><div><b>' + esc(t[0]) + '</b><span>' + esc(t[1]) + '</span></div><span class="' + (built ? 'at-work' : '') + '">' +
          (built ? 'At work' : (previewAll ? 'Preview only' : 'Standing by')) + '</span></li>';
      }).join('') + '</ul>' +
      '<div class="actions"><button class="btn small" type="button" data-preview="1" aria-pressed="' + (previewAll ? 'true' : 'false') + '">' +
      (previewAll ? 'Stop the preview' : 'Preview: everyone at work') + '</button></div>' +
      '<p class="help">The preview only changes this picture. It does not start any agent.</p></div></section>';
    return h;
  }

  var mountedOffice = false;
  var failedOffice = false;
  var loadingOffice = false;

  /* The office scene is a separate file, fetched the first time you open the page. */
  function loadOffice() {
    if (window.ReelworksOffice || loadingOffice) return;
    loadingOffice = true;
    var s = document.createElement('script');
    s.type = 'module';
    s.src = 'vendor/office3d.js';
    s.onerror = function () { failedOffice = true; document.getElementById('officeHero').hidden = true; };
    document.head.appendChild(s);
  }

  function syncOffice() {
    var hero = document.getElementById('officeHero');
    var show = !!(token && state && tab === 'office' && !failedOffice);
    hero.hidden = !show;
    if (!show) return;
    var stage = document.getElementById('stageOffice');
    if (!window.ReelworksOffice) loadOffice();
    else if (!mountedOffice) {
      mountedOffice = window.ReelworksOffice.mount(stage, function () { failedOffice = true; hero.hidden = true; });
    }
    var at = TEAM.map(function (t) { return t[2] === 'Ready' || previewAll; });
    if (window.ReelworksOffice) window.ReelworksOffice.update({ agents: TEAM.map(function (t) { return t[2] === 'Ready'; }), preview: previewAll });
    var n = at.filter(Boolean).length;
    stage.setAttribute('aria-label', '3D view of the office in the evening. ' + n + ' of 7 agents at work. ' +
      TEAM.map(function (t, i) { return t[0] + (at[i] ? ' is at work' : ' is standing by'); }).join(', ') + '.');
    document.getElementById('capOffice').textContent = n + ' of 7 agents at work.' + (previewAll ? ' Preview is on.' : '') + ' Drag to look around.';
  }
  window.addEventListener('reelworksoffice', function () { if (state) syncOffice(); });

  /* ---------- the 3D factory ---------- */

  var mounted3d = false;
  var failed3d = false;
  function readyCount() { return TEAM.filter(function (t) { return t[2] === 'Ready'; }).length; }

  /* The lamps show the video that needs you most, so they match the Approve cards. */
  function lampVideo(now) {
    var q = state.videos.filter(inQueue);
    for (var i = 0; i < q.length; i++) if (needsYou(G.evaluate(q[i], ctxFor(now)))) return q[i];
    return q[0] || null;
  }

  function sync3d(now) {
    var hero = document.getElementById('hero3d');
    var show = !!(token && state && tab === 'approve' && !failed3d);
    hero.hidden = !show;
    if (!show) return;
    if (!mounted3d && window.Reelworks3D) {
      mounted3d = window.Reelworks3D.mount(document.getElementById('stage3d'), function () { failed3d = true; hero.hidden = true; });
    }
    var v = lampVideo(now);
    var kinds = [];
    var words = 'No video is waiting. The lamps light up when one is.';
    if (v) {
      var e = G.evaluate(v, ctxFor(now));
      kinds = e.gates.map(lampKind);
      words = 'Lamps show video ' + v.id + ': ' + e.gates.map(function (g) { return g.label + ' ' + (g.pass ? 'passed' : 'blocked'); }).join(', ') + '.';
    }
    if (window.Reelworks3D) window.Reelworks3D.update({ agents: TEAM.map(function (t) { return t[2] === 'Ready'; }), lamps: kinds });
    document.getElementById('stage3d').setAttribute('aria-label', '3D view of the factory. ' + readyCount() + ' of 7 agents ready. ' + words);
    document.getElementById('cap3d').textContent = readyCount() + ' of 7 agents ready. ' + (v ? 'Lamps: video ' + v.id + '.' : 'No video waiting.') + ' Drag to turn.';
  }
  window.addEventListener('reelworks3d', function () { if (state) sync3d(new Date()); });

  /* ---------- in-app voice manager call ---------- */

  function stopRingTone() {
    if (ringTimer) { clearInterval(ringTimer); ringTimer = null; }
  }

  function playRingPulse() {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      var ctx = new Ctx();
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(440, ctx.currentTime);
      osc.frequency.setValueAtTime(480, ctx.currentTime + 0.15);
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.45);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(); osc.stop(ctx.currentTime + 0.45);
    } catch (e) { /* ignore autoplay restrictions */ }
  }

  function startRingTone() {
    stopRingTone();
    playRingPulse();
    ringTimer = setInterval(playRingPulse, 2400);
  }

  function stopListening() {
    if (speechRec) {
      try { speechRec.abort(); } catch (e) { /* ignore */ }
      speechRec = null;
    }
  }

  function speakManager(text, onEnd) {
    try {
      if (window.speechSynthesis) {
        window.speechSynthesis.cancel();
        var u = new SpeechSynthesisUtterance(text);
        u.lang = 'en-IN';
        u.rate = 1.0;
        var voices = window.speechSynthesis.getVoices ? window.speechSynthesis.getVoices() : [];
        var pick = voices.filter(function (v) { return /en-IN/i.test(v.lang); })[0] ||
                   voices.filter(function (v) { return /^en/i.test(v.lang) && /female|samantha|victoria|google/i.test(v.name); })[0];
        if (pick) u.voice = pick;
        if (onEnd) u.onend = onEnd;
        window.speechSynthesis.speak(u);
        return;
      }
    } catch (e) { /* ignore */ }
    if (onEnd) onEnd();
  }

  function startListening(id) {
    stopListening();
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR || !activeCall || activeCall.id !== id) return;
    try {
      var rec = new SR();
      rec.lang = 'en-IN';
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      rec.onresult = function (ev) {
        var heard = ev.results && ev.results[0] && ev.results[0][0] ? String(ev.results[0][0].transcript || '').trim() : '';
        if (!activeCall || activeCall.id !== id) return;
        activeCall.heard = heard;
        var low = heard.toLowerCase();
        if (/\b(yes|yeah|approve|post|go ahead|ok|okay)\b/.test(low)) {
          finishCallDecision(id, 'approve');
        } else if (/\b(wait|later|minute|hold)\b/.test(low)) {
          finishCallDecision(id, 'wait');
        } else if (/\b(no|reject|stop|cancel|don't|dont)\b/.test(low)) {
          finishCallDecision(id, 'reject');
        } else {
          activeCall.statusText = 'Heard: "' + heard + '". Tap a button below or say Yes, Wait, or No.';
          render();
        }
      };
      rec.onerror = function () { /* user can always tap buttons */ };
      rec.start();
      speechRec = rec;
    } catch (e) { /* mic unavailable */ }
  }

  function openCallModal(id, autoAnswered) {
    var v = findVideo(id);
    if (!v || v.status !== 'awaiting') return;
    activeCall = { id: id, answered: !!autoAnswered, heard: '', statusText: autoAnswered ? 'Speaking...' : 'Incoming call from Meera...' };
    if (autoAnswered) answerCall(id);
    else { startRingTone(); render(); }
  }

  function answerCall(id) {
    stopRingTone();
    var v = findVideo(id);
    if (!v) { closeCallModal(true); return; }
    var now = new Date();
    var e = G.evaluate(v, ctxFor(now));
    var when = e.nextSlot || (v.scheduledAt ? new Date(v.scheduledAt) : null);
    var whenStr = when ? (G.dayWord(when, now) + ' at ' + G.clock(when)) : 'the next slot';
    activeCall = { id: id, answered: true, heard: '', statusText: 'Meera is speaking... Say Yes, Wait, or No (or tap below).' };
    render();
    var prompt = 'Hi Santhosh, this is Meera from the factory. Video number ' + v.id + ', ' + v.title +
      ', is ready for your final approval, planned for ' + whenStr + '. Shall I post it, wait 30 minutes, or not post it?';
    speakManager(prompt, function () {
      if (activeCall && activeCall.id === id) startListening(id);
    });
  }

  function closeCallModal(markDismissed) {
    stopRingTone();
    stopListening();
    try { if (window.speechSynthesis) window.speechSynthesis.cancel(); } catch (e) { /* ignore */ }
    if (markDismissed && activeCall) {
      var v = findVideo(activeCall.id);
      if (v && v.ringAt) dismissedRings[v.id + '@' + v.ringAt] = true;
    }
    activeCall = null;
    render();
  }

  function finishCallDecision(id, decision) {
    stopRingTone();
    stopListening();
    var sayBack = decision === 'approve'
      ? 'Got it, approved. Posting automatically.'
      : decision === 'wait'
      ? 'Okay, I will ring back in 30 minutes.'
      : 'Understood, leaving it unapproved.';
    speakManager(sayBack);
    activeCall = null;
    act({ type: 'ring_decision', id: id, decision: decision, minutes: 30 });
  }

  function checkIncomingRing() {
    if (!state || activeCall) return;
    if (pendingCallId) {
      var pid = pendingCallId;
      pendingCallId = null;
      if (findVideo(pid)) { openCallModal(pid, false); return; }
    }
    var nowMs = Date.now();
    for (var i = 0; i < state.videos.length; i++) {
      var v = state.videos[i];
      if (!inQueue(v) || v.ok === 'yes' || !v.ringAt) continue;
      if (nowMs - new Date(v.ringAt).getTime() > 15 * 60000) continue;
      if (dismissedRings[v.id + '@' + v.ringAt]) continue;
      openCallModal(v.id, false);
      return;
    }
  }

  function renderCallModal() {
    if (!activeCall) return '';
    var v = findVideo(activeCall.id);
    if (!v) return '';
    if (!activeCall.answered) {
      return '<div class="call-modal" role="dialog" aria-modal="true" aria-label="Incoming call from Meera">' +
        '<div class="call-who"><div class="call-avatar" aria-hidden="true">M</div>' +
        '<h2>Meera · Manager</h2><p>Incoming voice call about video #' + v.id + ': "' + esc(v.title) + '"</p></div>' +
        '<div class="call-box"><small>Planned ' + esc(whenText(v.scheduledAt, new Date())) + '</small><p>' + esc(v.caption) + '</p></div>' +
        '<div class="call-btns"><div class="row">' +
        '<button class="btn call-btn-stop" type="button" data-call-decline="1">Decline</button>' +
        '<button class="btn call-btn-go" type="button" data-call-answer="1">Answer</button>' +
        '</div></div></div>';
    }
    return '<div class="call-modal" role="dialog" aria-modal="true" aria-label="Manager call in progress">' +
      '<div class="call-who"><div class="call-avatar" aria-hidden="true">M</div>' +
      '<h2>Meera · On Call</h2><p>Video #' + v.id + ': "' + esc(v.title) + '"</p></div>' +
      '<div class="call-box"><small>' + esc(activeCall.statusText || '') + '</small>' +
      '<p class="call-heard">' + (activeCall.heard ? 'You said: "' + esc(activeCall.heard) + '"' : '') + '</p></div>' +
      '<div class="call-btns">' +
      '<button class="btn call-btn-go" type="button" data-call-decide="approve">Yes, Approve & Post</button>' +
      '<div class="row">' +
      '<button class="btn call-btn-ghost" type="button" data-call-decide="wait">Wait 30 min</button>' +
      '<button class="btn call-btn-stop" type="button" data-call-decide="reject">No, Don\'t Post</button>' +
      '</div><button class="btn call-btn-ghost" type="button" data-call-decline="1">End call</button></div></div>';
  }

  /* ---------- render ---------- */

  function render() {
    var now = new Date();
    var main = document.getElementById('main');
    var tabs = document.getElementById('tabs');
    var pause = document.getElementById('pause');
    document.getElementById('now').textContent = fmtDate(now) + ', ' + G.clock(now);

    if (!token || !state) {
      document.getElementById('hero3d').hidden = true;
      document.getElementById('officeHero').hidden = true;
      pause.hidden = true;
      tabs.innerHTML = '';
      main.innerHTML = updateBanner() + (token ? '<div class="empty"><b>Opening the factory</b>One moment.</div>' + (offline ? '<div class="banner stop" role="status">Cannot reach the server. Check your connection.</div>' : '') : viewLogin());
      document.title = 'Reelworks';
      return;
    }
    pause.hidden = false;
    sync3d(now);
    syncOffice();

    var views = { approve: viewApprove, office: viewOffice, topics: viewTopics, scripts: viewScripts, calendar: viewCalendar, report: viewReport };
    var banners = updateBanner();
    if (offline) banners += '<div class="banner stop" role="status">Cannot reach the server. You are looking at the last saved view.</div>';
    if (state.paused) banners += '<div class="banner stop" role="status">The factory is paused. Nothing will post until you resume.</div>';
    if (notice) banners += '<div class="banner ' + (notice.bad ? 'stop' : 'note') + '" role="status">' + esc(notice.text) + '</div>';
    main.innerHTML = banners + views[tab](now) + renderCallModal();
    main.classList.toggle('enter', animateNext);
    animateNext = false;

    var waiting = state.videos.filter(inQueue).filter(function (v) { return needsYou(G.evaluate(v, ctxFor(now, v))); }).length;
    tabs.innerHTML = TABS.map(function (t) {
      return '<button class="tab" type="button" data-tab="' + t.id + '"' + (t.id === tab ? ' aria-current="page"' : '') + '>' +
        icon(t.icon) + '<span>' + t.label + '</span>' +
        (t.id === 'approve' && waiting ? '<span class="count" aria-label="' + waiting + ' waiting">' + waiting + '</span>' : '') + '</button>';
    }).join('');

    pause.setAttribute('aria-pressed', state.paused ? 'true' : 'false');
    pause.querySelector('span').textContent = state.paused ? 'Paused. Resume' : 'Running. Pause';
    document.title = (waiting ? '(' + waiting + ') ' : '') + 'Reelworks';
  }

  /* ---------- events ---------- */

  document.addEventListener('click', function (ev) {
    var el = ev.target.closest('[data-tab],[data-cmd],[data-stop],[data-take],[data-agent],[data-title],[data-signout],[data-post],[data-call],[data-yt],[data-reload],[data-check-update],[data-autopilot],[data-cron],[data-ring-enable],[data-ring-disable],[data-ring-test],[data-copy-text],[data-voice-call],[data-call-answer],[data-call-decline],[data-call-decide],[data-preview],[data-run-hooklab],[data-run-studio],[data-run-retention],[data-run-swipe],[data-copy],[data-apply-chapters],[data-queue-short],[data-set-format],#pause');
    if (el && el.hasAttribute('data-reload')) { applyLiveUpdate(); return; }
    if (el && el.hasAttribute('data-check-update')) { checkUpdate(true); return; }
    if (!el || !state) return;
    if (el.hasAttribute('data-call-answer') && activeCall) { answerCall(activeCall.id); return; }
    if (el.hasAttribute('data-call-decline')) { closeCallModal(true); return; }
    if (el.hasAttribute('data-call-decide') && activeCall) { finishCallDecision(activeCall.id, el.getAttribute('data-call-decide')); return; }
    if (el.hasAttribute('data-voice-call')) { openCallModal(Number(el.getAttribute('data-voice-call')), true); return; }
    if (el.id === 'pause') { run(state.paused ? 'resume' : 'pause'); return; }
    if (el.hasAttribute('data-tab')) {
      tab = el.getAttribute('data-tab');
      animateNext = true;
      pendingStop = null;
      notice = null;
      try { history.replaceState(null, '', '#' + tab); } catch (e) { /* ignore */ }
      render();
      window.scrollTo(0, 0);
      document.getElementById('main').focus({ preventScroll: true });
      return;
    }
    if (el.hasAttribute('data-preview')) {
      previewAll = !previewAll;
      render();
      var pb = document.querySelector('[data-preview]');
      if (pb) pb.focus({ preventScroll: true });
      return;
    }
    if (el.hasAttribute('data-run-hooklab')) {
      var hi = document.getElementById('hooklab-in');
      hookLabText = hi ? hi.value : '';
      openKeys.hooklab = true;
      render();
      return;
    }
    if (el.hasAttribute('data-run-studio')) {
      var st = document.getElementById('studio-tr');
      var fl = document.getElementById('studio-floor');
      var ch = document.getElementById('studio-ch');
      studioTranscript = st ? st.value : '';
      studioFloor = fl ? Number(fl.value) || 0.45 : 0.45;
      studioChaptersCount = ch ? Number(ch.value) || 7 : 7;
      openKeys.studio = true;
      render();
      return;
    }
    if (el.hasAttribute('data-run-retention')) {
      var rc = document.getElementById('ret-csv');
      var rd = document.getElementById('ret-dur');
      retentionCsv = rc ? rc.value : '';
      retentionDuration = rd ? rd.value : '';
      render();
      return;
    }
    if (el.hasAttribute('data-run-swipe')) {
      var sj = document.getElementById('swipe-json');
      var sm = document.getElementById('swipe-min');
      swipeJson = sj ? sj.value : '';
      swipeMin = sm ? Number(sm.value) || 1.5 : 1.5;
      render();
      return;
    }
    if (el.hasAttribute('data-copy')) {
      var target = document.getElementById(el.getAttribute('data-copy'));
      if (target && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(target.textContent).then(function () {
          notice = { text: 'Copied to clipboard.', bad: false };
          render();
        }).catch(function () { /* ignore */ });
      }
      return;
    }
    if (el.hasAttribute('data-copy-text')) {
      var txt = el.getAttribute('data-copy-text');
      if (txt && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(txt).then(function () {
          notice = { text: 'Topic copied: ' + txt, bad: false };
          render();
        }).catch(function () { /* ignore */ });
      }
      return;
    }
    if (el.hasAttribute('data-signout')) { writeToken(''); state = null; say = { text: '', bad: false }; notice = null; render(); return; }
    if (inflight > 0) return; // one change at a time
    if (el.hasAttribute('data-ring-enable')) {
      var rnd = 'reelworks-' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
      act({ type: 'ring_setup', topic: rnd });
      return;
    }
    if (el.hasAttribute('data-ring-disable')) { act({ type: 'ring_setup', enabled: false }); return; }
    if (el.hasAttribute('data-ring-test')) { door('/api/call', { test: true }, 'ringtest'); return; }
    if (el.hasAttribute('data-autopilot')) {
      var onNow = !(state.settings && state.settings.autopilot === false);
      act({ type: 'autopilot', enabled: !onNow });
      return;
    }
    if (el.hasAttribute('data-cron')) { door('/api/cron', {}, 'cron'); return; }
    if (el.hasAttribute('data-apply-chapters')) {
      var cidCh = Number(el.getAttribute('data-apply-chapters'));
      var chRes = YT && studioTranscript.trim() ? YT.generateChapters(studioTranscript, studioChaptersCount) : null;
      var vid = findVideo(cidCh);
      if (chRes && chRes.ok && vid) {
        var nextDesc = (vid.description ? vid.description.trim() + '\n\n' : '') + 'Chapters:\n' + chRes.block;
        act({ type: 'seo', id: cidCh, description: nextDesc });
      }
      return;
    }
    if (el.hasAttribute('data-post')) {
      var pid = Number(el.getAttribute('data-post'));
      var isSched = el.getAttribute('data-schedule') === '1';
      door('/api/youtube', { action: 'post', id: pid, schedule: isSched }, 'post' + pid);
      return;
    }
    if (el.hasAttribute('data-call')) { var cid = Number(el.getAttribute('data-call')); door('/api/call', { id: cid }, 'call' + cid); return; }
    if (el.hasAttribute('data-yt')) {
      var yact = el.getAttribute('data-yt');
      if (yact === 'disconnect') { door('/api/youtube', { action: 'disconnect' }, 'ytdisc'); return; }
      if (yact === 'sync') { door('/api/youtube', { action: 'sync' }, 'ytsync'); return; }
      door('/api/youtube', { action: 'connect' }, 'ytconnect', function (b) { if (b.url) { window.location.href = b.url; return true; } return false; });
      return;
    }
    if (el.hasAttribute('data-queue-short')) {
      act({ type: 'queue_short', id: Number(el.getAttribute('data-queue-short')), index: Number(el.getAttribute('data-short-index')) });
      return;
    }
    if (el.hasAttribute('data-set-format')) {
      act({ type: 'format', id: Number(el.getAttribute('data-set-format')), format: el.getAttribute('data-format') });
      return;
    }
    if (el.hasAttribute('data-cmd')) { run(el.getAttribute('data-cmd')); return; }
    if (el.hasAttribute('data-stop')) {
      var id = Number(el.getAttribute('data-stop'));
      if (pendingStop === id) { run('stop ' + id); return; }
      pendingStop = id;
      render();
      setTimeout(function () { if (pendingStop === id) { pendingStop = null; render(); } }, 5000);
      return;
    }
    if (el.hasAttribute('data-take')) {
      act({ type: 'take', topicId: el.getAttribute('data-take'), format: el.getAttribute('data-format') || 'short' });
      return;
    }
    if (el.hasAttribute('data-title')) {
      act({ type: 'title', id: Number(el.getAttribute('data-title')), index: Number(el.getAttribute('data-index')) });
      return;
    }
    if (el.hasAttribute('data-agent')) {
      var ag = el.getAttribute('data-agent');
      var aid = el.getAttribute('data-id') ? Number(el.getAttribute('data-id')) : undefined;
      var extra = {};
      if (ag === 'seo' && YT && studioTranscript.trim()) {
        var cOut = YT.generateChapters(studioTranscript, studioChaptersCount);
        if (cOut && cOut.ok) extra.chapters = cOut.block;
      }
      if (ag === 'shorts' && studioTranscript.trim()) {
        extra.transcript = studioTranscript;
      }
      runAgent(ag, aid, extra);
    }
  });

  document.addEventListener('submit', function (ev) {
    var f = ev.target;
    ev.preventDefault();
    if (f.id === 'loginform') {
      var btn = f.querySelector('button');
      btn.disabled = true;
      api('/api/login', 'POST', { passcode: f.elements.passcode.value }).then(function (r) {
        if (r.status === 200 && r.body.token) {
          writeToken(r.body.token);
          animateNext = true;
          say = { text: '', bad: false };
          render();
          return refresh();
        }
        say = { text: r.body.error || 'That did not work. Try again.', bad: true };
        render();
      }).catch(function () {
        say = { text: 'No connection. Try again.', bad: true };
        render();
      });
      return;
    }
    if (!state || inflight > 0) return;
    if (f.id === 'cmdform') {
      run(f.elements.cmd.value);
      var inp = document.getElementById('cmdin');
      if (inp) inp.value = '';
      return;
    }
    if (f.id === 'nicheform') { act({ type: 'settings', niche: f.elements.niche.value }); return; }
    if (f.id === 'autosetform') {
      act({
        type: 'settings',
        maxPerDay: Number(f.elements.maxPerDay.value),
        minViralScore: Number(f.elements.minViralScore.value),
        categoryId: f.elements.categoryId.value,
        autoSchedule: !!f.elements.autoSchedule.checked
      });
      return;
    }
    if (f.id === 'createform') {
      var rawWhen = f.elements.scheduledAt.value;
      var parsedWhen = rawWhen ? new Date(rawWhen) : null;
      act({
        type: 'create_video',
        format: f.elements.format.value,
        title: f.elements.title.value,
        thumbText: f.elements.thumbText.value,
        file: f.elements.file.value,
        caption: f.elements.caption.value,
        tags: f.elements.tags.value,
        scheduledAt: (parsedWhen && !isNaN(parsedWhen.getTime())) ? parsedWhen.toISOString() : undefined
      }).then(function (r) {
        if (r && r.body && r.body.ok) { openKeys.quickadd = false; render(); }
      });
      return;
    }
    if (f.id === 'voiceform') {
      act({
        type: 'voice',
        voice: {
          audience: f.elements.audience.value,
          tone: f.elements.tone.value,
          avoid: f.elements.avoid.value,
          keep: f.elements.keep.value,
          noClaim: f.elements.noClaim.value,
          format: f.elements.format.value
        }
      });
      return;
    }
    if (f.hasAttribute('data-capform')) {
      act({ type: 'caption', id: Number(f.getAttribute('data-capform')), caption: f.elements.caption.value });
      return;
    }
    if (f.hasAttribute('data-schedform')) {
      var rawS = f.elements.scheduledAt.value;
      var ds = rawS ? new Date(rawS) : null;
      act({
        type: 'schedule',
        id: Number(f.getAttribute('data-schedform')),
        scheduledAt: (ds && !isNaN(ds.getTime())) ? ds.toISOString() : ''
      });
      return;
    }
    if (f.hasAttribute('data-seoform')) {
      var sid = Number(f.getAttribute('data-seoform'));
      var tin = document.getElementById('thumbin-' + sid);
      act({
        type: 'seo',
        id: sid,
        description: f.elements.description.value,
        tags: f.elements.tags.value,
        thumbText: tin ? tin.value : undefined
      });
      return;
    }
    if (f.hasAttribute('data-attachform')) {
      act({ type: 'attach', id: Number(f.getAttribute('data-attachform')), file: f.elements.file.value });
    }
  });

  document.addEventListener('input', function (ev) {
    var t = ev.target;
    if (t && t.hasAttribute && t.hasAttribute('data-thumbin')) {
      var vid = Number(t.getAttribute('data-thumbin'));
      thumbDrafts[vid] = t.value;
      var v = findVideo(vid);
      var box = document.getElementById('titlelint-' + vid);
      if (v && box) box.innerHTML = renderTitleLint(v.title, t.value);
    }
  });

  document.addEventListener('change', function (ev) {
    var t = ev.target;
    if (!t || !t.hasAttribute || !t.hasAttribute('data-fileload')) return;
    var kind = t.getAttribute('data-fileload');
    var file = t.files && t.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var txt = String(reader.result || '');
      if (kind === 'studio') { studioTranscript = txt; openKeys.studio = true; }
      else if (kind === 'retention') { retentionCsv = txt; }
      else if (kind === 'retention-tr') { retentionTranscript = txt; }
      else if (kind === 'swipe') { swipeJson = txt; }
      render();
    };
    reader.readAsText(file);
  });

  document.addEventListener('toggle', function (ev) {
    var d = ev.target;
    if (d && d.getAttribute && d.getAttribute('data-key')) openKeys[d.getAttribute('data-key')] = d.open;
  }, true);

  /* ---------- start ---------- */

  try {
    var back = new URLSearchParams(window.location.search).get('youtube');
    if (back) {
      var words = { connected: 'YouTube is connected.', declined: 'You did not allow access, so YouTube is not connected.', failed: 'YouTube could not be connected. Try again.' };
      if (words[back]) notice = { text: words[back], bad: back !== 'connected' };
      window.history.replaceState(null, '', window.location.pathname + window.location.hash);
    }
  } catch (e) { /* ignore */ }
  var fromHash = (window.location.hash || '').replace('#', '');
  if (/^call=\d+$/.test(fromHash)) {
    pendingCallId = Number(fromHash.split('=')[1]);
    tab = 'approve';
  } else if (TABS.some(function (t) { return t.id === fromHash; })) {
    tab = fromHash;
  }
  render();
  refresh();
  checkUpdate();
  setInterval(function () { if (!document.hidden) refresh(); }, 20000);
  setInterval(function () { if (!document.hidden) checkUpdate(); }, 60000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { refresh(); checkUpdate(); } });
  window.__reelworks = {
    get state() { return state; }, refresh: refresh, checkUpdate: checkUpdate, run: run, render: render,
    setTab: function (t) { tab = t; render(); }
  };
})();
