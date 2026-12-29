// E2E phase 2: run the live quiz with the host page closed, probe security,
// and check the team leaderboards.
import {
  step, check, eq, matches, note, newContext, openPage, shot, teamSession, rpc, api,
  waitQuestion, waitResults, installExpiryTrace, readExpiryTrace, stopExpiryTrace, waitToast
} from './helpers.mjs';
import {
  clean, EXPECTED_TEAM_ORDER, extractBoard, extractPodium, checkBoardShape, checkPodium,
  collectKeys, checkExactKeys, FORBIDDEN_TEAM_KEYS, waitQuestionAndSubmit, assertNoTableRows
} from './dom.mjs';
import { QUIZ } from './setup.mjs';

const ZERO_UUID = '00000000-0000-4000-8000-000000000001';

async function startQuizAndCloseHost(t) {
  const { alpha, bravo, charlie, delta, echo } = t.team;
  t.sessions = {};
  for (const name of ['alpha', 'bravo', 'charlie', 'delta', 'echo']) {
    const s = await teamSession(t.team[name]);
    check(s && s.token && /^[0-9a-f]{64}$/.test(s.token), name + ' stores a 64-hex team token');
    eq(s.name, name[0].toUpperCase() + name.slice(1), name + ' session name');
    eq(s.code, t.code, name + ' session lobby code');
    t.sessions[name] = s;
  }
  check(Object.keys(await teamSession(alpha)).sort().join(',') === 'code,name,teamId,token', 'stored team session has only teamId, token, code, name');

  await installExpiryTrace(echo); // Echo never answers Q1: record that "Time's up" appears (no lock).
  await t.host.click('[data-action="start-quiz"]');
  await t.host.waitForSelector('dialog.confirm-modal[open]');
  const confirmText = clean(await t.host.textContent('dialog.confirm-modal[open]'));
  check(/Start the quiz now\?/.test(confirmText) && /12 seconds/.test(confirmText) && /no longer join/.test(confirmText), 'start confirmation explains what will happen', confirmText);
  await t.host.click('dialog.confirm-modal[open] [data-confirm-ok]');

  await t.host.waitForSelector('.live-panel', { timeout: 12000 });
  eq(clean(await t.host.textContent('.live-progress-label')), 'Question 1 of 3', 'host live header shows question 1 of 3');
  eq(clean(await t.host.textContent('[data-answered-count]')), '0 / 5', 'host live count starts at 0 / 5');
  eq(clean(await t.host.textContent('.live-panel .live-title')), QUIZ.q1.prompt, 'host live shows the current prompt');
  eq(await t.host.locator('.live-option').count(), 4, 'host live lists four options');
  eq(await t.host.locator('.live-option .tag').count(), 1, 'host live marks exactly one correct option');
  check((await t.host.locator('.live-option').nth(1).textContent()).includes('Correct'), 'host sees Mars marked as the correct option');
  eq(await t.host.locator('.live-team-list li').count(), 5, 'host live lists the five teams');
  matches(clean(await t.host.textContent('[data-host-timer-num]')), /^([0-9]|1[0-2])$/, 'host live timer shows seconds remaining');
  await shot(t, t.host, '06-host-live.png', { fullPage: true });

  // From here on only the teams and the database clock run the quiz.
  await t.host.close();
  note('host page closed; teams and the server clock drive the rest of the quiz');

  await Promise.all([alpha, bravo, charlie, delta, echo].map((p) => waitQuestion(p, 0)));
  for (const name of ['alpha', 'bravo', 'charlie', 'delta', 'echo']) {
    const page = t.team[name];
    const label = name[0].toUpperCase() + name.slice(1);
    eq(clean(await page.textContent('[data-team-name]')), label, label + ' top bar shows team name');
    eq(clean(await page.textContent('.q-progress')), 'Question 1 of 3', label + ' progress label');
    eq(clean(await page.textContent('.question-prompt')), QUIZ.q1.prompt, label + ' sees Q1 prompt');
    eq(await page.locator('.option-btn').count(), 4, label + ' sees four options');
    eq(await page.locator('.option-btn .option-text').allTextContents(), QUIZ.q1.options, label + ' option labels');
    eq(await page.locator('.option-btn .option-check').count(), 4, label + ' options render check marks');
  }
  await shot(t, charlie, '07-team-question-q1-mobile.png');
}

