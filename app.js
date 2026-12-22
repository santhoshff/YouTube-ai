/* Reelworks dashboard.
   The server holds the real state and enforces every rule. This file shows that state, sends
   the buttons to the server, and uses gates.js only to draw the five lamps.
   Nothing is uploaded to YouTube yet. */
(function () {
  'use strict';

  var G = window.Gates;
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
    ['Manager', 'Phones you for approval', 'Voice call is not set up'],
    ['Research', 'Finds topics and scores them', 'Ready'],
    ['Source video', 'Picks the best parts of your clips', 'Not connected'],
    ['Editor', 'Cuts, captions, sound', 'Not connected'],
    ['Thumbnail and title', 'Writes the title, caption, thumbnail', 'Ready'],
    ['SEO', 'Predicts reach, picks the time', 'Not connected'],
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
  var conn = { youtube: { configured: false, connected: false, uploadOn: false, channel: '', privacy: 'private' }, calls: { configured: false } };
  var posting = {};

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
          if (b && b.conn) conn = b.conn;
          return { status: res.status, body: b };
        });
      });
  }

  function findVideo(id) {
    if (!state) return null;
    for (var i = 0; i < state.videos.length; i++) if (state.videos[i].id === id) return state.videos[i];
    return null;
  }
  function ctxFor(now) { return { now: now, paused: state.paused, videos: state.videos }; }
  function inQueue(v) { return v.status === 'awaiting' && v.stage === 'edited'; }
  function gate(e, id) {
    for (var i = 0; i < e.gates.length; i++) if (e.gates[i].id === id) return e.gates[i];
    return { pass: false };
  }
  function needsYou(e) { return !(gate(e, 'ok').pass && gate(e, 'same').pass); }

  /* Compares the version this page was built from with the one on the server. */
  function checkUpdate() {
    if (!myBuild || updateReady) return Promise.resolve();
    return window.fetch('/version.json', { cache: 'no-store' }).then(function (res) {
      return res.ok ? res.json() : null;
    }).then(function (b) {
      if (b && b.v && b.v !== myBuild) { updateReady = true; if (!typing()) render(); }
    }).catch(function () { /* offline: try again next time */ });
  }

  function updateBanner() {
    return updateReady
      ? '<div class="banner update" role="status"><span>A new version is ready.</span><button class="btn small primary" type="button" data-reload="1">Reload</button></div>'
      : '';
  }

  function typing() {
    var a = document.activeElement;
    return !!(a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT'));
  }

  function refresh() {
    if (!token || inflight > 0) return Promise.resolve();
    return api('/api/state', 'GET').then(function (r) {
      if (r.status === 200) { state = r.body.state; offline = false; }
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

  function runAgent(name, id) {
    var key = name + (id || '');
    if (busy[key]) return;
    busy[key] = true;
    notice = null;
    inflight++;
    render();
    api('/api/agent', 'POST', { agent: name, id: id }).then(function (r) {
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
    var ctx = ctxFor(now);
    var queue = state.videos.filter(inQueue).sort(function (a, b) {
      return new Date(a.scheduledAt) - new Date(b.scheduledAt);
    });
    var waiting = queue.filter(function (v) { return needsYou(G.evaluate(v, ctx)); }).length;

    var h = '<div class="page-head"><h1>Approve</h1><p class="lede">' +
      (queue.length === 0 ? 'Nothing is ready for a decision yet.'
        : waiting === 0 ? (conn.youtube.uploadOn && conn.youtube.connected ? 'Every video here has your OK. Tap Post now when its lamps are green.' : 'Every video here has your OK. They are held until YouTube upload is connected.')
        : plural(waiting, 'video is', 'videos are') + ' waiting for your OK. Nothing posts without it.') + '</p></div>';

    if (queue.length === 0) {
      h += '<div class="empty"><b>The queue is empty</b>Find a topic, write its script, then add the edited video. It appears here for your OK.</div>';
    } else {
      h += '<div class="stack">' + queue.map(function (v) { return approvalCard(v, now, ctx); }).join('') + '</div>';
    }

    var inflight_ = state.videos.filter(function (v) { return v.status === 'posting' || v.status === 'uncertain'; });
    if (inflight_.length) {
      h += '<section class="section"><h2>Uploads</h2><div class="stack">' + inflight_.map(function (v) {
        return '<article class="card"><h3 class="vtitle">' + esc(v.title) + '</h3><p class="vmeta">' +
          (v.status === 'posting' ? 'Uploading to YouTube now.' : 'Not confirmed. It may already be on YouTube. Open YouTube Studio to check before trying again.') + '</p></article>';
      }).join('') + '</div></section>';
    }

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

    h += '<section class="section"><details class="card gates" data-key="team"' + (openKeys.team ? ' open' : '') + '>' +
      '<summary>Team of 7 agents, ' + readyCount() + ' ready</summary><ul class="team">' +
      TEAM.map(function (t) {
        return '<li><div><b>' + esc(t[0]) + '</b><span>' + esc(t[1]) + '</span></div><span>' + esc(t[2]) + '</span></li>';
      }).join('') + '</ul>' +
      '<div class="actions"><button class="btn small" type="button" data-signout="1">Sign out on this device</button></div></details></section>';
    return h;
  }

  function connectionsCard() {
    var y = conn.youtube, c = conn.calls;
    var yLine = !y.configured ? 'Not set up on the server yet.'
      : !y.connected ? 'Not connected.'
      : 'Connected' + (y.channel ? ' to ' + esc(y.channel) : '') + (y.uploadOn ? '. Uploads go up as ' + esc(y.privacy) + '.' : '. Uploading is switched off on the server.');
    var yBtn = !y.configured ? ''
      : y.connected ? '<button class="btn small" type="button" data-yt="disconnect">Disconnect</button>'
      : '<button class="btn small primary' + (busy.ytconnect ? ' working' : '') + '" type="button" data-yt="connect"' + (busy.ytconnect ? ' disabled' : '') + '>Connect YouTube</button>';
    return '<section class="section" aria-labelledby="conh"><h2 id="conh">Connections</h2><div class="card">' +
      '<ul class="team"><li><div><b>YouTube</b><span>' + yLine + '</span></div>' + yBtn + '</li>' +
      '<li><div><b>Phone calls</b><span>' + (c.configured ? 'Ready. Use Call me on a video that needs your OK.' : 'Not set up yet. Needs a phone number on the voice service.') + '</span></div></li></ul></div></section>';
  }

  function approvalCard(v, now, ctx) {
    var e = G.evaluate(v, ctx);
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
      status = first.detail;
      statusKind = first.id === 'time' ? 'go' : 'hold';
    } else {
      chip = '<span class="chip go">Posting</span>'; status = 'Posting now'; statusKind = 'go';
    }

    var SHORT = { complete: 'Complete', ok: 'Your OK', same: 'Same file', limit: 'Limit', time: 'Time', running: 'Running' };
    var lamps = e.gates.map(function (g) {
      return '<span class="lamp-col">' + lamp(lampKind(g), g.label + ': ' + (g.pass ? 'passed' : 'blocked')) + '<small>' + SHORT[g.id] + '</small></span>';
    }).join('');
    var list = e.gates.map(function (g) {
      return '<li>' + lamp(lampKind(g), g.pass ? 'passed' : 'blocked') +
        '<div><b>' + esc(g.label) + '</b><span>' + esc(g.detail) + '</span></div></li>';
    }).join('');

    var actions;
    var stopLabel = pendingStop === v.id ? 'Tap again to stop it for good' : 'Stop this video';
    var stopBtn = '<button class="btn danger' + (pendingStop === v.id ? ' armed' : '') + '" type="button" data-stop="' + v.id + '">' + stopLabel + '</button>';
    if (need) {
      actions = '<button class="btn primary" type="button" data-cmd="ok ' + v.id + '">' + (gate(e, 'ok').pass ? 'Approve the new version' : 'OK, post it') + '</button>' +
        '<div class="row"><button class="btn" type="button" data-cmd="wait ' + v.id + ' 30">Wait 30 min</button>' + stopBtn + '</div>';
    } else {
      var canPost = e.ready && conn.youtube.uploadOn && conn.youtube.connected;
      actions = (canPost ? '<button class="btn primary' + (busy['post' + v.id] ? ' working' : '') + '" type="button" data-post="' + v.id + '"' + (busy['post' + v.id] ? ' disabled aria-busy="true"' : '') + '>' +
          (busy['post' + v.id] ? 'Uploading, please wait' : 'Post now (' + esc(conn.youtube.privacy) + ' on YouTube)') + '</button>' : '') +
        '<button class="btn" type="button" data-cmd="undo ' + v.id + '">Take back my OK</button>' + stopBtn;
    }
    if (need && conn.calls.configured) {
      actions += '<button class="btn' + (busy['call' + v.id] ? ' working' : '') + '" type="button" data-call="' + v.id + '"' + (busy['call' + v.id] ? ' disabled aria-busy="true"' : '') + '>' + (busy['call' + v.id] ? 'Calling you' : 'Call me about this') + '</button>';
    }

    var call = v.callbackAt ? '<p class="vmeta">The manager calls back at ' + esc(G.clock(new Date(v.callbackAt))) + '.</p>' : '';

    return '<article class="card' + (state.paused ? ' paused' : '') + '" aria-labelledby="v' + v.id + '">' +
      '<div class="vhead"><div class="thumb" style="--h:' + hueOf(v.id) + '" aria-hidden="true">#' + v.id + '</div>' +
      '<div><h2 class="vtitle" id="v' + v.id + '">' + esc(v.title) + '</h2>' +
      '<p class="vmeta">Planned ' + esc(whenText(tgate.next ? tgate.next.toISOString() : v.scheduledAt, now)) + '</p></div></div>' +
      '<p style="margin-top:12px">' + chip + '</p>' +
      '<p class="caption">' + esc(v.caption) + '</p>' + call +
      '<div class="panel-lamps"><div class="lamps' + (e.gates.length > 5 ? ' six' : '') + '" role="group" aria-label="Gates before posting">' + lamps + '</div>' +
      '<p class="status-line ' + statusKind + '">' + esc(status) + '</p>' +
      '<details class="gates" data-key="g' + v.id + '"' + (openKeys['g' + v.id] ? ' open' : '') + '><summary>See all five gates</summary><ul class="gate-list">' + list + '</ul></details></div>' +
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

  function viewTopics() {
    var h = '<div class="page-head"><h1>Topics</h1><p class="lede">Ideas from the research agent. Each one comes from real news links you can open. The score is worked out from those links, not guessed.</p></div>';
    h += '<form class="card edit" id="nicheform" autocomplete="off"><label for="niche">What is the channel about?</label>' +
      '<input id="niche" name="niche" maxlength="200" value="' + esc(state.settings.niche) + '">' +
      '<div class="row"><button class="btn small" type="submit">Save</button>' + agentBtn('Find topics', 'Looking for topics', 'research', '', true) + '</div>' +
      '<p class="help">Research reads the last two days of Google News India and Hacker News, then keeps only topics it can show a link for.</p></form>';
    var items = state.topics.slice().sort(function (a, b) { return (a.taken ? 1 : 0) - (b.taken ? 1 : 0) || b.score - a.score; });
    if (!items.length) {
      return h + '<div class="empty" style="margin-top:14px"><b>No topics yet</b>Tap Find topics. It takes about 20 seconds.</div>';
    }
    h += '<div class="stack" style="margin-top:14px">' + items.map(function (t) {
      return '<article class="card topic"><div class="topic-top"><div class="score">' + t.score + '<small>out of 100</small></div>' +
        '<div><h2>' + esc(t.title) + '</h2><p class="vmeta">' + esc(t.why) + '</p></div></div>' +
        '<div class="bar" aria-hidden="true"><i style="width:' + t.score + '%"></i></div>' +
        '<p class="facts">' + esc(t.basis) + '</p>' + sourceLinks(t.urls) +
        (t.taken ? '<p><span class="chip go">Added as a video</span></p>'
          : '<button class="btn" type="button" data-take="' + esc(t.id) + '">Make this video</button>') +
        '</article>';
    }).join('') + '</div>';
    return h;
  }

  var STAGE = { idea: 'Idea', script: 'Script', filmed: 'Filmed', edited: 'Edited', posted: 'Posted' };

  function marked(text) { return esc(text).replace(/\[CHECK\]/g, '<mark>[CHECK]</mark>'); }

  function viewScripts(now) {
    var vids = state.videos.filter(function (v) { return v.status === 'awaiting'; });
    var order = { idea: 0, script: 1, filmed: 2, edited: 3 };
    vids.sort(function (a, b) { return order[a.stage] - order[b.stage] || a.id - b.id; });
    var h = '<div class="page-head"><h1>Scripts</h1><p class="lede">Every video that has not posted. Change a caption, title or file after your OK and the OK is cancelled. You approve again.</p></div>';
    if (!vids.length) {
      return h + '<div class="empty"><b>No videos yet</b>Pick a topic on the Topics tab and it starts here.</div>';
    }
    h += '<div class="stack">' + vids.map(function (v) {
      var changed = v.ok === 'yes' && v.okMark !== G.fingerprint(v);
      var hooks = v.hooks ? '<ul class="hooks">' + v.hooks.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '';
      var script = v.script ? '<p class="script">' + marked(v.script) + '</p>' : '';
      var check = v.needsCheck ? '<p class="warn" style="margin-top:8px">Some numbers are marked [CHECK] because the source does not contain them. Fix or remove those lines before you film.</p>' : '';
      var body = '';
      if (v.stage === 'idea') {
        body = '<div class="actions">' + (String(v.sourceText || '').trim()
          ? agentBtn('Write the script', 'Writing the script', 'script', v.id, true)
          : '<p class="vmeta">This idea has no source text, so the script writer cannot start.</p>') + '</div>';
      } else {
        body = '<form class="edit" data-capform="' + v.id + '"><label for="cap' + v.id + '">Caption</label>' +
          '<textarea id="cap' + v.id + '" name="caption" maxlength="2000">' + esc(v.caption) + '</textarea>' +
          (v.ok === 'yes' ? '<p class="warn">' + (changed ? 'Changed after your OK. Approve again on the Approve tab.' : 'You already said OK. Saving a different caption cancels it.') + '</p>' : '') +
          '<button class="btn small" type="submit">Save caption</button></form>';
        var titles = '';
        if (v.titleOptions && v.titleOptions.length) {
          titles = '<div class="edit"><label>Title</label><div class="choices" role="group" aria-label="Title options">' +
            v.titleOptions.map(function (t, i) {
              return '<button class="choice" type="button" data-title="' + v.id + '" data-index="' + i + '"' + (t === v.title ? ' aria-pressed="true"' : ' aria-pressed="false"') + '>' + esc(t) + '</button>';
            }).join('') + '</div>' +
            (v.thumbnail ? '<p class="vmeta"><b>Thumbnail:</b> ' + esc(v.thumbnail) + '</p>' : '') +
            (v.description ? '<p class="vmeta"><b>Description:</b> ' + esc(v.description) + '</p>' : '') + '</div>';
        }
        body += titles + '<div class="actions">' + agentBtn(v.titleOptions ? 'Write new titles' : 'Write titles and thumbnail', 'Writing titles', 'title', v.id, false) + '</div>';
        body += '<form class="edit" data-attachform="' + v.id + '"><label for="file' + v.id + '">' + (v.stage === 'edited' ? 'Edited video (change it to replace)' : 'Edited video: file name or link') + '</label>' +
          '<input id="file' + v.id + '" name="file" maxlength="500" placeholder="https://drive.google.com/..." value="' + esc(v.file || '') + '">' +
          '<button class="btn small primary" type="submit">' + (v.stage === 'edited' ? 'Save file' : 'Send for my OK') + '</button>' +
          '<p class="help">The editor agent is not built yet, so you add the finished video yourself.</p></form>';
      }
      return '<article class="card"><div class="vhead"><div class="thumb" style="--h:' + hueOf(v.id) + '" aria-hidden="true">#' + v.id + '</div>' +
        '<div><h2 class="vtitle">' + esc(v.title) + '</h2><p class="vmeta"><span class="chip">' + esc(STAGE[v.stage]) + '</span></p></div></div>' +
        hooks + script + check + body + '</article>';
    }).join('') + '</div>';
    return h;
  }

  function viewCalendar(now) {
    var h = '<div class="page-head"><h1>Calendar</h1><p class="lede">The next seven days. At most ' + G.MAX_PER_DAY + ' posts a day, and nothing between ' +
      G.clock(new Date(2000, 0, 1, G.QUIET_START)) + ' and ' + G.clock(new Date(2000, 0, 1, G.QUIET_END)) + '.</p></div><div class="stack">';
    for (var d = 0; d < 7; d++) {
      var day = atLocal(now, d, 0);
      var key = G.dayKey(day);
      var items = state.videos.filter(function (v) {
        if (v.status === 'stopped') return false;
        if (v.status === 'posted') return v.postedAt && G.dayKey(new Date(v.postedAt)) === key;
        return v.stage === 'edited' && v.scheduledAt && G.dayKey(new Date(v.scheduledAt)) === key;
      }).sort(function (a, b) {
        return new Date(a.postedAt || a.scheduledAt) - new Date(b.postedAt || b.scheduledAt);
      });
      var over = items.length > G.MAX_PER_DAY;
      h += '<section class="card day"><div class="day-head"><h2>' + esc(d === 0 ? 'Today' : d === 1 ? 'Tomorrow' : fmtDate(day)) + '</h2>' +
        '<span class="chip ' + (over ? 'stop' : '') + '">' + (over ? 'Too many posts' : items.length + ' of ' + G.MAX_PER_DAY + ' slots') + '</span></div><ul class="slots">';
      if (!items.length) h += '<li class="none">Nothing planned</li>';
      items.forEach(function (v) {
        var posted = v.status === 'posted';
        var when = new Date(posted ? v.postedAt : v.scheduledAt);
        var e = posted ? null : G.evaluate(v, ctxFor(now));
        var chip = posted ? '<span class="chip go">Posted</span>' :
          needsYou(e) ? '<span class="chip hold">Needs your OK</span>' : '<span class="chip go">Approved</span>';
        h += '<li><time>' + esc(G.clock(when)) + '</time><span class="t">' + esc(v.title) + '</span>' + chip + '</li>';
      });
      h += '</ul></section>';
    }
    return h + '</div>';
  }

  function viewReport() {
    var posted = state.videos.filter(function (v) { return v.status === 'posted' && typeof v.views === 'number'; });
    var h = '<div class="page-head"><h1>Report</h1><p class="lede">Views at the same age for every posted video, compared with your own average.</p></div>';
    if (posted.length < 3) {
      return h + '<div class="empty"><b>Not enough videos yet</b>After three posted videos this page compares each one with your average.</div>';
    }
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
    return h + '</div></section>';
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
    main.innerHTML = banners + views[tab](now);
    main.classList.toggle('enter', animateNext);
    animateNext = false;

    var waiting = state.videos.filter(inQueue).filter(function (v) { return needsYou(G.evaluate(v, ctxFor(now))); }).length;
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
    var el = ev.target.closest('[data-tab],[data-cmd],[data-stop],[data-take],[data-agent],[data-title],[data-signout],[data-post],[data-call],[data-yt],[data-reload],[data-preview],#pause');
    if (el && el.hasAttribute('data-reload')) { window.location.reload(); return; }
    if (!el || !state) return;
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
    if (el.hasAttribute('data-signout')) { writeToken(''); state = null; say = { text: '', bad: false }; notice = null; render(); return; }
    if (inflight > 0) return; // one change at a time
    if (el.hasAttribute('data-post')) { var pid = Number(el.getAttribute('data-post')); door('/api/youtube', { action: 'post', id: pid }, 'post' + pid); return; }
    if (el.hasAttribute('data-call')) { var cid = Number(el.getAttribute('data-call')); door('/api/call', { id: cid }, 'call' + cid); return; }
    if (el.hasAttribute('data-yt')) {
      if (el.getAttribute('data-yt') === 'disconnect') { door('/api/youtube', { action: 'disconnect' }, 'ytdisc'); return; }
      door('/api/youtube', { action: 'connect' }, 'ytconnect', function (b) { if (b.url) { window.location.href = b.url; return true; } return false; });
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
    if (el.hasAttribute('data-take')) { act({ type: 'take', topicId: el.getAttribute('data-take') }); return; }
    if (el.hasAttribute('data-title')) {
      act({ type: 'title', id: Number(el.getAttribute('data-title')), index: Number(el.getAttribute('data-index')) });
      return;
    }
    if (el.hasAttribute('data-agent')) { runAgent(el.getAttribute('data-agent'), el.getAttribute('data-id') ? Number(el.getAttribute('data-id')) : undefined); }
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
    if (f.hasAttribute('data-capform')) {
      act({ type: 'caption', id: Number(f.getAttribute('data-capform')), caption: f.elements.caption.value });
      return;
    }
    if (f.hasAttribute('data-attachform')) {
      act({ type: 'attach', id: Number(f.getAttribute('data-attachform')), file: f.elements.file.value });
    }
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
  if (TABS.some(function (t) { return t.id === fromHash; })) tab = fromHash;
  render();
  refresh();
  checkUpdate();
  setInterval(function () { if (!document.hidden) refresh(); }, 20000);
  setInterval(function () { if (!document.hidden) checkUpdate(); }, 120000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { refresh(); checkUpdate(); } });
  window.__reelworks = {
    get state() { return state; }, refresh: refresh, checkUpdate: checkUpdate, run: run, render: render,
    setTab: function (t) { tab = t; render(); }
  };
})();
