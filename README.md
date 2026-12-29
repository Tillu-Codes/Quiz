# Live Quiz

A simple, reliable live quiz website for events — plain HTML/CSS/JS front end with Supabase (database, auth, Realtime), deployable on free static hosting and usable on phones/laptops.

## Quickstart

1. **Create a Supabase project** at <https://supabase.com>.

2. **Run the schema** — in the Supabase SQL Editor, run `supabase/schema.sql` from this folder.

3. **Create a host account** — in Supabase Auth, disable public sign‑up, then add your host user’s `email` to the `host_users` table (the `user_id` must match the `auth.users.id`):

   ```sql
   insert into public.host_users (user_id, email) values ('<HOST_UUID>', '<host@example.com>') on conflict (user_id) do nothing;
   ```

4. **Fill in `js/config.js`** with your Project URL and anon (publishable) key:

   ```js
   window.QUIZ_CONFIG = {
     SUPABASE_URL: 'https://abcdefghijklm.supabase.co',
     SUPABASE_ANON_KEY: 'YOUR_PUBLISHABLE_KEY',
     EVENT_NAME: 'Live Quiz'
   };
   ```

5. **Open `index.html`** in a browser (or deploy to Netlify Drop, Cloudflare Pages, or GitHub Pages).

6. **Sign in as host** with the email/password you created in step 3.

7. **Add questions** via the host dashboard (Multiple choice 2–6 options, or typed/descriptive answers).

8. **Open a lobby** — the host clicks “Open lobby”, shares the 6‑character code with teams.

9. **Teams join** at `#/join?code=<CODE>` — no account needed, one device per team.

10. **Start the quiz** — the host clicks “Start quiz”. Questions advance automatically as the server timer reaches zero.

11. **Review answers** after the quiz — the host can mark answers right/wrong, the leaderboard recalculates instantly.

12. **Download CSV** — results include BOM, CRLF, 17 columns, and formula‑injection‑guarded cells.

## Scoring

- **Correct answer**: base points + speed bonus up to 50% based on time left on the question timer.
- **Wrong / no answer**: 0 points.
- **Ties**: broken by lowest total time on correct answers, then by join order.

## Security Model

- **Host‑only writes** are enforced by Row Level Security (RLS) and `SECURITY DEFINER` RPCs.
- Correct answers are **never sent to team devices** — the `get_team_state` RPC returns only the team's own submitted answer (no `correct_index`, `accepted_answers`, `is_correct`, `points_awarded`, or `token_hash`).
- All host‑only RPCs (`create_lobby`, `start_quiz`, `remove_team`, `set_answer_correct`, `reorder_questions`, `get_host_state`) are granted only to `authenticated` users via the `host_users` allow‑list.
- Team devices (`anon`) can only call `join_lobby`, `get_team_state`, and `submit_answer` — and never receive another team’s data.
- After the quiz finishes, `submit_answer` is rejected with `quiz_not_active`.

## Running the Tests

The project includes two test suites:

### SQL tests (PGlite)

```bash
cd tests
npm install          # installs @electric-sql/pglite, playwright, ws
npm run test:sql     # runs node sql.test.mjs (24 tests, ~65s)
```

These test schema correctness, MCQ/descriptive validation, scoring, duplicate/session/late rejection, auto‑advance, tie‑breaks, CSV generation, and RLS/privileges.

### E2E browser tests (Playwright)

```bash
cd tests
npx playwright install chromium   # downloads chromium_headless_shell
npm run test:e2e                  # runs node e2e.test.mjs (headless Chromium against mock Supabase)
```

The E2E suite walks through the full event:

- Host sign‑in, question editor, lobby creation
- Five teams (including a mobile viewport) join, answer MCQ and typed questions
- Duplicate name, duplicate device, and removal are tested
- Host page closes; teams continue on server‑clock driven timing
- Q1, Q2 (normalisation, duplicate‑submit rejection), Q3
- Team‑state key audit (no `correct_index`, `accepted_answers`, `token_hash` leaks)
- Cross‑team token rejection, forged token rejection
- Anonymous API / RPC denial on all six tables and seven host RPCs
- Late/submit‑after‑finish rejection
- Final leaderboards on every device (top‑3 podium, `.is‑self` / `.you‑badge`)
- Answer review and host grading overrides (right/wrong marks, leaderboard recalculates)
- CSV export (BOM + CRLF, 17 columns, formula‑injection guards)
- New lobby after finish, rejoining with the same device
- Non‑host account refused in UI and by the API

**Known limitations (untested without a live Supabase project and Docker):**

- Real hosted Supabase Auth/PostgREST/Realtime behavior
- Real phone hardware testing
- Deployments to Netlify Drop / Cloudflare Pages / GitHub Pages with a real project
- `pg_cron` and real event load
- The `tests/_probe.mjs`, `tests/_probe2.mjs`, `tests/_inspect.mjs` and `artifacts/probe-host.png` files have been removed.

## Folder structure

```
├── index.html            # app shell, script order is significant
├── css/styles.css        # calm, large‑text, big‑button design
├── js/config.js          # ← fill in your Supabase URL + anon key
├── js/core.js            # shared helpers (toast, CSV, podium, board, timer, normalization)
├── js/editor.js          # host question editor dialog
├── js/host.js            # host sign‑in, dashboard, live view, results, CSV
├── js/team.js            # join screen, waiting, question, results, auto‑advance
├── js/app.js             # router (hash‑based #/join, #/play, #/host) and boot
├── js/vendor/supabase.min.js  # UMD build @supabase/supabase-js@2.121.0 (MIT)
├── supabase/schema.sql   # backend source of truth (tables, RLS, RPCs, triggers, grants)
├── supabase/cron.sql     # optional pg_cron schedule (tick_active_lobbies every 2s)
└── tests/
    ├── db.mjs            # PGlite harness (createDb, seedHost, RPC wrappers)
    ├── mock-server.mjs   # PGlite‑backed mock Supabase + static server for E2E
    ├── sql.test.mjs      # 24 passing SQL tests
    ├── e2e/
    │   ├── test.mjs      # test runner (loads setup/play/finish phases)
    │   ├── helpers.mjs   # check harness, artifcats, HTTP/RPC helpers
    │   ├── dom.mjs       # CSV parsing, board/podium/review extraction
    │   ├── setup.mjs     # host sign‑in, question editor, lobby, teams
    │   ├── play.mjs      # live quiz flow (host close, teams play)
    │   └── finish.mjs    # non‑host refusal, grading overrides, CSV, new lobby
    ├── package.json      # scripts: test:sql, test:e2e
    └── artifacts/        # screenshots and downloaded CSV (created by tests)
```

## Honest limitations

- No live Supabase project credentials were available, so **real hosted Supabase Auth, PostgREST, and Realtime** behavior, **real phone hardware**, and **real hosting deployments** (Netlify Drop, Cloudflare Pages, GitHub Pages) remain untested.
- The E2E mock server uses **PGlite (Postgres in WASM)** and a **hand‑coded protocol surface** — it is sufficient for the planned flows but does not replicate every edge case of a production Supabase project.
- Real‑clock timing in the mock can cause minor score variations (speed‑bonus ceilings, question‑advance boundaries). The SQL and E2E tests are designed to be tolerant of this, and any flakiness is documented in the test output.
- The `tests/_probe.mjs`, `tests/_probe2.mjs`, `tests/_inspect.mjs` and `artifacts/probe-host.png` files have been removed before finishing.