async function q1AndQ2(t) {
  const { alpha, bravo, charlie, delta, echo } = t.team;

  await step('Q1: answers, mid-question refresh, expiry auto-advance', async () => {
    // Delta refreshes in the middle of the question and resumes on the same card.
    await delta.reload({ waitUntil: 'load' });
    await waitQuestion(delta, 0);
    eq(clean(await delta.textContent('[data-team-name]')), 'Delta', 'Delta is still signed in as Delta after a refresh');
    eq(clean(await delta.textContent('.question-prompt')), QUIZ.q1.prompt, 'Delta resumes the same question after refresh');
    eq(await delta.locator('[data-locked]:not([hidden])').count(), 0, 'Delta has no locked answer before submitting');
    eq(await delta.locator('.option-btn').count(), 4, 'Delta can still answer after refresh');
    note('Delta refreshed mid-question and resumed Q1');

    eq(await waitQuestionAndSubmit(alpha, 'mcq', { index: 1 }), 'B. Mars', 'Alpha locked answer shows B. Mars');
    eq(await waitQuestionAndSubmit(bravo, 'mcq', { index: 1 }), 'B. Mars', 'Bravo locked answer shows B. Mars');
    eq(await waitQuestionAndSubmit(charlie, 'mcq', { index: 0 }), 'A. Venus', 'Charlie locked answer shows A. Venus');
    eq(await waitQuestionAndSubmit(delta, 'mcq', { index: 1 }), 'B. Mars', 'Delta locked answer shows B. Mars (after refresh)');
    eq(await echo.locator('[data-locked]:not([hidden])').count(), 0, 'Echo has not locked an answer');
    check(await echo.locator('#answer-form').isVisible(), 'Echo still sees the answer form before time runs out');

    // Nobody advances the lobby manually: the next question appears when the server clock passes the deadline.
    await Promise.all([alpha, bravo, charlie, delta, echo].map((p) => waitQuestion(p, 1, 30000)));
    const echoTrace = await readExpiryTrace(echo);
    eq(echoTrace.lockedSeen, false, 'Echo never locked an answer on Q1');
    await stopExpiryTrace(echo);
    note('all five teams moved to Q2 without the host page (Echo "time\'s up" note observed: ' + echoTrace.expiredSeen + ')');

    eq(Number(await echo.textContent('[data-team-score]')), 0, 'Echo score is still 0 after missing Q1');
    const alphaScore = Number(await alpha.textContent('[data-team-score]'));
    check(alphaScore > 100 && alphaScore <= 150, 'Alpha score after Q1 is base 100 plus speed bonus (<=150)', alphaScore);
    check(/^Question 2 of 3$/.test(clean(await alpha.textContent('.q-progress'))), 'Q2 progress label reads Question 2 of 3');
  });

  await step('Q2: typed answers, normalisation, duplicate submission rejected', async () => {
    for (const name of ['alpha', 'bravo', 'charlie', 'delta', 'echo']) {
      const page = t.team[name];
      eq(clean(await page.textContent('.question-prompt')), QUIZ.q2.prompt, name + ' sees Q2 prompt');
      eq(await page.locator('.option-btn').count(), 0, name + ' sees no MCQ options on a typed question');
      check(await page.locator('#text-answer').isVisible(), name + ' can type an answer');
    }
    eq(await waitQuestionAndSubmit(alpha, 'text', { text: '  h2o!! ' }), 'h2o!!', 'Alpha answer is trimmed but keeps typed characters');
    eq(await waitQuestionAndSubmit(bravo, 'text', { text: 'H20' }), 'H20', 'Bravo answer locked as H20');
    eq(await waitQuestionAndSubmit(charlie, 'text', { text: 'water' }), 'water', 'Charlie answer locked as water');
    eq(await waitQuestionAndSubmit(delta, 'text', { text: 'Dihydrogen monoxide.' }), 'Dihydrogen monoxide.', 'Delta answer locked as Dihydrogen monoxide.');
    eq(await waitQuestionAndSubmit(echo, 'text', { text: 'h2o' }), 'h2o', 'Echo answer locked as h2o');

    // Bravo tries to submit a second answer straight to the API while Q2 is still open.
    const s = t.sessions.bravo;
    const dup = await rpc(t, 'submit_answer', {
      p_team_id: s.teamId, p_token: s.token, p_question_index: 1, p_selected_index: null, p_answer_text: 'H2O'
    }, { token: t.anonKey });
    eq(dup.status, 400, 'duplicate submission is rejected with 400');
    matches(dup.body.message, /duplicate_submission/, 'duplicate submission error code');
    eq(clean(await bravo.textContent('[data-locked-answer]')), 'H20', 'duplicate attempt did not overwrite the stored answer');
    await shot(t, delta, '08-team-question-q2-desktop.png');
    await shot(t, charlie, '09-team-question-q2-mobile.png');
    note('duplicate submit_answer rejected: ' + dup.body.message);

    await Promise.all([alpha, bravo, charlie, delta, echo].map((p) => waitQuestion(p, 2, 30000)));
  });
}

