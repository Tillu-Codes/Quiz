-- ============================================================================
-- Live Quiz — Supabase schema, Row Level Security and server-side game logic
-- Run this ONCE in a new Supabase project: SQL Editor -> New query -> paste -> Run.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. TABLES
-- ----------------------------------------------------------------------------

-- Host allow-list. Public sign-up is disabled in Supabase Auth, and even a
-- signed-in user is only a host if their user id appears here.
create table public.host_users (
  user_id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  created_at timestamptz not null default now()
);

-- Reusable question bank (the host's editable master copy).
create table public.questions (
  id uuid primary key default gen_random_uuid(),
  position integer not null,
  type text not null check (type in ('descriptive', 'mcq')),
  prompt text not null,
  options jsonb not null default '[]'::jsonb,
  correct_index integer,
  accepted_answers text[] not null default '{}',
  time_limit_seconds integer not null,
  points integer not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- One waiting/active lobby at a time. open_slot is TRUE only while the lobby
-- is open; the partial unique index turns that into a database guarantee.
create table public.lobbies (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[A-Z2-9]{6}$'),
  status text not null default 'waiting' check (status in ('waiting', 'active', 'finished')),
  current_index integer not null default -1,
  question_started_at timestamptz,
  question_ends_at timestamptz,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  open_slot boolean generated always as (status in ('waiting', 'active')) stored
);

create unique index lobbies_one_open_idx on public.lobbies (open_slot) where open_slot;

-- Immutable snapshot of the questions taken when the host starts the quiz.
-- Editing the question bank later never changes a running or finished quiz.
create table public.lobby_questions (
  lobby_id uuid not null references public.lobbies (id) on delete cascade,
  question_index integer not null check (question_index >= 0),
  source_question_id uuid,
  type text not null check (type in ('descriptive', 'mcq')),
  prompt text not null,
  options jsonb not null default '[]'::jsonb,
  correct_index integer,
  accepted_answers text[] not null default '{}',
  time_limit_seconds integer not null check (time_limit_seconds between 5 and 600),
  points integer not null check (points between 1 and 10000),
  primary key (lobby_id, question_index)
);

-- Teams have no accounts. Each team gets a random secret token once on join;
-- only its SHA-256 hash is stored. A device may join a given lobby only once.
create table public.teams (
  id uuid primary key default gen_random_uuid(),
  lobby_id uuid not null references public.lobbies (id) on delete cascade,
  name text not null,
  normalized_name text not null,
  device_id text not null,
  token_hash bytea not null,
  joined_at timestamptz not null default now(),
  constraint teams_lobby_id_id_key unique (lobby_id, id),
  constraint teams_lobby_name_key unique (lobby_id, normalized_name),
  constraint teams_lobby_device_key unique (lobby_id, device_id)
);

create index teams_lobby_idx on public.teams (lobby_id);

-- One answer per team per question. All timing, correctness and points are
-- calculated by submit_answer() on the database server and snapshotted here.
create table public.answers (
  id uuid primary key default gen_random_uuid(),
  lobby_id uuid not null references public.lobbies (id) on delete cascade,
  team_id uuid not null references public.teams (id) on delete cascade,
  question_index integer not null check (question_index >= 0),
  selected_index integer,
  answer_text text not null,
  submitted_at timestamptz not null default now(),
  response_ms integer not null check (response_ms >= 0),
  time_left_ms integer not null check (time_left_ms >= 0),
  time_limit_ms integer not null check (time_limit_ms > 0),
  points_possible integer not null check (points_possible > 0),
  is_correct boolean not null,
  points_awarded integer not null check (points_awarded >= 0),
  graded_by_host boolean not null default false,
  graded_at timestamptz,
  constraint answers_one_per_question unique (team_id, question_index),
  constraint answers_lobby_team_fkey foreign key (lobby_id, team_id) references public.teams (lobby_id, id) on delete cascade,
  constraint answers_lobby_question_fkey foreign key (lobby_id, question_index) references public.lobby_questions (lobby_id, question_index) on delete cascade
);

create index answers_lobby_idx on public.answers (lobby_id, question_index);

-- ----------------------------------------------------------------------------
-- 2. INTERNAL HELPERS (not callable by app clients)
-- ----------------------------------------------------------------------------

-- Recognize an allowed host from the signed-in user's JWT.
create or replace function public.is_host()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.host_users h where h.user_id = auth.uid()
  );
$$;

-- Normalize a typed answer or option:
--   * lowercase
--   * remove common typographic punctuation, then all punctuation
--   * collapse runs of whitespace and trim
-- Spaces between words stay meaningful, so this is not fuzzy guessing.
create or replace function public._normalize_answer(p_text text)
returns text
language sql
immutable
set search_path = ''
as $$
  select btrim(
    regexp_replace(
      regexp_replace(
        translate(lower(coalesce(p_text, '')), '’‘“”–—…', ''),
        '[[:punct:]]', '', 'g'
      ),
      '\s+', ' ', 'g'
    )
  );
$$;

-- Validate and tidy a question before every insert/update.
create or replace function public._validate_question()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_prompt text;
  v_clean jsonb;
  v_seen text[];
  v_raw text;
  v_trim text;
  v_norm text;
  v_count integer;
  v_accepted text[];
  v_position integer;
begin
  v_prompt := btrim(coalesce(new.prompt, ''));
  if char_length(v_prompt) < 1 or char_length(v_prompt) > 500 then
    raise exception 'invalid_question: the question must be 1-500 characters';
  end if;
  new.prompt := v_prompt;

  if new.time_limit_seconds is null or new.time_limit_seconds < 5 or new.time_limit_seconds > 600 then
    raise exception 'invalid_question: time limit must be 5-600 seconds';
  end if;
  if new.points is null or new.points < 1 or new.points > 10000 then
    raise exception 'invalid_question: points must be 1-10000';
  end if;

  if new.type = 'mcq' then
    if new.options is null or jsonb_typeof(new.options) <> 'array' then
      raise exception 'invalid_question: multiple choice options must be a list';
    end if;
    v_count := jsonb_array_length(new.options);
    if v_count < 2 or v_count > 6 then
      raise exception 'invalid_question: multiple choice needs 2-6 options';
    end if;

    v_clean := '[]'::jsonb;
    v_seen := '{}'::text[];
    for v_raw in select value from jsonb_array_elements_text(new.options) loop
      v_trim := btrim(regexp_replace(v_raw, '\s+', ' ', 'g'));
      if char_length(v_trim) < 1 or char_length(v_trim) > 160 then
        raise exception 'invalid_question: each option must be 1-160 characters';
      end if;
      v_norm := public._normalize_answer(v_trim);
      if v_norm = '' then
        raise exception 'invalid_question: each option needs some letters or numbers';
      end if;
      if array_position(v_seen, v_norm) is not null then
        raise exception 'invalid_question: options must be different';
      end if;
      v_seen := array_append(v_seen, v_norm);
      v_clean := v_clean || jsonb_build_array(v_trim);
    end loop;

    if new.correct_index is null or new.correct_index < 0 or new.correct_index >= v_count then
      raise exception 'invalid_question: mark which option is correct';
    end if;

    new.options := v_clean;
    new.accepted_answers := '{}'::text[];

  elsif new.type = 'descriptive' then
    new.options := '[]'::jsonb;
    new.correct_index := null;

    if new.accepted_answers is null
       or coalesce(array_length(new.accepted_answers, 1), 0) < 1
       or coalesce(array_length(new.accepted_answers, 1), 0) > 50 then
      raise exception 'invalid_question: add 1-50 accepted answers';
    end if;

    v_accepted := '{}'::text[];
    v_seen := '{}'::text[];
    foreach v_raw in array new.accepted_answers loop
      v_trim := btrim(regexp_replace(coalesce(v_raw, ''), '\s+', ' ', 'g'));
      if char_length(v_trim) < 1 or char_length(v_trim) > 120 then
        raise exception 'invalid_question: accepted answers must be 1-120 characters';
      end if;
      v_norm := public._normalize_answer(v_trim);
      if v_norm = '' then
        raise exception 'invalid_question: accepted answers need some letters or numbers';
      end if;
      if array_position(v_seen, v_norm) is null then
        v_seen := array_append(v_seen, v_norm);
        v_accepted := array_append(v_accepted, v_trim);
      end if;
    end loop;
    new.accepted_answers := v_accepted;
  else
    raise exception 'invalid_question: type must be descriptive or mcq';
  end if;

  if new.position is null then
    select coalesce(max(q.position), -1) + 1 into v_position from public.questions q;
    new.position := v_position;
  end if;

  if tg_op = 'UPDATE' then
    new.updated_at := now();
  end if;

  return new;
end;
$$;

-- Six characters from a 32-symbol alphabet (no 0/O or 1/I confusion).
-- 256 is divisible by 32, so modulo bias is zero.
create or replace function public._generate_lobby_code()
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea;
  v_code text := '';
  i integer;
begin
  v_bytes := uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid());
  for i in 0..5 loop
    v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, i) % 32) + 1, 1);
  end loop;
  return v_code;
