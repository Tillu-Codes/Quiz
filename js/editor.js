/* Live Quiz — host question editor dialog (add / edit) */
(function () {
  'use strict';

  var LQ = window.LQ;
  var esc = LQ.esc;
  var icon = LQ.icon;

  LQ.openQuestionEditor = function (opts) {
    opts = opts || {};
    var question = opts.question || null;
    var editing = Boolean(question);
    var onSave = opts.onSave;

    var initialType = question && question.type === 'descriptive' ? 'descriptive' : 'mcq';
    var initialTexts;
    if (question && question.type === 'mcq' && Array.isArray(question.options) && question.options.length >= 2) {
      initialTexts = question.options.slice();
    } else {
      initialTexts = ['', '', '', ''];
    }
    var optState = {
      texts: initialTexts,
      correctIndex: question && question.type === 'mcq' && typeof question.correct_index === 'number' ? question.correct_index : -1
    };
    var acceptedInitial = question && question.type === 'descriptive' && Array.isArray(question.accepted_answers)
      ? question.accepted_answers.join('\n')
      : '';

    var timeValue = question ? question.time_limit_seconds : 20;
    var pointsValue = question ? question.points : 100;

    var dlg = document.createElement('dialog');
    dlg.className = 'modal';
    dlg.setAttribute('aria-labelledby', 'question-editor-title');
    dlg.innerHTML =
      '<form class="modal-form" id="question-form" novalidate autocomplete="off">' +
        '<div class="modal-head">' +
          '<div>' +
            '<span class="eyebrow">' + (editing ? 'Edit question' : 'New question') + '</span>' +
            '<h2 class="modal-title" id="question-editor-title">' + (editing ? 'Edit question' : 'Add a question') + '</h2>' +
          '</div>' +
          '<button type="button" class="icon-btn modal-close" data-close aria-label="Close editor">' + icon('x', 20) + '</button>' +
        '</div>' +
        '<div class="modal-body">' +
          '<fieldset class="field">' +
            '<legend>Question type</legend>' +
            '<div class="type-switch">' +
              '<label class="type-option">' +
                '<input type="radio" name="q-type" value="mcq"' + (initialType === 'mcq' ? ' checked' : '') + '>' +
                '<span class="type-card"><strong>Multiple choice</strong><small>2–6 options, one correct</small></span>' +
              '</label>' +
              '<label class="type-option">' +
                '<input type="radio" name="q-type" value="descriptive"' + (initialType === 'descriptive' ? ' checked' : '') + '>' +
                '<span class="type-card"><strong>Typed answer</strong><small>Match a list of accepted answers</small></span>' +
              '</label>' +
            '</div>' +
          '</fieldset>' +
          '<div class="field">' +
            '<label for="q-prompt">Question</label>' +
            '<textarea class="input textarea" id="q-prompt" name="prompt" rows="3" maxlength="500" placeholder="e.g. Which planet is known as the Red Planet?" required>' + esc(question ? question.prompt : '') + '</textarea>' +
          '</div>' +
          '<div class="field-row">' +
            '<div class="field">' +
              '<label for="q-time">Time limit</label>' +
              '<div class="input-affix"><input class="input" id="q-time" name="time" type="number" inputmode="numeric" min="5" max="600" step="1" value="' + esc(String(timeValue)) + '" required><span>seconds</span></div>' +
            '</div>' +
            '<div class="field">' +
              '<label for="q-points">Points</label>' +
              '<div class="input-affix"><input class="input" id="q-points" name="points" type="number" inputmode="numeric" min="1" max="10000" step="1" value="' + esc(String(pointsValue)) + '" required><span>points</span></div>' +
            '</div>' +
          '</div>' +
          '<p class="field-hint">A correct answer earns the base points plus up to 50% extra for answering quickly. Wrong or missing answers score 0.</p>' +
          '<fieldset class="field" id="mcq-fields"' + (initialType === 'mcq' ? '' : ' hidden') + '>' +
            '<legend>Answer options</legend>' +
            '<p class="field-hint" style="margin-bottom:10px">Add 2–6 options and select the correct one.</p>' +
            '<div class="option-edit-list" id="option-edit-list"></div>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="add-option">' + icon('plus', 16) + ' Add option</button>' +
          '</fieldset>' +
          '<div class="field" id="desc-fields"' + (initialType === 'descriptive' ? '' : ' hidden') + '>' +
            '<label for="q-accepted">Accepted answers</label>' +
            '<textarea class="input textarea" id="q-accepted" name="accepted" rows="4" placeholder="One accepted answer per line">' + esc(acceptedInitial) + '</textarea>' +
            '<p class="field-hint">Put each accepted answer on its own line (up to 50). Matching ignores capitals, punctuation and extra spaces.</p>' +
          '</div>' +
          '<div class="form-error" id="q-error" role="alert" hidden></div>' +
        '</div>' +
        '<div class="modal-actions modal-actions-sticky">' +
          '<button type="button" class="btn btn-ghost" data-close>Cancel</button>' +
          '<button type="submit" class="btn btn-primary" id="q-save"><span data-save-label>' + (editing ? 'Save changes' : 'Add question') + '</span></button>' +
        '</div>' +
      '</form>';

    document.body.appendChild(dlg);

    var form = dlg.querySelector('#question-form');
    var promptInput = dlg.querySelector('#q-prompt');
    var timeInput = dlg.querySelector('#q-time');
    var pointsInput = dlg.querySelector('#q-points');
    var mcqFields = dlg.querySelector('#mcq-fields');
    var descFields = dlg.querySelector('#desc-fields');
    var list = dlg.querySelector('#option-edit-list');
    var addOptionBtn = dlg.querySelector('#add-option');
    var acceptedInput = dlg.querySelector('#q-accepted');
    var errorEl = dlg.querySelector('#q-error');
    var saveBtn = dlg.querySelector('#q-save');
    var saveLabel = dlg.querySelector('[data-save-label]');
    var saving = false;

    function showError(message) {
      errorEl.textContent = message;
      errorEl.hidden = false;
      try { errorEl.scrollIntoView({ block: 'nearest' }); } catch (err) { /* ignore */ }
    }
    function hideError() {
      errorEl.hidden = true;
      errorEl.textContent = '';
    }

    function currentType() {
      var checked = form.querySelector('input[name="q-type"]:checked');
      return checked ? checked.value : 'mcq';
    }

    function renderOptions(focusIndex) {
      list.innerHTML = optState.texts.map(function (text, i) {
        var letter = LQ.optionLetter(i);
        return '<div class="option-edit-row" data-index="' + i + '">' +
          '<span class="option-letter" aria-hidden="true">' + letter + '</span>' +
          '<input class="input" type="text" data-option-input maxlength="160" placeholder="Option ' + letter + '" aria-label="Option ' + letter + ' text" value="' + esc(text) + '" autocomplete="off">' +
          '<label class="correct-pick"><input type="radio" name="correct-option" value="' + i + '"' + (optState.correctIndex === i ? ' checked' : '') + ' aria-label="Mark option ' + letter + ' as correct"> Correct</label>' +
          '<button type="button" class="icon-btn option-remove" data-remove-option="' + i + '" aria-label="Remove option ' + letter + '" title="Remove option"' + (optState.texts.length <= 2 ? ' disabled' : '') + '>' + icon('x', 16) + '</button>' +
        '</div>';
      }).join('');
      addOptionBtn.hidden = optState.texts.length >= 6;
      if (focusIndex !== undefined && focusIndex !== null) {
        var inputs = list.querySelectorAll('[data-option-input]');
        if (inputs[focusIndex]) inputs[focusIndex].focus();
      }
    }

    function readOptions() {
      var rows = Array.prototype.slice.call(list.querySelectorAll('.option-edit-row'));
      var texts = [];
      var correct = -1;
      rows.forEach(function (row, i) {
        var input = row.querySelector('[data-option-input]');
        texts.push(input ? input.value : '');
        var radio = row.querySelector('input[type="radio"]');
        if (radio && radio.checked) correct = i;
      });
      optState = { texts: texts, correctIndex: correct };
    }

    function syncTypeFields() {
      var type = currentType();
      mcqFields.hidden = type !== 'mcq';
      descFields.hidden = type !== 'descriptive';
      hideError();
    }

    Array.prototype.forEach.call(form.querySelectorAll('input[name="q-type"]'), function (radio) {
      radio.addEventListener('change', syncTypeFields);
    });

    list.addEventListener('input', function () { readOptions(); hideError(); });
    list.addEventListener('change', function () { readOptions(); hideError(); });
    list.addEventListener('click', function (ev) {
      var btn = ev.target.closest ? ev.target.closest('[data-remove-option]') : null;
      if (!btn || btn.disabled) return;
      readOptions();
      if (optState.texts.length <= 2) return;
      var idx = Number(btn.getAttribute('data-remove-option'));
      optState.texts.splice(idx, 1);
      if (optState.correctIndex === idx) optState.correctIndex = -1;
      else if (optState.correctIndex > idx) optState.correctIndex -= 1;
      renderOptions(Math.min(idx, optState.texts.length - 1));
      hideError();
    });

    addOptionBtn.addEventListener('click', function () {
      readOptions();
      if (optState.texts.length >= 6) return;
      optState.texts.push('');
      renderOptions(optState.texts.length - 1);
      hideError();
    });

    [promptInput, timeInput, pointsInput, acceptedInput].forEach(function (el) {
      el.addEventListener('input', hideError);
    });

    function buildPayload() {
      var type = currentType();
      var prompt = promptInput.value.trim();
      if (!prompt) return { error: 'Add the question text.' };
      if (prompt.length > 500) return { error: 'Keep the question to 500 characters or fewer.' };

      var timeRaw = String(timeInput.value).trim();
      var pointsRaw = String(pointsInput.value).trim();
      if (!/^\d+$/.test(timeRaw) || Number(timeRaw) < 5 || Number(timeRaw) > 600) {
        return { error: 'Time limit must be a whole number from 5 to 600 seconds.' };
      }
      if (!/^\d+$/.test(pointsRaw) || Number(pointsRaw) < 1 || Number(pointsRaw) > 10000) {
        return { error: 'Points must be a whole number from 1 to 10,000.' };
      }
      var time = Number(timeRaw);
      var points = Number(pointsRaw);

      if (type === 'mcq') {
        readOptions();
        var texts = optState.texts.map(function (t) { return t.replace(/\s+/g, ' ').trim(); });
        if (texts.length < 2 || texts.length > 6) return { error: 'Multiple choice questions need 2–6 options.' };
        if (texts.some(function (t) { return !t; })) return { error: 'Fill in every option, or remove the options you do not need.' };
        if (texts.some(function (t) { return t.length > 160; })) return { error: 'Keep each option to 160 characters or fewer.' };
        var seen = {};
        for (var i = 0; i < texts.length; i++) {
          var norm = LQ.normalizeText(texts[i]);
          if (!norm) return { error: 'Each option needs at least one letter or number.' };
          if (seen[norm]) return { error: 'Options must be different from each other.' };
          seen[norm] = true;
        }
        if (optState.correctIndex < 0 || optState.correctIndex >= texts.length) {
          return { error: 'Select the radio button next to the correct option.' };
        }
        return {
          payload: {
            type: 'mcq',
            prompt: prompt,
            options: texts,
            correct_index: optState.correctIndex,
            accepted_answers: [],
            time_limit_seconds: time,
            points: points
          }
        };
      }

      var lines = acceptedInput.value.split(/\r?\n/).map(function (line) {
        return line.replace(/\s+/g, ' ').trim();
      }).filter(Boolean);
      if (lines.length < 1) return { error: 'Add at least one accepted answer.' };
      if (lines.length > 50) return { error: 'Add no more than 50 accepted answers.' };
      var seenAcc = {};
      var accepted = [];
      for (var j = 0; j < lines.length; j++) {
        if (lines[j].length > 120) return { error: 'Keep each accepted answer to 120 characters or fewer.' };
        var n = LQ.normalizeText(lines[j]);
        if (!n) return { error: 'Each accepted answer needs at least one letter or number.' };
        if (!seenAcc[n]) { seenAcc[n] = true; accepted.push(lines[j]); }
      }
      return {
        payload: {
          type: 'descriptive',
          prompt: prompt,
          options: [],
          correct_index: null,
          accepted_answers: accepted,
          time_limit_seconds: time,
          points: points
        }
      };
    }

    function closeDialog() {
      if (dlg.open) dlg.close();
      else if (dlg.parentNode) dlg.parentNode.removeChild(dlg);
    }

    Array.prototype.forEach.call(dlg.querySelectorAll('[data-close]'), function (btn) {
      btn.addEventListener('click', closeDialog);
    });
    dlg.addEventListener('cancel', function (ev) {
      if (saving) ev.preventDefault();
    });
    dlg.addEventListener('click', function (ev) {
      if (ev.target === dlg && !saving) closeDialog();
    });
    dlg.addEventListener('close', function () {
      if (dlg.parentNode) dlg.parentNode.removeChild(dlg);
    });

    form.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      if (saving) return;
      hideError();
      var built = buildPayload();
      if (built.error) {
        showError(built.error);
        return;
      }
      saving = true;
      saveBtn.disabled = true;
      saveLabel.textContent = 'Saving…';
      try {
        await onSave(built.payload);
        closeDialog();
      } catch (err) {
        saving = false;
        saveBtn.disabled = false;
        saveLabel.textContent = editing ? 'Save changes' : 'Add question';
        showError(LQ.friendlyError(err));
      }
    });

    renderOptions();
    LQ.registerDialog(dlg);
    dlg.showModal();
    promptInput.focus();
  };
})();
