// SQL / database test suite. Runs the real supabase/schema.sql in PGlite
// (PostgreSQL compiled to WebAssembly) and checks game rules, scoring,
// permissions, snapshot isolation and the data sent over Realtime.
import { createDb, asRole, expectError, seedHost, hostRpc, teamRpc, seedQuestion, HOST_ID, OTHER_USER_ID, HOST_EMAIL } from './db.mjs';

/* ------------------------------ tiny runner ------------------------------ */

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

async function main() {
  let passed = 0;
  const failures = [];
  for (const t of tests) {
    const started = Date.now();
    try {
      await t.fn();
      passed += 1;
      console.log('  ok   ' + t.name + ' (' + (Date.now() - started) + 'ms)');
    } catch (err) {
      failures.push({ name: t.name, err });
      console.log('  FAIL ' + t.name);
      console.log('       ' + String((err && err.stack) || err).split('\n').slice(0, 6).join('\n       '));
    }
  }
  console.log('\n' + passed + ' passed, ' + failures.length + ' failed, ' + tests.length + ' total');
  if (failures.length) process.exitCode = 1;
  return failures.length;
}

/* ------------------------------- assertions ------------------------------ */

function ok(value, message) {
  if (!value) throw new Error('Assertion failed: ' + (message || 'expected truthy value'));
}
function eq(actual, expected, message) {
  if (actual !== expected) {
    throw new Error((message || 'Values differ') + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
}
function deepEq(actual, expected, message) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error((message || 'Values differ') + ':\n  expected ' + b + '\n  actual   ' + a);
}
function keysAre(obj, expectedKeys, message) {
  const actual = Object.keys(obj || {}).sort();
  const expected = expectedKeys.slice().sort();
  deepEq(actual, expected, message || 'Unexpected object keys');
}

/* --------------------------------- fixtures ------------------------------- */

async function fresh() {
  const db = await createDb();
  await seedHost(db);
  return db;
}

async function freshWithOtherUser(db) {
  await db.query('insert into auth.users (id, email, password) values ($1, $2, $3) on conflict (id) do nothing', [OTHER_USER_ID, 'other@example.com', 'other-pass']);
  return OTHER_USER_ID;
}

const QUESTIONS = [
  { position: 0, type: 'mcq', prompt: 'Which planet is known as the Red Planet?', options: ['Venus', 'Mars', 'Jupiter', 'Mercury'], correct_index: 1, time_limit_seconds: 10, points: 100 },
  { position: 1, type: 'descriptive', prompt: 'What is the chemical symbol for water?', options: [], accepted_answers: ['H2O', 'dihydrogen monoxide'], correct_index: null, time_limit_seconds: 10, points: 100 },
  { position: 2, type: 'mcq', prompt: 'Which ocean is the largest?', options: ['Pacific', 'Atlantic', 'Indian', 'Arctic'], correct_index: 0, time_limit_seconds: 10, points: 60 },
];

async function seedQuiz(db, overrides = {}) {
  const list = overrides.questions || QUESTIONS;
  const results = [];
  for (const q of list) results.push(await seedQuestion(db, q));
  return results;
}

async function createAndJoin(db, names, { devicePrefix = 'device', lobby } = {}) {
  const l = lobby || await hostRpc(db, 'create_lobby');
  const teams = {};
  for (let i = 0; i < names.length; i++) {
    const j = await teamRpc(db, 'join_lobby', { p_code: l.code, p_team_name: names[i], p_device_id: devicePrefix + '-' + String(i).padStart(6, '0') });
    teams[names[i]] = j;
  }
  return { lobby: l, teams };
}

async function setupStarted(db, { questions = QUESTIONS, names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'], lobby } = {}) {
  await seedQuiz(db, { questions });
  const made = await createAndJoin(db, names, { lobby });
  const started = await hostRpc(db, 'start_quiz', { p_lobby_id: made.lobby.id });
  return { ...made, started };
}

// Move the lobby clock relative to now(). Milliseconds, server-side time.
async function setClock(db, lobbyId, startedAgoMs, endsInMs) {
  await db.query(
    `update public.lobbies
        set question_started_at = now() - ($2::double precision * interval '1 millisecond'),
            question_ends_at = now() + ($3::double precision * interval '1 millisecond')
      where id = $1`,
    [lobbyId, startedAgoMs, endsInMs]
  );
}

async function lobbyRow(db, lobbyId) {
  return (await db.query('select * from public.lobbies where id = $1', [lobbyId])).rows[0];
}

async function submit(db, team, index, payload) {
  return teamRpc(db, 'submit_answer', { p_team_id: team.team_id, p_token: team.token, p_question_index: index, ...payload });
}

function expectedPoints(base, timeLeftMs, limitMs, correct) {
  if (!correct) return 0;
  return base + Math.floor(base * 0.5 * timeLeftMs / limitMs);
}

/* ========================================================================== */
/* 1. Answer normalization + question bank validation                         */
/* ========================================================================== */

test('normalizes typed answers: case, punctuation, typographic marks, extra spaces', async () => {
  const db = await fresh();
  try {
    const norm = async (text) => (await db.query('select public._normalize_answer($1) as n', [text])).rows[0].n;
    eq(await norm('  Héllo,   WORLD!! '), 'héllo world');
    eq(await norm('Dihydrogen   MONOXIDE.'), 'dihydrogen monoxide');
    eq(await norm('“It’s” — fine…'), 'its fine');
    eq(await norm('C++'), 'c');
    eq(await norm('...!!!'), '');
    eq(await norm(null), '');
    // Spaces between words stay meaningful (no fuzzy matching).
    ok((await norm('new york')) !== (await norm('newyork')));
  } finally { await db.close(); }
});

test('question trigger validates, trims and dedupes MCQ questions', async () => {
  const db = await fresh();
  try {
    const insert = (fields) => asRole(db, 'authenticated', HOST_ID, () => db.query(
      `insert into public.questions (position, type, prompt, options, correct_index, accepted_answers, time_limit_seconds, points)
       values ($1, $2, $3, $4::jsonb, $5, $6::text[], $7, $8) returning *`,
      [fields.position ?? 0, fields.type ?? 'mcq', fields.prompt ?? 'Q', JSON.stringify(fields.options ?? ['Yes', 'No']), fields.correct_index === undefined ? 0 : fields.correct_index, fields.accepted_answers ?? [], 'time_limit_seconds' in fields ? fields.time_limit_seconds : 10, 'points' in fields ? fields.points : 100]
    ));
    const row = (await insert({
      prompt: '  Capital of France?  ',
      options: ['  Paris ', 'Lyon', '  New   York  ', 'Marseille'],
      correct_index: 0,
      accepted_answers: ['ignored for mcq'],
    })).rows[0];
    eq(row.prompt, 'Capital of France?');
    deepEq(row.options, ['Paris', 'Lyon', 'New York', 'Marseille'], 'options trimmed/collapsed, stored as given');
    deepEq(row.accepted_answers, [], 'MCQ clears accepted_answers');
    eq(row.time_limit_seconds, 10);

    const bad = async (fields, pattern) => expectError(insert(fields), pattern);
    await bad({ prompt: '' }, /invalid_question: the question must be/i);
    await bad({ prompt: 'x'.repeat(501) }, /invalid_question: the question must be/i);
    await bad({ time_limit_seconds: 4 }, /time limit must be 5-600/i);
    await bad({ time_limit_seconds: 601 }, /time limit must be 5-600/i);
    await bad({ time_limit_seconds: null }, /time limit must be 5-600/i);
    await bad({ points: 0 }, /points must be 1-10000/i);
    await bad({ points: 10001 }, /points must be 1-10000/i);
    await bad({ type: 'essay' }, /type must be descriptive or mcq/i);
    await bad({ options: ['Only one'] }, /needs 2-6 options/i);
    await bad({ options: ['1', '2', '3', '4', '5', '6', '7'] }, /needs 2-6 options/i);
    await bad({ options: ['Yes', ' yes! '], correct_index: 0 }, /options must be different/i);
    await bad({ options: ['...', 'No'], correct_index: 0 }, /needs? some letters or numbers/i);
    await bad({ options: ['', 'No'], correct_index: 0 }, /each option must be 1-160/i);
    await bad({ options: ['ok', 'x'.repeat(161)], correct_index: 0 }, /each option must be 1-160/i);
    await bad({ correct_index: 2 }, /mark which option is correct/i);
    await bad({ correct_index: null }, /mark which option is correct/i);
    await bad({ correct_index: -1 }, /mark which option is correct/i);
  } finally { await db.close(); }
});

test('question trigger validates, trims and dedupes descriptive questions', async () => {
  const db = await fresh();
  try {
    const insert = (fields) => asRole(db, 'authenticated', HOST_ID, () => db.query(
      `insert into public.questions (position, type, prompt, options, correct_index, accepted_answers, time_limit_seconds, points)
       values ($1, 'descriptive', $2, $3::jsonb, $4, $5::text[], $6, $7) returning *`,
      [fields.position ?? 0, fields.prompt ?? 'Q', JSON.stringify(fields.options ?? ['junk']), fields.correct_index === undefined ? 3 : fields.correct_index, fields.accepted_answers, fields.time_limit_seconds ?? 10, fields.points ?? 100]
    ));
    const row = (await insert({
      prompt: 'Chemical symbol for water?',
      accepted_answers: ['  H2O ', 'h2o!', 'Dihydrogen   monoxide', 'H2O'],
    })).rows[0];
    deepEq(row.accepted_answers, ['H2O', 'Dihydrogen monoxide'], 'trimmed, collapsed, deduped by normalized form');
    eq(row.correct_index, null, 'descriptive clears correct_index');
    deepEq(row.options, [], 'descriptive clears options');

    const bad = async (fields, pattern) => expectError(insert(fields), pattern);
    await bad({ accepted_answers: [] }, /add 1-50 accepted answers/i);
    await bad({ accepted_answers: null }, /add 1-50 accepted answers/i);
    await bad({ accepted_answers: Array.from({ length: 51 }, (_, i) => 'answer ' + i) }, /add 1-50 accepted answers/i);
    await bad({ accepted_answers: ['ok', '   '] }, /accepted answers must be 1-120/i);
    await bad({ accepted_answers: ['x'.repeat(121)] }, /accepted answers must be 1-120/i);
    await bad({ accepted_answers: ['!!!'] }, /needs? some letters or numbers/i);
  } finally { await db.close(); }
});

test('question positions: null position appends, update re-trims and bumps updated_at', async () => {
  const db = await fresh();
  try {
    const run = (sql, params) => asRole(db, 'authenticated', HOST_ID, () => db.query(sql, params));
    const a = (await run(`insert into public.questions (position, type, prompt, options, correct_index, time_limit_seconds, points) values (null, 'mcq', 'One', '["A","B"]'::jsonb, 0, 10, 10) returning *`)).rows[0];
    const b = (await run(`insert into public.questions (position, type, prompt, options, correct_index, time_limit_seconds, points) values (null, 'mcq', 'Two', '["A","B"]'::jsonb, 0, 10, 10) returning *`)).rows[0];
    eq(a.position, 0);
    eq(b.position, 1);
    const oldUpdated = a.updated_at.getTime();
    await new Promise((r) => setTimeout(r, 15));
    const upd = (await run(`update public.questions set prompt = '  One (edited)  ' where id = $1 returning *`, [a.id])).rows[0];
    eq(upd.prompt, 'One (edited)');
    ok(upd.updated_at.getTime() > oldUpdated, 'updated_at should move forward');
    await expectError(run(`update public.questions set points = 0 where id = $1`, [a.id]), /points must be 1-10000/i);
  } finally { await db.close(); }
});

test('reorder_questions: atomic reorder, mismatch rejection, host only', async () => {
  const db = await fresh();
  try {
    const qs = await seedQuiz(db, { questions: QUESTIONS.slice(0, 3) });
    const ids = qs.map((q) => q.id);
    const wanted = [ids[2], ids[0], ids[1]];
    await hostRpc(db, 'reorder_questions', { p_question_ids: wanted });
    const after = (await db.query('select id, position from public.questions order by position asc')).rows;
    deepEq(after.map((r) => r.id), wanted);
    deepEq(after.map((r) => r.position), [0, 1, 2]);

    await expectError(hostRpc(db, 'reorder_questions', { p_question_ids: [ids[0], ids[1]] }), /question_list_mismatch/);
    await expectError(hostRpc(db, 'reorder_questions', { p_question_ids: [ids[0], ids[0], ids[1]] }), /question_list_mismatch/);
    await expectError(hostRpc(db, 'reorder_questions', { p_question_ids: [ids[0], ids[1], '99999999-9999-4999-8999-999999999999'] }), /question_list_mismatch/);
    await expectError(hostRpc(db, 'reorder_questions', { p_question_ids: [] }), /question_list_mismatch/);

    const other = await freshWithOtherUser(db);
    await expectError(hostRpc(db, 'reorder_questions', { p_question_ids: ids }, other), /not_host/);
    await expectError(teamRpc(db, 'reorder_questions', { p_question_ids: ids }), /permission denied/i);
  } finally { await db.close(); }
});

/* ========================================================================== */
/* 2. Lobby lifecycle + joining                                               */
/* ========================================================================== */

test('create_lobby: host only, needs questions, one open lobby at a time, code format', async () => {
  const db = await fresh();
  try {
    const other = await freshWithOtherUser(db);
    await expectError(teamRpc(db, 'create_lobby'), /permission denied/i);
    await expectError(hostRpc(db, 'create_lobby', {}, other), /not_host/);
    await expectError(hostRpc(db, 'create_lobby'), /no_questions/);

    await seedQuiz(db, { questions: QUESTIONS.slice(0, 1) });
    const lobby = await hostRpc(db, 'create_lobby');
    eq(lobby.status, 'waiting');
    ok(/^[A-Z2-9]{6}$/.test(lobby.code), 'code format: ' + lobby.code);
    ok(!/[01IO]/.test(lobby.code), 'no ambiguous characters');
    keysAre(lobby, ['id', 'code', 'status', 'created_at']);
    await expectError(hostRpc(db, 'create_lobby'), /lobby_already_open/);

    // The partial unique index is the database-level guarantee.
    await expectError(
      db.query(`insert into public.lobbies (code) values ('ABCDEF')`),
      /duplicate key|unique/i
    );
  } finally { await db.close(); }
});

test('join_lobby: validates code, device and name; normalizes input', async () => {
  const db = await fresh();
  try {
    await seedQuiz(db, { questions: QUESTIONS.slice(0, 1) });
    const lobby = await hostRpc(db, 'create_lobby');
    const join = (code, name, device) => teamRpc(db, 'join_lobby', { p_code: code, p_team_name: name, p_device_id: device });

    await expectError(join('ZZZZZZ', 'Alpha', 'device-000001'), /lobby_not_found/);
    await expectError(join('ABC', 'Alpha', 'device-000001'), /lobby_not_found/);
    await expectError(join('', 'Alpha', 'device-000001'), /lobby_not_found/);
    await expectError(join(lobby.code, 'Alpha', 'short'), /invalid_device/);
    await expectError(join(lobby.code, 'Alpha', 'd'.repeat(129)), /invalid_device/);
    await expectError(join(lobby.code, 'Alpha', null), /invalid_device/);
    await expectError(join(lobby.code, 'A', 'device-000001'), /invalid_team_name/);
    await expectError(join(lobby.code, '   ', 'device-000001'), /invalid_team_name/);
    await expectError(join(lobby.code, 'x'.repeat(31), 'device-000001'), /invalid_team_name/);
    await expectError(join(lobby.code, 'Bad\u0007Name', 'device-000001'), /invalid_team_name/);
    await expectError(join(lobby.code, null, 'device-000001'), /invalid_team_name/);

    // Lowercase code + untidy name are accepted and cleaned.
    const first = await join('  ' + lobby.code.toLowerCase() + ' ', '   The   Bright     Side  ', 'device-000001');
    keysAre(first, ['team_id', 'token', 'team_name', 'lobby_id', 'lobby_code']);
    eq(first.team_name, 'The Bright Side');
    eq(first.lobby_code, lobby.code);
    eq(first.lobby_id, lobby.id);
    ok(/^[0-9a-f]{64}$/.test(first.token), 'token is 64 hex chars');

    // Only the SHA-256 hash of the token is stored, never the token itself.
    const stored = (await db.query('select * from public.teams where id = $1', [first.team_id])).rows[0];
    ok(stored.token_hash instanceof Uint8Array, 'token_hash is bytea');
    eq(stored.token_hash.length, 32);
    ok(JSON.stringify(stored).indexOf(first.token) === -1, 'raw token must not be stored');
    const hashHex = (await db.query(`select encode(sha256(convert_to($1, 'UTF8')), 'hex') as h`, [first.token])).rows[0].h;
    eq(Buffer.from(stored.token_hash).toString('hex'), hashHex);

    // Duplicate names are case/space-insensitive; duplicate devices are rejected.
    await expectError(join(lobby.code, 'the bright side', 'device-000002'), /team_name_taken/);
    await expectError(join(lobby.code, '  THE   BRIGHT SIDE ', 'device-000002'), /team_name_taken/);
    await expectError(join(lobby.code, 'Another Name', 'device-000001'), /device_already_joined/);

    // A different lobby (after this quiz finishes) accepts the same name/device again.
    const second = await join(lobby.code, 'Second Team', 'device-000002');
    ok(second.team_id !== first.team_id);

    // Token is random per team.
    const third = await join(lobby.code, 'Third Team', 'device-000003');
    ok(third.token !== first.token && third.token !== second.token, 'tokens must be unique');
  } finally { await db.close(); }
});

test('start_quiz: host only, needs questions and teams, freezes snapshot, locks lobby', async () => {
  const db = await fresh();
  try {
    const other = await freshWithOtherUser(db);
    await seedQuiz(db, { questions: QUESTIONS });
    const lobby = await hostRpc(db, 'create_lobby');
    const team = await teamRpc(db, 'join_lobby', { p_code: lobby.code, p_team_name: 'Alpha', p_device_id: 'device-000001' });

    await expectError(teamRpc(db, 'start_quiz', { p_lobby_id: lobby.id }), /permission denied/i);
    await expectError(hostRpc(db, 'start_quiz', { p_lobby_id: lobby.id }, other), /not_host/);
    await expectError(hostRpc(db, 'start_quiz', { p_lobby_id: '99999999-9999-4999-8999-999999999999' }), /lobby_not_found/);

    // No teams yet.
    const db2 = await fresh();
    try {
      await seedQuiz(db2, { questions: QUESTIONS.slice(0, 1) });
      const l2 = await hostRpc(db2, 'create_lobby');
      await expectError(hostRpc(db2, 'start_quiz', { p_lobby_id: l2.id }), /no_teams/);
      await teamRpc(db2, 'join_lobby', { p_code: l2.code, p_team_name: 'Alpha', p_device_id: 'device-000001' });
      await db2.query('delete from public.questions');
      await expectError(hostRpc(db2, 'start_quiz', { p_lobby_id: l2.id }), /no_questions/);
    } finally { await db2.close(); }

    const res = await hostRpc(db, 'start_quiz', { p_lobby_id: lobby.id });
    keysAre(res, ['lobby_id', 'status', 'question_started_at', 'question_ends_at', 'server_now']);
    eq(res.status, 'active');
    eq(res.lobby_id, lobby.id);
    const startedMs = Date.parse(res.question_started_at);
    const endsMs = Date.parse(res.question_ends_at);
    eq(endsMs - startedMs, 10 * 1000, 'first question lasts its time limit');

    const row = await lobbyRow(db, lobby.id);
    eq(row.status, 'active');
    eq(row.current_index, 0);
    eq(row.started_at.getTime(), new Date(res.question_started_at).getTime());

    const snap = (await db.query('select * from public.lobby_questions where lobby_id = $1 order by question_index', [lobby.id])).rows;
    eq(snap.length, 3);
    deepEq(snap.map((s) => s.question_index), [0, 1, 2]);
    deepEq(snap.map((s) => s.prompt), QUESTIONS.map((q) => q.prompt));
    deepEq(snap.map((s) => s.type), ['mcq', 'descriptive', 'mcq']);
    deepEq(snap[0].options, QUESTIONS[0].options);
    deepEq(snap[1].accepted_answers, QUESTIONS[1].accepted_answers);
    eq(snap[0].correct_index, 1);
    eq(snap[1].correct_index, null);
    eq(snap[2].points, 60);

    // Starting again or joining after start is refused.
    await expectError(hostRpc(db, 'start_quiz', { p_lobby_id: lobby.id }), /lobby_not_waiting/);
    await expectError(teamRpc(db, 'join_lobby', { p_code: lobby.code, p_team_name: 'Latecomer', p_device_id: 'device-000099' }), /lobby_not_open/);
    // One open lobby at a time still holds while active.
    await expectError(hostRpc(db, 'create_lobby'), /lobby_already_open/);

    // Existing team session still works.
    const st = await teamRpc(db, 'get_team_state', { p_team_id: team.team_id, p_token: team.token });
    eq(st.lobby.status, 'active');
    eq(st.question.index, 0);
  } finally { await db.close(); }
});

test('remove_team: only while waiting, frees the name and device, kills the session', async () => {
  const db = await fresh();
  try {
    const other = await freshWithOtherUser(db);
    await seedQuiz(db, { questions: QUESTIONS.slice(0, 1) });
    const lobby = await hostRpc(db, 'create_lobby');
    const alpha = await teamRpc(db, 'join_lobby', { p_code: lobby.code, p_team_name: 'Alpha', p_device_id: 'device-000001' });
    const bravo = await teamRpc(db, 'join_lobby', { p_code: lobby.code, p_team_name: 'Bravo', p_device_id: 'device-000002' });

    await expectError(teamRpc(db, 'remove_team', { p_team_id: alpha.team_id }), /permission denied/i);
    await expectError(hostRpc(db, 'remove_team', { p_team_id: alpha.team_id }, other), /not_host/);
    await expectError(hostRpc(db, 'remove_team', { p_team_id: '99999999-9999-4999-8999-999999999999' }), /team_not_found/);

    const removed = await hostRpc(db, 'remove_team', { p_team_id: alpha.team_id });
    ok(removed === '' || removed === null || removed === undefined, 'void function returns nothing, got ' + JSON.stringify(removed));
    await expectError(teamRpc(db, 'get_team_state', { p_team_id: alpha.team_id, p_token: alpha.token }), /invalid_team_session/);

    // Same name and device can join again now that the team is gone.
    const again = await teamRpc(db, 'join_lobby', { p_code: lobby.code, p_team_name: 'Alpha', p_device_id: 'device-000001' });
    eq(again.team_name, 'Alpha');

    // Not allowed once the quiz is active.
    await hostRpc(db, 'start_quiz', { p_lobby_id: lobby.id });
    await expectError(hostRpc(db, 'remove_team', { p_team_id: bravo.team_id }), /lobby_not_waiting/);
    ok((await db.query('select 1 from public.teams where id = $1', [bravo.team_id])).rows.length === 1);
  } finally { await db.close(); }
});

/* ========================================================================== */
/* 3. Snapshot isolation                                                      */
/* ========================================================================== */

test('editing or deleting the question bank after start never changes the running quiz', async () => {
  const db = await fresh();
  try {
    const bank = await seedQuiz(db, { questions: QUESTIONS });
    const { lobby, teams } = await createAndJoin(db, ['Alpha', 'Bravo']);
    await hostRpc(db, 'start_quiz', { p_lobby_id: lobby.id });
    const before = (await db.query('select * from public.lobby_questions where lobby_id = $1 order by question_index', [lobby.id])).rows;

    // Host edits the bank mid-quiz: change prompt/options/points, delete one, add one.
    await asRole(db, 'authenticated', HOST_ID, async () => {
      await db.query(`update public.questions set prompt = 'CHANGED', options = '["A","B"]'::jsonb, correct_index = 0, points = 999, time_limit_seconds = 600 where id = $1`, [bank[0].id]);
      await db.query('delete from public.questions where id = $1', [bank[1].id]);
      await db.query(`insert into public.questions (position, type, prompt, options, correct_index, time_limit_seconds, points) values (5, 'mcq', 'NEW', '["A","B"]'::jsonb, 0, 5, 5)`);
    });

    const after = (await db.query('select * from public.lobby_questions where lobby_id = $1 order by question_index', [lobby.id])).rows;
    deepEq(after.map((r) => r.prompt), before.map((r) => r.prompt));
    deepEq(after[0].options, QUESTIONS[0].options);
    eq(after[0].points, 100);
    eq(after[0].time_limit_seconds, 10);
    eq(after.length, 3);

    // Playing uses the frozen copy: both teams answer "Mars" (index 1) correctly on the old options.
    await setClock(db, lobby.id, 1000, 9000);
    await submit(db, teams.Alpha, 0, { p_selected_index: 1 });
    await submit(db, teams.Bravo, 0, { p_selected_index: 1 });
    const state = await teamRpc(db, 'get_team_state', { p_team_id: teams.Alpha.team_id, p_token: teams.Alpha.token });
    eq(state.question.prompt, QUESTIONS[0].prompt);
    deepEq(state.question.options, QUESTIONS[0].options);
    eq(state.question.points, 100);
    eq(state.question.type, 'mcq');

    // Jump to the end; results come from the snapshot too.
    await setClock(db, lobby.id, 1000, -25000);
    const hostState = await hostRpc(db, 'get_host_state');
    eq(hostState.lobby.status, 'finished');
    eq(hostState.results.questions.length, 3);
    deepEq(hostState.results.questions.map((q) => q.prompt), QUESTIONS.map((q) => q.prompt));
    deepEq(hostState.results.questions[1].accepted_answers, ['H2O', 'dihydrogen monoxide']);
    const alpha = hostState.results.answers.find((a) => a.team_id === teams.Alpha.team_id);
    eq(alpha.is_correct, true);
    eq(alpha.points_possible, 100);
    ok(alpha.points_awarded > 100 && alpha.points_awarded <= 150, 'bonus applied from snapshot');
  } finally { await db.close(); }
});

/* ========================================================================== */
/* 4. Submissions, timing, scoring                                            */
/* ========================================================================== */

test('MCQ scoring: base + speed bonus from server clock, full bonus when time left >= limit', async () => {
  const db = await fresh();
  try {
    const { lobby, teams } = await setupStarted(db, { questions: [QUESTIONS[0]] });

    // ~6.5 s left on a 10 s question, 100 pts -> floor(100 * 0.5 * 6.5/10) = 32 -> 132.
    await setClock(db, lobby.id, 3500, 6500);
    const res = await submit(db, teams.Alpha, 0, { p_selected_index: 1 });
    keysAre(res, ['accepted', 'submitted_at'], 'submit_answer reveals nothing about correctness');
    eq(res.accepted, true);

    const a = (await db.query('select * from public.answers where team_id = $1', [teams.Alpha.team_id])).rows[0];
    eq(a.is_correct, true);
    eq(a.points_possible, 100);
    eq(a.time_limit_ms, 10000);
    ok(a.time_left_ms >= 6400 && a.time_left_ms <= 6500, 'time_left_ms ~6500, got ' + a.time_left_ms);
    ok(a.response_ms >= 3500 && a.response_ms <= 3600, 'response_ms ~3500, got ' + a.response_ms);
    eq(a.points_awarded, 132, 'exact 6.5s speed bonus');
    eq(a.points_awarded, expectedPoints(100, a.time_left_ms, 10000, true));
    eq(a.graded_by_host, false);
    eq(a.selected_index, 1);
    eq(a.answer_text, 'Mars');
    // The client's own answer never discloses correctness mid-quiz.
    const st = await teamRpc(db, 'get_team_state', { p_team_id: teams.Alpha.team_id, p_token: teams.Alpha.token });
    keysAre(st.my_answer, ['selected_index', 'answer_text', 'submitted_at']);
    eq(st.my_answer.selected_index, 1);

    // Team Bravo answers wrong -> 0 points.
    const resB = await submit(db, teams.Bravo, 0, { p_selected_index: 3 });
    eq(resB.accepted, true);
    const b = (await db.query('select * from public.answers where team_id = $1', [teams.Bravo.team_id])).rows[0];
    eq(b.is_correct, false);
    eq(b.points_awarded, 0);
    eq(b.answer_text, 'Mercury');

    // Give the clock plenty of room: time left exceeds the limit, so it is clamped to the
    // limit and Echo gets the full 50% bonus regardless of the exact response time.
    await setClock(db, lobby.id, 1000, 30000);
    await submit(db, teams.Echo, 0, { p_selected_index: 1 });
    const e = (await db.query('select * from public.answers where team_id = $1', [teams.Echo.team_id])).rows[0];
    eq(e.time_left_ms, 10000, 'time_left_ms is clamped to the question limit');
    ok(e.response_ms >= 1000 && e.response_ms <= 1050, 'response_ms is measured from question start (~1000ms), got ' + e.response_ms);
    eq(e.points_awarded, 150, '100 base + 50 max bonus');
  } finally { await db.close(); }
});

test('descriptive answers: normalized matching against accepted answers', async () => {
  const db = await fresh();
  try {
    const { lobby, teams } = await setupStarted(db, { questions: [QUESTIONS[1]], names: ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Fox'] });
    await setClock(db, lobby.id, 1000, 9000);
    const answers = {
      Alpha: '  h2o!! ',
      Bravo: 'H20',
      Charlie: 'water',
      Delta: 'Dihydrogen   MONOXIDE.',
      Echo: 'h²o',
      Fox: 'H2O',
    };
    const rows = {};
    for (const [name, text] of Object.entries(answers)) {
      await submit(db, teams[name], 0, { p_answer_text: text });
      rows[name] = (await db.query('select * from public.answers where team_id = $1', [teams[name].team_id])).rows[0];
    }
    eq(rows.Alpha.is_correct, true, 'h2o!! matches H2O');
    eq(rows.Alpha.answer_text, 'h2o!!', 'stored cleaned (collapsed spaces) but not lowercased');
    eq(rows.Alpha.selected_index, null);
    eq(rows.Bravo.is_correct, false, 'H20 (zero) does not match H2O');
    eq(rows.Charlie.is_correct, false);
    eq(rows.Delta.is_correct, true, 'case and extra spaces ignored');
    eq(rows.Echo.is_correct, false, 'superscript 2 is not normalized to 2');
    eq(rows.Fox.is_correct, true);
    eq(rows.Bravo.points_awarded, 0);
    eq(rows.Charlie.points_awarded, 0);
    for (const name of ['Alpha', 'Delta', 'Fox']) {
      eq(rows[name].points_awarded, expectedPoints(100, rows[name].time_left_ms, 10000, true));
      ok(rows[name].points_awarded > 100);
    }
  } finally { await db.close(); }
});

test('submit_answer rejects duplicates, wrong tokens, wrong question, malformed and late answers', async () => {
  const db = await fresh();
  try {
    const { lobby, teams } = await setupStarted(db, { questions: [QUESTIONS[0], QUESTIONS[1]] });
    const alpha = teams.Alpha;
    await setClock(db, lobby.id, 1000, 9000);

    // Session checks first.
    await expectError(teamRpc(db, 'submit_answer', { p_team_id: alpha.team_id, p_token: 'x'.repeat(64), p_question_index: 0, p_selected_index: 1 }), /invalid_team_session/);
    await expectError(teamRpc(db, 'submit_answer', { p_team_id: teams.Bravo.team_id, p_token: alpha.token, p_question_index: 0, p_selected_index: 1 }), /invalid_team_session/);
    await expectError(teamRpc(db, 'submit_answer', { p_team_id: '99999999-9999-4999-8999-999999999999', p_token: alpha.token, p_question_index: 0, p_selected_index: 1 }), /invalid_team_session/);
    await expectError(teamRpc(db, 'submit_answer', { p_team_id: alpha.team_id, p_token: 'short', p_question_index: 0, p_selected_index: 1 }), /invalid_team_session/);

    // Malformed answers.
    await expectError(submit(db, alpha, 0, {}), /invalid_answer/);
    await expectError(submit(db, alpha, 0, { p_selected_index: null }), /invalid_answer/);
    await expectError(submit(db, alpha, 0, { p_selected_index: -1 }), /invalid_answer/);
    await expectError(submit(db, alpha, 0, { p_selected_index: 4 }), /invalid_answer/);
    await expectError(submit(db, alpha, 0, { p_answer_text: 'Mars' }), /invalid_answer/);

    // Wrong question index (future or negative).
    await expectError(submit(db, alpha, 1, { p_selected_index: 0 }), /question_changed/);
    await expectError(submit(db, alpha, -1, { p_selected_index: 0 }), /question_changed/);
    await expectError(submit(db, alpha, null, { p_selected_index: 0 }), /question_changed/);

    // A rejected attempt must not have stored anything.
    eq((await db.query('select count(*)::int as n from public.answers where lobby_id = $1', [lobby.id])).rows[0].n, 0);

    // Valid answer, then a duplicate is rejected and the first answer is untouched.
    await submit(db, alpha, 0, { p_selected_index: 1 });
    const first = (await db.query('select * from public.answers where team_id = $1 and question_index = 0', [alpha.team_id])).rows[0];
    await expectError(submit(db, alpha, 0, { p_selected_index: 0 }), /duplicate_submission/);
    const after = (await db.query('select * from public.answers where team_id = $1 and question_index = 0', [alpha.team_id])).rows;
    eq(after.length, 1);
    eq(after[0].id, first.id);
    eq(after[0].selected_index, 1, 'duplicate must not overwrite the original answer');
    eq(after[0].points_awarded, first.points_awarded);

    // Deadline reached but nobody polled yet: submit itself refuses as late.
    await setClock(db, lobby.id, 10000, -5);
    await expectError(submit(db, teams.Bravo, 0, { p_selected_index: 1 }), /late_submission/);
    eq((await db.query('select count(*)::int as n from public.answers where team_id = $1', [teams.Bravo.team_id])).rows[0].n, 0);

    // Now the next poll advances to Q2 (descriptive). The clock continues from Q1's deadline.
    const stB = await teamRpc(db, 'get_team_state', { p_team_id: teams.Bravo.team_id, p_token: teams.Bravo.token });
    eq(stB.lobby.status, 'active');
    eq(stB.question.index, 1);
    eq(stB.question.type, 'descriptive');
    ok(stB.my_answer === undefined, 'no answer carried over to the next question');

    // Stale question index and descriptive-specific malformed answers.
    await setClock(db, lobby.id, 1000, 9000);
    await expectError(submit(db, teams.Bravo, 0, { p_selected_index: 1 }), /question_changed/);
    await expectError(submit(db, teams.Bravo, 1, {}), /invalid_answer/);
    await expectError(submit(db, teams.Bravo, 1, { p_answer_text: '   ' }), /invalid_answer/);
    await expectError(submit(db, teams.Bravo, 1, { p_answer_text: '...!!!' }), /invalid_answer/);
    await expectError(submit(db, teams.Bravo, 1, { p_answer_text: 'x'.repeat(301) }), /invalid_answer/);
    await expectError(submit(db, teams.Bravo, 1, { p_selected_index: 1 }), /invalid_answer/);
    await expectError(submit(db, teams.Bravo, 1, { p_selected_index: 0, p_answer_text: 'H2O' }), /invalid_answer/);
    eq((await db.query('select count(*)::int as n from public.answers where team_id = $1', [teams.Bravo.team_id])).rows[0].n, 0);

    // A valid descriptive answer is accepted.
    const okRes = await submit(db, teams.Bravo, 1, { p_answer_text: '  H2O  ' });
    eq(okRes.accepted, true);
  } finally { await db.close(); }
});

test('submit_answer after the quiz finished or before it is active', async () => {
  const db = await fresh();
  try {
    await seedQuiz(db, { questions: [QUESTIONS[0]] });
    const lobby = await hostRpc(db, 'create_lobby');
    const team = await teamRpc(db, 'join_lobby', { p_code: lobby.code, p_team_name: 'Alpha', p_device_id: 'device-000001' });
    await expectError(submit(db, team, 0, { p_selected_index: 1 }), /quiz_not_active/);

    await hostRpc(db, 'start_quiz', { p_lobby_id: lobby.id });
    await setClock(db, lobby.id, 12000, -1000);
    const finished = await teamRpc(db, 'get_team_state', { p_team_id: team.team_id, p_token: team.token });
    eq(finished.lobby.status, 'finished');
    deepEq(finished.leaderboard.map((e) => e.name), ['Alpha']);
    eq(finished.leaderboard[0].score, 0);
    eq(finished.leaderboard[0].correct_count, 0);
    eq(finished.leaderboard[0].answered_count, 0);

    await expectError(submit(db, team, 0, { p_selected_index: 1 }), /quiz_not_active/);
    eq((await db.query('select count(*)::int as n from public.answers', [])).rows[0].n, 0);
  } finally { await db.close(); }
});

test('auto-advance: catches up on partial and full delays using previous deadlines as start times', async () => {
  const db = await fresh();
  try {
    const qs = [
      { position: 0, type: 'mcq', prompt: 'Q1', options: ['A', 'B'], correct_index: 1, time_limit_seconds: 5, points: 100 },
      { position: 1, type: 'mcq', prompt: 'Q2', options: ['A', 'B'], correct_index: 0, time_limit_seconds: 5, points: 100 },
      { position: 2, type: 'mcq', prompt: 'Q3', options: ['A', 'B'], correct_index: 0, time_limit_seconds: 5, points: 100 },
      { position: 3, type: 'mcq', prompt: 'Q4', options: ['A', 'B'], correct_index: 0, time_limit_seconds: 5, points: 100 },
    ];
    const { lobby, teams, started } = await setupStarted(db, { questions: qs, names: ['Alpha'] });
    const t0 = new Date(started.question_started_at).getTime();

    // (a) Move time so Q1 already ended 12s ago: Q2 (ends -7s) and Q3 (ends -2s)
    //     are fully in the past too, so one poll lands on Q4. Start times chain
    //     from the previous deadline.
    await setClock(db, lobby.id, 17000, -12000);
    const q1Ends = (await lobbyRow(db, lobby.id)).question_ends_at.getTime();
    let st = await teamRpc(db, 'get_team_state', { p_team_id: teams.Alpha.team_id, p_token: teams.Alpha.token });
    eq(st.question.index, 3, 'catch-up lands on the fourth question');
    eq(st.question.number, 4);
    eq(st.question.total, 4);
    eq(Date.parse(st.question.started_at), q1Ends + 10000, 'Q4 starts when Q3 ended (ends_at chain, no idle gaps)');
    eq(Date.parse(st.question.ends_at), q1Ends + 15000);
    eq(st.lobby.status, 'active');

    // (b) Q4 expires: next poll finishes the lobby with finished_at = Q4 deadline.
    await setClock(db, lobby.id, 6000, -200);
    const row = await lobbyRow(db, lobby.id);
    const q4Ends = row.question_ends_at.getTime();
    st = await teamRpc(db, 'get_team_state', { p_team_id: teams.Alpha.team_id, p_token: teams.Alpha.token });
    eq(st.lobby.status, 'finished');
    eq(st.question, undefined, 'no question after finishing');
    const finishedRow = await lobbyRow(db, lobby.id);
    eq(finishedRow.status, 'finished');
    eq(finishedRow.finished_at.getTime(), q4Ends, 'finished_at equals the last question deadline');
    eq(finishedRow.question_started_at, null);
    eq(finishedRow.question_ends_at, null);
    ok(new Date(started.question_started_at).getTime() === t0);

    // (c) Host tick function advances active lobbies without any client polling.
    const second = await setupStarted(db, {
      questions: [
        { position: 0, type: 'mcq', prompt: 'A1', options: ['A', 'B'], correct_index: 0, time_limit_seconds: 5, points: 10 },
        { position: 1, type: 'mcq', prompt: 'A2', options: ['A', 'B'], correct_index: 0, time_limit_seconds: 5, points: 10 },
      ],
      names: ['Bravo'],
    });
    await setClock(db, second.lobby.id, 6000, -200); // Q1 just expired -> should move to Q2
    await db.query('select public.tick_active_lobbies()');
    const row2 = await lobbyRow(db, second.lobby.id);
    eq(row2.status, 'active');
    eq(row2.current_index, 1, 'tick_active_lobbies advances to question 2');
    ok(row2.question_ends_at.getTime() > Date.now(), 'Q2 is still open');
    await expectError(teamRpc(db, 'tick_active_lobbies'), /permission denied/i);
    await expectError(asRole(db, 'anon', '', () => db.query('select public._advance_lobby($1)', [second.lobby.id])), /permission denied/i);
  } finally { await db.close(); }
});

/* ========================================================================== */
/* 5. What team devices and the public can see                                */
/* ========================================================================== */

test('get_team_state exposes only what the team needs at every stage', async () => {
  const db = await fresh();
  try {
    await seedQuiz(db, { questions: QUESTIONS });
    const { lobby, teams } = await createAndJoin(db, ['Alpha', 'Bravo']);
    const a = teams.Alpha;

    // Waiting
    let st = await teamRpc(db, 'get_team_state', { p_team_id: a.team_id, p_token: a.token });
    keysAre(st, ['server_now', 'team', 'lobby', 'team_count', 'total_questions', 'score']);
    keysAre(st.team, ['id', 'name']);
    keysAre(st.lobby, ['id', 'code', 'status']);
    eq(st.lobby.status, 'waiting');
    eq(st.team_count, 2);
    eq(st.total_questions, 3);
    eq(st.score, 0);

    // Active
    await hostRpc(db, 'start_quiz', { p_lobby_id: lobby.id });
    st = await teamRpc(db, 'get_team_state', { p_team_id: a.team_id, p_token: a.token });
    keysAre(st, ['server_now', 'team', 'lobby', 'team_count', 'total_questions', 'score', 'question']);
    keysAre(st.question, ['index', 'number', 'total', 'type', 'prompt', 'options', 'time_limit_seconds', 'points', 'started_at', 'ends_at']);
    deepEq(st.question.options, QUESTIONS[0].options, 'MCQ options are shown (they are the answer buttons)');
    eq(st.question.index, 0);
    eq(st.question.number, 1);
    eq(st.question.total, 3);

    await setClock(db, lobby.id, 500, 5000);
    await submit(db, a, 0, { p_selected_index: 1 });
    st = await teamRpc(db, 'get_team_state', { p_team_id: a.team_id, p_token: a.token });
    keysAre(st, ['server_now', 'team', 'lobby', 'team_count', 'total_questions', 'score', 'question', 'my_answer']);
    keysAre(st.my_answer, ['selected_index', 'answer_text', 'submitted_at']);

    // Q1 expires -> the same poll advances to Q2 (double-check by looking at Q1's old deadline).
    await setClock(db, lobby.id, 11000, -500);
    st = await teamRpc(db, 'get_team_state', { p_team_id: a.team_id, p_token: a.token });
    eq(st.question.index, 1);
    eq(st.question.type, 'descriptive');
    eq(st.question.options, null, 'descriptive questions have no options');
    eq(st.my_answer, undefined, 'no answer recorded for Q2 yet');
    eq(st.score, (await db.query('select points_awarded from public.answers where team_id = $1', [a.team_id])).rows[0].points_awarded, 'score reflects the graded Q1 answer');

    // Finished
    await setClock(db, lobby.id, 30000, -25000);
    st = await teamRpc(db, 'get_team_state', { p_team_id: a.team_id, p_token: a.token });
    eq(st.lobby.status, 'finished');
    keysAre(st, ['server_now', 'team', 'lobby', 'team_count', 'total_questions', 'score', 'leaderboard']);
    eq(st.leaderboard.length, 2);
    for (const entry of st.leaderboard) {
      keysAre(entry, ['rank', 'team_id', 'name', 'score', 'correct_count', 'answered_count', 'total_correct_time_ms', 'is_self']);
    }
    eq(st.leaderboard.filter((e) => e.is_self).length, 1);
    eq(st.leaderboard.find((e) => e.is_self).team_id, a.team_id);

    // Nothing anywhere in a team payload hints at correctness, answers or secrets.
    const everything = JSON.stringify([st, await teamRpc(db, 'get_team_state', { p_team_id: teams.Bravo.team_id, p_token: teams.Bravo.token })]);
    for (const forbidden of ['correct_index', 'accepted_answers', 'is_correct', 'points_awarded', 'graded_by', 'token', 'device_id', 'token_hash', 'H2O', 'dihydrogen']) {
      ok(everything.indexOf(forbidden) === -1, 'team payload leaked: ' + forbidden);
    }
    ok(everything.indexOf('"answer_text"') === -1, 'other teams\' answer texts must not be in finished state');
    ok(everything.indexOf('"selected_index"') === -1, 'other teams\' selected options must not be in finished state');

    await expectError(teamRpc(db, 'get_team_state', { p_team_id: a.team_id, p_token: teams.Bravo.token }), /invalid_team_session/);
    await expectError(teamRpc(db, 'get_team_state', { p_team_id: a.team_id, p_token: null }), /invalid_team_session/);
  } finally { await db.close(); }
});

test('a browser that also has a host session can still use the team RPCs', async () => {
  const db = await fresh();
  try {
    await seedQuiz(db, { questions: [QUESTIONS[0]] });
    const lobby = await hostRpc(db, 'create_lobby');
    const team = await asRole(db, 'authenticated', HOST_ID, async () => {
      const j = await db.query('select public.join_lobby(p_code => $1, p_team_name => $2, p_device_id => $3) as r', [lobby.code, 'Alpha', 'device-000001']);
      return j.rows[0].r;
    });
    await hostRpc(db, 'start_quiz', { p_lobby_id: lobby.id });
    const st = await asRole(db, 'authenticated', HOST_ID, async () => {
      const r = await db.query('select public.get_team_state(p_team_id => $1, p_token => $2) as r', [team.team_id, team.token]);
      return r.rows[0].r;
    });
    eq(st.team.name, 'Alpha');
    eq(st.lobby.status, 'active');
  } finally { await db.close(); }
});

test('RLS and privileges: anon has no table access; non-host can read/write nothing directly', async () => {
  const db = await fresh();
  try {
    const other = await freshWithOtherUser(db);
    await seedQuiz(db, { questions: QUESTIONS });
    const lobby = await hostRpc(db, 'create_lobby');
    const team = await teamRpc(db, 'join_lobby', { p_code: lobby.code, p_team_name: 'Alpha', p_device_id: 'device-000001' });
    await hostRpc(db, 'start_quiz', { p_lobby_id: lobby.id });
    await setClock(db, lobby.id, 500, 5000);
    await submit(db, team, 0, { p_selected_index: 1 });

    const tables = ['host_users', 'questions', 'lobbies', 'lobby_questions', 'teams', 'answers'];

    // anon: no privileges at all on any table.
    for (const t of tables) {
      await expectError(asRole(db, 'anon', '', () => db.query('select * from public.' + t + ' limit 1')), /permission denied/i);
      await expectError(asRole(db, 'anon', '', () => db.query('delete from public.' + t)), /permission denied/i);
      await expectError(asRole(db, 'anon', '', () => db.query('insert into public.' + t + ' default values')), /permission denied/i);
      await expectError(asRole(db, 'anon', '', () => db.query('update public.' + t + ' set ' + (t === 'answers' ? 'points_awarded' : t === 'questions' ? 'points' : t === 'lobbies' ? 'status' : t === 'teams' ? 'name' : t === 'lobby_questions' ? 'points' : 'email') + ' = ' + (t === 'lobbies' ? `'finished'` : t === 'teams' || t === 'host_users' ? `'hacked'` : '999'))), /permission denied/i);
    }

    // A signed-in user who is NOT on the host allow-list.
    const nonHost = (sql, params) => asRole(db, 'authenticated', other, () => db.query(sql, params));
    for (const t of tables) {
      const res = await nonHost('select * from public.' + t);
      eq(res.rows.length, 0, 'non-host should see 0 rows in ' + t);
    }
    await expectError(nonHost(`insert into public.questions (position, type, prompt, options, correct_index, time_limit_seconds, points) values (0, 'mcq', 'Hack', '["A","B"]'::jsonb, 0, 10, 10)`), /row-level security/i);
    eq((await nonHost(`update public.questions set points = 1`)).affectedRows ?? 0, 0, 'non-host update must not touch rows');
    eq((await nonHost(`delete from public.questions`)).affectedRows ?? 0, 0, 'non-host delete must not touch rows');
    eq((await db.query('select points from public.questions order by position limit 1')).rows[0].points, 100);
    eq((await db.query('select count(*)::int as n from public.questions')).rows[0].n, 3);
    // Non-host cannot write the game tables directly either (no table privileges).
    await expectError(nonHost(`update public.lobbies set status = 'finished'`), /permission denied/i);
    await expectError(nonHost(`update public.answers set is_correct = true, points_awarded = 10000`), /permission denied/i);
    await expectError(nonHost(`delete from public.teams`), /permission denied/i);
    await expectError(nonHost(`insert into public.host_users (user_id, email) values ($1, 'other@example.com')`, [other]), /permission denied/i);

    // Even a real host gets read-only access to game tables; writes only via RPCs.
    await expectError(hostRpc(db, 'create_lobby'), /lobby_already_open/); // sanity: host RPC works
    await expectError(asRole(db, 'authenticated', HOST_ID, () => db.query(`insert into public.answers (lobby_id, team_id, question_index, answer_text, response_ms, time_left_ms, time_limit_ms, points_possible, is_correct, points_awarded) values ($1, $2, 0, 'x', 0, 0, 1000, 100, true, 999999)`, [lobby.id, team.team_id])), /permission denied/i);
    await expectError(asRole(db, 'authenticated', HOST_ID, () => db.query(`update public.lobbies set status = 'finished'`)), /permission denied/i);
    await expectError(asRole(db, 'authenticated', HOST_ID, () => db.query(`update public.lobby_questions set correct_index = 0`)), /permission denied/i);
    const hostSeen = await asRole(db, 'authenticated', HOST_ID, async () => (await db.query('select * from public.answers')).rows.length);
    eq(hostSeen, 1, 'host can read answers directly');
    const hostUsersSeen = await asRole(db, 'authenticated', HOST_ID, async () => (await db.query('select * from public.host_users')).rows);
    eq(hostUsersSeen.length, 1, 'host sees only their own host_users row');
    eq(hostUsersSeen[0].email, HOST_EMAIL);
  } finally { await db.close(); }
});

test('RPC privileges: internal helpers and host RPCs are not callable by anon or non-hosts', async () => {
  const db = await fresh();
  try {
    const other = await freshWithOtherUser(db);
    await seedQuiz(db, { questions: QUESTIONS });
    const lobby = await hostRpc(db, 'create_lobby');
    const team = await teamRpc(db, 'join_lobby', { p_code: lobby.code, p_team_name: 'Alpha', p_device_id: 'device-000001' });
    await hostRpc(db, 'start_quiz', { p_lobby_id: lobby.id });
    await setClock(db, lobby.id, 500, 5000);
    await submit(db, team, 0, { p_selected_index: 1 });

    // Internal helpers cannot be executed by browser roles.
    const anonCall = (sql, params) => asRole(db, 'anon', '', () => db.query(sql, params));
    const authCall = (sql, params, sub = OTHER_USER_ID) => asRole(db, 'authenticated', sub, () => db.query(sql, params));
    await expectError(anonCall('select public._normalize_answer($1)', ['H2O']), /permission denied/i);
    await expectError(anonCall('select public._advance_lobby($1)', [lobby.id]), /permission denied/i);
    await expectError(anonCall('select public._leaderboard_json($1)', [lobby.id]), /permission denied/i);
    await expectError(anonCall('select public._team_for_token($1, $2)', [team.team_id, team.token]), /permission denied/i);
    await expectError(anonCall("select public._realtime_notify('quiz:X', 'lobby_changed', '{}'::jsonb)"), /permission denied/i);
    await expectError(anonCall('select public.tick_active_lobbies()'), /permission denied/i);
    await expectError(anonCall("select public._generate_lobby_code()"), /permission denied/i);
    await expectError(authCall('select public._normalize_answer($1)', ['H2O']), /permission denied/i);
    await expectError(authCall('select public._leaderboard_json($1)', [lobby.id]), /permission denied/i);
    await expectError(authCall('select public._team_for_token($1, $2)', [team.team_id, team.token]), /permission denied/i);
    await expectError(authCall('select public.tick_active_lobbies()'), /permission denied/i);

    // Host RPCs: anon has no EXECUTE grant; a signed-in non-host reaches the function but fails is_host().
    for (const call of [
      ['select public.create_lobby()', []],
      ['select public.start_quiz($1)', [lobby.id]],
      ['select public.get_host_state()', []],
      ['select public.remove_team($1)', [team.team_id]],
      ['select public.set_answer_correct($1, true)', ['99999999-9999-4999-8999-999999999999']],
      ['select public.reorder_questions($1::uuid[])', [[]]],
    ]) {
      await expectError(anonCall(call[0], call[1]), /permission denied/i);
      await expectError(authCall(call[0], call[1]), /not_host/);
    }
    await expectError(anonCall('select public.join_lobby($1, $2, $3)', [lobby.code, 'Hacker', 'device-000123']), /lobby_not_open/);

    // get_host_state works for the real host and never leaks secrets.
    const hs = await hostRpc(db, 'get_host_state');
    const text = JSON.stringify(hs);
    ok(text.indexOf(team.token) === -1, 'raw team token must never appear in host state');
    ok(text.indexOf('token') === -1, 'host state must not contain token fields');
    ok(text.indexOf('device') === -1, 'host state must not contain device fields');
    eq(hs.answered_count, 1);
    eq(hs.lobby.status, 'active');
  } finally { await db.close(); }
});

/* ========================================================================== */
/* 6. Finish, leaderboard, tie-breaks and host overrides                      */
/* ========================================================================== */

test('full 5-team quiz: scores, ranking, results payload and CSV-ready data', async () => {
  const db = await fresh();
  try {
    const questions = [
      { position: 0, type: 'mcq', prompt: 'Which planet is known as the Red Planet?', options: ['Venus', 'Mars', 'Jupiter', 'Mercury'], correct_index: 1, time_limit_seconds: 10, points: 100 },
      { position: 1, type: 'descriptive', prompt: 'What is the chemical symbol for water?', options: [], accepted_answers: ['H2O', 'dihydrogen monoxide'], correct_index: null, time_limit_seconds: 10, points: 100 },
      { position: 2, type: 'mcq', prompt: 'Which ocean is the largest?', options: ['Pacific', 'Atlantic', 'Indian', 'Arctic'], correct_index: 0, time_limit_seconds: 10, points: 60 },
    ];
    const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'];
    const { lobby, teams } = await setupStarted(db, { questions, names });
    const T = teams;

    // Q1: Alpha, Bravo, Delta correct; Charlie wrong; Echo silent. Give full bonus (time left clamped).
    await setClock(db, lobby.id, 1000, 30000);
    await submit(db, T.Alpha, 0, { p_selected_index: 1 });
    await submit(db, T.Bravo, 0, { p_selected_index: 1 });
    await submit(db, T.Charlie, 0, { p_selected_index: 0 });
    await submit(db, T.Delta, 0, { p_selected_index: 1 });

    // Let the clock pass Q1's deadline and poll once so the lobby moves to Q2.
    await setClock(db, lobby.id, 10500, -200);
    let live = await hostRpc(db, 'get_host_state');
    eq(live.lobby.status, 'active');
    eq(live.lobby.current_index, 1);

    // Q2: Alpha "h2o!!" correct, Bravo "H20" wrong, Charlie "water" wrong, Delta "Dihydrogen monoxide." correct, Echo "h2o" correct.
    // ~4.7 s left on a 10 s question, 100 pts -> 100 + floor(23.5) = 123.
    await setClock(db, lobby.id, 5300, 4700);
    await submit(db, T.Alpha, 1, { p_answer_text: '  h2o!! ' });
    await submit(db, T.Bravo, 1, { p_answer_text: 'H20' });
    await submit(db, T.Charlie, 1, { p_answer_text: 'water' });
    await submit(db, T.Delta, 1, { p_answer_text: 'Dihydrogen   monoxide.' });
    await submit(db, T.Echo, 1, { p_answer_text: 'h2o' });

    // Advance to Q3, then: Alpha and Bravo correct, Delta wrong, Echo wrong, Charlie silent.
    // ~7.5 s left on a 10 s question, 60 pts -> 60 + floor(22.5) = 82.
    await setClock(db, lobby.id, 10500, -200);
    live = await hostRpc(db, 'get_host_state');
    eq(live.lobby.current_index, 2);
    await setClock(db, lobby.id, 2500, 7500);
    await submit(db, T.Alpha, 2, { p_selected_index: 0 });
    await submit(db, T.Bravo, 2, { p_selected_index: 0 });
    await submit(db, T.Delta, 2, { p_selected_index: 1 });
    await submit(db, T.Echo, 2, { p_selected_index: 3 });

    // Finish after Q3's deadline.
    await setClock(db, lobby.id, 12000, -1000);
    const hs = await hostRpc(db, 'get_host_state');
    eq(hs.lobby.status, 'finished');
    keysAre(hs.lobby, ['id', 'code', 'status', 'current_index', 'created_at', 'started_at', 'finished_at']);
    keysAre(hs, ['server_now', 'lobby', 'teams', 'total_questions', 'answered_count', 'results']);
    keysAre(hs.results, ['questions', 'leaderboard', 'answers']);
    eq(hs.results.questions.length, 3);
    eq(hs.results.answers.length, 13, '4 + 5 + 4 (Echo skipped Q1, Charlie skipped Q3) answers stored');
    eq(hs.answered_count, 0, 'finished payload does not report live answered_count');

    const board = hs.results.leaderboard;
    const ans = (teamId, qi) => hs.results.answers.find((a) => a.team_id === teamId && a.question_index === qi);
    for (const a of hs.results.answers) {
      keysAre(a, ['id', 'team_id', 'question_index', 'selected_index', 'answer_text', 'submitted_at', 'response_ms', 'time_left_ms', 'time_limit_ms', 'points_possible', 'is_correct', 'points_awarded', 'graded_by_host']);
      eq(a.points_awarded, expectedPoints(a.points_possible, a.time_left_ms, a.time_limit_ms, a.is_correct), 'score formula for ' + a.question_index);
    }

    // Q1: every correct team got the full 50% bonus regardless of exact response time.
    for (const name of ['Alpha', 'Bravo', 'Delta']) {
      eq(ans(T[name].team_id, 0).points_awarded, 150, name + ' Q1 full bonus');
      eq(ans(T[name].team_id, 0).time_left_ms, 10000, 'time_left clamped to limit');
    }
    eq(ans(T.Charlie.team_id, 0).is_correct, false);
    eq(ans(T.Charlie.team_id, 0).points_awarded, 0);

    // Q2: 123 points for the three correct teams, 0 for "H20" and "water".
    for (const name of ['Alpha', 'Delta', 'Echo']) {
      const row = ans(T[name].team_id, 1);
      eq(row.is_correct, true, name + ' Q2 correct');
      ok(row.time_left_ms >= 4600 && row.time_left_ms <= 4700, name + ' Q2 time_left ~4700, got ' + row.time_left_ms);
      eq(row.points_awarded, 123, name + ' Q2 exact partial bonus');
    }
    eq(ans(T.Bravo.team_id, 1).is_correct, false);
    eq(ans(T.Bravo.team_id, 1).points_awarded, 0);
    eq(ans(T.Bravo.team_id, 1).answer_text, 'H20');
    eq(ans(T.Charlie.team_id, 1).is_correct, false);
    eq(ans(T.Charlie.team_id, 1).answer_text, 'water');

    // Q3: 82 points for Alpha and Bravo; Delta and Echo wrong; Charlie has no row.
    for (const name of ['Alpha', 'Bravo']) {
      const row = ans(T[name].team_id, 2);
      eq(row.is_correct, true);
      ok(row.time_left_ms >= 7400 && row.time_left_ms <= 7500, name + ' Q3 time_left ~7500, got ' + row.time_left_ms);
      eq(row.points_awarded, 82, name + ' Q3 exact partial bonus');
    }
    eq(ans(T.Delta.team_id, 2).is_correct, false);
    eq(ans(T.Echo.team_id, 2).is_correct, false);
    eq(ans(T.Charlie.team_id, 2), undefined, 'Charlie never answered Q3');

    // Expected final order and totals.
    // Alpha: 150 + 123 + 82 = 355 (3 correct)
    // Delta: 150 + 123 + 0  = 273 (2 correct)
    // Bravo: 150 + 0   + 82 = 232 (2 correct)
    // Echo:  0   + 123 + 0  = 123 (1 correct)
    // Charlie: 0            = 0   (0 correct)
    deepEq(board.map((e) => [e.rank, e.name, e.score, e.correct_count, e.answered_count]), [
      [1, 'Alpha', 355, 3, 3],
      [2, 'Delta', 273, 2, 3],
      [3, 'Bravo', 232, 2, 3],
      [4, 'Echo', 123, 1, 2],
      [5, 'Charlie', 0, 0, 2],
    ]);
    for (const e of board) keysAre(e, ['rank', 'team_id', 'name', 'score', 'correct_count', 'answered_count', 'total_correct_time_ms', 'is_self']);

    // Each team's score equals the sum of their answers' points.
    for (const e of board) {
      const sum = hs.results.answers.filter((a) => a.team_id === e.team_id).reduce((acc, a) => acc + a.points_awarded, 0);
      eq(e.score, sum, 'leaderboard score = sum of answer points for ' + e.name);
      const ct = hs.results.answers.filter((a) => a.team_id === e.team_id && a.is_correct).reduce((acc, a) => acc + a.response_ms, 0);
      eq(e.total_correct_time_ms, ct, 'total_correct_time_ms = sum of response_ms on correct answers');
    }

    // Team view agrees with the host view (names, scores, order, is_self).
    const ts = await teamRpc(db, 'get_team_state', { p_team_id: T.Delta.team_id, p_token: T.Delta.token });
    deepEq(ts.leaderboard.map((e) => [e.rank, e.name, e.score, e.is_self]), [
      [1, 'Alpha', 355, false],
      [2, 'Delta', 273, true],
      [3, 'Bravo', 232, false],
      [4, 'Echo', 123, false],
      [5, 'Charlie', 0, false],
    ]);
    eq(ts.score, 273);
    eq(ts.team.name, 'Delta');
  } finally { await db.close(); }
});

test('leaderboard tie-breaks: lower total time on correct answers, then earlier join', async () => {
  const db = await fresh();
  try {
    const { lobby, teams } = await setupStarted(db, {
      questions: [{ position: 0, type: 'mcq', prompt: 'Tie', options: ['A', 'B'], correct_index: 0, time_limit_seconds: 10, points: 100 }],
      names: ['Xray', 'Yankee', 'Zulu'],
    });
    // Full bonus for everyone -> all score 150 regardless of exact timing.
    await setClock(db, lobby.id, 500, 30000);
    await submit(db, teams.Xray, 0, { p_selected_index: 0 });
    await submit(db, teams.Yankee, 0, { p_selected_index: 0 });
    await submit(db, teams.Zulu, 0, { p_selected_index: 0 });
    await setClock(db, lobby.id, 20000, -1000);
    let hs = await hostRpc(db, 'get_host_state');
    eq(hs.lobby.status, 'finished');
    eq(hs.results.leaderboard.every((e) => e.score === 150), true, 'everyone has full bonus');

    // Pin recorded response times: Zulu fastest, Xray and Yankee tie on time -> earlier join wins.
    const ids = Object.fromEntries(hs.teams.map((t) => [t.name, t.id]));
    await db.query('update public.answers set response_ms = 3000 where team_id = $1', [ids.Xray]);
    await db.query('update public.answers set response_ms = 2000 where team_id = $1', [ids.Yankee]);
    await db.query('update public.answers set response_ms = 2000 where team_id = $1', [ids.Zulu]);
    hs = await hostRpc(db, 'get_host_state');
    let board = hs.results.leaderboard;
    deepEq(board.map((e) => [e.name, e.score, e.total_correct_time_ms]), [['Yankee', 150, 2000], ['Zulu', 150, 2000], ['Xray', 150, 3000]]);
    deepEq(board.map((e) => e.rank), [1, 2, 3]);

    // Make Xray clearly fastest -> Xray first even though they joined first anyway.
    await db.query('update public.answers set response_ms = 1500 where team_id = $1', [ids.Xray]);
    hs = await hostRpc(db, 'get_host_state');
    deepEq(hs.results.leaderboard.map((e) => e.name), ['Xray', 'Yankee', 'Zulu']);

    // A wrong answer's response time never counts toward the tie-break total.
    await db.query('update public.answers set response_ms = 9000 where team_id = $1', [ids.Zulu]);
    await db.query('update public.answers set is_correct = false, points_awarded = 0 where team_id = $1', [ids.Zulu]);
    hs = await hostRpc(db, 'get_host_state');
    board = hs.results.leaderboard;
    eq(board[2].name, 'Zulu');
    eq(board[2].score, 0);
    eq(board[2].total_correct_time_ms, 0, 'only correct answers count toward total time');
  } finally { await db.close(); }
});

test('host review: set_answer_correct recomputes points from stored time and updates the leaderboard', async () => {
  const db = await fresh();
  try {
    const other = await freshWithOtherUser(db);
    const { lobby, teams } = await setupStarted(db, {
      questions: [
        { position: 0, type: 'mcq', prompt: 'Q1', options: ['A', 'B'], correct_index: 0, time_limit_seconds: 10, points: 100 },
        { position: 1, type: 'descriptive', prompt: 'Q2', options: [], accepted_answers: ['H2O'], correct_index: null, time_limit_seconds: 10, points: 100 },
      ],
      names: ['Alpha', 'Bravo'],
    });

    // Q1 at full bonus: Alpha right (150), Bravo wrong (0).
    await setClock(db, lobby.id, 500, 30000);
    const rA = await submit(db, teams.Alpha, 0, { p_selected_index: 0 });
    const rB = await submit(db, teams.Bravo, 0, { p_selected_index: 1 });
    eq(rA.accepted, true);
    eq(rB.accepted, true);

    // Advance to Q2, then give it ~6.5 s left: Alpha right (132), Bravo wrong (0).
    await setClock(db, lobby.id, 10500, -200);
    const onQ2 = await hostRpc(db, 'get_host_state');
    eq(onQ2.lobby.current_index, 1);
    await setClock(db, lobby.id, 3500, 6500);
    await submit(db, teams.Alpha, 1, { p_answer_text: 'h2o' });
    await submit(db, teams.Bravo, 1, { p_answer_text: 'H20' });

    const b1 = (await db.query('select * from public.answers where team_id = $1 and question_index = 1', [teams.Bravo.team_id])).rows[0];
    eq(b1.is_correct, false);
    eq(b1.points_awarded, 0);
    ok(b1.time_left_ms >= 6400 && b1.time_left_ms <= 6500, 'Bravo Q2 time_left ~6500: ' + b1.time_left_ms);

    // Not allowed while the quiz is still active.
    await expectError(hostRpc(db, 'set_answer_correct', { p_answer_id: b1.id, p_is_correct: true }), /quiz_not_finished/);

    // Finish the quiz (Q2 has no successor, so its deadline passing finishes the lobby).
    await setClock(db, lobby.id, 13000, -1000);
    let hs = await hostRpc(db, 'get_host_state');
    eq(hs.lobby.status, 'finished');
    eq(hs.results.leaderboard[0].score, 150 + 132);
    eq(hs.results.leaderboard[1].score, 0);

    // Permission and validation checks.
    await expectError(teamRpc(db, 'set_answer_correct', { p_answer_id: b1.id, p_is_correct: true }), /permission denied/i);
    await expectError(hostRpc(db, 'set_answer_correct', { p_answer_id: b1.id, p_is_correct: true }, other), /not_host/);
    await expectError(hostRpc(db, 'set_answer_correct', { p_answer_id: '99999999-9999-4999-8999-999999999999', p_is_correct: true }), /answer_not_found/);
    await expectError(hostRpc(db, 'set_answer_correct', { p_answer_id: b1.id, p_is_correct: null }), /invalid_request/);

    // Host marks Bravo's Q2 "H20" as right: points = 100 + floor(100*0.5*time_left/10000) = 132 (same as Alpha's).
    const graded = await hostRpc(db, 'set_answer_correct', { p_answer_id: b1.id, p_is_correct: true });
    keysAre(graded, ['answer_id', 'is_correct', 'points_awarded', 'graded_by_host']);
    eq(graded.is_correct, true);
    eq(graded.points_awarded, 100 + Math.floor(100 * 0.5 * b1.time_left_ms / 10000));
    eq(graded.points_awarded, 132);
    eq(graded.graded_by_host, true);
    const row = (await db.query('select * from public.answers where id = $1', [b1.id])).rows[0];
    ok(row.graded_at !== null, 'graded_at set');
    hs = await hostRpc(db, 'get_host_state');
    // Bravo's Q2 now has the same value as Alpha's Q2, but Bravo is still behind on total score.
    deepEq(hs.results.leaderboard.map((e) => [e.name, e.score, e.correct_count]), [['Alpha', 282, 2], ['Bravo', 132, 1]]);

    // Host marks Alpha's Q1 wrong: Alpha drops from 282 to 132, tying Bravo on 132.
    // Alpha submitted the Q2 answer first, so Alpha's total correct time is lower -> still 1st.
    const aQ1 = hs.results.answers.find((a) => a.team_id === teams.Alpha.team_id && a.question_index === 0);
    const resQ1 = await hostRpc(db, 'set_answer_correct', { p_answer_id: aQ1.id, p_is_correct: false });
    eq(resQ1.is_correct, false);
    eq(resQ1.points_awarded, 0);
    eq(resQ1.graded_by_host, true);
    hs = await hostRpc(db, 'get_host_state');
    const board = hs.results.leaderboard;
    deepEq(board.map((e) => [e.name, e.score, e.correct_count]), [['Alpha', 132, 1], ['Bravo', 132, 1]]);
    const aQ2 = hs.results.answers.find((a) => a.team_id === teams.Alpha.team_id && a.question_index === 1);
    const bQ2 = hs.results.answers.find((a) => a.team_id === teams.Bravo.team_id && a.question_index === 1);
    eq(board[0].total_correct_time_ms, aQ2.response_ms);
    eq(board[1].total_correct_time_ms, bQ2.response_ms);
    ok(board[0].total_correct_time_ms <= board[1].total_correct_time_ms, 'tie-break by lower total correct time');
    eq(aQ2.graded_by_host, false, 'auto-marked answer stays auto-marked');
    eq(bQ2.graded_by_host, true, 'host-marked answer stays marked by host');
    eq(aQ2.is_correct, true, 'Q2 was not touched');

    // Host changes their mind: mark Bravo's Q2 wrong again -> 0 points, graded_by_host stays true.
    const regraded = await hostRpc(db, 'set_answer_correct', { p_answer_id: b1.id, p_is_correct: false });
    eq(regraded.is_correct, false);
    eq(regraded.points_awarded, 0);
    eq(regraded.graded_by_host, true);
    hs = await hostRpc(db, 'get_host_state');
    deepEq(hs.results.leaderboard.map((e) => [e.name, e.score, e.correct_count]), [['Alpha', 132, 1], ['Bravo', 0, 0]]);
    const regradedRow = (await db.query('select * from public.answers where id = $1', [b1.id])).rows[0];
    ok(regradedRow.graded_at !== null, 'graded_at is kept after re-grading');

    // Team devices see the updated scores and final ranking on their next poll.
    const ts = await teamRpc(db, 'get_team_state', { p_team_id: teams.Bravo.team_id, p_token: teams.Bravo.token });
    deepEq(ts.leaderboard.map((e) => [e.name, e.score, e.rank]), [['Alpha', 132, 1], ['Bravo', 0, 2]]);
    eq(ts.score, 0);
  } finally { await db.close(); }
});

test('new lobby after finishing: fresh code and teams, old results stay intact, open lobby reuses the bank', async () => {
  const db = await fresh();
  try {
    await seedQuiz(db, { questions: QUESTIONS.slice(0, 2) });
    const { lobby, teams } = await createAndJoin(db, ['Alpha']);
    await hostRpc(db, 'start_quiz', { p_lobby_id: lobby.id });
    await setClock(db, lobby.id, 500, 9000);
    await submit(db, teams.Alpha, 0, { p_selected_index: 1 });
    // Q1 ends 11s ago: Q2 runs [-11s, -1s] and is over too -> finished.
    await setClock(db, lobby.id, 1500, -11000);
    let hs = await hostRpc(db, 'get_host_state');
    eq(hs.lobby.status, 'finished');
    const oldAnswers = hs.results.answers.length;

    // Old team can still see the old lobby's final standings (the recorded answer holds 100 + speed bonus).
    const oldAnswer = (await db.query('select points_awarded from public.answers where lobby_id = $1', [lobby.id])).rows[0];
    ok(oldAnswer.points_awarded > 100 && oldAnswer.points_awarded <= 150, 'correct answer earned a speed bonus: ' + oldAnswer.points_awarded);
    const oldTeamState = await teamRpc(db, 'get_team_state', { p_team_id: teams.Alpha.team_id, p_token: teams.Alpha.token });
    eq(oldTeamState.lobby.status, 'finished');
    eq(oldTeamState.lobby.id, lobby.id);
    eq(oldTeamState.leaderboard[0].score, oldAnswer.points_awarded);

    // Open a new lobby: new code, waiting, no teams, no snapshot yet.
    const fresh1 = await hostRpc(db, 'create_lobby');
    ok(fresh1.id !== lobby.id);
    ok(fresh1.code !== lobby.code);
    eq(fresh1.status, 'waiting');
    hs = await hostRpc(db, 'get_host_state');
    eq(hs.lobby.id, fresh1.id);
    eq(hs.lobby.status, 'waiting');
    deepEq(hs.teams, []);
    eq(hs.total_questions, 2, 'question bank is reused');
    eq((await db.query('select count(*)::int as n from public.lobby_questions where lobby_id = $1', [fresh1.id])).rows[0].n, 0, 'snapshot taken only when the quiz starts');
    eq((await db.query('select count(*)::int as n from public.answers where lobby_id = $1', [lobby.id])).rows[0].n, oldAnswers, 'old answers untouched');
    eq((await lobbyRow(db, lobby.id)).status, 'finished');

    // Old team's session still points at the finished old lobby, not the new one.
    const stillOld = await teamRpc(db, 'get_team_state', { p_team_id: teams.Alpha.team_id, p_token: teams.Alpha.token });
    eq(stillOld.lobby.id, lobby.id);
    // A fresh join with the same device/name is allowed in the new lobby.
    const rejoined = await teamRpc(db, 'join_lobby', { p_code: fresh1.code, p_team_name: 'Alpha', p_device_id: 'device-000000' });
    eq(rejoined.lobby_id, fresh1.id);
    const waiting = await teamRpc(db, 'get_team_state', { p_team_id: rejoined.team_id, p_token: rejoined.token });
    eq(waiting.lobby.status, 'waiting');
    eq(waiting.team_count, 1);

    // Starting the new lobby snapshots the current bank.
    await hostRpc(db, 'start_quiz', { p_lobby_id: fresh1.id });
    eq((await db.query('select count(*)::int as n from public.lobby_questions where lobby_id = $1', [fresh1.id])).rows[0].n, 2);
  } finally { await db.close(); }
});

/* ========================================================================== */
/* 7. Realtime payload audit                                                  */
/* ========================================================================== */

test('Realtime broadcasts are wake-up signals only: quiz topic, lobby_changed, {entity, at}', async () => {
  const db = await fresh();
  try {
    const { lobby, teams } = await setupStarted(db, {
      questions: [
        { position: 0, type: 'mcq', prompt: 'Secret prompt?', options: ['Alpha option', 'Beta option'], correct_index: 1, time_limit_seconds: 10, points: 100 },
        { position: 1, type: 'descriptive', prompt: 'Type the password', options: [], accepted_answers: ['swordfish'], correct_index: null, time_limit_seconds: 10, points: 100 },
      ],
      names: ['Secret Team Name'],
    });
    await setClock(db, lobby.id, 500, 9000);
    await submit(db, teams['Secret Team Name'], 0, { p_selected_index: 1 });
    // Two 10s questions: with Q1 ending 11s ago, Q2 ran [-11s, -1s] and is over too.
    await setClock(db, lobby.id, 1500, -11000);
    const hs = await hostRpc(db, 'get_host_state');
    eq(hs.lobby.status, 'finished');
    // Grade an answer and remove a team in a new lobby (more broadcasts).
    await hostRpc(db, 'set_answer_correct', { p_answer_id: hs.results.answers[0].id, p_is_correct: false });
    const second = await hostRpc(db, 'create_lobby');
    const t2 = await teamRpc(db, 'join_lobby', { p_code: second.code, p_team_name: 'Second Team', p_device_id: 'device-000002' });
    await hostRpc(db, 'remove_team', { p_team_id: t2.team_id });

    const rows = (await db.query('select * from realtime.messages order by id')).rows;
    ok(rows.length >= 6, 'expected several broadcasts, got ' + rows.length);
    const entities = new Set();
    for (const r of rows) {
      ok(/^quiz:[A-Z2-9]{6}$/.test(r.topic), 'topic is the lobby channel: ' + r.topic);
      eq(r.event, 'lobby_changed');
      eq(r.private, false, 'broadcasts must be on the public channel the client subscribes to');
      keysAre(r.payload, ['entity', 'at'], 'payload is only {entity, at}');
      ok(['lobby', 'team', 'answer'].includes(r.payload.entity), 'entity: ' + r.payload.entity);
      ok(!Number.isNaN(Date.parse(r.payload.at)), 'at is a timestamp');
      entities.add(r.payload.entity);
      const text = JSON.stringify(r);
      for (const secret of ['Secret Team Name', 'Second Team', 'Secret prompt', 'swordfish', 'Beta option', 'correct_index', 'points', 'token', 'device', 'score', teams['Secret Team Name'].token]) {
        ok(text.indexOf(secret) === -1, 'Realtime message leaked "' + secret + '": ' + text);
      }
    }
    ok(entities.has('lobby') && entities.has('team') && entities.has('answer'), 'all three entity types fire broadcasts: ' + [...entities].join(','));
  } finally { await db.close(); }
});

/* -------------------------------------------------------------------------- */

const failed = await main();
if (failed) process.exit(1);