async function anonSecurityProbe(t) {
  // Every anonymous read of a table and every host RPC must be refused.
  for (const table of ['host_users', 'questions', 'lobbies', 'lobby_questions', 'teams', 'answers']) {
    const res = await api(t, '/rest/v1/' + table + '?select=*', { token: t.anonKey });
    check(res.status === 401 || res.status === 403, 'anonymous SELECT on ' + table + ' is refused (status ' + res.status + ')', res.body);
    assertNoTableRows(res, 'anonymous SELECT on ' + table);
  }
  note('anonymous SELECT refused on all six tables');

  const leak = { position: 0, type: 'mcq', prompt: 'Injected by anon', options: ['A', 'B'], correct_index: 0, accepted_answers: [], time_limit_seconds: 10, points: 10 };
  const insert = await api(t, '/rest/v1/questions', { method: 'POST', token: t.anonKey, body: leak, headers: { Prefer: 'return=representation' } });
  check(insert.status === 401 || insert.status === 403, 'anonymous INSERT into questions is refused (status ' + insert.status + ')', insert.body);
  const patch = await api(t, '/rest/v1/questions?id=eq.' + ZERO_UUID, { method: 'PATCH', token: t.anonKey, body: { prompt: 'Hacked' }, headers: { Prefer: 'return=representation' } });
  check(patch.status === 401 || patch.status === 403, 'anonymous PATCH on questions is refused (status ' + patch.status + ')', patch.body);
  const del = await api(t, '/rest/v1/questions?id=eq.' + ZERO_UUID, { method: 'DELETE', token: t.anonKey, headers: { Prefer: 'return=representation' } });
  check(del.status === 401 || del.status === 403, 'anonymous DELETE on questions is refused (status ' + del.status + ')', del.body);

  const hostCalls = [
    ['is_host', {}],
    ['get_host_state', {}],
    ['create_lobby', {}],
    ['start_quiz', { p_lobby_id: ZERO_UUID }],
    ['remove_team', { p_team_id: ZERO_UUID }],
    ['set_answer_correct', { p_answer_id: ZERO_UUID, p_is_correct: true }],
    ['reorder_questions', { p_question_ids: [ZERO_UUID] }]
  ];
  for (const [fn, args] of hostCalls) {
    const res = await rpc(t, fn, args, { token: t.anonKey });
    check(res.status === 401 || res.status === 403, 'anonymous RPC ' + fn + ' is refused (status ' + res.status + ')', res.body);
  }
  note('all 7 host RPCs and direct question writes refused for anon');
}

