/* Live Quiz — host sign in and dashboard (setup / live / results) */
(function () {
  'use strict';

  var LQ = window.LQ;
  var esc = LQ.esc;
  var icon = LQ.icon;

  function truncate(text, max) {
    var s = String(text || '');
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  LQ.mountHost = function (app) {
    var alive = true;
    var phase = 'boot'; // 'boot' | 'login' | 'dashboard'

    // Dashboard state (reset by teardownDashboard)
    var hostMain = null;
    var connBanner = null;
    var hostState = null;
    var questions = [];
    var renderKey = '';
    var viewMode = null;
    var liveMeta = null;
    var pollTimer = null;
    var liveTicker = null;
    var channel = null;
    var channelCode = null;
    var inFlight = false;
    var again = false;
    var failures = 0;
    var actionBusy = false;
    var reorderBusy = false;
    var identityBusy = false;
    var grading = new Set();
    var openReview = new Set();
    var reviewLobbyId = null;

    /* ================================================================ */
    /* Lifecycle                                                        */
    /* ================================================================ */

    function stopLiveTicker() {
      if (liveTicker) { clearInterval(liveTicker); liveTicker = null; }
    }

    function teardownDashboard() {
      clearTimeout(pollTimer);
      pollTimer = null;
      stopLiveTicker();
      if (channel) {
        try { LQ.sb.removeChannel(channel); } catch (err) { /* ignore */ }
        channel = null;
        channelCode = null;
      }
      if (hostMain) {
        hostMain.removeEventListener('click', onMainClick);
        hostMain.removeEventListener('toggle', onReviewToggle, true);
        hostMain = null;
      }
      connBanner = null;
      hostState = null;
      questions = [];
      renderKey = '';
      viewMode = null;
      liveMeta = null;
      inFlight = false;
      again = false;
      failures = 0;
      actionBusy = false;
      reorderBusy = false;
      grading = new Set();
      openReview = new Set();
      reviewLobbyId = null;
      booted = false;
    }

    var booted = false;

    function cleanup() {
      alive = false;
      teardownDashboard();
    }

    async function safeSignOut() {
      try { await LQ.sb.auth.signOut(); } catch (err) { /* ignore */ }
    }

    async function checkHost() {
      try {
        var res = await LQ.sb.rpc('is_host');
        if (res.error) return { error: res.error };
        return { isHost: res.data === true };
      } catch (err) {
        return { error: err };
      }
    }

    async function init() {
      var session = null;
      try {
        var res = await LQ.sb.auth.getSession();
        session = res && res.data ? res.data.session : null;
      } catch (err) {
        session = null;
      }
      if (!alive) return;
      if (!session) {
        showLogin();
        return;
      }
      var check = await checkHost();
      if (!alive) return;
      if (check.error) {
        var raw = String(check.error.message || '');
        if (/jwt|token|not authenticated|PGRST30/i.test(raw)) {
          await safeSignOut();
          if (!alive) return;
          showLogin('Your session expired. Please sign in again.');
        } else {
          showLogin(LQ.friendlyError(check.error));
        }
        return;
      }
      if (check.isHost) {
        await enterDashboard((session.user && session.user.email) || '');
        return;
      }
      await safeSignOut();
      if (!alive) return;
      showLogin('That account is not approved to host. Ask the organizer to add it to the host_users table in Supabase.');
    }

    async function handleHostError(err) {
      var raw = String((err && (err.message || err.error_description)) || err || '');
      if (/not_host/i.test(raw)) {
        await forceLogin('This account is not approved to host this quiz.');
        return true;
      }
      if (/PGRST30[0-3]|jwt|token is expired|invalid claim|not authenticated|auth session missing/i.test(raw) ||
          (err && (err.status === 401 || err.status === 403))) {
        await forceLogin('Your session expired. Please sign in again.');
        return true;
      }
      return false;
    }

    async function forceLogin(message) {
      if (!alive) return;
      phase = 'boot';
      teardownDashboard();
      await safeSignOut();
      if (!alive) return;
      showLogin(message);
    }

    /* ================================================================ */
    /* Login screen                                                     */
    /* ================================================================ */

    function showLogin(message) {
      teardownDashboard();
      phase = 'login';
      LQ.closeAllDialogs();
      LQ.setTitle('Host sign in');

      app.innerHTML =
        '<div class="auth-screen screen-enter">' +
          '<header class="team-top">' +
            LQ.brandHtml(null) +
            '<a class="top-link" href="#/join">' + icon('arrowLeft', 16) + ' Join as a team</a>' +
          '</header>' +
          '<main class="auth-wrap">' +
            '<section class="auth-card" aria-labelledby="login-title">' +
              '<span class="auth-icon" aria-hidden="true">' + icon('lock', 24) + '</span>' +
              '<span class="eyebrow">Host access</span>' +
              '<h1 id="login-title">Host sign in</h1>' +
              '<p class="lead">Sign in with your host account to build questions, open a lobby and run the quiz.</p>' +
              '<div id="login-error" class="form-error" role="alert" hidden></div>' +
              '<form id="login-form" novalidate>' +
                '<div class="field">' +
                  '<label for="host-email">Email</label>' +
                  '<input id="host-email" name="email" class="input" type="email" autocomplete="username" inputmode="email" autocapitalize="none" spellcheck="false" placeholder="host@example.com" required>' +
                '</div>' +
                '<div class="field">' +
                  '<label for="host-password">Password</label>' +
                  '<div class="password-wrap">' +
                    '<input id="host-password" name="password" class="input" type="password" autocomplete="current-password" placeholder="Your password" required>' +
                    '<button type="button" class="password-toggle" id="password-toggle" aria-label="Show password" aria-pressed="false">Show</button>' +
                  '</div>' +
                '</div>' +
                '<button type="submit" class="btn btn-primary btn-lg btn-block" id="login-submit"><span data-login-label>Sign in</span>' + icon('arrowRight', 18) + '</button>' +
              '</form>' +
              '<p class="auth-note">Host accounts are created by the organizer in Supabase. Public sign-up is turned off, so there is no “create account” option here.</p>' +
            '</section>' +
          '</main>' +
        '</div>';

      var form = app.querySelector('#login-form');
      var emailInput = app.querySelector('#host-email');
      var passwordInput = app.querySelector('#host-password');
      var toggleBtn = app.querySelector('#password-toggle');
      var errorEl = app.querySelector('#login-error');
      var submitBtn = app.querySelector('#login-submit');
      var submitLabel = app.querySelector('[data-login-label]');
      var busy = false;

      if (message) {
        errorEl.textContent = message;
        errorEl.hidden = false;
      }

      toggleBtn.addEventListener('click', function () {
        var show = passwordInput.type === 'password';
        passwordInput.type = show ? 'text' : 'password';
        toggleBtn.textContent = show ? 'Hide' : 'Show';
        toggleBtn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
        toggleBtn.setAttribute('aria-pressed', show ? 'true' : 'false');
        passwordInput.focus();
      });

      [emailInput, passwordInput].forEach(function (input) {
        input.addEventListener('input', function () {
          if (!errorEl.hidden && !busy) { errorEl.hidden = true; errorEl.textContent = ''; }
        });
      });

      function showError(text) {
        errorEl.textContent = text;
        errorEl.hidden = false;
      }
      function setBusy(value) {
        busy = value;
        submitBtn.disabled = value;
        submitLabel.textContent = value ? 'Signing in…' : 'Sign in';
      }

      form.addEventListener('submit', async function (ev) {
        ev.preventDefault();
        if (busy) return;
        var email = emailInput.value.trim();
        var password = passwordInput.value;
        if (!email || !/^\S+@\S+\.\S+$/.test(email)) {
          showError('Enter your email address.');
          emailInput.focus();
          return;
        }
        if (!password) {
          showError('Enter your password.');
          passwordInput.focus();
          return;
        }
        errorEl.hidden = true;
        setBusy(true);
        try {
          var res = await LQ.sb.auth.signInWithPassword({ email: email, password: password });
          if (!alive) return;
          if (res.error) {
            showError(LQ.friendlyError(res.error));
            setBusy(false);
            return;
          }
          var check = await checkHost();
          if (!alive) return;
          if (check.error) {
            showError(LQ.friendlyError(check.error));
            setBusy(false);
            return;
          }
          if (!check.isHost) {
            await safeSignOut();
            if (!alive) return;
            showError('That account is not approved to host. Ask the organizer to add it to the host_users table in Supabase.');
            setBusy(false);
            return;
          }
          await enterDashboard((res.data && res.data.user && res.data.user.email) || email);
        } catch (err) {
          if (!alive) return;
          showError(LQ.friendlyError(err));
          setBusy(false);
        }
      });
    }

    /* ================================================================ */
    /* Dashboard shell + polling                                        */
    /* ================================================================ */

    async function enterDashboard(email) {
      teardownDashboard();
      phase = 'dashboard';
      LQ.setTitle('Host');

      app.innerHTML =
        '<div class="host-shell">' +
          '<header class="topbar">' +
            '<div class="topbar-inner">' +
              LQ.brandHtml('#/host') +
              '<div class="topbar-right">' +
                '<span class="host-chip">Host</span>' +
                '<span class="host-email" title="' + esc(email) + '">' + esc(email || 'Host') + '</span>' +
                '<button type="button" class="btn btn-ghost btn-sm" data-topbar="signout">' + icon('logout', 17) + ' Sign out</button>' +
              '</div>' +
            '</div>' +
          '</header>' +
          '<div class="conn-banner" data-conn hidden role="status">Connection lost — reconnecting…</div>' +
          '<main class="host-main" id="host-main"><div class="loading-card" style="padding:56px 16px"><span class="spinner" aria-hidden="true"></span><p>Loading your quiz…</p></div></main>' +
        '</div>';

      hostMain = app.querySelector('#host-main');
      connBanner = app.querySelector('[data-conn]');
      hostMain.addEventListener('click', onMainClick);
      hostMain.addEventListener('toggle', onReviewToggle, true);
      app.querySelector('[data-topbar="signout"]').addEventListener('click', onSignOut);

      await bootDashboard();
    }

    async function onSignOut() {
      if (identityBusy) return;
      identityBusy = true;
      try { await safeSignOut(); } catch (err) { /* ignore */ }
      identityBusy = false;
      if (!alive) return;
      phase = 'boot';
      showLogin();
    }

    async function bootDashboard() {
      var both = await Promise.all([fetchQuestions(), fetchHostState()]);
      if (!alive || phase !== 'dashboard') return;
      var qRes = both[0];
      var sRes = both[1];
      if (sRes.error) {
        if (await handleHostError(sRes.error)) return;
        showBootError(sRes.error);
        return;
      }
      if (qRes.error) {
        if (await handleHostError(qRes.error)) return;
        showBootError(qRes.error);
        return;
      }
      questions = qRes.questions || [];
      hostState = sRes.state;
      booted = true;
      renderKey = '';
      viewMode = null;
      renderHost(true);
      schedulePoll();
    }

    function showBootError(err) {
      if (!hostMain) return;
      if (connBanner) connBanner.hidden = failures < 2;
      hostMain.innerHTML =
        '<div class="panel"><div class="empty-state" style="border:0;background:transparent">' +
          '<div class="empty-illustration" aria-hidden="true">' + icon('wifiOff', 28) + '</div>' +
          '<h3>Could not load the dashboard</h3>' +
          '<p>' + esc(LQ.friendlyError(err)) + '</p>' +
          '<button type="button" class="btn btn-primary" data-action="retry-boot">' + icon('refresh', 17) + ' Try again</button>' +
        '</div></div>';
    }

    async function retryBoot() {
      if (!hostMain) return;
      renderKey = '';
      viewMode = null;
      hostState = null;
      hostMain.innerHTML = '<div class="loading-card" style="padding:56px 16px"><span class="spinner" aria-hidden="true"></span><p>Loading your quiz…</p></div>';
      await bootDashboard();
    }

    async function fetchQuestions() {
      try {
        var res = await LQ.sb.from('questions').select('*').order('position', { ascending: true }).order('id', { ascending: true });
        if (res.error) return { error: res.error };
        return { questions: res.data || [] };
      } catch (err) {
        return { error: err };
      }
    }

    async function fetchHostState() {
      try {
        var res = await LQ.sb.rpc('get_host_state');
        if (res.error) return { error: res.error };
        return { state: res.data };
      } catch (err) {
        return { error: err };
      }
    }

    async function reloadQuestions() {
      var res = await fetchQuestions();
      if (res.error) {
        if (await handleHostError(res.error)) return false;
        return false;
      }
      questions = res.questions || [];
      return true;
    }

    function currentStatus() {
      return hostState && hostState.lobby ? hostState.lobby.status : 'setup';
    }

    function schedulePoll() {
      clearTimeout(pollTimer);
      if (!alive || phase !== 'dashboard') return;
      var delay = currentStatus() === 'finished' ? 3500 : 750;
      pollTimer = setTimeout(async function () {
        await refreshHost();
        schedulePoll();
      }, delay);
    }

    async function refreshHost() {
      if (!alive || phase !== 'dashboard') return;
      if (inFlight) { again = true; return; }
      inFlight = true;
      try {
        var res = await fetchHostState();
        if (!alive || phase !== 'dashboard') return;
        if (res.error) {
          var handled = await handleHostError(res.error);
          if (handled) return;
          failures += 1;
          if (failures >= 2 && connBanner) connBanner.hidden = false;
          return;
        }
        failures = 0;
        if (connBanner) connBanner.hidden = true;
        hostState = res.state;
        renderHost(false);
      } finally {
        inFlight = false;
        if (again && alive && phase === 'dashboard') {
          again = false;
          refreshHost();
        }
      }
    }

    function ensureChannel(code) {
      if (!code || channelCode === code || !LQ.sb || typeof LQ.sb.channel !== 'function') return;
      if (channel) {
        try { LQ.sb.removeChannel(channel); } catch (err) { /* ignore */ }
        channel = null;
        channelCode = null;
      }
      try {
        channelCode = code;
        channel = LQ.sb.channel('quiz:' + code);
        channel.on('broadcast', { event: 'lobby_changed' }, function () {
          if (alive && phase === 'dashboard') refreshHost();
        });
        channel.subscribe();
      } catch (err) {
        channel = null;
        channelCode = null;
      }
    }

    /* ================================================================ */
    /* Rendering dispatcher                                             */
    /* ================================================================ */

    function renderHost(initial) {
      if (!alive || !hostState || !hostMain) return;
      var lobby = hostState.lobby;
      if (lobby && lobby.code) ensureChannel(lobby.code);

      var mode = !lobby || lobby.status === 'waiting' ? 'setup'
        : lobby.status === 'active' ? 'live' : 'finished';

      var key;
      if (mode === 'setup') {
        key = ['setup',
          lobby ? lobby.id + ':' + lobby.status + ':' + lobby.code : 'none',
          (hostState.teams || []).map(function (t) { return t.id + ':' + t.name; }).join(','),
          questions.map(function (q) { return q.id + ':' + q.position + ':' + (q.updated_at || ''); }).join(',')
        ].join('|');
      } else if (mode === 'live') {
        updateLiveMeta();
        var cq = hostState.current_question;
        key = ['live', lobby.id, lobby.current_index, cq ? cq.index : 'x',
          (hostState.teams || []).map(function (t) { return t.id + ':' + t.name; }).join(','),
          (hostState.answered_team_ids || []).slice().sort().join(','),
          hostState.answered_count || 0
        ].join('|');
      } else {
        key = finishedKey(hostState);
      }

      if (key === renderKey) {
        if (mode === 'live') tickLive();
        return;
      }

      var previousMode = viewMode;
      var animate = Boolean(initial) || previousMode !== mode;
      renderKey = key;
      viewMode = mode;

      if (mode === 'setup') {
        stopLiveTicker();
        liveMeta = null;
        renderSetup(animate);
      } else if (mode === 'live') {
        startLiveTicker();
        renderLive(animate);
      } else {
        stopLiveTicker();
        liveMeta = null;
        renderFinished(animate);
      }
    }

    function finishedKey(s) {
      var r = s.results || { leaderboard: [], answers: [] };
      return ['finished', s.lobby.id,
        (s.teams || []).map(function (t) { return t.id + ':' + t.name; }).join(','),
        (r.leaderboard || []).map(function (e) {
          return [e.rank, e.team_id, e.score, e.correct_count, e.total_correct_time_ms].join(':');
        }).join(','),
        (r.answers || []).map(function (a) {
          return [a.id, a.is_correct ? 1 : 0, a.points_awarded, a.graded_by_host ? 1 : 0].join(':');
        }).join(',')
      ].join('|');
    }

    /* ================================================================ */
    /* Setup view (question bank + waiting lobby)                       */
    /* ================================================================ */

    function renderSetup(animate) {
      var lobby = hostState.lobby;
      var waiting = Boolean(lobby && lobby.status === 'waiting');
      var teams = Array.isArray(hostState.teams) ? hostState.teams : [];
      var count = questions.length;

      var listHtml = count === 0
        ? '<div class="empty-state">' +
            '<div class="empty-illustration" aria-hidden="true">' + icon('list', 28) + '</div>' +
            '<h3>No questions yet</h3>' +
            '<p>Add your first question to get started. Mix multiple choice and typed answers — each question has its own time limit and points.</p>' +
            '<button type="button" class="btn btn-primary" data-action="add-question">' + icon('plus', 18) + ' Add your first question</button>' +
          '</div>'
        : '<ol class="question-list">' + questions.map(function (q, i) {
            return questionItemHtml(q, i, count);
          }).join('') + '</ol>';

      var questionsPanel =
        '<section class="panel questions-panel" aria-labelledby="questions-title">' +
          '<div class="panel-head">' +
            '<div>' +
              '<span class="eyebrow">Question bank</span>' +
              '<h1 class="panel-title" id="questions-title">Questions <span class="count-badge" data-question-count>' + count + '</span></h1>' +
              '<p class="panel-sub">Questions are asked in this order. You can edit them until the quiz starts — once it begins, the quiz keeps a frozen copy of this list.</p>' +
            '</div>' +
            (count > 0 ? '<button type="button" class="btn btn-primary" data-action="add-question">' + icon('plus', 18) + ' Add question</button>' : '') +
          '</div>' +
          listHtml +
        '</section>';

      var lobbyPanel = waiting ? waitingPanelHtml(lobby, teams, count) : noLobbyPanelHtml(count);

      hostMain.innerHTML = '<div class="host-grid' + (animate ? ' screen-enter' : '') + '">' + questionsPanel + lobbyPanel + '</div>';
    }

    function questionItemHtml(q, i, total) {
      var isMcq = q.type === 'mcq';
      var tag = isMcq
        ? '<span class="tag tag-mcq">Multiple choice</span>'
        : '<span class="tag tag-descriptive">Typed answer</span>';
      var optionCount = Array.isArray(q.options) ? q.options.length : 0;
      var acceptedCount = Array.isArray(q.accepted_answers) ? q.accepted_answers.length : 0;
      var meta = isMcq
        ? q.points + ' pts · ' + q.time_limit_seconds + 's · ' + optionCount + ' options'
        : q.points + ' pts · ' + q.time_limit_seconds + 's · ' + acceptedCount + ' accepted ' + LQ.plural(acceptedCount, 'answer');
      return '<li class="question-item" data-question-id="' + esc(q.id) + '">' +
        '<span class="q-number" aria-hidden="true">' + (i + 1) + '</span>' +
        '<div class="q-body">' +
          '<div class="q-tags">' + tag + '<span class="q-meta">' + esc(meta) + '</span></div>' +
          '<p class="q-prompt">' + esc(q.prompt) + '</p>' +
        '</div>' +
        '<div class="q-actions">' +
          '<button type="button" class="icon-btn" data-action="q-up" data-id="' + esc(q.id) + '" aria-label="Move question ' + (i + 1) + ' up" title="Move up"' + (i === 0 ? ' disabled' : '') + '>' + icon('up', 18) + '</button>' +
          '<button type="button" class="icon-btn" data-action="q-down" data-id="' + esc(q.id) + '" aria-label="Move question ' + (i + 1) + ' down" title="Move down"' + (i === total - 1 ? ' disabled' : '') + '>' + icon('down', 18) + '</button>' +
          '<button type="button" class="icon-btn" data-action="q-edit" data-id="' + esc(q.id) + '" aria-label="Edit question ' + (i + 1) + '" title="Edit">' + icon('edit', 18) + '</button>' +
          '<button type="button" class="icon-btn danger" data-action="q-delete" data-id="' + esc(q.id) + '" aria-label="Delete question ' + (i + 1) + '" title="Delete">' + icon('trash', 18) + '</button>' +
        '</div>' +
      '</li>';
    }

    function noLobbyPanelHtml(questionCount) {
      return '<aside class="panel lobby-panel" aria-labelledby="lobby-panel-title">' +
        '<span class="eyebrow">Live lobby</span>' +
        '<div class="lobby-empty">' +
          '<h2 id="lobby-panel-title">Ready when you are</h2>' +
          '<p>Open a lobby to get a six-character code. Teams join with the code — no accounts needed.</p>' +
          '<button type="button" class="btn btn-primary btn-lg btn-block" data-action="create-lobby"' + (questionCount === 0 ? ' disabled' : '') + '>' + icon('play', 18) + ' Open lobby</button>' +
          (questionCount === 0
            ? '<p class="hint">Add at least one question to open a lobby.</p>'
            : '<p class="hint">You can keep editing or adding questions after the lobby opens — the quiz takes a snapshot only when you start it.</p>') +
        '</div>' +
      '</aside>';
    }

    function waitingPanelHtml(lobby, teams, questionCount) {
      var listHtml = teams.length === 0
        ? '<div class="empty-teams"><span class="waiting-dots" aria-hidden="true"><i></i><i></i><i></i></span><span>Waiting for the first team to join…</span></div>'
        : '<ul class="team-list">' + teams.map(function (t) {
            return '<li class="team-item">' +
              '<span class="team-avatar" aria-hidden="true">' + esc(LQ.initial(t.name)) + '</span>' +
              '<span class="team-name">' + esc(t.name) + '</span>' +
              '<button type="button" class="icon-btn icon-btn-sm danger" data-action="remove-team" data-id="' + esc(t.id) + '" aria-label="Remove ' + esc(t.name) + '" title="Remove team">' + icon('x', 16) + '</button>' +
            '</li>';
          }).join('') + '</ul>';
      var canStart = teams.length > 0 && questionCount > 0;
      var hint = teams.length === 0
        ? 'At least one team needs to join before you can start.'
        : questionCount === 0
          ? 'Add at least one question before starting.'
          : 'Starting freezes the questions and locks out new teams. The first question begins immediately.';
      return '<aside class="panel lobby-panel" aria-labelledby="lobby-panel-title">' +
        '<span class="eyebrow">Lobby open</span>' +
        '<div class="lobby-code-wrap"><span class="lobby-code-label">Join code</span><div class="lobby-code" data-lobby-code>' + esc(lobby.code) + '</div></div>' +
        '<p class="lobby-help">Teams enter this code on the join screen, then choose a unique team name.</p>' +
        '<div class="team-list-head"><h3 id="lobby-panel-title">' + icon('users', 16) + ' Teams <span class="count-badge" data-team-count>' + teams.length + '</span></h3><span class="waiting-dots small" aria-hidden="true"><i></i><i></i><i></i></span></div>' +
        listHtml +
        '<button type="button" class="btn btn-primary btn-lg btn-block" data-action="start-quiz"' + (canStart ? '' : ' disabled') + '>' + icon('play', 18) + ' Start quiz</button>' +
        '<p class="hint">' + esc(hint) + '</p>' +
      '</aside>';
    }

    /* ================================================================ */
    /* Live view                                                        */
    /* ================================================================ */

    function updateLiveMeta() {
      var lobby = hostState.lobby;
      var q = hostState.current_question;
      if (!q) { liveMeta = null; return; }
      var parsed = Date.parse(hostState.server_now);
      var offset = isFinite(parsed) ? parsed - Date.now() : 0;
      if (!liveMeta || liveMeta.lobbyId !== lobby.id || liveMeta.index !== q.index) {
        liveMeta = { lobbyId: lobby.id, index: q.index, expireWoken: false, endsAtMs: 0, limitMs: 1, offsetMs: 0 };
      }
      liveMeta.endsAtMs = Date.parse(q.ends_at);
      liveMeta.limitMs = q.time_limit_seconds * 1000;
      liveMeta.offsetMs = offset;
    }

    function startLiveTicker() {
      if (!liveTicker) liveTicker = setInterval(tickLive, 100);
      tickLive();
    }

    function tickLive() {
      if (!alive || viewMode !== 'live' || !liveMeta || !hostMain) return;
      var wrap = hostMain.querySelector('[data-host-timer]');
      if (!wrap) return;
      var remaining = liveMeta.endsAtMs - (Date.now() + liveMeta.offsetMs);
      LQ.paintTimer({
        container: wrap,
        num: wrap.querySelector('[data-host-timer-num]'),
        fill: wrap.querySelector('[data-host-timer-fill]'),
        track: wrap.querySelector('.timer-track'),
        remainingMs: remaining,
        limitMs: liveMeta.limitMs
      });
      if (remaining <= 0 && !liveMeta.expireWoken) {
        liveMeta.expireWoken = true;
        refreshHost();
      }
    }

    function renderLive(animate) {
      var lobby = hostState.lobby;
      var q = hostState.current_question;
      var teams = Array.isArray(hostState.teams) ? hostState.teams : [];

      if (!q) {
        hostMain.innerHTML = '<section class="panel live-panel' + (animate ? ' host-mode-enter' : '') + '"><div class="loading-card" style="padding:40px 10px"><span class="spinner" aria-hidden="true"></span><p>Loading the current question…</p></div></section>';
        return;
      }

      var isMcq = q.type === 'mcq';
      var options = Array.isArray(q.options) ? q.options : [];
      var answeredIds = {};
      (hostState.answered_team_ids || []).forEach(function (id) { answeredIds[id] = true; });
      var answeredCount = Number(hostState.answered_count) || 0;
      var totalTeams = teams.length;
      var percent = totalTeams > 0 ? Math.round((answeredCount / totalTeams) * 100) : 0;

      var questionHtml = isMcq
        ? '<div class="live-options">' + options.map(function (opt, i) {
            return '<div class="live-option">' +
              '<span class="option-letter" aria-hidden="true">' + LQ.optionLetter(i) + '</span>' +
              '<span class="option-text">' + esc(opt) + '</span>' +
              (i === q.correct_index ? '<span class="tag tag-mcq">Correct</span>' : '') +
            '</div>';
          }).join('') + '</div>'
        : '<div class="live-typed-note">' + icon('edit', 16) + '<span><strong>Accepted answers:</strong> ' + esc((q.accepted_answers || []).join(' · ')) + '</span></div>';

      var teamListHtml = teams.map(function (t) {
        var done = Boolean(answeredIds[t.id]);
        return '<li class="' + (done ? 'is-done' : '') + '">' +
          '<span class="live-status-dot" aria-hidden="true">' + (done ? icon('check', 12) : '') + '</span>' +
          '<span>' + esc(t.name) + '</span>' +
          '<span class="live-status">' + (done ? 'Answered' : 'Thinking…') + '</span>' +
        '</li>';
      }).join('');

      hostMain.innerHTML =
        '<section class="panel live-panel' + (animate ? ' host-mode-enter' : '') + '" aria-label="Live quiz">' +
          '<div class="live-head">' +
            '<span class="live-pill"><i aria-hidden="true"></i>Live</span>' +
            '<span class="live-progress-label">Question ' + q.number + ' of ' + q.total + '</span>' +
            '<span class="live-code">Lobby <strong>' + esc(lobby.code) + '</strong></span>' +
          '</div>' +
          '<div class="live-grid">' +
            '<div class="live-question">' +
              '<h1 class="live-title">' + esc(q.prompt) + '</h1>' +
              questionHtml +
            '</div>' +
            '<aside class="live-side" data-host-timer aria-label="Timer and answers">' +
              '<div class="live-timer"><span data-host-timer-num>' + esc(String(q.time_limit_seconds)) + '</span><small>sec</small></div>' +
              '<div class="timer-track" role="progressbar" aria-label="Time remaining" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100"><span class="timer-fill" data-host-timer-fill></span></div>' +
              '<div class="live-answered">' +
                '<div class="answered-line"><span>Answers in</span><strong data-answered-count>' + answeredCount + ' / ' + totalTeams + '</strong></div>' +
                '<div class="answered-track"><span style="width:' + percent + '%"></span></div>' +
                '<ul class="live-team-list">' + teamListHtml + '</ul>' +
              '</div>' +
              '<p class="live-hint">' + icon('info', 15) + '<span>Host view only: correct answers are marked. Questions advance automatically when the timer reaches zero, even if this page is closed.</span></p>' +
            '</aside>' +
          '</div>' +
        '</section>';

      tickLive();
    }

    /* ================================================================ */
    /* Finished view (leaderboard + answer review + CSV)                */
    /* ================================================================ */

    function reviewRowHtml(q, team, a) {
      if (!a) {
        return '<div class="review-row is-empty">' +
          '<div class="review-team">' + esc(team.name) + '</div>' +
          '<div class="review-answer">No answer<small>Did not submit before time ran out</small></div>' +
          '<div class="review-points">0 pts<small>of ' + q.points + ' possible</small></div>' +
          '<div aria-hidden="true"></div>' +
        '</div>';
      }
      var answerHtml = q.type === 'mcq'
        ? esc(LQ.optionLabel(q.options, a.selected_index) || 'Answer recorded')
        : esc(a.answer_text || 'Answer recorded');
      var bonus = a.is_correct ? Math.max(0, a.points_awarded - a.points_possible) : 0;
      var pointsMain = (a.is_correct ? a.points_awarded : 0) + ' pts';
      var pointsSmall;
      if (!a.is_correct) pointsSmall = 'of ' + a.points_possible + ' possible';
      else if (bonus > 0) pointsSmall = 'base ' + a.points_possible + ' + speed ' + bonus;
      else pointsSmall = 'base ' + a.points_possible;
      var how = a.graded_by_host
        ? (a.is_correct ? 'marked right by host' : 'marked wrong by host')
        : (a.is_correct ? 'auto-marked correct' : 'auto-marked wrong');
      var detail = LQ.secs(a.response_ms) + ' taken · ' + how;
      return '<div class="review-row" data-answer-id="' + esc(a.id) + '">' +
        '<div class="review-team">' + esc(team.name) + '</div>' +
        '<div class="review-answer">' + answerHtml + '<small>' + esc(detail) + '</small></div>' +
        '<div class="review-points">' + esc(pointsMain) + '<small>' + esc(pointsSmall) + '</small></div>' +
        '<div class="grade-toggle" role="group" aria-label="Mark answer for ' + esc(team.name) + '">' +
          '<button type="button" class="grade-btn grade-right' + (a.is_correct ? ' is-active' : '') + '" data-action="grade" data-answer-id="' + esc(a.id) + '" data-correct="true" aria-pressed="' + (a.is_correct ? 'true' : 'false') + '"' + (a.is_correct ? ' disabled' : '') + '>Right</button>' +
          '<button type="button" class="grade-btn grade-wrong' + (!a.is_correct ? ' is-active' : '') + '" data-action="grade" data-answer-id="' + esc(a.id) + '" data-correct="false" aria-pressed="' + (!a.is_correct ? 'true' : 'false') + '"' + (!a.is_correct ? ' disabled' : '') + '>Wrong</button>' +
        '</div>' +
      '</div>';
    }

    function renderFinished(animate) {
      var lobby = hostState.lobby;
      var results = hostState.results || { questions: [], leaderboard: [], answers: [] };
      if (reviewLobbyId !== lobby.id) {
        reviewLobbyId = lobby.id;
        openReview = new Set();
      }
      var quizQuestions = results.questions || [];
      var board = results.leaderboard || [];
      var answerMap = new Map();
      (results.answers || []).forEach(function (a) { answerMap.set(a.team_id + '|' + a.question_index, a); });
      var totalTeams = board.length;
      var previousY = window.scrollY;

      var reviewHtml = quizQuestions.map(function (q) {
        var isMcq = q.type === 'mcq';
        var rowsHtml = '';
        var answered = 0;
        var correct = 0;
        board.forEach(function (entry) {
          var a = answerMap.get(entry.team_id + '|' + q.index);
          if (a) answered += 1;
          if (a && a.is_correct) correct += 1;
          rowsHtml += reviewRowHtml(q, { id: entry.team_id, name: entry.name }, a);
        });
        var meta = (isMcq ? 'Multiple choice' : 'Typed answer') + ' · ' + q.points + ' pts · ' + q.time_limit_seconds + 's · ' +
          answered + ' of ' + totalTeams + ' answered · ' + correct + ' correct';
        var correctText = isMcq
          ? LQ.optionLabel(q.options, q.correct_index)
          : (q.accepted_answers || []).join('  ·  ');
        var label = isMcq ? 'Correct answer' : 'Accepted answers';
        var isOpen = openReview.has(q.index);
        return '<details class="review-block" data-review-index="' + q.index + '"' + (isOpen ? ' open' : '') + '>' +
          '<summary>' +
            '<span class="review-num">Q' + q.number + '</span>' +
            '<span class="review-summary-text">' +
              '<span class="review-prompt">' + esc(q.prompt) + '</span>' +
              '<span class="review-meta">' + esc(meta) + '</span>' +
            '</span>' +
            '<span class="review-chevron" aria-hidden="true">' + icon('down', 18) + '</span>' +
          '</summary>' +
          '<div class="review-body">' +
            '<div class="correct-line"><span class="label">' + label + '</span><strong>' + esc(correctText) + '</strong></div>' +
            '<div class="review-answers">' + rowsHtml + '</div>' +
          '</div>' +
        '</details>';
      }).join('');

      hostMain.innerHTML =
        '<div class="results-head' + (animate ? ' host-mode-enter' : '') + '">' +
          '<div>' +
            '<span class="eyebrow">Quiz complete</span>' +
            '<h1>Final results</h1>' +
            '<p class="lead">Lobby <strong>' + esc(lobby.code) + '</strong> · ' + totalTeams + ' ' + LQ.plural(totalTeams, 'team') + ' · ' + quizQuestions.length + ' ' + LQ.plural(quizQuestions.length, 'question') + '. Review answers, change a mark if needed, or download the full results.</p>' +
          '</div>' +
          '<div class="results-actions">' +
            '<button type="button" class="btn btn-secondary" data-action="download-csv">' + icon('download', 17) + ' Download CSV</button>' +
            '<button type="button" class="btn btn-primary" data-action="new-lobby">' + icon('plus', 17) + ' New lobby</button>' +
          '</div>' +
        '</div>' +
        '<section class="panel board-panel" aria-labelledby="final-board-title">' +
          '<h2 class="panel-title" id="final-board-title">' + icon('trophy', 22) + ' Leaderboard</h2>' +
          LQ.podiumHtml(board, quizQuestions.length) +
          LQ.boardHtml(board, quizQuestions.length, { ariaLabel: 'Final leaderboard' }) +
          '<p class="tie-note">Ties are broken by the lowest total time on correct answers. Overriding a mark updates points and order immediately.</p>' +
        '</section>' +
        '<section class="panel review-panel" aria-labelledby="review-title">' +
          '<div class="panel-head">' +
            '<div>' +
              '<span class="eyebrow">Answer review</span>' +
              '<h2 class="panel-title" id="review-title">Questions &amp; answers</h2>' +
              '<p class="panel-sub">Each answer is marked automatically when it arrives. Use “Right” or “Wrong” to override a mark — points and the leaderboard recalculate from the original answer time.</p>' +
            '</div>' +
          '</div>' +
          '<div class="review-list">' + reviewHtml + '</div>' +
        '</section>';

      if (animate) {
        try { window.scrollTo(0, 0); } catch (err) { /* ignore */ }
      } else {
        try { window.scrollTo(0, previousY); } catch (err) { /* ignore */ }
      }
    }

    /* ================================================================ */
    /* Host actions                                                     */
    /* ================================================================ */

    function findQuestion(id) {
      for (var i = 0; i < questions.length; i++) {
        if (questions[i].id === id) return questions[i];
      }
      return null;
    }

    function onReviewToggle(ev) {
      var t = ev.target;
      if (!t || typeof t.matches !== 'function' || !t.matches('details.review-block')) return;
      var idx = Number(t.getAttribute('data-review-index'));
      if (isNaN(idx)) return;
      if (t.open) openReview.add(idx);
      else openReview.delete(idx);
    }

    function openEditor(question) {
      LQ.openQuestionEditor({
        question: question,
        onSave: async function (payload) {
          var res;
          if (question) {
            res = await LQ.sb.from('questions').update(payload).eq('id', question.id).select().single();
          } else {
            var position = questions.reduce(function (max, q) {
              return Math.max(max, Number(q.position) || 0);
            }, -1) + 1;
            res = await LQ.sb.from('questions').insert(Object.assign({}, payload, { position: position })).select().single();
          }
          if (res.error) {
            await handleHostError(res.error);
            throw res.error;
          }
          var ok = await reloadQuestions();
          if (!alive || phase !== 'dashboard') return;
          renderHost(false);
          if (ok) {
            LQ.toast(question ? 'Question updated' : 'Question added');
          } else {
            LQ.toast('Saved, but the list could not refresh. Reload the page to see it.', 'error');
          }
        }
      });
    }

    async function deleteQuestion(id) {
      if (actionBusy) return;
      var q = findQuestion(id);
      if (!q) return;
      var ok = await LQ.confirmDialog({
        eyebrow: 'Question bank',
        title: 'Delete this question?',
        message: '“' + truncate(q.prompt, 90) + '” will be removed from the question bank. A quiz that has already started keeps its own frozen copy.',
        confirmLabel: 'Delete question',
        danger: true
      });
      if (!ok || !alive) return;
      actionBusy = true;
      try {
        var res = await LQ.sb.from('questions').delete().eq('id', id);
        if (!alive) return;
        if (res.error) {
          if (await handleHostError(res.error)) return;
          LQ.toast(LQ.friendlyError(res.error), 'error');
          return;
        }
        var loaded = await reloadQuestions();
        if (!alive) return;
        renderHost(false);
        if (loaded) LQ.toast('Question deleted');
        else LQ.toast('Deleted, but the list could not refresh.', 'error');
      } catch (err) {
        if (alive) LQ.toast(LQ.friendlyError(err), 'error');
      } finally {
        actionBusy = false;
      }
    }

    function disableReorderButtons(flag) {
      if (!hostMain) return;
      Array.prototype.forEach.call(hostMain.querySelectorAll('[data-action="q-up"], [data-action="q-down"]'), function (btn) {
        btn.disabled = flag || btn.disabled;
      });
    }

    async function moveQuestion(id, dir) {
      if (reorderBusy) return;
      var idx = -1;
      for (var i = 0; i < questions.length; i++) {
        if (questions[i].id === id) { idx = i; break; }
      }
      var target = idx + dir;
      if (idx < 0 || target < 0 || target >= questions.length) return;
      var reordered = questions.slice();
      var tmp = reordered[idx];
      reordered[idx] = reordered[target];
      reordered[target] = tmp;
      var ids = reordered.map(function (q) { return q.id; });
      reorderBusy = true;
      disableReorderButtons(true);
      try {
        var res = await LQ.sb.rpc('reorder_questions', { p_question_ids: ids });
        if (!alive) return;
        if (res.error) {
          if (await handleHostError(res.error)) return;
          LQ.toast(LQ.friendlyError(res.error), 'error');
          await reloadQuestions();
          if (alive) renderHost(false);
          return;
        }
        var loaded = await reloadQuestions();
        if (!alive) return;
        renderHost(false);
        if (!loaded) LQ.toast('Order saved, but the list could not refresh.', 'error');
      } catch (err) {
        if (alive) LQ.toast(LQ.friendlyError(err), 'error');
      } finally {
        reorderBusy = false;
        if (viewMode === 'setup' && renderKey === '') renderHost(false);
      }
    }

    async function createLobby() {
      if (actionBusy) return;
      actionBusy = true;
      try {
        var res = await LQ.sb.rpc('create_lobby');
        if (!alive) return;
        if (res.error) {
          if (await handleHostError(res.error)) return;
          LQ.toast(LQ.friendlyError(res.error), 'error');
          await refreshHost();
          schedulePoll();
          return;
        }
        await refreshHost();
        schedulePoll();
        if (alive) LQ.toast('Lobby open — share code ' + res.data.code + ' with your teams');
      } catch (err) {
        if (alive) LQ.toast(LQ.friendlyError(err), 'error');
      } finally {
        actionBusy = false;
      }
    }

    async function removeTeam(id) {
      if (actionBusy || !hostState || !hostState.lobby) return;
      var team = null;
      (hostState.teams || []).forEach(function (t) { if (t.id === id) team = t; });
      if (!team) return;
      var ok = await LQ.confirmDialog({
        eyebrow: 'Lobby ' + hostState.lobby.code,
        title: 'Remove ' + team.name + '?',
        message: 'They will be taken out of this lobby. They can join again from their device while the lobby is still open.',
        confirmLabel: 'Remove team',
        danger: true
      });
      if (!ok || !alive) return;
      actionBusy = true;
      try {
        var res = await LQ.sb.rpc('remove_team', { p_team_id: id });
        if (!alive) return;
        if (res.error) {
          if (await handleHostError(res.error)) return;
          LQ.toast(LQ.friendlyError(res.error), 'error');
          await refreshHost();
          return;
        }
        await refreshHost();
        if (alive) LQ.toast(team.name + ' was removed from the lobby');
      } catch (err) {
        if (alive) LQ.toast(LQ.friendlyError(err), 'error');
      } finally {
        actionBusy = false;
      }
    }

    async function startQuiz() {
      if (actionBusy || !hostState || !hostState.lobby) return;
      var lobby = hostState.lobby;
      var firstTime = questions.length ? questions[0].time_limit_seconds : null;
      var ok = await LQ.confirmDialog({
        eyebrow: 'Lobby ' + lobby.code,
        title: 'Start the quiz now?',
        message: firstTime
          ? 'Question 1 starts immediately and runs for ' + firstTime + ' seconds. Teams can no longer join once the quiz begins.'
          : 'Question 1 starts immediately. Teams can no longer join once the quiz begins.',
        confirmLabel: 'Start quiz'
      });
      if (!ok || !alive) return;
      actionBusy = true;
      try {
        var res = await LQ.sb.rpc('start_quiz', { p_lobby_id: lobby.id });
        if (!alive) return;
        if (res.error) {
          if (await handleHostError(res.error)) return;
          LQ.toast(LQ.friendlyError(res.error), 'error');
          await refreshHost();
          schedulePoll();
          return;
        }
        await refreshHost();
        schedulePoll();
      } catch (err) {
        if (alive) LQ.toast(LQ.friendlyError(err), 'error');
      } finally {
        actionBusy = false;
      }
    }

    async function newLobby() {
      if (actionBusy) return;
      var ok = await LQ.confirmDialog({
        eyebrow: 'Finished quiz',
        title: 'Open a fresh lobby?',
        message: 'A new waiting lobby with a new code will open using your current question bank. Download the CSV first if you need a copy of this quiz\'s answers — the dashboard only shows the newest lobby. Earlier results stay stored in Supabase.',
        confirmLabel: 'Open new lobby'
      });
      if (!ok || !alive) return;
      actionBusy = true;
      try {
        var res = await LQ.sb.rpc('create_lobby');
        if (!alive) return;
        if (res.error) {
          if (await handleHostError(res.error)) return;
          LQ.toast(LQ.friendlyError(res.error), 'error');
          await refreshHost();
          schedulePoll();
          return;
        }
        openReview = new Set();
        reviewLobbyId = null;
        await refreshHost();
        schedulePoll();
        if (alive) LQ.toast('New lobby open — share code ' + res.data.code + ' with your teams');
      } catch (err) {
        if (alive) LQ.toast(LQ.friendlyError(err), 'error');
      } finally {
        actionBusy = false;
      }
    }

    async function gradeAnswer(btn) {
      var answerId = btn.getAttribute('data-answer-id');
      var correct = btn.getAttribute('data-correct') === 'true';
      if (!answerId || grading.has(answerId)) return;
      var row = btn.closest ? btn.closest('.review-row') : null;
      grading.add(answerId);
      if (row) row.classList.add('is-busy');
      try {
        var res = await LQ.sb.rpc('set_answer_correct', { p_answer_id: answerId, p_is_correct: correct });
        if (!alive) return;
        if (res.error) {
          grading.delete(answerId);
          if (row) row.classList.remove('is-busy');
          if (await handleHostError(res.error)) return;
          LQ.toast(LQ.friendlyError(res.error), 'error');
          return;
        }
        grading.delete(answerId);
        await refreshHost();
        if (alive) LQ.toast('Marked ' + (correct ? 'right' : 'wrong') + ' · ' + res.data.points_awarded + ' pts');
      } catch (err) {
        grading.delete(answerId);
        if (row) row.classList.remove('is-busy');
        if (alive) LQ.toast(LQ.friendlyError(err), 'error');
      }
    }

    function downloadCsv() {
      if (!hostState || !hostState.results || !hostState.lobby) return;
      try {
        var csv = LQ.buildResultsCsv(hostState.results, hostState.teams || []);
        var stamp = new Date().toISOString().slice(0, 10);
        LQ.downloadFile('quiz-results-' + hostState.lobby.code + '-' + stamp + '.csv', csv, 'text/csv;charset=utf-8');
      } catch (err) {
        LQ.toast('Could not build the CSV file. Please try again.', 'error');
      }
    }

    function onMainClick(ev) {
      if (!ev.target || typeof ev.target.closest !== 'function') return;
      var btn = ev.target.closest('[data-action]');
      if (!btn || !hostMain || !hostMain.contains(btn)) return;
      var action = btn.getAttribute('data-action');
      if (action === 'retry-boot') retryBoot();
      else if (action === 'add-question') openEditor(null);
      else if (action === 'q-edit') { var q = findQuestion(btn.getAttribute('data-id')); if (q) openEditor(q); }
      else if (action === 'q-delete') deleteQuestion(btn.getAttribute('data-id'));
      else if (action === 'q-up') moveQuestion(btn.getAttribute('data-id'), -1);
      else if (action === 'q-down') moveQuestion(btn.getAttribute('data-id'), 1);
      else if (action === 'create-lobby') createLobby();
      else if (action === 'remove-team') removeTeam(btn.getAttribute('data-id'));
      else if (action === 'start-quiz') startQuiz();
      else if (action === 'grade') gradeAnswer(btn);
      else if (action === 'download-csv') downloadCsv();
      else if (action === 'new-lobby') newLobby();
    }

    /* ================================================================ */
    /* Go                                                               */
    /* ================================================================ */

    init();
    return cleanup;
  };
})();