end;
$$;

-- Public Realtime broadcast helper. Broadcasts are only wake-up signals; no
-- answers, names or scores travel through Realtime. A broadcast failure must
-- never break a join, submission or state change, so errors are swallowed.
create or replace function public._realtime_notify(p_topic text, p_event text, p_payload jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform realtime.send(
    payload => p_payload,
    event => p_event,
    topic => p_topic,
    private => false
  );
exception
  when others then
    raise warning 'Realtime broadcast skipped: %', sqlerrm;
end;
$$;

create or replace function public._broadcast_lobby_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code text;
begin
  if tg_op = 'DELETE' then
    v_code := old.code;
  else
    v_code := new.code;
  end if;
  perform public._realtime_notify(
    'quiz:' || v_code,
    'lobby_changed',
    jsonb_build_object('entity', 'lobby', 'at', now())
  );
  return null;
end;
$$;

create or replace function public._broadcast_team_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lobby_id uuid;
  v_code text;
begin
  if tg_op = 'DELETE' then
    v_lobby_id := old.lobby_id;
  else
    v_lobby_id := new.lobby_id;
  end if;
  select l.code into v_code from public.lobbies l where l.id = v_lobby_id;
  if v_code is not null then
    perform public._realtime_notify(
      'quiz:' || v_code,
      'lobby_changed',
      jsonb_build_object('entity', 'team', 'at', now())
    );
  end if;
  return null;
end;
$$;

create or replace function public._broadcast_answer_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lobby_id uuid;
  v_code text;
begin
  if tg_op = 'DELETE' then
    v_lobby_id := old.lobby_id;
  else
    v_lobby_id := new.lobby_id;
  end if;
  select l.code into v_code from public.lobbies l where l.id = v_lobby_id;
  if v_code is not null then
    perform public._realtime_notify(
      'quiz:' || v_code,
      'lobby_changed',
      jsonb_build_object('entity', 'answer', 'at', now())
    );
  end if;
  return null;
end;
$$;

-- Validate a team id + secret token. Raises invalid_team_session if wrong.
create or replace function public._team_for_token(p_team_id uuid, p_token text)
returns public.teams
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_team public.teams%rowtype;
begin
  if p_team_id is null or p_token is null
     or char_length(p_token) < 16 or char_length(p_token) > 128 then
    raise exception 'invalid_team_session';
  end if;

  select * into v_team
  from public.teams t
  where t.id = p_team_id
    and t.token_hash = sha256(convert_to(p_token, 'UTF8'));

  if not found then
    raise exception 'invalid_team_session';
  end if;
  return v_team;
end;
$$;

-- Ranked leaderboard for a lobby. Highest score first; on a score tie the
-- lower total response time on correct answers ranks higher.
create or replace function public._leaderboard_json(p_lobby_id uuid, p_self_team_id uuid default null)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with totals as (
    select
      t.id as team_id,
      t.name,
      t.joined_at,
      coalesce(sum(a.points_awarded), 0)::integer as score,
      (count(a.id) filter (where a.is_correct))::integer as correct_count,
      coalesce(sum(a.response_ms) filter (where a.is_correct), 0)::bigint as total_correct_time_ms,
      count(a.id)::integer as answered_count
    from public.teams t
    left join public.answers a
      on a.team_id = t.id and a.lobby_id = t.lobby_id
    where t.lobby_id = p_lobby_id
    group by t.id, t.name, t.joined_at
  ),
  ranked as (
    select
      row_number() over (
        order by score desc, total_correct_time_ms asc, joined_at asc, team_id asc
      )::integer as rank,
      totals.*
    from totals
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'rank', rank,
        'team_id', team_id,
        'name', name,
        'score', score,
        'correct_count', correct_count,
        'answered_count', answered_count,
        'total_correct_time_ms', total_correct_time_ms,
        'is_self', (p_self_team_id is not null and team_id = p_self_team_id)
      )
      order by rank
    ),
    '[]'::jsonb
  )
  from ranked;
