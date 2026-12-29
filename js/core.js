/* Live Quiz — shared helpers (no framework, no build step) */
(function () {
  'use strict';

  var LQ = (window.LQ = window.LQ || {});

  /* ------------------------------------------------------------------ */
  /* Config                                                              */
  /* ------------------------------------------------------------------ */

  LQ.eventName = 'Live Quiz';
  LQ.cfg = null;

  LQ.initConfig = function () {
    var raw = window.QUIZ_CONFIG;
    if (!raw || typeof raw !== 'object') {
      return 'js/config.js did not load. Make sure the file exists next to index.html.';
    }
    var url = typeof raw.SUPABASE_URL === 'string' ? raw.SUPABASE_URL.trim() : '';
    var key = typeof raw.SUPABASE_ANON_KEY === 'string' ? raw.SUPABASE_ANON_KEY.trim() : '';
    var placeholders = /YOUR_|PASTE|REPLACE|CHANGE_ME/i;

    if (!url || !key) {
      return 'Add your Supabase project URL and public anon key to js/config.js.';
    }
    if (placeholders.test(url) || placeholders.test(key)) {
      return 'js/config.js still contains placeholder values. Replace YOUR_SUPABASE_URL and YOUR_SUPABASE_ANON_KEY with the values from your Supabase project.';
    }
    var parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      return 'SUPABASE_URL in js/config.js is not a valid URL. It should look like https://your-project.supabase.co';
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return 'SUPABASE_URL in js/config.js must start with https://';
    }
    var local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol === 'http:' && !local) {
      return 'SUPABASE_URL in js/config.js must use https:// (http is only allowed for local testing).';
    }
    if (key.length < 20) {
      return 'SUPABASE_ANON_KEY in js/config.js looks too short. Copy the full anon / publishable key from Supabase.';
    }
    if (/service_role|secret/i.test(key)) {
      return 'That looks like a secret / service_role key. Use the public anon or publishable key in js/config.js instead — never a secret key.';
    }

    var eventName = typeof raw.EVENT_NAME === 'string' && raw.EVENT_NAME.trim() ? raw.EVENT_NAME.trim().slice(0, 60) : 'Live Quiz';
    LQ.eventName = eventName;
    LQ.cfg = { url: parsed.origin + parsed.pathname.replace(/\/+$/, ''), key: key, eventName: eventName };
    return null;
  };

  LQ.setTitle = function (part) {
    document.title = part ? part + ' · ' + LQ.eventName : LQ.eventName;
  };

  /* ------------------------------------------------------------------ */
  /* DOM helpers                                                         */
  /* ------------------------------------------------------------------ */

  LQ.esc = function (value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  };

  LQ.initial = function (name) {
    var match = String(name || '').match(/[A-Za-z0-9\u00C0-\uFFFF]/);
    return match ? match[0].toUpperCase() : '?';
  };

  LQ.optionLetter = function (index) {
    return String.fromCharCode(65 + Number(index || 0));
  };

  LQ.optionLabel = function (options, index) {
    if (!Array.isArray(options) || index === null || index === undefined) return '';
    if (index < 0 || index >= options.length) return '';
    return LQ.optionLetter(index) + '. ' + options[index];
  };

  /* ------------------------------------------------------------------ */
  /* Icons (inline SVG, no external requests)                            */
  /* ------------------------------------------------------------------ */

  var ICON_PATHS = {
    check: '<path d="M20 6 9 17l-5-5"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    up: '<path d="m18 15-6-6-6 6"/>',
    down: '<path d="m6 9 6 6 6-6"/>',
    play: '<path d="M7 4.5v15l12-7.5Z"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    bolt: '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z"/>',
    refresh: '<path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 21v-5h5"/><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/>',
    lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
    arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    arrowLeft: '<path d="M19 12H5M11 18l-6-6 6-6"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/>',
    alert: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    trophy: '<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0Z"/><path d="M7 6H4a2 2 0 0 0 2 4h1M17 6h3a2 2 0 0 1-2 4h-1"/>',
    key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 9.3-9.3M17 6l3 3M14 9l2 2"/>',
    wifiOff: '<path d="M2 2l20 20M8.5 16.5a5 5 0 0 1 7 0M5 12.5a10 10 0 0 1 4.2-2.4M19 12.5a10 10 0 0 0-5.3-2.8M2 8.8a15 15 0 0 1 4.9-3M22 8.8a15 15 0 0 0-11.2-3.6M12 20h.01"/>'
  };

  LQ.icon = function (name, size) {
    var s = size || 18;
    return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + (ICON_PATHS[name] || '') + '</svg>';
  };

  LQ.brandHtml = function (href) {
    var mark = '<span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 32 32" width="24" height="24"><circle cx="12" cy="16" r="5" fill="#7fd8c4"/><circle cx="20" cy="16" r="5" fill="#f3c26b"/></svg></span>' +
      '<span class="brand-name">' + LQ.esc(LQ.eventName) + '</span>';
    if (href) return '<a class="brand" href="' + LQ.esc(href) + '">' + mark + '</a>';
    return '<span class="brand">' + mark + '</span>';
  };

  /* ------------------------------------------------------------------ */
  /* Friendly error messages                                             */
  /* ------------------------------------------------------------------ */

  var ERROR_MAP = [
    [/team_name_taken/i, 'That team name is already taken. Try a different name.'],
    [/device_already_joined/i, 'This device has already joined this lobby. Each team needs its own device.'],
    [/invalid_team_name/i, 'Team names must be 2–30 characters.'],
    [/lobby_not_found/i, 'We could not find a lobby with that code. Check the code and try again.'],
    [/lobby_not_open/i, 'This quiz has already started, so new teams cannot join.'],
    [/invalid_device/i, 'This device could not be identified. Reload the page and try again.'],
    [/invalid_team_session/i, 'Your team session is no longer valid. Join the lobby again.'],
    [/duplicate_submission/i, 'Your answer for this question was already received.'],
    [/late_submission/i, 'Time is up — that answer arrived too late.'],
    [/question_changed/i, 'The quiz has already moved on to the next question.'],
    [/quiz_not_active/i, 'The quiz is not taking answers right now.'],
    [/invalid_answer/i, 'That answer was not accepted. Check it and try again.'],
    [/not_host/i, 'This account is not allowed to host.'],
    [/lobby_already_open/i, 'Another lobby is already open. Refresh to see it.'],
    [/no_questions/i, 'Add at least one question first.'],
    [/no_teams/i, 'Wait for at least one team to join before starting.'],
    [/lobby_not_waiting/i, 'This lobby is no longer in the waiting room.'],
    [/team_not_found/i, 'That team could not be found.'],
    [/answer_not_found/i, 'That answer could not be found.'],
    [/quiz_not_finished/i, 'Answers can only be reviewed after the quiz finishes.'],
    [/question_list_mismatch/i, 'The question list changed in another tab. Refreshing the list — please try again.'],
    [/could_not_create_lobby/i, 'Could not create a lobby right now. Please try again.'],
    [/invalid login credentials/i, 'Email or password is incorrect.'],
    [/email not confirmed/i, 'This email address has not been confirmed yet. Ask the organizer to confirm it in Supabase.'],
    [/rate limit|too many requests|over_email_send_rate_limit/i, 'Too many attempts. Wait a moment and try again.'],
    [/failed to fetch|networkerror|load failed|fetch failed|network request failed/i, 'Cannot reach the server. Check your internet connection and try again.'],
    [/timeout|timed out|aborted/i, 'The server took too long to respond. Please try again.'],
    [/permission denied|row-level security|42501|not authorized|unauthorized/i, 'You do not have permission to do that.']
  ];

  LQ.friendlyError = function (err) {
    var msg = '';
    if (typeof err === 'string') msg = err;
    else if (err) msg = String(err.message || err.error_description || err.msg || err.error || '');
    var trimmed = msg.trim();

    if (/invalid_question/i.test(trimmed)) {
      var detail = trimmed.split(/invalid_question:\s*/i)[1] || '';
      detail = detail.trim();
      if (detail) return 'Could not save the question: ' + detail.charAt(0).toUpperCase() + detail.slice(1) + '.';
      return 'Could not save the question. Check the fields and try again.';
    }
    for (var i = 0; i < ERROR_MAP.length; i++) {
      if (ERROR_MAP[i][0].test(trimmed)) return ERROR_MAP[i][1];
    }
    return 'Something went wrong. Please try again.';
  };

  /* ------------------------------------------------------------------ */
  /* Toasts                                                              */
  /* ------------------------------------------------------------------ */

  LQ.toast = function (text, type) {
    var region = document.getElementById('toast-region');
    if (!region) return;
    while (region.children.length >= 3) region.removeChild(region.firstElementChild);
    var el = document.createElement('div');
    el.className = 'toast' + (type === 'error' ? ' is-error' : '');
    el.setAttribute('role', type === 'error' ? 'alert' : 'status');
    el.textContent = text;
    region.appendChild(el);
    setTimeout(function () {
      el.classList.add('is-leaving');
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 220);
    }, type === 'error' ? 5000 : 3200);
  };

  /* ------------------------------------------------------------------ */
  /* Dialogs                                                             */
  /* ------------------------------------------------------------------ */

  var openDialogs = new Set();

  LQ.registerDialog = function (dlg) {
    openDialogs.add(dlg);
    document.body.classList.add('modal-open');
    dlg.addEventListener('close', function () {
      openDialogs.delete(dlg);
      if (openDialogs.size === 0) document.body.classList.remove('modal-open');
    });
  };

  LQ.closeAllDialogs = function () {
    openDialogs.forEach(function (dlg) {
      try { if (dlg.open) dlg.close(); } catch (err) { /* ignore */ }
    });
    openDialogs.clear();
    document.body.classList.remove('modal-open');
  };

  LQ.confirmDialog = function (opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var dlg = document.createElement('dialog');
      dlg.className = 'modal confirm-modal';
      var titleId = 'confirm-title-' + Math.random().toString(36).slice(2, 9);
      dlg.setAttribute('aria-labelledby', titleId);
      dlg.innerHTML =
        '<div class="modal-body">' +
          '<span class="eyebrow">' + LQ.esc(opts.eyebrow || 'Please confirm') + '</span>' +
          '<h2 class="modal-title" id="' + titleId + '">' + LQ.esc(opts.title || 'Are you sure?') + '</h2>' +
          '<p class="confirm-text">' + LQ.esc(opts.message || '') + '</p>' +
        '</div>' +
        '<div class="modal-actions">' +
          '<button type="button" class="btn btn-ghost" data-confirm-cancel>' + LQ.esc(opts.cancelLabel || 'Cancel') + '</button>' +
          '<button type="button" class="btn ' + (opts.danger ? 'btn-danger' : 'btn-primary') + '" data-confirm-ok>' + LQ.esc(opts.confirmLabel || 'Confirm') + '</button>' +
        '</div>';
      document.body.appendChild(dlg);

      var settled = false;
      function settle(value) {
        if (settled) return;
        settled = true;
        if (dlg.open) dlg.close();
        if (dlg.parentNode) dlg.parentNode.removeChild(dlg);
        resolve(value);
      }
      dlg.querySelector('[data-confirm-cancel]').addEventListener('click', function () { settle(false); });
      dlg.querySelector('[data-confirm-ok]').addEventListener('click', function () { settle(true); });
      dlg.addEventListener('close', function () { settle(false); });
      dlg.addEventListener('click', function (ev) { if (ev.target === dlg) settle(false); });

      LQ.registerDialog(dlg);
      dlg.showModal();
      dlg.querySelector('[data-confirm-cancel]').focus();
    });
  };

  /* ------------------------------------------------------------------ */
  /* Local storage: team session, device id, one-shot flash              */
  /* ------------------------------------------------------------------ */

  var KEY_TEAM = 'lq.team.v1';
  var KEY_DEVICE = 'lq.device.v1';
  var KEY_FLASH = 'lq.flash.v1';

  function randomId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
      if (window.crypto && window.crypto.getRandomValues) {
        var bytes = new Uint8Array(16);
        window.crypto.getRandomValues(bytes);
        return Array.prototype.map.call(bytes, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
      }
    } catch (err) { /* ignore */ }
    return 'dev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 14);
  }

  LQ.loadTeamSession = function () {
    try {
      var raw = localStorage.getItem(KEY_TEAM);
      if (!raw) return null;
      var s = JSON.parse(raw);
      if (s && typeof s.teamId === 'string' && typeof s.token === 'string' && typeof s.code === 'string' && s.token.length >= 16) return s;
    } catch (err) { /* ignore */ }
    return null;
  };

  LQ.saveTeamSession = function (session) {
    try { localStorage.setItem(KEY_TEAM, JSON.stringify(session)); } catch (err) { /* ignore */ }
  };

  LQ.clearTeamSession = function () {
    try { localStorage.removeItem(KEY_TEAM); } catch (err) { /* ignore */ }
  };

  LQ.getDeviceId = function () {
    try {
      var existing = localStorage.getItem(KEY_DEVICE);
      if (existing && existing.length >= 8) return existing;
      var fresh = randomId();
      localStorage.setItem(KEY_DEVICE, fresh);
      return fresh;
    } catch (err) {
      return randomId();
    }
  };

  LQ.setFlash = function (text, type) {
    try { sessionStorage.setItem(KEY_FLASH, JSON.stringify({ text: text, type: type || 'error' })); } catch (err) { /* ignore */ }
  };

  LQ.takeFlash = function () {
    try {
      var raw = sessionStorage.getItem(KEY_FLASH);
      sessionStorage.removeItem(KEY_FLASH);
      if (!raw) return null;
      var f = JSON.parse(raw);
      if (f && typeof f.text === 'string') return f;
    } catch (err) { /* ignore */ }
    return null;
  };

  /* ------------------------------------------------------------------ */
  /* Formatting + timer painting                                         */
  /* ------------------------------------------------------------------ */

  LQ.secs = function (ms) {
    var value = Math.max(0, Number(ms) || 0) / 1000;
    return value.toFixed(1) + 's';
  };

  LQ.plural = function (n, one, many) {
    return n === 1 ? one : (many || one + 's');
  };

  /*
   * Paint a countdown. Warning at the later of 10s / 50% remaining, danger at
   * the later of 5s / 25% remaining (computed with Math.min so short timers
   * still change colour near the end).
   */
  LQ.paintTimer = function (opts) {
    var limitMs = opts.limitMs > 0 ? opts.limitMs : 1;
    var remaining = opts.remainingMs;
    var ratio = Math.min(1, Math.max(0, remaining / limitMs));
    var secs = Math.max(0, Math.ceil(remaining / 1000));
    if (opts.num) opts.num.textContent = String(secs);
    if (opts.fill) opts.fill.style.width = (ratio * 100).toFixed(2) + '%';
    var warning = remaining <= Math.min(10000, limitMs * 0.5);
    var danger = remaining <= Math.min(5000, limitMs * 0.25);
    if (opts.container) {
      opts.container.classList.toggle('timer-warning', warning && !danger);
      opts.container.classList.toggle('timer-danger', danger);
    }
    if (opts.fill) {
      opts.fill.classList.toggle('is-warning', warning && !danger);
      opts.fill.classList.toggle('is-danger', danger);
    }
    if (opts.track) {
      opts.track.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
      opts.track.setAttribute('aria-valuetext', secs + ' seconds remaining');
    }
  };

  /* ------------------------------------------------------------------ */
  /* Leaderboard rendering (shared by host and teams)                    */
  /* ------------------------------------------------------------------ */

  function ordinal(n) {
    var v = n % 100;
    if (v >= 11 && v <= 13) return n + 'th';
    var suffixes = ['th', 'st', 'nd', 'rd'];
    return n + (suffixes[n % 10] || suffixes[0]);
  }

  LQ.ordinal = ordinal;

  LQ.podiumHtml = function (entries, totalQuestions) {
    var top = (Array.isArray(entries) ? entries : [])
      .filter(function (e) { return e.rank >= 1 && e.rank <= 3; })
      .sort(function (a, b) { return a.rank - b.rank; })
      .slice(0, 3);
    if (!top.length) return '';
    var modifier = top.length === 1 ? ' podium-1' : top.length === 2 ? ' podium-2' : '';
    return '<div class="podium' + modifier + '" aria-label="Top ' + top.length + ' teams">' + top.map(function (e) {
      var meta = e.correct_count + ' correct';
      if (totalQuestions !== undefined && totalQuestions !== null) meta = e.correct_count + ' of ' + totalQuestions + ' correct';
      meta += ' · ' + LQ.secs(e.total_correct_time_ms) + ' total time';
      return '<div class="podium-card podium-rank-' + e.rank + '">' +
        '<div class="podium-top"><span class="podium-medal" aria-hidden="true">' + e.rank + '</span><span class="podium-place">' + ordinal(e.rank) + ' place</span></div>' +
        '<div class="podium-name">' + LQ.esc(e.name) + '</div>' +
        '<div class="podium-score"><strong>' + LQ.esc(String(e.score)) + '</strong><span>pts</span></div>' +
        '<div class="podium-meta">' + LQ.esc(meta) + '</div>' +
      '</div>';
    }).join('') + '</div>';
  };

  LQ.boardHtml = function (entries, totalQuestions, opts) {
    opts = opts || {};
    var list = Array.isArray(entries) ? entries : [];
    if (!list.length) return '';
    var aria = opts.ariaLabel ? ' aria-label="' + LQ.esc(opts.ariaLabel) + '"' : '';
    return '<div class="board-list" role="list"' + aria + '>' + list.map(function (e) {
      var classes = 'board-row';
      if (e.rank >= 1 && e.rank <= 3) classes += ' is-top top-' + e.rank;
      if (e.is_self) classes += ' is-self';
      var meta = (totalQuestions !== undefined && totalQuestions !== null ? e.correct_count + ' of ' + totalQuestions + ' correct · ' : '') +
        LQ.secs(e.total_correct_time_ms) + ' total time';
      return '<div class="' + classes + '" role="listitem">' +
        '<span class="board-rank">' + LQ.esc(String(e.rank)) + '</span>' +
        '<div class="board-team">' +
          '<div class="board-name">' + LQ.esc(e.name) + (e.is_self ? '<span class="you-badge">You</span>' : '') + '</div>' +
          '<div class="board-meta">' + LQ.esc(meta) + '</div>' +
        '</div>' +
        '<div class="board-score"><strong>' + LQ.esc(String(e.score)) + '</strong><span>pts</span></div>' +
      '</div>';
    }).join('') + '</div>';
  };

  /* ------------------------------------------------------------------ */
  /* Answer normalization (mirror of the SQL helper, for friendly hints) */
  /* ------------------------------------------------------------------ */

  LQ.normalizeText = function (text) {
    var s = String(text === null || text === undefined ? '' : text).toLowerCase();
    s = s.replace(/[\u2019\u2018\u201C\u201D\u2013\u2014\u2026]/g, '');
    try {
      s = s.replace(/[\p{P}\p{S}]/gu, '');
    } catch (err) {
      s = s.replace(/[!-\/:-@\[-`{-~]/g, '');
    }
    return s.replace(/\s+/g, ' ').trim();
  };

  /* ------------------------------------------------------------------ */
  /* CSV export                                                          */
  /* ------------------------------------------------------------------ */

  // Guards against spreadsheet formula injection (team names and typed
  // answers are user input) and quotes cells when needed.
  LQ.csvCell = function (value) {
    var s = value === null || value === undefined ? '' : String(value);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    if (/[",\r\n]/.test(s) || /^\s|\s$/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  };

  function seconds3(ms) {
    return (Math.max(0, Number(ms) || 0) / 1000).toFixed(3);
  }

  LQ.buildResultsCsv = function (results, teams) {
    results = results || {};
    var questions = results.questions || [];
    var leaderboard = results.leaderboard || [];
    var answers = results.answers || [];
    var nameById = new Map();
    (teams || []).forEach(function (t) { nameById.set(t.id, t.name); });
    var answerByKey = new Map();
    answers.forEach(function (a) { answerByKey.set(a.team_id + '|' + a.question_index, a); });

    var rows = [[
      'Rank', 'Team', 'Total score', 'Correct answers', 'Total correct time (s)',
      'Question #', 'Question', 'Type', 'Correct answer', 'Team answer', 'Submitted at',
      'Time taken (s)', 'Time left (s)', 'Marked correct', 'Points awarded', 'Points possible', 'Marked by'
    ]];

    leaderboard.forEach(function (entry) {
      questions.forEach(function (q) {
        var a = answerByKey.get(entry.team_id + '|' + q.index);
        var isMcq = q.type === 'mcq';
        var typeLabel = isMcq ? 'Multiple choice' : 'Typed answer';
        var correctAnswer = isMcq ? LQ.optionLabel(q.options, q.correct_index) : (q.accepted_answers || []).join(' | ');
        var teamAnswer = 'No answer';
        if (a) teamAnswer = isMcq ? LQ.optionLabel(q.options, a.selected_index) : (a.answer_text || '');
        var submitted = '';
        if (a && a.submitted_at) {
          var d = new Date(a.submitted_at);
          submitted = isNaN(d.getTime()) ? String(a.submitted_at) : d.toISOString();
        }
        rows.push([
          entry.rank,
          nameById.get(entry.team_id) || entry.name || '',
          entry.score,
          entry.correct_count,
          seconds3(entry.total_correct_time_ms),
          q.number,
          q.prompt,
          typeLabel,
          correctAnswer,
          teamAnswer,
          submitted,
          a ? seconds3(a.response_ms) : '',
          a ? seconds3(a.time_left_ms) : '',
          a ? (a.is_correct ? 'Yes' : 'No') : 'No',
          a ? a.points_awarded : 0,
          a ? a.points_possible : q.points,
          a ? (a.graded_by_host ? 'Host' : 'Auto') : ''
        ]);
      });
    });

    return '\uFEFF' + rows.map(function (row) {
      return row.map(function (cell) { return LQ.csvCell(cell); }).join(',');
    }).join('\r\n') + '\r\n';
  };

  LQ.downloadFile = function (filename, text, mime) {
    var blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      if (a.parentNode) a.parentNode.removeChild(a);
      URL.revokeObjectURL(url);
    }, 1000);
  };

  /* ------------------------------------------------------------------ */
  /* Full-screen info cards                                              */
  /* ------------------------------------------------------------------ */

  LQ.renderSetup = function (app, message) {
    document.title = LQ.eventName;
    app.innerHTML =
      '<div class="setup-screen"><div class="setup-card">' +
        '<span class="eyebrow">One step left</span>' +
        '<h1>Connect your Supabase project</h1>' +
        '<p>' + LQ.esc(message) + '</p>' +
        '<ol>' +
          '<li>Create a free project at <strong>supabase.com</strong>.</li>' +
          '<li>In the SQL Editor, run the file <code>supabase/schema.sql</code> from this folder.</li>' +
          '<li>Copy your Project URL and public anon (publishable) key into <code>js/config.js</code>.</li>' +
          '<li>Reload this page. The README walks through every step, including host accounts and free hosting.</li>' +
        '</ol>' +
      '</div></div>';
  };

  LQ.renderFatal = function (app, title, message) {
    document.title = LQ.eventName;
    app.innerHTML =
      '<div class="fatal-screen"><div class="fatal-card">' +
        '<span class="eyebrow">Something went wrong</span>' +
        '<h1>' + LQ.esc(title || 'Could not start the app') + '</h1>' +
        '<p>' + LQ.esc(message || 'Reload the page to try again.') + '</p>' +
        '<button type="button" class="btn btn-primary" onclick="location.reload()">Reload page</button>' +
      '</div></div>';
  };
})();
