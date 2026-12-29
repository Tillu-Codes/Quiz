// Shared PGlite (real PostgreSQL in WASM) harness for SQL tests and the mock API.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

const here = dirname(fileURLToPath(import.meta.url));
export const rootDir = join(here, '..');

export const HOST_ID = '11111111-1111-4111-8111-111111111111';
export const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';
export const HOST_EMAIL = 'host@example.com';
export const HOST_PASSWORD = 'correct-horse-battery';

// Stubs for the parts of a Supabase database that PGlite does not ship:
// auth.users / auth.uid(), roles, and realtime.send() writing to a table we can
// inspect from tests. Everything else is the exact schema.sql from the app.
export const PRELUDE_SQL = `
  create schema if not exists auth;
  create schema if not exists realtime;

  create table auth.users (
    id uuid primary key,
    email text unique not null,
    password text,
    created_at timestamptz not null default now()
  );

  create or replace function auth.uid()
  returns uuid language sql stable
  as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

  create table realtime.messages (
    id bigserial primary key,
    topic text not null,
    event text not null,
    payload jsonb,
    private boolean not null default true,
    created_at timestamptz not null default now()
  );

  create or replace function realtime.send(
    payload jsonb,
    event text,
    topic text,
    private boolean default true
  ) returns void language sql
  as $$ insert into realtime.messages (topic, event, payload, private) values (topic, event, payload, private) $$;

  do $$ begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then
      create role service_role nologin bypassrls;
    end if;
  end $$;

  grant usage on schema auth to public;
  grant execute on function auth.uid() to public;
  grant usage on schema public to anon, authenticated, service_role;
  grant usage, select on sequence realtime.messages_id_seq to public;
`;

export async function createDb({ withSchema = true } = {}) {
  const db = new PGlite();
  await db.exec(PRELUDE_SQL);
  if (withSchema) {
    const schema = readFileSync(join(rootDir, 'supabase', 'schema.sql'), 'utf8');
    await db.exec(schema);
  }
  return db;
}

export async function asRole(db, role, sub, fn) {
  // role: 'anon' | 'authenticated' | 'postgres'
  await db.query('select set_config($1, $2, false)', ['request.jwt.claim.sub', sub ?? '']);
  if (role === 'postgres') {
    await db.exec('reset role');
  } else {
    await db.exec(`set role ${role}`);
  }
  try {
    return await fn();
  } finally {
    await db.exec('reset role');
  }
}

export async function expectError(promise, pattern) {
  try {
    await promise;
  } catch (err) {
    const message = String(err?.message ?? err);
    if (pattern && !new RegExp(pattern, 'i').test(message)) {
      throw new Error(`Expected error matching /${pattern}/, got: ${message}`);
    }
    return message;
  }
  throw new Error(`Expected an error matching /${pattern}/, but the call succeeded`);
}

export async function seedHost(db, { id = HOST_ID, email = HOST_EMAIL, password = HOST_PASSWORD } = {}) {
  await db.query('insert into auth.users (id, email, password) values ($1, $2, $3) on conflict (id) do nothing', [id, email, password]);
  await db.query(
    'insert into public.host_users (user_id, email) values ($1, $2) on conflict (user_id) do nothing',
    [id, email]
  );
}

// Host convenience wrappers: call RPCs as an authenticated host.
export async function hostRpc(db, fn, args = {}, hostId = HOST_ID) {
  return asRole(db, 'authenticated', hostId, async () => {
    const keys = Object.keys(args);
    const params = keys.map((k, i) => `${k} => $${i + 1}`).join(', ');
    const res = await db.query(`select public.${fn}(${params}) as result`, keys.map((k) => args[k]));
    return res.rows[0].result;
  });
}

export async function teamRpc(db, fn, args = {}) {
  return asRole(db, 'anon', '', async () => {
    const keys = Object.keys(args);
    const params = keys.map((k, i) => `${k} => $${i + 1}`).join(', ');
    const res = await db.query(`select public.${fn}(${params}) as result`, keys.map((k) => args[k]));
    return res.rows[0].result;
  });
}

export async function seedQuestion(db, overrides = {}) {
  const q = {
    position: 0,
    type: 'mcq',
    prompt: 'Which planet is known as the Red Planet?',
    options: ['Venus', 'Mars', 'Jupiter', 'Mercury'],
    correct_index: 1,
    accepted_answers: [],
    time_limit_seconds: 5,
    points: 100,
    ...overrides,
  };
  const res = await db.query(
    `insert into public.questions (position, type, prompt, options, correct_index, accepted_answers, time_limit_seconds, points)
     values ($1, $2, $3, $4::jsonb, $5, $6::text[], $7, $8) returning *`,
    [q.position, q.type, q.prompt, JSON.stringify(q.options), q.correct_index, q.accepted_answers, q.time_limit_seconds, q.points]
  );
  return res.rows[0];
}