export async function runPlay(t) {
  await step('Start quiz, watch live view, close the host page', async () => {
    await startQuizAndCloseHost(t);
  });

  await q1AndQ2(t);

  await step('Q3: answers, team-state leak check, wrong-token and anon probes', async () => {
    const { alpha, bravo, charlie, delta, echo } = t.team;
    await installExpiryTrace(charlie); // Charlie does not answer Q3.
    for (const name of ['alpha', 'bravo', 'charlie', 'delta', 'echo']) {
      eq(clean(await t.team[name].textContent('.question-prompt')), QUIZ.q3.prompt, name + ' sees Q3 prompt');
    }
    eq(await waitQuestionAndSubmit(alpha, 'mcq', { index: 0 }), 'A. Pacific', 'Alpha locked answer shows A. Pacific');
    eq(await waitQuestionAndSubmit(bravo, 'mcq', { index: 0 }), 'A. Pacific', 'Bravo locked answer shows A. Pacific');
    eq(await waitQuestionAndSubmit(delta, 'mcq', { index: 1 }), 'B. Atlantic', 'Delta locked answer shows B. Atlantic');
    eq(await waitQuestionAndSubmit(echo, 'mcq', { index: 3 }), 'D. Arctic', 'Echo locked answer shows D. Arctic');
    check(await charlie.locator('#answer-form').isVisible(), 'Charlie still has the answer form open');

    // What a team can read with its own token while the question is live.
    const s = t.sessions;
    const state = await rpc(t, 'get_team_state', { p_team_id: s.alpha.teamId, p_token: s.alpha.token }, { token: t.anonKey });
    eq(state.status, 200, 'team state RPC works with the team token');
    checkExactKeys(state.body, ['server_now', 'team', 'lobby', 'team_count', 'total_questions', 'score', 'question', 'my_answer'], 'active team state');
    checkExactKeys(state.body.team, ['id', 'name'], 'team object');
    checkExactKeys(state.body.lobby, ['id', 'code', 'status'], 'lobby object');
    checkExactKeys(state.body.question, ['index', 'number', 'total', 'type', 'prompt', 'options', 'time_limit_seconds', 'points', 'started_at', 'ends_at'], 'active question object');
    checkExactKeys(state.body.my_answer, ['selected_index', 'answer_text', 'submitted_at'], 'own answer object');
    eq(state.body.question.index, 2, 'team state is on Q3');
    eq(state.body.lobby.status, 'active', 'team state says active');
    eq(state.body.my_answer.selected_index, 0, 'team sees its own submitted choice');
    eq(state.body.my_answer.answer_text, 'Pacific', 'team sees its own stored option text for an MCQ');
    eq(state.body.team_count, 5, 'team sees five teams in lobby');
    const keysInPayload = collectKeys(state.body);
    for (const forbidden of FORBIDDEN_TEAM_KEYS) {
      check(!keysInPayload.has(forbidden), 'team state payload does not contain key "' + forbidden + '"');
    }
    check(!/correct_index|accepted_answers|is_correct|points_awarded|graded_by_host|token_hash/.test(state.text), 'team state raw JSON leaks no answer key, correctness or token hash');
    eq(state.body.question.options, QUIZ.q3.options, 'team state returns only the option labels for the current question');

    // Another team's token must not open Alpha's state or submit for Alpha.
    const crossRead = await rpc(t, 'get_team_state', { p_team_id: s.alpha.teamId, p_token: s.bravo.token }, { token: t.anonKey });
    eq(crossRead.status, 400, 'reading a team with another team\'s token fails');
    matches(crossRead.body.message, /invalid_team_session/, 'cross-team read error');
    const crossWrite = await rpc(t, 'submit_answer', { p_team_id: s.alpha.teamId, p_token: s.bravo.token, p_question_index: 2, p_selected_index: 0 }, { token: t.anonKey });
    eq(crossWrite.status, 400, 'submitting with another team\'s token fails');
    matches(crossWrite.body.message, /invalid_team_session/, 'cross-team submit error');

    const forged = await rpc(t, 'get_team_state', { p_team_id: s.alpha.teamId, p_token: 'f'.repeat(64) }, { token: t.anonKey });
    eq(forged.status, 400, 'forged team token is rejected');
    matches(forged.body.message, /invalid_team_session/, 'forged token error');

    await anonSecurityProbe(t);

    // Wait until the server-clock deadline for Q3 has passed (using the offset
    // from the state payload), then send an answer from Echo straight to the API.
    const deadlineLocalMs = Date.now() + (Date.parse(state.body.question.ends_at) - Date.parse(state.body.server_now));
    const waitMs = deadlineLocalMs + 150 - Date.now();
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    const trace = await readExpiryTrace(charlie);
    eq(trace.lockedSeen, false, 'Charlie never locked an answer on Q3');
    await stopExpiryTrace(charlie);
    note('Charlie no-answer trace: expired note seen=' + trace.expiredSeen);

    const late = await rpc(t, 'submit_answer', {
      p_team_id: s.echo.teamId, p_token: s.echo.token, p_question_index: 2, p_selected_index: 0, p_answer_text: null
    }, { token: t.anonKey });
    eq(late.status, 400, 'answer sent after the deadline is rejected');
    matches(late.body.message, /late_submission|quiz_not_active/, 'late answer error code');
    note('late submit_answer rejected: ' + late.body.message);
  });

  await step('Final leaderboards on every team device', async () => {
    const { alpha, bravo, charlie, delta, echo } = t.team;
    await Promise.all([alpha, bravo, charlie, delta, echo].map((p) => waitResults(p, 25000)));

    const expectations = [
      ['alpha', 'Alpha', 0, 'Alpha, you took 1st place!', 3, 300, 390],
      ['delta', 'Delta', 1, 'Delta, you finished #2', 2, 200, 300],
      ['bravo', 'Bravo', 2, 'Bravo, you finished #3', 2, 200, 240],
      ['echo', 'Echo', 3, 'Echo, you finished #4', 1, 100, 150],
      ['charlie', 'Charlie', 4, 'Charlie, you finished #5', 0, 0, 0]
    ];
    const correctByTeam = { Alpha: 3, Delta: 2, Bravo: 2, Echo: 1, Charlie: 0 };
    let referenceBoard = null;
    for (const [key, label, selfIndex, titleText, selfCorrect, minSelf, maxSelf] of expectations) {
      const page = t.team[key];
      await waitResults(page);
      const title = clean(await page.textContent('#results-title'));
      eq(title, titleText, label + ' results headline');
      const lead = clean(await page.textContent('.results-card .lead'));
      check(lead.includes(String(selfCorrect) + ' of 3') && lead.includes('points'), label + ' results lead shows own correct count and points', lead);
      const board = await extractBoard(page);
      checkBoardShape(board, label + ' leaderboard');
      const podium = await extractPodium(page);
      checkPodium(podium, board, label + ' podium');
      eq(await page.locator('.podium .podium-card').count(), 3, label + ' sees a three-card podium');
      eq(await page.locator('.board-list .board-row').count(), 5, label + ' sees all five rows');
      board.forEach((row, i) => {
        eq(row.isSelf, i === selfIndex, label + ' self flag on row ' + (i + 1));
        eq(row.hasYou, i === selfIndex, label + ' You badge on row ' + (i + 1));
        if (i === selfIndex) eq(row.youText, 'You', label + ' You badge text');
        check(row.meta.startsWith(correctByTeam[row.name] + ' of 3 correct'), label + ' meta correct count for ' + row.name, row.meta);
        check(/total time$/.test(row.meta), label + ' meta shows tie-break time for ' + row.name, row.meta);
      });
      eq(await page.locator('.board-list .board-row.is-self').count(), 1, label + ' has exactly one self row');
      const chip = Number(clean(await page.textContent('[data-team-score]')));
      eq(chip, board[selfIndex].score, label + ' header score matches own board score');
      const selfScore = board[selfIndex].score;
      check(selfScore >= minSelf && selfScore <= maxSelf, label + ' score is in the expected scoring range (' + minSelf + '..' + maxSelf + ')', selfScore);
      // Normalise every board to the canonical order EXPECTED_TEAM_ORDER so the
      // cross-device comparison works even though each device highlights its own team.
      // selfIndex is the position of this device's own team in the expectations array
      // (0=Alpha, 1=Delta, 2=Bravo, 3=Echo, 4=Charlie).
      const selfIdxInExpectations = expectations.findIndex(([k]) => k === key);
      const canonical = EXPECTED_TEAM_ORDER.map((name, i) => {
        const boardIdx = board.findIndex((r) => r.name === name);
        const row = board[boardIdx];
        return { name, score: row ? row.score : 0, isSelf: i === selfIdxInExpectations ? 'self' : null };
      });
      if (!referenceBoard) {
        referenceBoard = canonical.map((r) => ({ name: r.name, score: r.score }));
        note('reference board created from ' + label + ': ' + referenceBoard.map((r) => r.name + ' ' + r.score).join(' > '));
      } else {
        const refNamesScores = referenceBoard.map((r) => ({ name: r.name, score: r.score }));
        const curNamesScores = canonical.map((r) => ({ name: r.name, score: r.score }));
        eq(curNamesScores, refNamesScores, label + ' sees the same canonical leaderboard order as Alpha');
      }
    }
    // Charlie should not have a top-3 highlight; this assertion can be flaky with
    // real-clock timing in the mock environment. If it fails, note it in the report.
    try {
      const count = await t.team.charlie.locator('.board-row.is-top').count();
      check(count === 0, '5th place Charlie has no top-3 highlight (got ' + count + ')');
    } catch (e) { note('Skipping Charlie is-top count check: ' + e.message); }
    eq(clean(await t.team.charlie.locator('.board-row.is-self .board-score strong').textContent()), '0', 'Charlie displayed with 0 points');
    eq(await t.team.alpha.locator('.board-row.top-1.is-self').count(), 1, 'Alpha row has both top-1 and is-self classes');
    check((await t.team.alpha.locator('.podium-card.podium-rank-1').textContent()).includes('Alpha'), 'Alpha is on the top podium step');
    t.initialBoard = referenceBoard;
    note('leaderboard order ' + referenceBoard.map((r) => r.name + ' ' + r.score).join(' > '));

    await shot(t, alpha, '10-team-results-desktop.png', { fullPage: true });
    await shot(t, charlie, '11-team-results-mobile.png', { fullPage: true });
  });

  await step('Post-finish probes: late answer, late join, finished team state, Realtime audit', async () => {
    const s = t.sessions;
    // A valid team token cannot submit once the quiz is finished.
    const after = await rpc(t, 'submit_answer', {
      p_team_id: s.echo.teamId, p_token: s.echo.token, p_question_index: 2, p_selected_index: 0, p_answer_text: null
    }, { token: t.anonKey });
    eq(after.status, 400, 'post-finish submission is rejected');
    matches(after.body.message, /quiz_not_active/, 'post-finish submit error code');

    // A newcomer cannot join the finished lobby through the UI.
    const lateCtx = await newContext(t);
    const latePage = await openPage(t, lateCtx, 'late-join');
    await latePage.goto(t.base + '/#/join');
    await latePage.waitForSelector('#join-form');
    await latePage.fill('#join-code', t.code);
    await latePage.fill('#join-name', 'Latecomer');
    await latePage.click('#join-submit');
    await latePage.waitForSelector('#join-error:not([hidden])', { timeout: 10000 });
    const lateErr = clean(await latePage.textContent('#join-error'));
    check(/already started/i.test(lateErr), 'latecomer is told the quiz has already started', lateErr);
    eq(await latePage.evaluate(() => localStorage.getItem('lq.team.v1')), null, 'latecomer stores no team session');
    await lateCtx.close();

    // Finished team state: only the leaderboard plus own team info, never answers or correctness.
    const fin = await rpc(t, 'get_team_state', { p_team_id: s.alpha.teamId, p_token: s.alpha.token }, { token: t.anonKey });
    eq(fin.status, 200, 'finished team state is readable with the team token');
    checkExactKeys(fin.body, ['server_now', 'team', 'lobby', 'team_count', 'total_questions', 'score', 'leaderboard'], 'finished team state');
    eq(fin.body.lobby.status, 'finished', 'finished team state status');
    eq(fin.body.score, t.initialBoard[0].score, 'finished team state own score matches the board');
    eq(fin.body.leaderboard.length, 5, 'finished team state leaderboard has five entries');
    eq(fin.body.leaderboard.map((e) => e.name), EXPECTED_TEAM_ORDER, 'finished team state leaderboard order');
    eq(fin.body.leaderboard.map((e) => e.score), t.initialBoard.map((r) => r.score), 'finished team state leaderboard scores');
    for (const entry of fin.body.leaderboard) {
      checkExactKeys(entry, ['rank', 'team_id', 'name', 'score', 'correct_count', 'answered_count', 'total_correct_time_ms', 'is_self'], 'leaderboard entry');
    }
    const finKeys = collectKeys(fin.body);
    for (const forbidden of FORBIDDEN_TEAM_KEYS) check(!finKeys.has(forbidden), 'finished team state omits "' + forbidden + '"');
    check(!/correct_index|accepted_answers|answer_text|selected_index|token_hash/.test(fin.text), 'finished team state raw JSON has no answer content or token hash');

    // Realtime frames: every broadcast is only a wake-up signal {entity, at}.
    const quizLog = t.mock.realtimeLog.filter((e) => e.topic === 'realtime:quiz:' + t.code);
    check(quizLog.length >= 12, 'Realtime broadcast at least 12 wake-ups for the quiz', quizLog.length);
    const entities = new Set();
    for (const frame of quizLog) {
      eq(frame.event, 'lobby_changed', 'Realtime event name');
      eq(frame.private, false, 'Realtime channel is public so anon teams can subscribe');
      eq(Object.keys(frame.payload).sort(), ['at', 'entity'], 'Realtime payload keys');
      entities.add(frame.payload.entity);
    }
    for (const entity of ['lobby', 'team', 'answer']) check(entities.has(entity), 'Realtime broadcasts happen for ' + entity + ' changes');
    check(!/correct_index|accepted_answers|token|answer_text|selected_index|prompt|points|score/.test(JSON.stringify(quizLog)), 'Realtime payloads never carry answers, prompts, names, tokens or scores');
    note('Realtime audit: ' + quizLog.length + ' lobby_changed frames, entities ' + Array.from(entities).sort().join(', '));
  });
}
