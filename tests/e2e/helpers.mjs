// Shared helpers for the Playwright end-to-end suite (tests only; not deployed).
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const ARTIFACTS_DIR = join(here, '..', 'artifacts');

/* ------------------------------------------------------------------ */
/* Tiny check harness                                                  */
/* ------------------------------------------------------------------ */

let checksPassed = 0;
export function passedCount() { return checksPassed; }
export function note(msg) { console.log('    - ' + msg); }
export function heading(msg) { console.log('\n== ' + msg + ' =='); }

export function check(cond, msg, detail) {
  if (cond) { checksPassed++; return; }
  let suffix = '';
  if (detail !== undefined) {
    const text = typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2);
    suffix = '\n      got: ' + (text.length > 1800 ? text.slice(0, 1800) + '...' : text);
  }
  throw new Error(msg + suffix);
}

export function eq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { checksPassed++; return; }
  throw new Error(msg + '\n      expected: ' + e + '\n      actual:   ' + a);
}

export function matches(value, regex, msg) {
  if (regex.test(String(value))) { checksPassed++; return; }
  throw new Error(msg + '\n      ' + regex + ' did not match ' + JSON.stringify(value));
}

export async function step(name, fn) {
  console.log('\n== ' + name + ' ==');
  try {
    await fn();
  } catch (err) {
    err.message = '[' + name + '] ' + err.message;
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Artifacts, contexts, page tracking                                  */
/* ------------------------------------------------------------------ */

export function resetArtifacts() {
  rmSync(ARTIFACTS_DIR, { recursive: true, force: true });
  mkdirSync(ARTIFACTS_DIR, { recursive: true });
}

export async function newContext(t, options = {}) {
  const ctx = await t.browser.newContext({ viewport: { width: 1280, height: 900 }, ...options });
  t.contexts.push(ctx);
  return ctx;
}

export function track(t, page, label) {
  t.tracked.push({ page, label });
  page.on('pageerror', (err) => {
    t.pageErrors.push(label + ': ' + (err && err.stack ? err.stack : String(err)));
  });
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    // Deliberate bad-password, duplicate-join and permission probes make the
    // browser log "Failed to load resource: ... 4xx"; everything else is a bug.
    if (/Failed to load resource: the server responded with a status of 4\d\d/.test(text)) {
      t.consoleNoise.push(label + ': ' + text);
      return;
    }
    t.consoleProblems.push(label + ': ' + text);
  });
  return page;
}

export async function openPage(t, ctx, label) {
  return track(t, await ctx.newPage(), label);
}

export async function shot(t, page, filename, options = {}) {
  await page.screenshot({ path: join(t.artifactsDir, filename), ...options });
  note('screenshot ' + filename);
}

/* ------------------------------------------------------------------ */
/* Direct HTTP helpers (same REST surface the browser uses)            */
/* ------------------------------------------------------------------ */

export async function api(t, path, { method = 'GET', token, body, headers = {} } = {}) {
  const h = { apikey: t.anonKey, ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(t.base + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let parsed = text;
  if (text) { try { parsed = JSON.parse(text); } catch (err) { /* keep raw text */ } } else parsed = null;
  return { status: res.status, body: parsed, text };
}

export function rpc(t, name, args = {}, opts = {}) {
  return api(t, '/rest/v1/rpc/' + name, { method: 'POST', body: args, ...opts });
}

export async function loginApi(t, email, password) {
  const res = await api(t, '/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password } });
  check(res.status === 200 && res.body && res.body.access_token, 'API login succeeds for ' + email, res.body);
  return res.body.access_token;
}

export async function teamSession(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('lq.team.v1')));
}

export async function waitToast(page, regex, timeout = 10000) {
  const toast = page.locator('#toast-region .toast').filter({ hasText: regex }).first();
  await toast.waitFor({ state: 'visible', timeout });
  return (await toast.textContent()).trim();
}

/* ------------------------------------------------------------------ */
/* Waiting helpers for game screens                                    */
/* ------------------------------------------------------------------ */

export async function waitWaiting(page, timeout = 15000) {
  // The connecting card also uses .waiting-card, so wait for the real one.
  await page.waitForSelector('.waiting-card [data-waiting-count]', { timeout });
}

export async function waitQuestion(page, index, timeout = 30000) {
  await page.waitForSelector('.question-card[data-question-index="' + index + '"]', { timeout });
}

export async function waitResults(page, timeout = 20000) {
  await page.waitForSelector('.results-card', { timeout });
}

export async function questionIndex(page) {
  const el = await page.$('.question-card');
  return el ? Number(await el.getAttribute('data-question-index')) : null;
}

// Records whether the "Time's up" note or the "Answer received" banner was ever
// shown inside #play-main, even briefly. A MutationObserver catches the state
// before the next poll swaps in the following question.
export async function installExpiryTrace(page) {
  await page.evaluate(() => {
    window.__lqTrace = { expiredSeen: false, lockedSeen: false };
    const main = document.getElementById('play-main');
    const read = () => {
      const note = main.querySelector('[data-expired-note]');
      const locked = main.querySelector('[data-locked]');
      if (note && !note.hidden) window.__lqTrace.expiredSeen = true;
      if (locked && !locked.hidden) window.__lqTrace.lockedSeen = true;
    };
    read();
    const obs = new MutationObserver(read);
    obs.observe(main, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'class'] });
    window.__lqTraceObs = obs;
  });
}

export async function readExpiryTrace(page) {
  return page.evaluate(() => ({
    expiredSeen: Boolean(window.__lqTrace && window.__lqTrace.expiredSeen),
    lockedSeen: Boolean(window.__lqTrace && window.__lqTrace.lockedSeen)
  }));
}

export async function stopExpiryTrace(page) {
  await page.evaluate(() => { if (window.__lqTraceObs) { window.__lqTraceObs.disconnect(); window.__lqTraceObs = null; } });
}

export async function waitForCondition(t, fn, { timeout = 8000, interval = 50, label = 'condition' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('Timed out waiting for ' + label);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}
