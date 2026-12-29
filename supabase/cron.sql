-- ============================================================================
-- OPTIONAL: automatic server-side ticking even when nobody has the app open.
--
-- You do NOT need this for a normal quiz: every open host/team screen calls a
-- server RPC about every half second, and those RPCs advance the quiz on the
-- database clock. If every screen is closed, the quiz still catches up the
-- moment anyone reconnects. This job simply advances the lobby every 2 seconds
-- in the background as well.
--
-- Run after schema.sql. If your Supabase project does not allow pg_cron,
-- skip this file — the app works without it.
-- ============================================================================

create extension if not exists pg_cron;

select cron.unschedule(jobid)
from cron.job
where jobname = 'live-quiz-auto-advance';

select cron.schedule(
  'live-quiz-auto-advance',
  '2 seconds',
  $$select public.tick_active_lobbies();$$
);
