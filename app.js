/* Reelworks dashboard.
   All rules about when a video may post live in gates.js and are tested there.
   This file only shows them and passes the buttons through to them.
   Sample data is used until the agents are connected. Nothing is uploaded from here. */
(function () {
  'use strict';

  var G = window.Gates;
  var KEY = 'reelworks.v1';
  var MIN = 60000;
  var TABS = [
    { id: 'approve', label: 'Approve', icon: 'check' },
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
    chart: '<path d="M5 19.5V11M12 19.5V5M19 19.5v-6"/>'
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

  /* ---------- sample data ---------- */

  function nextSlot(now) {
    var hours = [9, 12, 15, 19, 21];
    var floor = now.getTime() + 30 * MIN;
    for (var i = 0; i < hours.length; i++) {
      var c = atLocal(now, 0, hours[i]);
      if (c.getTime() >= floor) return c;
    }
    return atLocal(now, 1, 9);
  }

  function seed(now) {
    var posted = [
      [1, 'Phone audio fixes in two minutes', 'tips', 400],
      [2, 'Five free AI tools you can use today', 'tools', 2400],
      [3, 'Stop doing this when you film', 'tips', 350],
      [4, 'A free tool that cleans a noisy voice', 'tools', 1800],
      [5, 'Three edits every reel needs', 'tips', 500],
      [6, 'Free captions in one tap', 'tools', 2100],
      [7, 'What to film first', 'tips', 450]
    ].map(function (r, i) {
      var when = atLocal(now, i - 7, 19, 0).toISOString();
      return {
        id: r[0], title: r[1], kind: r[2], views: r[3], stage: 'posted', status: 'posted',
        caption: 'Posted.', file: 'video-' + r[0] + '.mp4', fileVersion: 1,
        ok: 'yes', okMark: null, postedAt: when, scheduledAt: when, callbackAt: null
      };
    });
    var queue = [
      {
        id: 8, title: 'Three free tools that edit video for you', kind: 'tools', stage: 'edited', status: 'awaiting',
        caption: 'Three free tools that cut, caption and polish your clips. Save this for later.',
        file: 'video-8.mp4', fileVersion: 1, ok: 'no', okMark: null,
        scheduledAt: nextSlot(now).toISOString(), postedAt: null, callbackAt: null,
        hooks: ['Stop paying for video editors.', 'This free tool did my edit in 40 seconds.', 'I tested 3 editors so you do not have to.'],
        script: 'Open with the finished clip. Show tool one cutting silence, tool two adding captions, tool three fixing sound. End on the one you would keep.'
      },
      {
        id: 9, title: 'Why your reels stop at three seconds', kind: 'tips', stage: 'edited', status: 'awaiting',
        caption: 'The first three seconds decide everything. Here is the fix.',
        file: 'video-9.mp4', fileVersion: 1, ok: 'no', okMark: null,
        scheduledAt: atLocal(now, 1, 12).toISOString(), postedAt: null, callbackAt: null,
        hooks: ['Your reel is losing people at second three.', 'Do this before you post anything.', 'Nobody tells you this about hooks.'],
        script: 'Show a reel dropping off at second three, then three fixes: result first, motion first, one sentence only.'
      }
    ];
    var early = [
      {
        id: 10, title: 'Why most AI agents fail on day two', kind: 'tips', stage: 'script', status: 'awaiting',
        caption: '', file: '', fileVersion: 0, ok: 'no', okMark: null, scheduledAt: null, postedAt: null, callbackAt: null,
        hooks: ['Your AI agent will break tomorrow.', 'Day two is where agents fail.', 'I built one. Here is what broke.'],
        script: 'Draft in progress. Needs footage.'
      },
      {
        id: 11, title: 'The cheapest way to try voice AI', kind: 'tools', stage: 'idea', status: 'awaiting',
        caption: '', file: '', fileVersion: 0, ok: 'no', okMark: null, scheduledAt: null, postedAt: null, callbackAt: null
      }
    ];
    return {
      v: 1,
      paused: false,
      nextId: 12,
      videos: posted.concat(queue, early),
      topics: [
        { id: 't1', title: 'A free way to clean up phone audio', why: 'Viewers ask about sound more than any other fix.', stories: 14, sites: 9, growth: 120 },
        { id: 't2', title: 'Free caption tools compared', why: 'Captions help people watching without sound.', stories: 11, sites: 7, growth: 80 },
        { id: 't3', title: 'How to plan a week of reels in one hour', why: 'Planning is the step people skip.', stories: 8, sites: 5, growth: 35 },
        { id: 't4', title: 'Is a ring light worth it?', why: 'Often searched before a first purchase.', stories: 6, sites: 4, growth: 10 }
      ],
      log: [{ t: now.toISOString(), m: 'Sample data loaded. Nothing is connected yet.' }]
    };
  }

  /* ---------- state ---------- */

  var state;
  var openKeys = {};
  var pendingStop = null;
  var say = { text: '', bad: false };
  var tab = 'approve';

  function loadState() {
    try {
      var raw = window.localStorage.getItem(KEY);
      if (raw) {
        var s = JSON.parse(raw);
        if (s && s.v === 1 && Array.isArray(s.videos) && Array.isArray(s.topics) && Array.isArray(s.log)) return s;
      }
    } catch (e) { /* storage blocked or damaged: start from the sample */ }
    return seed(new Date());
  }
  function save() {
    try { window.localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
  }
  function note(msg, now) {
    state.log.unshift({ t: (now || new Date()).toISOString(), m: msg });
    state.log = state.log.slice(0, 30);
  }
  function findVideo(id) {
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

  /* ---------- views ---------- */

  function viewApprove(now) {
    var ctx = ctxFor(now);
    var queue = state.videos.filter(inQueue).sort(function (a, b) {
      return new Date(a.scheduledAt) - new Date(b.scheduledAt);
    });
    var waiting = queue.filter(function (v) { return needsYou(G.evaluate(v, ctx)); }).length;

    var h = '<div class="page-head"><h1>Approve</h1><p class="lede">' +
      (queue.length === 0 ? 'Nothing is ready for a decision yet.'
        : waiting === 0 ? 'Every video here has your OK. They post at their planned time.'
        : plural(waiting, 'video is', 'videos are') + ' waiting for your OK. Nothing posts without it.') + '</p></div>';

    if (queue.length === 0) {
      h += '<div class="empty"><b>The queue is empty</b>When an edited video is ready, it appears here with a button to approve it.</div>';
    } else {
      h += '<div class="stack">' + queue.map(function (v) { return approvalCard(v, now, ctx); }).join('') + '</div>';
    }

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

    var team = [
      ['Manager', 'Phones you for approval', 'Voice call is not set up'],
      ['Research', 'Finds topics and scores them', 'Not connected'],
      ['Source video', 'Picks the best parts of your clips', 'Not connected'],
      ['Editor', 'Cuts, captions, sound', 'Not connected'],
      ['Thumbnail and title', 'Writes the title, caption, thumbnail', 'Not connected'],
      ['SEO', 'Predicts reach, picks the time', 'Not connected'],
      ['Uploader', 'Posts only after every gate passes', 'Not connected']
    ];
    h += '<section class="section"><details class="card gates" data-key="team"' + (openKeys.team ? ' open' : '') + '>' +
      '<summary>Team of 7 agents, none connected yet</summary><ul class="team">' +
      team.map(function (t) {
        return '<li><div><b>' + esc(t[0]) + '</b><span>' + esc(t[1]) + '</span></div><span>' + esc(t[2]) + '</span></li>';
      }).join('') + '</ul>' +
      '<div class="actions"><button class="btn small" type="button" data-reset="1">Reset sample data</button></div></details></section>';
    return h;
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
      actions = '<button class="btn" type="button" data-cmd="undo ' + v.id + '">Take back my OK</button>' + stopBtn;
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

  function viewTopics() {
    var h = '<div class="page-head"><h1>Topics</h1><p class="lede">Ideas from the research agent, scored from counts anyone can check.</p></div>' +
      '<div class="banner note">Sample topics. The research agent will fill this list with real topics, each with an opened source link.</div>';
    var items = state.topics.map(function (t) {
      var score = Math.min(100, Math.round(t.stories * 2 + t.sites * 3 + t.growth / 2));
      return { t: t, score: score };
    }).sort(function (a, b) { return b.score - a.score; });
    h += '<div class="stack">' + items.map(function (x) {
      var t = x.t;
      return '<article class="card topic"><div class="topic-top"><div class="score">' + x.score + '<small>out of 100</small></div>' +
        '<div><h2>' + esc(t.title) + '</h2><p class="vmeta">' + esc(t.why) + '</p></div></div>' +
        '<div class="bar" aria-hidden="true"><i style="width:' + x.score + '%"></i></div>' +
        '<p class="facts">' + plural(t.stories, 'story', 'stories') + ' on ' + plural(t.sites, 'site', 'sites') + ', up ' + t.growth + '% in 24 hours</p>' +
        (t.taken ? '<p><span class="chip go">Added as an idea</span></p>'
          : '<button class="btn" type="button" data-take="' + esc(t.id) + '">Make this video</button>') +
        '</article>';
    }).join('') + '</div>';
    return h;
  }

  var STAGE = { idea: 'Idea', script: 'Script', filmed: 'Filmed', edited: 'Edited', posted: 'Posted' };

  function viewScripts(now) {
    var vids = state.videos.filter(function (v) { return v.status === 'awaiting'; });
    var order = { idea: 0, script: 1, filmed: 2, edited: 3 };
    vids.sort(function (a, b) { return order[a.stage] - order[b.stage] || a.id - b.id; });
    var h = '<div class="page-head"><h1>Scripts</h1><p class="lede">Every video that has not posted. Edit a caption here. If you change it after your OK, the OK is cancelled and you approve again.</p></div>';
    if (!vids.length) {
      return h + '<div class="empty"><b>No scripts yet</b>Pick a topic and the script writer starts here.</div>';
    }
    h += '<div class="stack">' + vids.map(function (v) {
      var changed = v.ok === 'yes' && v.okMark !== G.fingerprint(v);
      var hooks = v.hooks ? '<ul class="hooks">' + v.hooks.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '';
      var script = v.script ? '<p class="script">' + esc(v.script) + '</p>' : '';
      var edit = v.stage === 'idea' ? '<p class="vmeta" style="margin-top:10px">The script writer has not started on this idea yet.</p>' :
        '<form class="edit" data-capform="' + v.id + '"><label for="cap' + v.id + '">Caption</label>' +
        '<textarea id="cap' + v.id + '" name="caption">' + esc(v.caption) + '</textarea>' +
        (v.ok === 'yes' ? '<p class="warn">' + (changed ? 'Changed after your OK. Approve again on the Approve tab.' : 'You already said OK. Saving a different caption cancels it.') + '</p>' : '') +
        '<button class="btn small" type="submit">Save caption</button></form>';
      return '<article class="card"><div class="vhead"><div class="thumb" style="--h:' + hueOf(v.id) + '" aria-hidden="true">#' + v.id + '</div>' +
        '<div><h2 class="vtitle">' + esc(v.title) + '</h2><p class="vmeta"><span class="chip">' + esc(STAGE[v.stage]) + '</span></p></div></div>' +
        hooks + script + edit + '</article>';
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
    h += '<div class="banner note">Sample numbers. After posting, the SEO agent fills this in from YouTube.</div>';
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

  /* ---------- render ---------- */

  function render() {
    var now = new Date();
    var main = document.getElementById('main');
    var views = { approve: viewApprove, topics: viewTopics, scripts: viewScripts, calendar: viewCalendar, report: viewReport };
    var banner = state.paused ?
      '<div class="banner stop" role="status">The factory is paused. Nothing will post until you resume.</div>' : '';
    main.innerHTML = banner + views[tab](now);

    var waiting = state.videos.filter(inQueue).filter(function (v) { return needsYou(G.evaluate(v, ctxFor(now))); }).length;
    document.getElementById('tabs').innerHTML = TABS.map(function (t) {
      return '<button class="tab" type="button" data-tab="' + t.id + '"' + (t.id === tab ? ' aria-current="page"' : '') + '>' +
        icon(t.icon) + '<span>' + t.label + '</span>' +
        (t.id === 'approve' && waiting ? '<span class="count" aria-label="' + waiting + ' waiting">' + waiting + '</span>' : '') + '</button>';
    }).join('');

    var pause = document.getElementById('pause');
    pause.setAttribute('aria-pressed', state.paused ? 'true' : 'false');
    pause.querySelector('span').textContent = state.paused ? 'Paused. Resume' : 'Running. Pause';
    document.getElementById('now').textContent = fmtDate(now) + ', ' + G.clock(now);
    document.title = (waiting ? '(' + waiting + ') ' : '') + 'Reelworks';
  }

  /* ---------- actions ---------- */

  function run(text) {
    var now = new Date();
    var cmd = G.parseCommand(text);
    var res = G.applyCommand(state, cmd, now);
    say = { text: res.message, bad: !res.ok };
    if (res.ok) {
      state = res.state;
      note(res.message, now);
      save();
    }
    pendingStop = null;
    render();
  }

  function tick() {
    var now = new Date();
    var changed = false;
    state.videos = state.videos.map(function (v) {
      var r = inQueue(v) ? G.rollSlot(v, now) : v;
      if (r !== v) {
        changed = true;
        note('Video ' + v.id + ' moved to ' + whenText(r.scheduledAt, now) + '.', now);
      }
      return r;
    });
    state.videos.forEach(function (v) {
      if (!inQueue(v)) return;
      if (v.callbackAt && now.getTime() >= new Date(v.callbackAt).getTime() && v.ok !== 'yes') {
        note('Call-back due for video ' + v.id + '. Voice calls are not set up yet, so approve it here.', now);
        v.callbackAt = null;
        changed = true;
      }
      var e = G.evaluate(v, ctxFor(now));
      if (e.ready) {
        v.status = 'posted';
        v.stage = 'posted';
        v.postedAt = now.toISOString();
        note('Video ' + v.id + ' passed all five gates and is marked posted. Sample mode: nothing was uploaded.', now);
        changed = true;
      }
    });
    if (changed) save();
    var a = document.activeElement;
    var typing = a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT');
    if (!typing) render();
  }

  document.addEventListener('click', function (ev) {
    var el = ev.target.closest('[data-tab],[data-cmd],[data-stop],[data-take],[data-reset],#pause');
    if (!el) return;
    if (el.id === 'pause') { run(state.paused ? 'resume' : 'pause'); return; }
    if (el.hasAttribute('data-tab')) {
      tab = el.getAttribute('data-tab');
      pendingStop = null;
      try { history.replaceState(null, '', '#' + tab); } catch (e) { /* ignore */ }
      render();
      window.scrollTo(0, 0);
      document.getElementById('main').focus({ preventScroll: true });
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
      var tid = el.getAttribute('data-take');
      var topic = state.topics.filter(function (t) { return t.id === tid; })[0];
      if (!topic || topic.taken) return;
      topic.taken = true;
      state.videos.push({
        id: state.nextId, title: topic.title, kind: 'tips', stage: 'idea', status: 'awaiting',
        caption: '', file: '', fileVersion: 0, ok: 'no', okMark: null, scheduledAt: null, postedAt: null, callbackAt: null
      });
      note('Idea added: ' + topic.title + ' (video ' + state.nextId + ').');
      state.nextId += 1;
      save();
      render();
      return;
    }
    if (el.hasAttribute('data-reset')) {
      if (window.confirm('Replace everything with the sample data?')) {
        state = seed(new Date());
        say = { text: '', bad: false };
        save();
        render();
      }
    }
  });

  document.addEventListener('submit', function (ev) {
    var f = ev.target;
    ev.preventDefault();
    if (f.id === 'cmdform') {
      run(f.elements.cmd.value);
      var inp = document.getElementById('cmdin');
      if (inp) { inp.value = ''; }
      return;
    }
    if (f.hasAttribute('data-capform')) {
      var v = findVideo(Number(f.getAttribute('data-capform')));
      var text = String(f.elements.caption.value).trim();
      if (!v) return;
      if (text === v.caption) { return; }
      v.caption = text;
      note('Caption changed for video ' + v.id + (v.ok === 'yes' ? '. Your earlier OK no longer counts.' : '.'));
      save();
      render();
    }
  });

  document.addEventListener('toggle', function (ev) {
    var d = ev.target;
    if (d && d.getAttribute && d.getAttribute('data-key')) openKeys[d.getAttribute('data-key')] = d.open;
  }, true);

  /* ---------- start ---------- */

  state = loadState();
  var fromHash = (window.location.hash || '').replace('#', '');
  if (TABS.some(function (t) { return t.id === fromHash; })) tab = fromHash;
  render();
  tick();
  setInterval(tick, 20000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) tick(); });
  window.__reelworks = { get state() { return state; }, tick: tick, run: run, render: render };
})();
