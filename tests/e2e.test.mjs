// End-to-end browser test for Live Quiz.
//
// Runs the real static app in headless Chromium (Playwright) against a local
// mock Supabase server backed by PGlite running the real supabase/schema.sql.
// The phases live in tests/e2e/: setup.mjs, play.mjs and finish.mjs.
//
// Run from the tests/ folder:  node e2e.test.mjs   (or: npm run test:e2e)
import { chromium } from 'playwright';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMockServer } from './mock-server.mjs';
import { ARTIFACTS_DIR, resetArtifacts, passedCount, note } from './e2e/helpers.mjs';
import { runSetup } from './e2e/setup.mjs';
import { runPlay } from './e2e/play.mjs';
import { runFinish } from './e2e/finish.mjs';

const startedAt = Date.now();
let mock = null;
let browser = null;
let exitCode = 0;

function makeState() {
  return {
    artifactsDir: null,
    base: mock.url,
    anonKey: mock.anonKey,
    mock,
    browser,
    contexts: [],
    tracked: [],
    consoleNoise: [],
    consoleProblems: [],
    pageErrors: [],
    hostCtx: null,
    hostPage: null,
    host: null,
    code: null,
    team: {},
    sessions: {},
    initialBoard: null,
    finalBoard: null
  };
}

async function dumpFailure(t, err) {
  console.error('\nFAILED: ' + (err && err.stack ? err.stack : String(err)));
  if (!t) return;
  for (const { page, label } of t.tracked) {
    try {
      if (page.isClosed()) continue;
      const safe = label.replace(/[^a-z0-9_-]+/gi, '-');
      await page.screenshot({ path: join(t.artifactsDir, 'FAIL-' + safe + '.png'), fullPage: true, timeout: 4000 });
      const url = page.url();
      const text = await page.evaluate(() => (document.body ? document.body.innerText.slice(0, 5000) : ''));
      writeFileSync(join(t.artifactsDir, 'FAIL-' + safe + '.txt'), 'URL: ' + url + '\n\n' + text, 'utf8');
    } catch (inner) { /* page may be mid-navigation */ }
  }
  if (t.consoleProblems.length) console.error('\nConsole errors:\n  ' + t.consoleProblems.join('\n  '));
  if (t.pageErrors.length) console.error('\nPage errors:\n  ' + t.pageErrors.join('\n  '));
}

let t = null;
try {
  resetArtifacts();
  mock = await startMockServer({ quiet: true });
  browser = await chromium.launch();
  t = makeState();
  t.artifactsDir = ARTIFACTS_DIR;
  t.base = mock.url;
  note('mock Supabase + static app at ' + mock.url);

  await runSetup(t);
  await runPlay(t);
  await runFinish(t);

  // Give any trailing async console output a moment, then audit the logs.
  await new Promise((resolve) => setTimeout(resolve, 300));
  if (t.pageErrors.length) {
    throw new Error('Uncaught page errors:\n  ' + t.pageErrors.join('\n  '));
  }
  if (t.consoleProblems.length) {
    throw new Error('Unexpected console errors:\n  ' + t.consoleProblems.join('\n  '));
  }
  console.log('\nPASS  ' + passedCount() + ' checks in ' + ((Date.now() - startedAt) / 1000).toFixed(1) + 's');
  console.log('      Deliberate 4xx browser log lines filtered: ' + t.consoleNoise.length);
  console.log('      Screenshots and downloaded CSV are in tests/artifacts/');
} catch (err) {
  exitCode = 1;
  await dumpFailure(t, err);
} finally {
  if (t) {
    for (const ctx of t.contexts) {
      try { await ctx.close(); } catch (err) { /* already closed */ }
    }
  }
  if (browser) { try { await browser.close(); } catch (err) { /* ignore */ } }
  if (mock) { try { await mock.close(); } catch (err) { /* ignore */ } }
}
process.exit(exitCode);