$$;

-- Move an active lobby forward to wherever the server clock says it should be.
-- Each next question starts exactly when the previous one ended, so a late
-- tick (or a reconnect after minutes offline) catches up without giving extra
-- time. Finishes the lobby after the last question's deadline.
create or replace function public._advance_lobby(p_lobby_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lobby public.lobbies%rowtype;
  v_now timestamptz := now();
  v_next_index integer;
  v_next public.lobby_questions%rowtype;
  v_deadline timestamptz;
begin
  select * into v_lobby from public.lobbies where id = p_lobby_id for update;
  if not found or v_lobby.status <> 'active' then
    return;
  end if;

  while v_lobby.status = 'active'
        and v_lobby.question_ends_at is not null
        and v_now >= v_lobby.question_ends_at
  loop
    v_next_index := v_lobby.current_index + 1;
    v_deadline := v_lobby.question_ends_at;

    select * into v_next
    from public.lobby_questions lq
    where lq.lobby_id = p_lobby_id and lq.question_index = v_next_index;

    if not found then
      update public.lobbies
         set status = 'finished',
             finished_at = v_deadline,
             question_started_at = null,
             question_ends_at = null
       where id = p_lobby_id;
      return;
    end if;

    update public.lobbies
       set current_index = v_next_index,
           question_started_at = v_deadline,
           question_ends_at = v_deadline + make_interval(secs => v_next.time_limit_seconds)
     where id = p_lobby_id
     returning * into v_lobby;
  end loop;
end;
$$;

-- Used by the optional pg_cron job in supabase/cron.sql.
create or replace function public.tick_active_lobbies()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  for v_id in select l.id from public.lobbies l where l.status = 'active' loop
    perform public._advance_lobby(v_id);
  end loop;
end;
$$;

-- ----------------------------------------------------------------------------
-- 3. TEAM RPCs (callable without an account, never expose answers/scores of others)
-- ----------------------------------------------------------------------------

create or replace function public.join_lobby(
  p_code text,
  p_team_name text,
  p_device_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code text;
  v_lobby public.lobbies%rowtype;
  v_device text;
  v_name text;
  v_norm text;
  v_token text;
  v_team_id uuid;
  v_constraint text;
begin
  v_code := upper(btrim(coalesce(p_code, '')));
  if v_code !~ '^[A-Z0-9]{6}$' then
    raise exception 'lobby_not_found';
  end if;

  v_device := btrim(coalesce(p_device_id, ''));
  if char_length(v_device) < 8 or char_length(v_device) > 128 then
    raise exception 'invalid_device';
  end if;

  -- Locking the lobby row serializes joins against start_quiz(): once a quiz
  -- starts, no join can slip in afterwards.
  select * into v_lobby from public.lobbies l where l.code = v_code for update;
  if not found then
    raise exception 'lobby_not_found';
  end if;
  if v_lobby.status <> 'waiting' then
    raise exception 'lobby_not_open';
  end if;

  v_name := btrim(regexp_replace(coalesce(p_team_name, ''), '\s+', ' ', 'g'));
  if char_length(v_name) < 2 or char_length(v_name) > 30 or v_name ~ '[[:cntrl:]]' then
    raise exception 'invalid_team_name';
  end if;
  v_norm := lower(v_name);

  if exists (
    select 1 from public.teams t
    where t.lobby_id = v_lobby.id and t.normalized_name = v_norm
  ) then
    raise exception 'team_name_taken';
  end if;

  if exists (
    select 1 from public.teams t
    where t.lobby_id = v_lobby.id and t.device_id = v_device
  ) then
    raise exception 'device_already_joined';
  end if;

  -- 64 hex characters of randomness. Only the hash is stored.
  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');

  insert into public.teams (lobby_id, name, normalized_name, device_id, token_hash)
  values (
    v_lobby.id,
    v_name,
    v_norm,
    v_device,
    sha256(convert_to(v_token, 'UTF8'))
  )
  returning id into v_team_id;

  return jsonb_build_object(
    'team_id', v_team_id,
    'token', v_token,
    'team_name', v_name,
    'lobby_id', v_lobby.id,
    'lobby_code', v_lobby.code
  );
exception
  when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'teams_lobby_device_key' then
      raise exception 'device_already_joined';
    else
      raise exception 'team_name_taken';
    end if;
end;
$$;

-- Everything a team device is allowed to know. Correct options and accepted
-- answers are NEVER included; while a question is active only the team's own
-- submitted answer is returned (not whether it is right).
create or replace function public.get_team_state(
  p_team_id uuid,
  p_token text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team public.teams%rowtype;
  v_lobby public.lobbies%rowtype;
  v_q public.lobby_questions%rowtype;
  v_total integer;
  v_team_count integer;
  v_score integer;
  v_result jsonb;
  v_question jsonb;
  v_answer jsonb;
begin
  v_team := public._team_for_token(p_team_id, p_token);

  -- Any connected host/team screen drives the server-clock state machine.
  perform public._advance_lobby(v_team.lobby_id);

  select * into v_team from public.teams t where t.id = v_team.id;
  if not found then
    raise exception 'invalid_team_session';
  end if;
  select * into v_lobby from public.lobbies l where l.id = v_team.lobby_id;
  if not found then
    raise exception 'invalid_team_session';
  end if;

  select count(*) into v_total from public.lobby_questions lq where lq.lobby_id = v_lobby.id;
  if v_lobby.status = 'waiting' then
    -- The snapshot is taken when the quiz starts; before that, report the bank size.
    select count(*) into v_total from public.questions q;
  end if;
  select count(*) into v_team_count from public.teams t where t.lobby_id = v_lobby.id;
  select coalesce(sum(a.points_awarded), 0)::integer into v_score
  from public.answers a where a.team_id = v_team.id;

  v_result := jsonb_build_object(
    'server_now', now(),
    'team', jsonb_build_object('id', v_team.id, 'name', v_team.name),
    'lobby', jsonb_build_object('id', v_lobby.id, 'code', v_lobby.code, 'status', v_lobby.status),
    'team_count', v_team_count,
    'total_questions', v_total,
    'score', v_score
  );

  if v_lobby.status = 'waiting' then
    return v_result;
  end if;

  if v_lobby.status = 'active' then
    select * into v_q
    from public.lobby_questions lq
    where lq.lobby_id = v_lobby.id and lq.question_index = v_lobby.current_index;

    if found then
      v_question := jsonb_build_object(
        'index', v_q.question_index,
        'number', v_q.question_index + 1,
        'total', v_total,
        'type', v_q.type,
        'prompt', v_q.prompt,
        'options', case when v_q.type = 'mcq' then v_q.options else null end,
        'time_limit_seconds', v_q.time_limit_seconds,
        'points', v_q.points,
        'started_at', v_lobby.question_started_at,
        'ends_at', v_lobby.question_ends_at
      );
      v_result := v_result || jsonb_build_object('question', v_question);
    end if;

    v_answer := null;
    select jsonb_build_object(
             'selected_index', a.selected_index,
             'answer_text', a.answer_text,
             'submitted_at', a.submitted_at
           )
      into v_answer
    from public.answers a
    where a.team_id = v_team.id
      and a.lobby_id = v_lobby.id
      and a.question_index = v_lobby.current_index;

    if v_answer is not null then
      v_result := v_result || jsonb_build_object('my_answer', v_answer);
    end if;
    return v_result;
  end if;

  -- Finished: share the leaderboard (never other teams' answers).
  v_result := v_result || jsonb_build_object(
    'leaderboard', public._leaderboard_json(v_lobby.id, v_team.id)
  );
  return v_result;
end;
$$;

-- Submit exactly one answer for the current question. Rejects late, duplicate,
-- stale-question, malformed and post-finish submissions. Timing and scoring
-- come from the database clock and question snapshot, never from the client.
create or replace function public.submit_answer(
  p_team_id uuid,
  p_token text,
  p_question_index integer,
  p_selected_index integer default null,
  p_answer_text text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team public.teams%rowtype;
  v_lobby public.lobbies%rowtype;
  v_q public.lobby_questions%rowtype;
  v_now timestamptz := now();
  v_selected integer;
  v_answer text;
  v_clean text;
  v_norm text;
  v_correct boolean := false;
  v_accepted text;
  v_limit_ms integer;
  v_response_ms integer;
  v_time_left_ms integer;
  v_points integer;
  v_answer_id uuid;
begin
  v_team := public._team_for_token(p_team_id, p_token);

  select * into v_lobby from public.lobbies l where l.id = v_team.lobby_id for update;
  if not found then
    raise exception 'invalid_team_session';
  end if;
  if v_lobby.status <> 'active' then
    raise exception 'quiz_not_active';
  end if;
  if p_question_index is null or p_question_index <> v_lobby.current_index then
    raise exception 'question_changed';
  end if;
  if v_lobby.question_started_at is null or v_lobby.question_ends_at is null then
    raise exception 'quiz_not_active';
  end if;
  if v_now >= v_lobby.question_ends_at then
    raise exception 'late_submission';
  end if;
  if v_now < v_lobby.question_started_at then
    raise exception 'quiz_not_active';
  end if;

  if exists (
    select 1 from public.answers a
    where a.team_id = v_team.id and a.question_index = p_question_index
  ) then
    raise exception 'duplicate_submission';
  end if;

  select * into v_q
  from public.lobby_questions lq
  where lq.lobby_id = v_lobby.id and lq.question_index = p_question_index;
  if not found then
    raise exception 'question_changed';
  end if;

  if v_q.type = 'mcq' then
    if p_selected_index is null
       or p_selected_index < 0
       or p_selected_index >= jsonb_array_length(v_q.options) then
      raise exception 'invalid_answer';
    end if;
    v_selected := p_selected_index;
    v_answer := btrim(v_q.options ->> p_selected_index);
    v_correct := (p_selected_index = v_q.correct_index);
  else
    if p_selected_index is not null then
      raise exception 'invalid_answer';
    end if;
    v_clean := btrim(regexp_replace(coalesce(p_answer_text, ''), '\s+', ' ', 'g'));
    if char_length(v_clean) < 1 or char_length(v_clean) > 300 then
      raise exception 'invalid_answer';
    end if;
    v_norm := public._normalize_answer(v_clean);
    if v_norm = '' then
      raise exception 'invalid_answer';
    end if;

    v_selected := null;
    v_answer := v_clean;

    foreach v_accepted in array v_q.accepted_answers loop
      if v_norm = public._normalize_answer(v_accepted) then
        v_correct := true;
        exit;
      end if;
    end loop;
  end if;

  v_limit_ms := v_q.time_limit_seconds * 1000;
  v_response_ms := floor(extract(epoch from (v_now - v_lobby.question_started_at)) * 1000)::integer;
  v_response_ms := least(v_limit_ms, greatest(0, v_response_ms));
  v_time_left_ms := floor(extract(epoch from (v_lobby.question_ends_at - v_now)) * 1000)::integer;
  v_time_left_ms := least(v_limit_ms, greatest(0, v_time_left_ms));

  v_points := case
    when v_correct then
      v_q.points + floor(v_q.points * 0.5 * v_time_left_ms / v_limit_ms)::integer
    else 0
  end;

  insert into public.answers (
    lobby_id, team_id, question_index, selected_index, answer_text, submitted_at,
    response_ms, time_left_ms, time_limit_ms, points_possible, is_correct, points_awarded
  ) values (
    v_lobby.id, v_team.id, p_question_index, v_selected, v_answer, v_now,
    v_response_ms, v_time_left_ms, v_limit_ms, v_q.points, v_correct, v_points
  )
  returning id into v_answer_id;

  -- Deliberately returns no correctness or points: nothing to learn mid-quiz.
  return jsonb_build_object('accepted', true, 'submitted_at', v_now);
exception
  when unique_violation then
    raise exception 'duplicate_submission';
end;
$$;

-- ----------------------------------------------------------------------------
-- 4. HOST RPCs (every function re-checks is_host(); RLS is a second layer)
-- ----------------------------------------------------------------------------

create or replace function public.create_lobby()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code text;
  v_lobby public.lobbies%rowtype;
  v_attempt integer := 0;
  v_constraint text;
begin
  if not public.is_host() then
    raise exception 'not_host';
  end if;
  if exists (select 1 from public.lobbies l where l.status in ('waiting', 'active')) then
    raise exception 'lobby_already_open';
  end if;
  if not exists (select 1 from public.questions q) then
    raise exception 'no_questions';
  end if;

  loop
    v_attempt := v_attempt + 1;
    v_code := public._generate_lobby_code();
    exit when not exists (select 1 from public.lobbies l where l.code = v_code);
    if v_attempt >= 20 then
      raise exception 'could_not_create_lobby';
    end if;
  end loop;

  insert into public.lobbies (code) values (v_code) returning * into v_lobby;

  return jsonb_build_object(
    'id', v_lobby.id,
    'code', v_lobby.code,
    'status', v_lobby.status,
    'created_at', v_lobby.created_at
  );
exception
  when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'lobbies_code_key' then
      raise exception 'could_not_create_lobby';
    else
      raise exception 'lobby_already_open';
    end if;
end;
$$;

create or replace function public.start_quiz(p_lobby_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lobby public.lobbies%rowtype;
  v_now timestamptz := now();
  v_count integer;
  v_first public.lobby_questions%rowtype;
begin
  if not public.is_host() then
    raise exception 'not_host';
  end if;

  -- Same lock as join_lobby(): starting and joining cannot interleave.
  select * into v_lobby from public.lobbies l where l.id = p_lobby_id for update;
  if not found then
    raise exception 'lobby_not_found';
  end if;
  if v_lobby.status <> 'waiting' then
    raise exception 'lobby_not_waiting';
  end if;

  select count(*) into v_count from public.questions q;
  if v_count = 0 then
    raise exception 'no_questions';
  end if;
  if not exists (select 1 from public.teams t where t.lobby_id = v_lobby.id) then
    raise exception 'no_teams';
  end if;

  -- Freeze the current question bank and order into this lobby.
  delete from public.lobby_questions lq where lq.lobby_id = v_lobby.id;
  insert into public.lobby_questions (
    lobby_id, question_index, source_question_id, type, prompt, options,
    correct_index, accepted_answers, time_limit_seconds, points
  )
  select
    v_lobby.id,
    (row_number() over (order by q.position asc, q.id asc) - 1)::integer,
    q.id, q.type, q.prompt, q.options, q.correct_index, q.accepted_answers,
    q.time_limit_seconds, q.points
  from public.questions q;

  select * into v_first
  from public.lobby_questions lq
  where lq.lobby_id = v_lobby.id and lq.question_index = 0;

  update public.lobbies
     set status = 'active',
         current_index = 0,
         question_started_at = v_now,
         question_ends_at = v_now + make_interval(secs => v_first.time_limit_seconds),
         started_at = v_now
   where id = v_lobby.id
   returning * into v_lobby;

  return jsonb_build_object(
    'lobby_id', v_lobby.id,
    'status', v_lobby.status,
    'question_started_at', v_lobby.question_started_at,
    'question_ends_at', v_lobby.question_ends_at,
    'server_now', v_now
  );
end;
$$;

create or replace function public.remove_team(p_team_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team public.teams%rowtype;
  v_lobby public.lobbies%rowtype;
begin
  if not public.is_host() then
    raise exception 'not_host';
  end if;
  select * into v_team from public.teams t where t.id = p_team_id;
  if not found then
    raise exception 'team_not_found';
  end if;
  select * into v_lobby from public.lobbies l where l.id = v_team.lobby_id for update;
  if not found then
    raise exception 'team_not_found';
  end if;
  if v_lobby.status <> 'waiting' then
    raise exception 'lobby_not_waiting';
  end if;
  delete from public.teams t where t.id = p_team_id;
end;
$$;

-- The host dashboard's live state + final results in one payload.
create or replace function public.get_host_state()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lobby public.lobbies%rowtype;
  v_teams jsonb;
  v_total integer;
  v_answered integer := 0;
  v_answered_ids jsonb := '[]'::jsonb;
  v_current public.lobby_questions%rowtype;
  v_result jsonb;
begin
  if not public.is_host() then
    raise exception 'not_host';
  end if;

  select * into v_lobby from public.lobbies l order by l.created_at desc, l.id desc limit 1;
  if not found then
    return jsonb_build_object(
      'server_now', now(),
      'lobby', null,
      'teams', '[]'::jsonb,
      'total_questions', (select count(*) from public.questions q),
      'answered_count', 0
    );
  end if;

  -- Advance on the server clock even if no team has polled recently.
  perform public._advance_lobby(v_lobby.id);
  select * into v_lobby from public.lobbies l where l.id = v_lobby.id;

  select coalesce(
    jsonb_agg(
      jsonb_build_object('id', t.id, 'name', t.name, 'joined_at', t.joined_at)
      order by t.joined_at asc, t.id asc
    ),
    '[]'::jsonb
  ) into v_teams
  from public.teams t where t.lobby_id = v_lobby.id;

  select count(*) into v_total from public.lobby_questions lq where lq.lobby_id = v_lobby.id;
  if v_lobby.status = 'waiting' then
    -- Nothing is frozen yet; show the size of the bank the lobby will start with.
    select count(*) into v_total from public.questions q;
  end if;

  v_result := jsonb_build_object(
    'server_now', now(),
    'lobby', jsonb_build_object(
      'id', v_lobby.id,
      'code', v_lobby.code,
      'status', v_lobby.status,
      'current_index', v_lobby.current_index,
      'created_at', v_lobby.created_at,
      'started_at', v_lobby.started_at,
      'finished_at', v_lobby.finished_at
    ),
    'teams', v_teams,
    'total_questions', v_total,
    'answered_count', 0
  );

  if v_lobby.status = 'active' then
    select * into v_current
    from public.lobby_questions lq
    where lq.lobby_id = v_lobby.id and lq.question_index = v_lobby.current_index;

    if found then
      select count(*)::integer, coalesce(jsonb_agg(a.team_id), '[]'::jsonb)
        into v_answered, v_answered_ids
      from public.answers a
      where a.lobby_id = v_lobby.id and a.question_index = v_lobby.current_index;

      v_result := v_result || jsonb_build_object(
        'answered_count', v_answered,
        'answered_team_ids', v_answered_ids,
        'current_question', jsonb_build_object(
          'index', v_current.question_index,
          'number', v_current.question_index + 1,
          'total', v_total,
          'type', v_current.type,
          'prompt', v_current.prompt,
          'options', case when v_current.type = 'mcq' then v_current.options else '[]'::jsonb end,
          'correct_index', v_current.correct_index,
          'accepted_answers', v_current.accepted_answers,
          'time_limit_seconds', v_current.time_limit_seconds,
          'points', v_current.points,
          'started_at', v_lobby.question_started_at,
          'ends_at', v_lobby.question_ends_at
        )
      );
    end if;

  elsif v_lobby.status = 'finished' then
    v_result := v_result || jsonb_build_object(
      'results', jsonb_build_object(
        'questions', coalesce((
          select jsonb_agg(
            jsonb_build_object(
              'index', lq.question_index,
              'number', lq.question_index + 1,
              'type', lq.type,
              'prompt', lq.prompt,
              'options', lq.options,
              'correct_index', lq.correct_index,
              'accepted_answers', lq.accepted_answers,
              'time_limit_seconds', lq.time_limit_seconds,
              'points', lq.points
            )
            order by lq.question_index asc
          )
          from public.lobby_questions lq
          where lq.lobby_id = v_lobby.id
        ), '[]'::jsonb),
        'leaderboard', public._leaderboard_json(v_lobby.id, null),
        'answers', coalesce((
          select jsonb_agg(
            jsonb_build_object(
              'id', a.id,
              'team_id', a.team_id,
              'question_index', a.question_index,
              'selected_index', a.selected_index,
              'answer_text', a.answer_text,
              'submitted_at', a.submitted_at,
              'response_ms', a.response_ms,
              'time_left_ms', a.time_left_ms,
              'time_limit_ms', a.time_limit_ms,
              'points_possible', a.points_possible,
              'is_correct', a.is_correct,
              'points_awarded', a.points_awarded,
              'graded_by_host', a.graded_by_host
            )
            order by a.question_index asc, a.team_id asc
          )
          from public.answers a
          where a.lobby_id = v_lobby.id
        ), '[]'::jsonb)
      )
    );
  end if;

  return v_result;
end;
$$;

-- Host override after the quiz. Points are recomputed from the stored snapshot:
-- right = base points + speed bonus from the original server-recorded time left;
-- wrong = 0. The leaderboard is computed from answers, so it updates instantly.
create or replace function public.set_answer_correct(
  p_answer_id uuid,
  p_is_correct boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_answer public.answers%rowtype;
  v_status text;
  v_points integer;
begin
  if not public.is_host() then
    raise exception 'not_host';
  end if;
  if p_is_correct is null then
    raise exception 'invalid_request';
  end if;

  select * into v_answer from public.answers a where a.id = p_answer_id for update;
  if not found then
    raise exception 'answer_not_found';
  end if;

  select l.status into v_status from public.lobbies l where l.id = v_answer.lobby_id;
  if v_status is distinct from 'finished' then
    raise exception 'quiz_not_finished';
  end if;

  v_points := case
    when p_is_correct then
      v_answer.points_possible
        + floor(v_answer.points_possible * 0.5 * v_answer.time_left_ms / v_answer.time_limit_ms)::integer
    else 0
  end;

  update public.answers
     set is_correct = p_is_correct,
         points_awarded = v_points,
         graded_by_host = true,
         graded_at = now()
   where id = p_answer_id
   returning * into v_answer;

  return jsonb_build_object(
    'answer_id', v_answer.id,
    'is_correct', v_answer.is_correct,
    'points_awarded', v_answer.points_awarded,
    'graded_by_host', v_answer.graded_by_host
  );
end;
$$;

-- Reorder the whole question bank atomically. The client sends the complete
-- list of question ids in the wanted order.
create or replace function public.reorder_questions(p_question_ids uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_len integer := coalesce(array_length(p_question_ids, 1), 0);
  v_count integer;
  i integer;
begin
  if not public.is_host() then
    raise exception 'not_host';
  end if;

  select count(*) into v_count from public.questions q;
  if p_question_ids is null
     or v_len <> v_count
     or exists (select 1 from unnest(p_question_ids) as x(id) where x.id is null)
     or (select count(distinct x.id) from unnest(p_question_ids) as x(id)) <> v_len
     or exists (
       select 1 from unnest(p_question_ids) as x(id)
       where not exists (select 1 from public.questions q where q.id = x.id)
     ) then
    raise exception 'question_list_mismatch';
  end if;

  for i in 1..v_len loop
    update public.questions
       set position = i - 1
     where id = p_question_ids[i];
  end loop;
end;
$$;

-- ----------------------------------------------------------------------------
-- 5. TRIGGERS
-- ----------------------------------------------------------------------------

create trigger questions_validate
  before insert or update on public.questions
  for each row execute function public._validate_question();

create trigger lobbies_broadcast
  after insert or update or delete on public.lobbies
  for each row execute function public._broadcast_lobby_change();

create trigger teams_broadcast
  after insert or update or delete on public.teams
  for each row execute function public._broadcast_team_change();

create trigger answers_broadcast
  after insert or update or delete on public.answers
  for each row execute function public._broadcast_answer_change();

-- ----------------------------------------------------------------------------
-- 6. ROW LEVEL SECURITY + TABLE PRIVILEGES
-- ----------------------------------------------------------------------------

alter table public.host_users enable row level security;
alter table public.questions enable row level security;
alter table public.lobbies enable row level security;
alter table public.lobby_questions enable row level security;
alter table public.teams enable row level security;
alter table public.answers enable row level security;

-- A signed-in user may read only their own row in host_users.
create policy host_users_select_self
  on public.host_users for select to authenticated
  using ((select auth.uid()) = user_id);

-- Only allow-listed hosts can read or write the question bank (direct CRUD).
create policy questions_host_all
  on public.questions for all to authenticated
  using (public.is_host())
  with check (public.is_host());

-- Hosts can read all quiz data. Writes go through the checked RPCs above.
create policy lobbies_host_select
  on public.lobbies for select to authenticated
  using (public.is_host());

create policy lobby_questions_host_select
  on public.lobby_questions for select to authenticated
  using (public.is_host());

create policy teams_host_select
  on public.teams for select to authenticated
  using (public.is_host());

create policy answers_host_select
  on public.answers for select to authenticated
  using (public.is_host());

-- Start from zero privileges for browser roles, then grant the minimum.
revoke all on table public.host_users from public, anon, authenticated;
revoke all on table public.questions from public, anon, authenticated;
revoke all on table public.lobbies from public, anon, authenticated;
revoke all on table public.lobby_questions from public, anon, authenticated;
revoke all on table public.teams from public, anon, authenticated;
revoke all on table public.answers from public, anon, authenticated;

grant select on table public.host_users to authenticated;
grant select, insert, update, delete on table public.questions to authenticated;
grant select on table public.lobbies to authenticated;
grant select on table public.lobby_questions to authenticated;
grant select on table public.teams to authenticated;
grant select on table public.answers to authenticated;

grant all on table public.host_users, public.questions, public.lobbies,
              public.lobby_questions, public.teams, public.answers
  to service_role;

-- ----------------------------------------------------------------------------
-- 7. FUNCTION PRIVILEGES
-- ----------------------------------------------------------------------------

-- Internal helpers: nobody in the browser roles may call these directly.
revoke all on function public._normalize_answer(text) from public, anon, authenticated;
revoke all on function public._validate_question() from public, anon, authenticated;
revoke all on function public._generate_lobby_code() from public, anon, authenticated;
revoke all on function public._realtime_notify(text, text, jsonb) from public, anon, authenticated;
revoke all on function public._broadcast_lobby_change() from public, anon, authenticated;
revoke all on function public._broadcast_team_change() from public, anon, authenticated;
revoke all on function public._broadcast_answer_change() from public, anon, authenticated;
revoke all on function public._team_for_token(uuid, text) from public, anon, authenticated;
revoke all on function public._leaderboard_json(uuid, uuid) from public, anon, authenticated;
revoke all on function public._advance_lobby(uuid) from public, anon, authenticated;
revoke all on function public.tick_active_lobbies() from public, anon, authenticated;

-- Host-only RPCs: signed-in users only; each function also checks is_host().
revoke all on function public.is_host() from public, anon, authenticated;
grant execute on function public.is_host() to authenticated;

revoke all on function public.create_lobby() from public, anon, authenticated;
grant execute on function public.create_lobby() to authenticated;

revoke all on function public.start_quiz(uuid) from public, anon, authenticated;
grant execute on function public.start_quiz(uuid) to authenticated;

revoke all on function public.get_host_state() from public, anon, authenticated;
grant execute on function public.get_host_state() to authenticated;

revoke all on function public.remove_team(uuid) from public, anon, authenticated;
grant execute on function public.remove_team(uuid) to authenticated;

revoke all on function public.set_answer_correct(uuid, boolean) from public, anon, authenticated;
grant execute on function public.set_answer_correct(uuid, boolean) to authenticated;

revoke all on function public.reorder_questions(uuid[]) from public, anon, authenticated;
grant execute on function public.reorder_questions(uuid[]) to authenticated;

-- Team RPCs: usable with the public API key, no account needed.
revoke all on function public.join_lobby(text, text, text) from public, anon, authenticated;
grant execute on function public.join_lobby(text, text, text) to anon, authenticated;

revoke all on function public.get_team_state(uuid, text) from public, anon, authenticated;
grant execute on function public.get_team_state(uuid, text) to anon, authenticated;

revoke all on function public.submit_answer(uuid, text, integer, integer, text) from public, anon, authenticated;
grant execute on function public.submit_answer(uuid, text, integer, integer, text) to anon, authenticated;
