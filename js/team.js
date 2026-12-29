/* Live Quiz — team screens: Join and Play (waiting / question / results) */
(function () {
  'use strict';

  var LQ = window.LQ;
  var esc = LQ.esc;
  var icon = LQ.icon;

  /* ================================================================== */
  /* Join screen (#/join)                                                */
  /* ================================================================== */

  LQ.mountJoin = function (app, route) {
    // A device that already has a team session goes straight back to play.
    if (LQ.loadTeamSession()) {
      LQ.go('#/play');
      return function () {};
    }

    LQ.setTitle('Join');
    var flash = LQ.takeFlash();
    var params = (route && route.params) || new URLSearchParams();
    var prefill = String(params.get('code') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);

    app.innerHTML =
      '<div class="join-screen screen-enter">' +
        '<header class="team-top">' +
          LQ.brandHtml(null) +
          '<a class="top-link" href="#/host">' + icon('lock', 15) + ' Host sign in</a>' +
        '</header>' +
        '<main class="join-layout">' +
          '<section class="join-intro">' +
            '<span class="eyebrow">Live quiz</span>' +
            '<h1 class="join-title">Think fast.<br><em>Play together.</em></h1>' +
            '<p class="lead">Grab your team, enter the lobby code and get ready. The quiz starts when your host says go — no app to install and no account to create.</p>' +
            '<div class="join-points">' +
              '<span class="join-point">' + icon('users', 17) + ' One device per team</span>' +
              '<span class="join-point">' + icon('bolt', 17) + ' Speed bonus up to 50%</span>' +
              '<span class="join-point">' + icon('refresh', 17) + ' Refresh without losing your place</span>' +
            '</div>' +
          '</section>' +
          '<section class="join-card" aria-labelledby="join-heading">' +
            '<div class="join-card-head">' +
              '<span class="eyebrow">Join a lobby</span>' +
              '<h2 id="join-heading">Enter your game code</h2>' +
            '</div>' +
            '<div id="join-flash" class="' + (flash && flash.type === 'success' ? 'form-success' : 'form-error') + '" role="alert" hidden></div>' +
            '<form id="join-form" novalidate autocomplete="off">' +
              '<div class="field">' +
                '<label for="join-code">Lobby code</label>' +
                '<input id="join-code" name="code" class="input code-input" type="text" inputmode="text" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="6" placeholder="ABC234" aria-describedby="join-code-hint" value="' + esc(prefill) + '">' +
                '<p class="field-hint" id="join-code-hint">Six letters and numbers, shown on the host\'s screen.</p>' +
              '</div>' +
              '<div class="field">' +
                '<label for="join-name">Team name</label>' +
                '<input id="join-name" name="name" class="input" type="text" autocomplete="off" autocapitalize="words" maxlength="30" placeholder="e.g. The Bright Side" aria-describedby="join-name-hint">' +
                '<p class="field-hint" id="join-name-hint">2–30 characters. Each team needs a different name.</p>' +
              '</div>' +
              '<div id="join-error" class="form-error" role="alert" hidden></div>' +
              '<button class="btn btn-primary btn-lg btn-block" type="submit" id="join-submit"><span data-join-label>Join lobby</span>' + icon('arrowRight', 18) + '</button>' +
            '</form>' +
            '<p class="form-hint">No account needed. One device and one attempt per team.</p>' +
          '</section>' +
        '</main>' +
      '</div>';

    var form = app.querySelector('#join-form');
    var codeInput = app.querySelector('#join-code');
    var nameInput = app.querySelector('#join-name');
    var errorEl = app.querySelector('#join-error');
    var flashEl = app.querySelector('#join-flash');
    var submitBtn = app.querySelector('#join-submit');
    var submitLabel = app.querySelector('[data-join-label]');
    var submitting = false;

    if (flash && flash.text) {
      flashEl.textContent = flash.text;
      flashEl.hidden = false;
    }

    function showError(message) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    }
    function clearMessages() {
      errorEl.hidden = true;
      errorEl.textContent = '';
      flashEl.hidden = true;
    }
    function setBusy(busy) {
      submitting = busy;
      submitBtn.disabled = busy;
      submitLabel.textContent = busy ? 'Joining…' : 'Join lobby';
    }

    codeInput.addEventListener('input', function () {
      var clean = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (codeInput.value !== clean) codeInput.value = clean;
    });

    [codeInput, nameInput].forEach(function (input) {
      input.addEventListener('input', function () {
        if (!errorEl.hidden) { errorEl.hidden = true; errorEl.textContent = ''; }
      });
    });

    form.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      if (submitting) return;
      clearMessages();

      var code = codeInput.value.trim().toUpperCase();
      var name = nameInput.value.replace(/\s+/g, ' ').trim();
      if (!/^[A-Z0-9]{6}$/.test(code)) {
        showError('Enter the 6-character lobby code from the host\'s screen.');
        codeInput.focus();
        return;
      }
      if (name.length < 2 || name.length > 30) {
        showError('Enter a team name with 2–30 characters.');
        nameInput.focus();
        return;
      }

      setBusy(true);
      try {
        var res = await LQ.sb.rpc('join_lobby', {
          p_code: code,
          p_team_name: name,
          p_device_id: LQ.getDeviceId()
        });
        if (res.error) {
          showError(LQ.friendlyError(res.error));
          setBusy(false);
          return;
        }
        var data = res.data;
        LQ.saveTeamSession({
          teamId: data.team_id,
          token: data.token,
          code: data.lobby_code,
          name: data.team_name
        });
        LQ.go('#/play');
      } catch (err) {
        showError(LQ.friendlyError(err));
        setBusy(false);
      }
    });

    return function () {};
  };

  /* ================================================================== */
  /* Play screen (#/play)                                                */
  /* ================================================================== */

  LQ.mountPlay = function (app, route) {
    var session = LQ.loadTeamSession();
    if (!session) {
      LQ.go('#/join');
      return function () {};
    }

    LQ.setTitle('Play');

    app.innerHTML =
      '<div class="play-shell">' +
        '<header class="team-top play-top">' +
          LQ.brandHtml(null) +
          '<div class="topbar-right">' +
            '<span class="team-chip"><span class="team-avatar" data-team-initial aria-hidden="true">' + esc(LQ.initial(session.name)) + '</span><span class="team-chip-name" data-team-name>' + esc(session.name) + '</span></span>' +
            '<span class="score-chip" title="Your score so far"><strong data-team-score>0</strong><small>pts</small></span>' +
          '</div>' +
        '</header>' +
        '<div class="conn-banner" data-conn hidden role="status">Connection lost — reconnecting…</div>' +
        '<main class="play-main" id="play-main"></main>' +
      '</div>';

    var main = app.querySelector('#play-main');
    var connBanner = app.querySelector('[data-conn]');
    var scoreEl = app.querySelector('[data-team-score]');

    var alive = true;
    var serverOffset = 0;
    var inFlight = false;
    var again = false;
    var pollTimer = null;
    var tickerId = null;
    var failures = 0;

    var viewKind = null;          // 'connecting' | 'waiting' | 'question' | 'results'
    var currentQuestion = null;
    var renderedQIndex = null;
    var endsAtMs = 0;
    var limitMs = 0;
    var locked = false;
    var expired = false;
    var submitting = false;
    var selectedIndex = null;
    var resultsKey = '';
    var channel = null;
    var channelCode = null;

    /* --------------------------- plumbing --------------------------- */

    function scrollTop() {
      try { window.scrollTo(0, 0); } catch (err) { /* ignore */ }
    }

    function stopTicker() {
      if (tickerId) { clearInterval(tickerId); tickerId = null; }
    }

    function endSession(message) {
      LQ.clearTeamSession();
      LQ.setFlash(message || 'Your team session ended. Please join again.', 'error');
      LQ.go('#/join');
    }

    function showConnectingCard(message) {
      main.innerHTML =
        '<section class="play-card waiting-card">' +
          '<span class="eyebrow">' + esc(LQ.eventName) + '</span>' +
          '<h1>Getting things ready</h1>' +
          '<p class="lead" style="max-width:420px">' + esc(message) + '</p>' +
          '<div class="spinner" style="margin-top:22px" aria-hidden="true"></div>' +
        '</section>';
    }

    function enterConnecting(message) {
      stopTicker();
      viewKind = 'connecting';
      currentQuestion = null;
      renderedQIndex = null;
      showConnectingCard(message || 'Connecting to your quiz…');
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
          if (alive) refresh();
        });
        channel.subscribe();
      } catch (err) {
        channel = null;
        channelCode = null;
      }
    }

    function refresh() {
      if (!alive) return Promise.resolve();
      if (inFlight) { again = true; return Promise.resolve(); }
      inFlight = true;
      return (async function () {
        try {
          var res = await LQ.sb.rpc('get_team_state', { p_team_id: session.teamId, p_token: session.token });
          if (!alive) return;
          if (res.error) {
            if (/invalid_team_session/i.test(String(res.error.message || ''))) {
              endSession('Your team session ended. You can join the lobby again below.');
              return;
            }
            onFailure(res.error);
            return;
          }
          failures = 0;
          connBanner.hidden = true;
          var parsed = Date.parse(res.data.server_now);
          serverOffset = isFinite(parsed) ? parsed - Date.now() : 0;
          applyState(res.data);
        } catch (err) {
          if (!alive) return;
          onFailure(err);
        } finally {
          inFlight = false;
          if (again && alive) {
            again = false;
            refresh();
          }
        }
      })();
    }

    function onFailure(err) {
      failures += 1;
      if (failures >= 2) {
        connBanner.hidden = false;
        if (viewKind === 'connecting') {
          showConnectingCard('Still trying to reach the quiz server. ' + LQ.friendlyError(err));
        }
      }
    }

    function schedulePoll() {
      clearTimeout(pollTimer);
      if (!alive) return;
      var delay = viewKind === 'results' ? 2500 : 750;
      pollTimer = setTimeout(async function () {
        await refresh();
        schedulePoll();
      }, delay);
    }

    /* ------------------------- state machine ------------------------ */

    function applyState(state) {
      if (!alive || !state || !state.lobby) return;
      scoreEl.textContent = String(state.score === undefined ? 0 : state.score);
      if (state.lobby.code) ensureChannel(state.lobby.code);

      var kind = 'waiting';
      if (state.lobby.status === 'active') kind = state.question ? 'question' : 'connecting';
      else if (state.lobby.status === 'finished') kind = 'results';

      if (kind === 'waiting') {
        if (viewKind !== 'waiting') enterWaiting(state);
        else updateWaiting(state);
      } else if (kind === 'question') {
        if (viewKind !== 'question' || renderedQIndex !== state.question.index) {
          enterQuestion(state);
        } else {
          reconcileQuestion(state);
        }
      } else if (kind === 'results') {
        var key = resultsSignature(state);
        if (viewKind !== 'results' || key !== resultsKey) enterResults(state, viewKind !== 'results');
      } else {
        // A brief server-side transition between questions.
        if (viewKind !== 'connecting') enterConnecting('Getting the next question ready…');
      }
    }

    /* --------------------------- waiting ---------------------------- */

    function enterWaiting(state) {
      stopTicker();
      viewKind = 'waiting';
      currentQuestion = null;
      renderedQIndex = null;
      scrollTop();
      main.innerHTML =
        '<section class="play-card waiting-card card-enter" aria-labelledby="waiting-title">' +
          '<span class="eyebrow">You\'re in</span>' +
          '<h1 id="waiting-title">' + esc(state.team.name) + '</h1>' +
          '<p class="lead">Hang tight — the quiz starts as soon as your host begins. Keep this page open.</p>' +
          '<div class="waiting-code-box" aria-label="Lobby code ' + esc(state.lobby.code) + '"><span>Lobby code</span><strong>' + esc(state.lobby.code) + '</strong></div>' +
          '<div class="waiting-dots" aria-hidden="true"><i></i><i></i><i></i></div>' +
          '<div class="waiting-meta"><span class="pulse-dot" aria-hidden="true"></span><span data-waiting-count></span></div>' +
          '<p class="tiny-note">' + icon('refresh', 15) + ' If this page refreshes, you\'ll come right back here.</p>' +
        '</section>';
      updateWaiting(state);
    }

    function updateWaiting(state) {
      var el = main.querySelector('[data-waiting-count]');
      if (!el) return;
      var count = Number(state.team_count) || 0;
      el.textContent = count + ' ' + LQ.plural(count, 'team') + ' in the lobby';
    }

    /* --------------------------- question --------------------------- */

    function enterQuestion(state) {
      var q = state.question;
      stopTicker();
      viewKind = 'question';
      currentQuestion = q;
      renderedQIndex = q.index;
      serverOffset = isFinite(Date.parse(state.server_now)) ? Date.parse(state.server_now) - Date.now() : serverOffset;
      endsAtMs = Date.parse(q.ends_at);
      limitMs = q.time_limit_seconds * 1000;
      locked = false;
      expired = false;
      submitting = false;
      selectedIndex = null;

      var isMcq = q.type === 'mcq';
      var options = Array.isArray(q.options) ? q.options : [];
      var answerArea = isMcq
        ? '<div class="options-list" role="group" aria-label="Answer options">' + options.map(function (opt, i) {
            return '<button type="button" class="option-btn" data-option="' + i + '" aria-pressed="false">' +
              '<span class="option-letter" aria-hidden="true">' + LQ.optionLetter(i) + '</span>' +
              '<span class="option-text">' + esc(opt) + '</span>' +
              '<span class="option-check" aria-hidden="true">' + icon('check', 15) + '</span>' +
            '</button>';
          }).join('') + '</div>'
        : '<label class="sr-only" for="text-answer">Your answer</label>' +
          '<input id="text-answer" class="input text-answer" name="answer" type="text" maxlength="300" placeholder="Type your answer…" autocomplete="off" autocorrect="off" autocapitalize="sentences" spellcheck="false" enterkeyhint="send">';

      main.innerHTML =
        '<section class="play-card question-card card-enter" aria-labelledby="question-prompt" data-question-index="' + q.index + '">' +
          '<div class="q-topline">' +
            '<span class="q-progress">Question ' + q.number + ' <span class="of">of ' + q.total + '</span></span>' +
            '<div class="q-badges">' +
              '<span class="pill">' + esc(String(q.points)) + ' pts</span>' +
              '<span class="pill pill-soft">' + (isMcq ? 'Multiple choice' : 'Typed answer') + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="timer-row" data-timer-row>' +
            '<div class="timer-number"><span data-timer-num>' + esc(String(q.time_limit_seconds)) + '</span><small>s</small></div>' +
            '<div class="timer-track" role="progressbar" aria-label="Time remaining" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100" data-timer-track><span class="timer-fill" data-timer-fill></span></div>' +
          '</div>' +
          '<h1 class="question-prompt" id="question-prompt">' + esc(q.prompt) + '</h1>' +
          '<p class="question-hint">' + (isMcq
            ? 'Choose one answer, then submit. You can change your pick until you submit.'
            : 'Type your answer, then submit. Capitals, punctuation and extra spaces are ignored.') + '</p>' +
          '<form id="answer-form" novalidate autocomplete="off">' +
            answerArea +
            '<div class="answer-error form-error" data-answer-error role="alert" hidden></div>' +
            '<button type="submit" class="btn btn-primary btn-lg btn-block" data-submit><span data-submit-label>Submit answer</span>' + icon('arrowRight', 18) + '</button>' +
          '</form>' +
          '<div class="locked-banner" data-locked hidden>' +
            '<span class="locked-icon" aria-hidden="true">' + icon('check', 16) + '</span>' +
            '<div class="locked-copy"><strong>Answer received</strong><div class="locked-answer" data-locked-answer></div><small>Locked in. Sit tight — the next question starts automatically when the timer runs out.</small></div>' +
          '</div>' +
          '<div class="expired-note" data-expired-note hidden role="status">Time\'s up.</div>' +
        '</section>';

      bindQuestion();
      scrollTop();
      startTicker();

      if (state.my_answer) lockAnswer(state.my_answer, q);
    }

    function bindQuestion() {
      var form = main.querySelector('#answer-form');
      var textInput = main.querySelector('#text-answer');
      if (form) {
        form.addEventListener('submit', function (ev) {
          ev.preventDefault();
          submitCurrent();
        });
      }
      if (textInput) {
        textInput.addEventListener('input', function () { hideAnswerError(); });
      }
      Array.prototype.forEach.call(main.querySelectorAll('.option-btn'), function (btn) {
        btn.addEventListener('click', function () {
          if (locked || expired || submitting) return;
          var idx = Number(btn.getAttribute('data-option'));
          selectedIndex = idx;
          Array.prototype.forEach.call(main.querySelectorAll('.option-btn'), function (other) {
            var on = Number(other.getAttribute('data-option')) === idx;
            other.classList.toggle('is-selected', on);
            other.setAttribute('aria-pressed', on ? 'true' : 'false');
          });
          hideAnswerError();
        });
      });
    }

    function showAnswerError(message) {
      var el = main.querySelector('[data-answer-error]');
      if (!el) return;
      el.textContent = message;
      el.hidden = false;
    }

    function hideAnswerError() {
      var el = main.querySelector('[data-answer-error]');
      if (el) { el.hidden = true; el.textContent = ''; }
    }

    function setSubmitBusy(busy) {
      var btn = main.querySelector('[data-submit]');
      var label = main.querySelector('[data-submit-label]');
      if (btn) btn.disabled = !!busy;
      if (label) label.textContent = busy ? 'Sending…' : 'Submit answer';
    }

    function startTicker() {
      stopTicker();
      tickerId = setInterval(tickQuestion, 100);
      tickQuestion();
    }

    function tickQuestion() {
      if (!alive || viewKind !== 'question' || !currentQuestion) return;
      var row = main.querySelector('[data-timer-row]');
      if (!row) return;
      var remaining = endsAtMs - (Date.now() + serverOffset);
      LQ.paintTimer({
        container: row,
        num: row.querySelector('[data-timer-num]'),
        fill: row.querySelector('[data-timer-fill]'),
        track: row.querySelector('[data-timer-track]'),
        remainingMs: remaining,
        limitMs: limitMs
      });
      if (!locked && !expired && remaining <= -150) {
        setExpired('Time\'s up — no answer was recorded for this question.');
        refresh();
      }
    }

    function lockAnswer(myAnswer, q) {
      locked = true;
      expired = false;
      submitting = false;
      var form = main.querySelector('#answer-form');
      if (form) form.hidden = true;
      var note = main.querySelector('[data-expired-note]');
      if (note) note.hidden = true;
      var banner = main.querySelector('[data-locked]');
      var answerEl = main.querySelector('[data-locked-answer]');
      if (!banner || !answerEl) return;
      var text = 'Answer received';
      if (q.type === 'mcq') {
        var options = Array.isArray(q.options) ? q.options : [];
        if (myAnswer.selected_index !== null && myAnswer.selected_index !== undefined && options[myAnswer.selected_index] !== undefined) {
          text = LQ.optionLetter(myAnswer.selected_index) + '. ' + options[myAnswer.selected_index];
        }
      } else if (myAnswer.answer_text) {
        text = String(myAnswer.answer_text);
      }
      answerEl.textContent = text;
      banner.hidden = false;
    }

    function setExpired(message) {
      if (locked) return;
      expired = true;
      submitting = false;
      var form = main.querySelector('#answer-form');
      if (form) form.hidden = true;
      var note = main.querySelector('[data-expired-note]');
      if (note) {
        note.textContent = message || 'Time\'s up — no answer was recorded for this question.';
        note.hidden = false;
      }
    }

    function reconcileQuestion(state) {
      var q = state.question;
      currentQuestion = q;
      endsAtMs = Date.parse(q.ends_at);
      limitMs = q.time_limit_seconds * 1000;
      if (state.my_answer) {
        if (!locked) lockAnswer(state.my_answer, q);
        return;
      }
      // If we hid the form early (clock skew / slow network) but the server
      // says the question is still open, give the form back.
      if (expired && !locked) {
        var remaining = endsAtMs - (Date.now() + serverOffset);
        if (remaining > 250) {
          expired = false;
          submitting = false;
          var note = main.querySelector('[data-expired-note]');
          if (note) note.hidden = true;
          var form = main.querySelector('#answer-form');
          if (form) form.hidden = false;
          setSubmitBusy(false);
        }
      }
    }

    async function submitCurrent() {
      if (!alive || locked || expired || submitting || viewKind !== 'question' || !currentQuestion) return;
      var q = currentQuestion;
      hideAnswerError();

      var params = {
        p_team_id: session.teamId,
        p_token: session.token,
        p_question_index: q.index
      };
      var localAnswer;
      if (q.type === 'mcq') {
        if (selectedIndex === null || selectedIndex === undefined) {
          showAnswerError('Choose an answer first.');
          return;
        }
        params.p_selected_index = selectedIndex;
        localAnswer = { selected_index: selectedIndex, answer_text: '' };
      } else {
        var input = main.querySelector('#text-answer');
        var text = (input ? input.value : '').replace(/\s+/g, ' ').trim();
        if (!text) {
          showAnswerError('Type your answer first.');
          if (input) input.focus();
          return;
        }
        params.p_answer_text = text;
        localAnswer = { selected_index: null, answer_text: text };
      }

      submitting = true;
      setSubmitBusy(true);
      try {
        var res = await LQ.sb.rpc('submit_answer', params);
        if (!alive) return;
        if (res.error) {
          var raw = String(res.error.message || '');
          submitting = false;
          if (/invalid_team_session/i.test(raw)) {
            endSession('Your team session ended. You can join the lobby again below.');
            return;
          }
          if (/late_submission/i.test(raw)) {
            setExpired('Time\'s up — that answer arrived too late.');
            refresh();
            return;
          }
          if (/duplicate_submission|question_changed|quiz_not_active/i.test(raw)) {
            // The next state fetch shows the truth: locked, next question or results.
            refresh();
            return;
          }
          if (/invalid_answer/i.test(raw)) {
            setSubmitBusy(false);
            showAnswerError('That answer was not accepted. Check it and try again.');
            return;
          }
          setSubmitBusy(false);
          showAnswerError(LQ.friendlyError(res.error));
          return;
        }
        lockAnswer(localAnswer, q);
        refresh();
      } catch (err) {
        if (!alive) return;
        submitting = false;
        setSubmitBusy(false);
        showAnswerError('Couldn\'t send your answer. Check your connection and try again.');
      }
    }

    /* --------------------------- results ---------------------------- */

    function resultsSignature(state) {
      return (state.leaderboard || []).map(function (e) {
        return [e.rank, e.team_id, e.score, e.correct_count, e.total_correct_time_ms].join(':');
      }).join('|') + '#' + state.score;
    }

    function enterResults(state, animate) {
      stopTicker();
      viewKind = 'results';
      currentQuestion = null;
      renderedQIndex = null;
      resultsKey = resultsSignature(state);

      var board = Array.isArray(state.leaderboard) ? state.leaderboard : [];
      var self = null;
      for (var i = 0; i < board.length; i++) {
        if (board[i].is_self) { self = board[i]; break; }
      }
      if (!self) {
        for (var j = 0; j < board.length; j++) {
          if (board[j].team_id === state.team.id) { self = board[j]; break; }
        }
      }
      var name = state.team.name;
      var headline;
      if (self && self.rank === 1) headline = name + ', you took 1st place!';
      else if (self && self.rank) headline = name + ', you finished #' + self.rank;
      else headline = name + ', that\'s a wrap';

      var lead = self
        ? 'You scored <strong>' + esc(String(self.score)) + ' points</strong> and got <strong>' + esc(String(self.correct_count)) + ' of ' + esc(String(state.total_questions)) + '</strong> answers right.'
        : 'The quiz is complete. Here are the final standings.';

      var previousY = window.scrollY;
      main.innerHTML =
        '<section class="play-card results-card' + (animate ? ' card-enter' : '') + '" aria-labelledby="results-title">' +
          '<span class="eyebrow">Final results</span>' +
          '<h1 id="results-title">' + esc(headline) + '</h1>' +
          '<p class="lead">' + lead + '</p>' +
          LQ.podiumHtml(board, state.total_questions) +
          (board.length
            ? '<h2 class="board-panel-title">Full leaderboard</h2>' +
              LQ.boardHtml(board, state.total_questions, { ariaLabel: 'Final leaderboard' }) +
              '<p class="tie-note">Ties are broken by the lowest total time on correct answers.</p>'
            : '') +
          '<div class="results-foot">' +
            '<p>Keep this page open for the final standings. Ready for another round?</p>' +
            '<button type="button" class="btn btn-secondary" data-action="new-lobby">' + icon('arrowRight', 17) + ' Join a new lobby</button>' +
          '</div>' +
        '</section>';

      var btn = main.querySelector('[data-action="new-lobby"]');
      if (btn) {
        btn.addEventListener('click', function () {
          LQ.clearTeamSession();
          LQ.go('#/join');
        });
      }
      if (animate) scrollTop();
      else try { window.scrollTo(0, previousY); } catch (err) { /* ignore */ }
    }

    /* ---------------------------- start ----------------------------- */

    viewKind = 'connecting';
    showConnectingCard('Connecting to your quiz…');
    refresh().then(function () {
      if (alive) schedulePoll();
    });

    /* --------------------------- cleanup ---------------------------- */

    return function cleanup() {
      alive = false;
      clearTimeout(pollTimer);
      stopTicker();
      if (channel) {
        try { LQ.sb.removeChannel(channel); } catch (err) { /* ignore */ }
        channel = null;
        channelCode = null;
      }
    };
  };
})();
