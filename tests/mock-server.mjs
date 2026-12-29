// A local stand-in for Supabase used ONLY by the browser E2E tests.
// It runs the real supabase/schema.sql inside PGlite (Postgres in WASM) and
// speaks just enough of the Auth, PostgREST and Realtime protocols for
// supabase-js to work unmodified. It is not part of the deployed app.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { WebSocketServer } from 'ws';
import { createDb, seedHost, rootDir, HOST_ID, HOST_EMAIL, HOST_PASSWORD } from './db.mjs';

export const OTHER_EMAIL = 'other@example.com';
export const OTHER_PASSWORD = 'other-pass-12345';
const OTHER_ID = '33333333-3333-4333-8333-333333333333';
const ANON_KEY = 'mock-anon-key-for-local-e2e-tests-only';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const RPC = {
  is_host: { args: {}, ret: 'jsonb' },
  create_lobby: { args: {}, ret: 'jsonb' },
  start_quiz: { args: { p_lobby_id: 'uuid' }, ret: 'jsonb' },
  get_host_state: { args: {}, ret: 'jsonb' },
  remove_team: { args: { p_team_id: 'uuid' }, ret: 'void' },
  set_answer_correct: { args: { p_answer_id: 'uuid', p_is_correct: 'boolean' }, ret: 'jsonb' },
  reorder_questions: { args: { p_question_ids: 'uuid[]' }, ret: 'void' },
  join_lobby: { args: { p_code: 'text', p_team_name: 'text', p_device_id: 'text' }, ret: 'jsonb' },
  get_team_state: { args: { p_team_id: 'uuid', p_token: 'text' }, ret: 'jsonb' },
  submit_answer: {
    args: { p_team_id: 'uuid', p_token: 'text', p_question_index: 'integer', p_selected_index: 'integer', p_answer_text: 'text' },
    ret: 'jsonb',
  },
  tick_active_lobbies: { args: {}, ret: 'void' },
};

const QUESTION_COLUMNS = {
  position: 'integer',
  type: 'text',
  prompt: 'text',
  options: 'jsonb',
  correct_index: 'integer',
  accepted_answers: 'text[]',
  time_limit_seconds: 'integer',
  points: 'integer',
};

function b64url(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64').replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function makeJwt(user) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url({ alg: 'HS256', typ: 'JWT' });
  const payload = b64url({
    aud: 'authenticated',
    exp: now + 3600,
    iat: now,
    sub: user.id,
    email: user.email,
    role: 'authenticated',
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {},
    session_id: '44444444-4444-4444-8444-444444444444',
  });
  return header + '.' + payload + '.mock-signature';
}

function decodeJwt(token) {
  try {
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    if (payload && payload.role === 'authenticated' && typeof payload.sub === 'string') return payload;
  } catch (err) { /* not one of our tokens */ }
  return null;
}

function userJson(user) {
  const now = new Date(0).toISOString();
  return {
    id: user.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: user.email,
    email_confirmed_at: now,
    confirmed_at: now,
    phone: '',
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {},
    identities: [],
    created_at: now,
    updated_at: now,
    is_anonymous: false,
  };
}

function sessionJson(user) {
  const now = Math.floor(Date.now() / 1000);
  return {
    access_token: makeJwt(user),
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: now + 3600,
    refresh_token: 'rft.' + user.id,
    user: userJson(user),
  };
}

function pgErrorBody(err) {
  const code = err && err.code ? String(err.code) : 'P0001';
  let status = 400;
  if (code === '42501') status = 403;
  else if (code === '23505') status = 409;
  else if (code === '23503') status = 409;
  else if (code === '22P02' || code === '23514' || code === '23502') status = 400;
  return {
    status,
    body: {
      code,
      message: String((err && err.message) || err || 'unknown error'),
      details: (err && err.detail) || null,
      hint: (err && err.hint) || null,
    },
  };
}

export async function startMockServer({ port = 0, quiet = true } = {}) {
  const db = await createDb();
  await seedHost(db, { id: HOST_ID, email: HOST_EMAIL, password: HOST_PASSWORD });
  await db.query('insert into auth.users (id, email, password) values ($1, $2, $3)', [OTHER_ID, OTHER_EMAIL, OTHER_PASSWORD]);

  // PGlite is a single connection; serialise every database interaction.
  let chain = Promise.resolve();
  function withDb(fn) {
    const run = chain.then(fn, fn);
    chain = run.then(() => undefined, () => undefined);
    return run;
  }

  async function runAs(auth, fn) {
    return withDb(async () => {
      await db.query("select set_config('request.jwt.claim.sub', $1, false)", [auth.sub || '']);
      await db.exec('set role ' + auth.role);
      try {
        return await fn();
      } finally {
        await db.exec('reset role');
      }
    });
  }

  function log(...args) {
    if (!quiet) console.log('[mock]', ...args);
  }

  /* ----------------------------- realtime ----------------------------- */

  let lastRealtimeId = 0;
  const sockets = new Map(); // ws -> { topics:Set<string>, joinRefByTopic:Map }
  const realtimeLog = []; // every broadcast frame pushed, for assertions

  async function flushRealtime() {
    let rows;
    try {
      const res = await withDb(() => db.query('select id, topic, event, payload, private from realtime.messages where id > $1 order by id asc', [lastRealtimeId]));
      rows = res.rows;
    } catch (err) {
      log('realtime flush failed', err.message);
      return;
    }
    for (const row of rows) {
      lastRealtimeId = Number(row.id);
      const phoenixTopic = 'realtime:' + row.topic;
      realtimeLog.push({ topic: phoenixTopic, event: row.event, payload: row.payload, private: row.private });
      for (const [ws, info] of sockets) {
        const meta = info.topics.get(phoenixTopic);
        if (!meta || ws.readyState !== 1) continue;
        // Phoenix v1 wire format over text frames: [join_ref, ref, topic, event, payload]
        const frame = [meta.joinRef, null, phoenixTopic, 'broadcast', {
          type: 'broadcast',
          event: row.event,
          payload: row.payload,
        }];
        ws.send(JSON.stringify(frame));
      }
    }
  }

  function handleWsFrame(ws, info, data, isBinary) {
    if (isBinary) {
      log('binary frame (ignored)', data.length);
      return;
    }
    let msg;
    try {
      const parsed = JSON.parse(String(data));
      if (Array.isArray(parsed)) {
        msg = { join_ref: parsed[0], ref: parsed[1], topic: parsed[2], event: parsed[3], payload: parsed[4] };
      } else {
        msg = parsed;
      }
    } catch (err) {
      log('unparseable ws frame', String(data).slice(0, 200));
      return;
    }
    if (!msg || !msg.event) return;
    log('ws <-', msg.event, msg.topic, msg.ref);
    if (msg.event === 'phx_join') {
      const meta = { joinRef: msg.join_ref || msg.ref || null };
      info.topics.set(msg.topic, meta);
      const reply = [meta.joinRef, msg.ref, msg.topic, 'phx_reply', { status: 'ok', response: { postgres_changes: [] } }];
      ws.send(JSON.stringify(reply));
      // Catch the client up on anything broadcast before it joined.
      flushRealtime();
    } else if (msg.event === 'heartbeat') {
      ws.send(JSON.stringify([null, msg.ref, 'phoenix', 'phx_reply', { status: 'ok', response: {} }]));
    } else if (msg.event === 'phx_leave') {
      info.topics.delete(msg.topic);
      ws.send(JSON.stringify([msg.join_ref || null, msg.ref, msg.topic, 'phx_reply', { status: 'ok', response: {} }]));
    } else if (msg.event === 'access_token') {
      // Tokens are not verified for public (private: false) broadcast channels.
    } else {
      // Any other push gets a polite ok so client-side promises settle.
      if (msg.ref) ws.send(JSON.stringify([msg.join_ref || null, msg.ref, msg.topic, 'phx_reply', { status: 'ok', response: {} }]));
    }
  }

  /* ------------------------------ helpers ------------------------------ */

  function send(res, status, body, extraHeaders) {
    const headers = Object.assign({ 'Cache-Control': 'no-store' }, extraHeaders || {});
    if (body === undefined || body === null) {
      res.writeHead(status, headers);
      res.end();
      return;
    }
    const text = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json; charset=utf-8';
    res.writeHead(status, headers);
    res.end(text);
  }

  function sendPgError(res, err) {
    const mapped = pgErrorBody(err);
    log('db error', mapped.status, mapped.body.message);
    send(res, mapped.status, mapped.body);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  function authFromRequest(req) {
    const h = req.headers['authorization'] || '';
    const token = h.replace(/^Bearer\s+/i, '').trim();
    const claims = decodeJwt(token);
    if (claims) {
      return {
        role: 'authenticated',
        sub: claims.sub,
        email: claims.email || '',
        user: { id: claims.sub, email: claims.email || '' },
      };
    }
    return { role: 'anon', sub: '', email: '', user: null };
  }

  /* ------------------------------- auth ------------------------------- */

  async function handleAuth(req, res, url, bodyText) {
    const path = url.pathname;
    let body = {};
    if (bodyText) { try { body = JSON.parse(bodyText); } catch (err) { body = {}; } }

    if (path === '/auth/v1/token' && req.method === 'POST') {
      const grant = url.searchParams.get('grant_type');
      if (grant === 'password') {
        const email = String(body.email || '').trim();
        const password = String(body.password || '');
        const found = await withDb(() => db.query('select id, email, password from auth.users where lower(email) = lower($1) limit 1', [email]));
        const user = found.rows[0];
        if (!user || user.password !== password) {
          send(res, 400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
          return;
        }
        send(res, 200, sessionJson(user));
        return;
      }
      if (grant === 'refresh_token') {
        const rt = String(body.refresh_token || '');
        const id = rt.startsWith('rft.') ? rt.slice(4) : '';
        const found = id ? await withDb(() => db.query('select id, email from auth.users where id = $1', [id])) : { rows: [] };
        const user = found.rows[0];
        if (!user) {
          send(res, 400, { code: 400, error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token: Refresh Token Not Found' });
          return;
        }
        send(res, 200, sessionJson(user));
        return;
      }
      send(res, 400, { code: 400, error_code: 'unsupported_grant_type', msg: 'Unsupported grant type' });
      return;
    }
    if (path === '/auth/v1/logout' && req.method === 'POST') {
      send(res, 204, null);
      return;
    }
    if (path === '/auth/v1/user' && req.method === 'GET') {
      const auth = authFromRequest(req);
      if (!auth.user) {
        send(res, 401, { code: 401, error_code: 'bad_jwt', msg: 'invalid JWT' });
        return;
      }
      send(res, 200, userJson(auth.user));
      return;
    }
    send(res, 404, { code: 404, msg: 'auth route not mocked: ' + req.method + ' ' + path });
  }

  /* -------------------------------- RPC ------------------------------- */

  async function handleRpc(req, res, url, bodyText) {
    const fn = url.pathname.slice('/rest/v1/rpc/'.length);
    const spec = RPC[fn];
    if (!spec) {
      send(res, 404, { code: 'PGRST202', message: 'Could not find the function public.' + fn + ' in the schema cache' });
      return;
    }
    let args = {};
    if (bodyText) {
      try { args = JSON.parse(bodyText) || {}; } catch (err) {
        send(res, 400, { code: 'PGRST102', message: 'Invalid JSON body' });
        return;
      }
    }
    const keys = Object.keys(args);
    for (const k of keys) {
      if (!(k in spec.args)) {
        send(res, 404, { code: 'PGRST202', message: 'Could not find the function public.' + fn + ' with parameter ' + k });
        return;
      }
    }
    const allKeys = Object.keys(spec.args);
    const params = allKeys.map((k, i) => k + ' => $' + (i + 1) + '::' + spec.args[k]).join(', ');
    const values = allKeys.map((k) => (k in args && args[k] !== undefined ? args[k] : null));
    const auth = authFromRequest(req);
    try {
      const result = await runAs(auth, async () => {
        const out = await db.query('select public.' + fn + '(' + params + ') as result', values);
        return out.rows[0].result;
      });
      if (spec.ret === 'void' || result === undefined) {
        send(res, 204, null);
      } else {
        send(res, 200, result === null ? 'null' : result);
      }
    } catch (err) {
      if (err && /does not exist|permission denied for function/i.test(String(err.message))) {
        // PostgREST reports a missing EXECUTE privilege as a 401/404 style error.
        send(res, 403, { code: '42501', message: String(err.message), details: null, hint: null });
        return;
      }
      sendPgError(res, err);
    }
  }

  /* ----------------------------- questions ---------------------------- */

  async function handleQuestions(req, res, url, bodyText) {
    const auth = authFromRequest(req);
    const wantsObject = /application\/vnd\.pgrst\.object\+json/.test(String(req.headers['accept'] || ''));
    const prefer = String(req.headers['prefer'] || '');

    function finish(rows, status) {
      if (wantsObject) {
        if (rows.length !== 1) {
          send(res, 406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'The result contains ' + rows.length + ' rows' });
          return;
        }
        send(res, status, rows[0]);
        return;
      }
      send(res, status, rows);
    }

    try {
      if (req.method === 'GET') {
        const where = [];
        const values = [];
        for (const [key, raw] of url.searchParams) {
          if (key === 'select' || key === 'order' || key === 'limit' || key === 'offset') continue;
          const m = /^eq\.(.*)$/.exec(raw);
          if (m && (key === 'id' || key in QUESTION_COLUMNS)) {
            values.push(m[1]);
            where.push(key + ' = $' + values.length + (key === 'id' ? '::uuid' : '::' + QUESTION_COLUMNS[key]));
          }
        }
        const orders = url.searchParams.getAll('order').flatMap((o) => o.split(',')).map((o) => {
          const [col, dir] = o.split('.');
          if (!['position', 'id', 'created_at', 'updated_at'].includes(col)) return null;
          return col + (dir === 'desc' ? ' desc' : ' asc');
        }).filter(Boolean);
        const sql = 'select * from public.questions' + (where.length ? ' where ' + where.join(' and ') : '') +
          (orders.length ? ' order by ' + orders.join(', ') : '');
        const rows = await runAs(auth, async () => (await db.query(sql, values)).rows);
        finish(rows, 200);
        return;
      }

      if (req.method === 'POST') {
        const payload = bodyText ? JSON.parse(bodyText) : {};
        const items = Array.isArray(payload) ? payload : [payload];
        const rows = [];
        for (const item of items) {
          const cols = Object.keys(item).filter((k) => k in QUESTION_COLUMNS);
          const vals = cols.map((c) => {
            const v = item[c];
            if (c === 'options') return JSON.stringify(v === undefined || v === null ? [] : v);
            if (c === 'accepted_answers') return Array.isArray(v) ? v : [];
            return v === undefined ? null : v;
          });
          const placeholders = cols.map((c, i) => '$' + (i + 1) + '::' + QUESTION_COLUMNS[c]);
          const sql = cols.length
            ? 'insert into public.questions (' + cols.join(', ') + ') values (' + placeholders.join(', ') + ') returning *'
            : 'insert into public.questions default values returning *';
          const out = await runAs(auth, () => db.query(sql, vals));
          rows.push(out.rows[0]);
        }
        if (prefer.includes('return=representation')) finish(rows, 201);
        else send(res, 201, null);
        return;
      }

      if (req.method === 'PATCH') {
        const payload = bodyText ? JSON.parse(bodyText) : {};
        const cols = Object.keys(payload).filter((k) => k in QUESTION_COLUMNS);
        const values = [];
        const sets = cols.map((c) => {
          let v = payload[c];
          if (c === 'options') v = JSON.stringify(v === undefined || v === null ? [] : v);
          if (c === 'accepted_answers') v = Array.isArray(v) ? v : [];
          values.push(v);
          return c + ' = $' + values.length + '::' + QUESTION_COLUMNS[c];
        });
        const where = [];
        for (const [key, raw] of url.searchParams) {
          if (key === 'select') continue;
          const m = /^eq\.(.*)$/.exec(raw);
          if (m && (key === 'id' || key in QUESTION_COLUMNS)) {
            values.push(m[1]);
            where.push(key + ' = $' + values.length + (key === 'id' ? '::uuid' : '::' + QUESTION_COLUMNS[key]));
          }
        }
        const sql = 'update public.questions set ' + (sets.length ? sets.join(', ') : 'prompt = prompt') +
          (where.length ? ' where ' + where.join(' and ') : ' where false') + ' returning *';
        const rows = await runAs(auth, async () => (await db.query(sql, values)).rows);
        if (prefer.includes('return=representation') || wantsObject) finish(rows, 200);
        else send(res, 204, null);
        return;
      }

      if (req.method === 'DELETE') {
        const values = [];
        const where = [];
        for (const [key, raw] of url.searchParams) {
          if (key === 'select') continue;
          const m = /^eq\.(.*)$/.exec(raw);
          if (m && (key === 'id' || key in QUESTION_COLUMNS)) {
            values.push(m[1]);
            where.push(key + ' = $' + values.length + (key === 'id' ? '::uuid' : '::' + QUESTION_COLUMNS[key]));
          }
        }
        const sql = 'delete from public.questions' + (where.length ? ' where ' + where.join(' and ') : ' where false') + ' returning *';
        const rows = await runAs(auth, async () => (await db.query(sql, values)).rows);
        if (prefer.includes('return=representation')) finish(rows, 200);
        else send(res, 204, null);
        return;
      }
      send(res, 405, { message: 'method not allowed' });
    } catch (err) {
      sendPgError(res, err);
    }
  }

  /* ------------------------------ static ------------------------------ */

  async function serveStatic(req, res, url, port) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { send(res, 405, { message: 'method not allowed' }); return; }
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    if (rel === '/js/config.js') {
      const js = 'window.QUIZ_CONFIG = ' + JSON.stringify({
        SUPABASE_URL: 'http://127.0.0.1:' + port,
        SUPABASE_ANON_KEY: ANON_KEY,
        EVENT_NAME: 'Live Quiz',
      }) + ';\n';
      send(res, 200, js, { 'Content-Type': 'text/javascript; charset=utf-8' });
      return;
    }
    const target = normalize(join(rootDir, rel));
    if (!target.startsWith(rootDir + sep) || target.includes(sep + 'tests' + sep) || target.includes(sep + 'supabase' + sep)) {
      send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }
    try {
      const data = await readFile(target);
      send(res, 200, data, { 'Content-Type': MIME[extname(target).toLowerCase()] || 'application/octet-stream' });
    } catch (err) {
      send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
  }

  /* ------------------------------ server ------------------------------ */

  let portRef = 0;

  async function route(req, res) {
    const origin = req.headers.origin || '*';
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS, HEAD');
    res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] ||
      'authorization, x-client-info, apikey, content-type, prefer, accept, accept-profile, content-profile, x-supabase-api-version, range, x-upsert');
    res.setHeader('Access-Control-Expose-Headers', 'content-range, content-location');
    res.setHeader('Access-Control-Max-Age', '600');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, 'http://127.0.0.1:' + portRef);
    const path = url.pathname;
    try {
      if (path.startsWith('/auth/v1/')) {
        const body = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : '';
        await handleAuth(req, res, url, body);
        return;
      }
      if (path.startsWith('/rest/v1/rpc/')) {
        const body = await readBody(req);
        await handleRpc(req, res, url, body);
        await flushRealtime();
        return;
      }
      if (path === '/rest/v1/questions') {
        const body = (req.method === 'POST' || req.method === 'PATCH') ? await readBody(req) : '';
        await handleQuestions(req, res, url, body);
        await flushRealtime();
        return;
      }
      const tableMatch = /^\/rest\/v1\/([a-z_]+)$/.exec(path);
      if (tableMatch && ['host_users', 'lobbies', 'lobby_questions', 'teams', 'answers'].includes(tableMatch[1])) {
        if (req.method !== 'GET') {
          send(res, 404, { code: 'PGRST205', message: 'Mock only supports SELECT on ' + tableMatch[1] });
          return;
        }
        const auth = authFromRequest(req);
        try {
          const rows = await runAs(auth, async () => (await db.query('select * from public.' + tableMatch[1] + ' limit 200')).rows);
          send(res, 200, rows);
        } catch (err) {
          sendPgError(res, err);
        }
        return;
      }
      if (path.startsWith('/rest/v1/')) {
        send(res, 404, { code: 'PGRST205', message: 'Could not find the table in the schema cache' });
        return;
      }
      await serveStatic(req, res, url, portRef);
    } catch (err) {
      log('unhandled', err && err.stack);
      if (!res.headersSent) send(res, 500, { message: 'Mock server error: ' + (err && err.message) });
      else res.end();
    }
  }

  const server = createServer(route);
  const wss = new WebSocketServer({ server, path: '/realtime/v1/websocket' });
  wss.on('connection', (ws) => {
    const info = { topics: new Map() };
    sockets.set(ws, info);
    ws.on('message', (data, isBinary) => handleWsFrame(ws, info, data, isBinary));
    ws.on('close', () => sockets.delete(ws));
    ws.on('error', () => sockets.delete(ws));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  portRef = server.address().port;
  const url = 'http://127.0.0.1:' + portRef;
  log('listening on', url);

  return {
    url,
    port: portRef,
    db,
    anonKey: ANON_KEY,
    realtimeLog,
    withDb,
    async close() {
      for (const ws of sockets.keys()) { try { ws.terminate(); } catch (err) { /* ignore */ } }
      await new Promise((resolve) => wss.close(() => resolve()));
      await new Promise((resolve) => server.close(() => resolve()));
      await db.close();
    },
  };
}

// Allow running the mock standalone for manual poking: `node tests/mock-server.mjs 54321`
if (process.argv[1] && process.argv[1].endsWith('mock-server.mjs')) {
  const port = Number(process.argv[2] || 0);
  const mock = await startMockServer({ port, quiet: false });
  console.log('Mock Supabase + static app running at ' + mock.url);
  console.log('Host login: ' + HOST_EMAIL + ' / ' + HOST_PASSWORD);
  console.log('Non-host login: ' + OTHER_EMAIL + ' / ' + OTHER_PASSWORD);
}
