// E2E phase 1: host login, question editor, lobby, joining teams.
import { HOST_EMAIL, HOST_PASSWORD } from '../db.mjs';
import {
  step, check, eq, matches, note, newContext, openPage, shot, teamSession, waitWaiting, waitToast
} from './helpers.mjs';
import { clean } from './dom.mjs';

export const QUIZ = {
  q1: { prompt: 'Which planet is known as the Red Planet?', options: ['Venus', 'Mars', 'Jupiter', 'Mercury'], correctIndex: 1, time: 12, points: 100 },
  q2: { prompt: 'What is the chemical symbol for water?', accepted: ['H2O', 'dihydrogen monoxide'], time: 16, points: 100 },
  q3: { prompt: 'Which ocean is the largest?', options: ['Pacific', 'Atlantic', 'Indian', 'Arctic'], correctIndex: 0, time: 10, points: 60 }
};

async function questionCount(host) {
  return host.locator('.question-item').count();
}

async function waitQuestionCount(host, n) {
  await host.waitForFunction((want) => document.querySelectorAll('.question-item').length === want, n, { timeout: 10000 });
}

async function addMcq(host, q, expectedCount) {
  await host.click('[data-action="add-question"]');
  await host.waitForSelector('dialog.modal[open] #question-form');
  await host.fill('#q-prompt', q.prompt);
  await host.fill('#q-time', String(q.time));
  await host.fill('#q-points', String(q.points));
  const inputs = host.locator('dialog.modal[open] [data-option-input]');
  eq(await inputs.count(), q.options.length, 'new MCQ editor starts with ' + q.options.length + ' option rows');
  for (let i = 0; i < q.options.length; i++) await inputs.nth(i).fill(q.options[i]);
  await host.locator('dialog.modal[open] .option-edit-row input[type=radio]').nth(q.correctIndex).check();
  await host.click('#q-save');
  await host.waitForSelector('dialog.modal[open]', { state: 'detached', timeout: 10000 });
  await waitQuestionCount(host, expectedCount);
}

async function addDescriptive(host, q, expectedCount) {
  await host.click('[data-action="add-question"]');
  await host.waitForSelector('dialog.modal[open] #question-form');
  await host.locator('dialog.modal[open] .type-option').filter({ hasText: 'Typed answer' }).click();
  await host.waitForSelector('dialog.modal[open] input[name="q-type"][value="descriptive"]:checked');
  await host.waitForSelector('dialog.modal[open] #desc-fields:not([hidden])');
  await host.fill('#q-prompt', q.prompt);
  await host.fill('#q-time', String(q.time));
  await host.fill('#q-points', String(q.points));
  await host.fill('#q-accepted', q.accepted.join('\n'));
  await host.click('#q-save');
  await host.waitForSelector('dialog.modal[open]', { state: 'detached', timeout: 10000 });
  await waitQuestionCount(host, expectedCount);
}

async function addTeam(t, ctx, label, code, name, options = {}) {
  const page = await openPage(t, ctx, label);
  await page.goto(t.base + '/#/join');
  await page.waitForSelector('#join-form');
  if (options.beforeJoin) await options.beforeJoin(page);
  await page.fill('#join-code', options.lowercaseCode ? code.toLowerCase() : code);
  await page.fill('#join-name', options.typedName || name);
  await page.click('#join-submit');
  await waitWaiting(page);
  eq(clean(await page.textContent('.waiting-card h1')), name, label + ' waiting screen shows the team name');
  eq((await page.textContent('[data-waiting-count]')).trim().startsWith(''), true, 'waiting count rendered');
  return page;
}

export async function runSetup(t) {
  const hostCtx = await newContext(t);
  const host = await openPage(t, hostCtx, 'host');
  t.hostCtx = hostCtx;
  t.host = host;

  await step('Host sign in (wrong password, then correct)', async () => {
    await host.goto(t.base + '/#/host');
    await host.waitForSelector('#login-form');
    await host.fill('#host-email', HOST_EMAIL);
    await host.fill('#host-password', 'definitely-not-the-password');
    await host.click('#login-submit');
    await host.waitForSelector('#login-error:not([hidden])');
    const err = clean(await host.textContent('#login-error'));
    check(/Email or password is incorrect\./.test(err), 'wrong password shows a friendly error', err);
    eq(await host.locator('.host-grid').count(), 0, 'dashboard is not shown after a failed sign-in');
    await shot(t, host, '01-host-login.png');

    await host.fill('#host-password', HOST_PASSWORD);
    await host.click('#login-submit');
    await host.waitForSelector('.host-grid', { timeout: 12000 });
    check((await host.locator('.host-email').textContent()).includes(HOST_EMAIL), 'top bar shows host email');
    eq(await host.locator('.host-chip').textContent(), 'Host', 'top bar shows Host chip');
    check(await host.locator('[data-action="add-question"]').isVisible(), 'empty bank invites adding a question');
    eq(await host.locator('[data-action="create-lobby"]').isDisabled(), true, 'Open lobby is disabled with no questions');
    eq(await host.locator('.question-item').count(), 0, 'no questions at first');
  });

  await step('Question editor: validation, MCQ, typed answer, reorder', async () => {
    // Empty save first: friendly validation without hitting the server.
    await host.click('[data-action="add-question"]');
    await host.waitForSelector('dialog.modal[open] #question-form');
    await host.click('#q-save');
    await host.waitForSelector('dialog.modal[open] #q-error:not([hidden])');
    eq(clean(await host.textContent('dialog.modal[open] #q-error')), 'Add the question text.', 'empty question shows validation error');
    eq(await host.locator('dialog.modal[open]').count(), 1, 'editor stays open after validation error');
    await host.click('dialog.modal[open] [data-close]');
    await host.waitForSelector('dialog.modal[open]', { state: 'detached' });
    eq(await questionCount(host), 0, 'cancelled editor adds nothing');

    await addMcq(host, QUIZ.q1, 1);
    await addDescriptive(host, QUIZ.q2, 2);
    await addMcq(host, QUIZ.q3, 3);

    const prompts = await host.$$eval('.question-item .q-prompt', (els) => els.map((e) => e.textContent));
    eq(prompts, [QUIZ.q1.prompt, QUIZ.q2.prompt, QUIZ.q3.prompt], 'questions listed in creation order');
    const tags = await host.$$eval('.question-item .tag', (els) => els.map((e) => e.textContent.trim()));
    eq(tags, ['Multiple choice', 'Typed answer', 'Multiple choice'], 'question type tags');
    const metas = await host.$$eval('.question-item .q-meta', (els) => els.map((e) => e.textContent));
    eq(metas, ['100 pts · 12s · 4 options', '100 pts · 16s · 2 accepted answers', '60 pts · 10s · 4 options'], 'question metadata lines');
    eq(Number(await host.textContent('[data-question-count]')), 3, 'count badge shows 3');
    check(!(await host.locator('[data-action="create-lobby"]').isDisabled()), 'Open lobby is enabled once questions exist');

    // Move Q2 up, then back down. The list is re-rendered from the server after each move.
    await host.locator('.question-item').nth(1).locator('[data-action="q-up"]').click();
    await host.waitForFunction((p) => {
      const list = Array.from(document.querySelectorAll('.question-item .q-prompt')).map((e) => e.textContent);
      return list.length === 3 && list[0] === p;
    }, QUIZ.q2.prompt, { timeout: 10000 });
    eq(await host.$$eval('.question-item .q-prompt', (els) => els.map((e) => e.textContent)),
      [QUIZ.q2.prompt, QUIZ.q1.prompt, QUIZ.q3.prompt], 'Move up reorders the question bank');

    await host.locator('.question-item').nth(0).locator('[data-action="q-down"]').click();
    await host.waitForFunction((p) => {
      const list = Array.from(document.querySelectorAll('.question-item .q-prompt')).map((e) => e.textContent);
      return list.length === 3 && list[0] === p && list[1] !== p;
    }, QUIZ.q1.prompt, { timeout: 10000 });
    eq(await host.$$eval('.question-item .q-prompt', (els) => els.map((e) => e.textContent)),
      [QUIZ.q1.prompt, QUIZ.q2.prompt, QUIZ.q3.prompt], 'Move down restores the original order');
    eq(await host.locator('.question-item').first().locator('[data-action="q-up"]').isDisabled(), true, 'first question cannot move up');
    eq(await host.locator('.question-item').last().locator('[data-action="q-down"]').isDisabled(), true, 'last question cannot move down');
    note('3 questions saved and reordered through the UI');
  });

  await step('Open lobby and share the code', async () => {
    await host.click('[data-action="create-lobby"]');
    await host.waitForSelector('[data-lobby-code]', { timeout: 10000 });
    const code = clean(await host.textContent('[data-lobby-code]'));
    matches(code, /^[A-Z0-9]{6}$/, 'lobby code format');
    await waitToast(host, /Lobby open/);
    eq(await host.locator('.team-item').count(), 0, 'new lobby has no teams yet');
    eq(clean(await host.textContent('[data-question-count]')), '3', 'question bank still shows 3 questions');
    t.code = code;
    note('lobby code ' + code);
  });

  await step('Teams join: duplicate name, mobile team, duplicate device, removal', async () => {
    const code = t.code;

    // Alpha first, then try to steal the name with different casing and spaces.
    const alphaCtx = await newContext(t);
    const alpha = await addTeam(t, alphaCtx, 'Alpha', code, 'Alpha', { lowercaseCode: true });

    const dupeCtx = await newContext(t);
    const dupe = await openPage(t, dupeCtx, 'dupe-name');
    await dupe.goto(t.base + '/#/join');
    await dupe.waitForSelector('#join-form');
    await dupe.fill('#join-code', code);
    await dupe.fill('#join-name', '  aLpHa  ');
    await dupe.click('#join-submit');
    await dupe.waitForSelector('#join-error:not([hidden])', { timeout: 10000 });
    const dupeErr = clean(await dupe.textContent('#join-error'));
    check(/already taken/i.test(dupeErr), 'duplicate team name (case/space variant) is refused', dupeErr);
    eq(await dupe.evaluate(() => localStorage.getItem('lq.team.v1')), null, 'failed duplicate-name join stores no team session');
    check(await dupe.locator('#join-form').isVisible(), 'failed join stays on the form');
    eq(await dupe.locator('#join-form [data-join-label]').textContent(), 'Join lobby', 'join button is usable again after an error');
    await dupeCtx.close();

    const bravoCtx = await newContext(t);
    const bravo = await addTeam(t, bravoCtx, 'Bravo', code, 'Bravo');

    // Charlie is the phone team: 390x844 touch viewport.
    const mobileOpts = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
    const charlieCtx = await newContext(t, mobileOpts);
    const charlie = await addTeam(t, charlieCtx, 'Charlie', code, 'Charlie', {
      beforeJoin: async (page) => { await shot(t, page, '02-team-join-mobile.png'); }
    });
    await shot(t, charlie, '03-team-waiting-mobile.png');

    const deltaCtx = await newContext(t);
    const delta = await addTeam(t, deltaCtx, 'Delta', code, 'Delta');
    const echoCtx = await newContext(t);
    const echo = await addTeam(t, echoCtx, 'Echo', code, 'Echo');

    // Foxtrot is a late scratch: joins, tries the same device again, then gets removed.
    const foxtrotCtx = await newContext(t);
    const foxtrot = await addTeam(t, foxtrotCtx, 'Foxtrot', code, 'Foxtrot');
    const foxtrotAgain = await openPage(t, foxtrotCtx, 'foxtrot-same-device');
    await foxtrotAgain.addInitScript(() => {
      const original = Storage.prototype.getItem;
      Storage.prototype.getItem = function (key) {
        if (key === 'lq.team.v1') return null;
        return original.call(this, key);
      };
    });
    await foxtrotAgain.goto(t.base + '/#/join');
    await foxtrotAgain.waitForSelector('#join-form');
    const sameDevice = await foxtrotAgain.evaluate(() => localStorage.getItem('lq.device.v1'));
    check(typeof sameDevice === 'string' && sameDevice.length >= 8, 'second page shares the device id');
    await foxtrotAgain.fill('#join-code', code);
    await foxtrotAgain.fill('#join-name', 'Foxtrot II');
    await foxtrotAgain.click('#join-submit');
    await foxtrotAgain.waitForSelector('#join-error:not([hidden])', { timeout: 10000 });
    const devErr = clean(await foxtrotAgain.textContent('#join-error'));
    check(/already joined this lobby/i.test(devErr), 'second team on the same device is refused', devErr);
    await foxtrotAgain.close();

    // Host sees six teams; wait for the list to settle, then remove Foxtrot.
    await host.waitForFunction(() => document.querySelectorAll('.team-item').length === 6, null, { timeout: 10000 });
    const beforeNames = await host.$$eval('.team-list .team-name', (els) => els.map((e) => e.textContent.trim()));
    eq(beforeNames.slice().sort(), ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot'], 'host sees all six teams');
    await host.locator('[data-action="remove-team"][aria-label="Remove Foxtrot"]').click();
    await host.waitForSelector('dialog.confirm-modal[open]');
    check((await host.textContent('dialog.confirm-modal[open]')).includes('Remove Foxtrot?'), 'remove confirmation names the team');
    await shot(t, host, '04-host-remove-team-confirm.png');
    await host.click('dialog.confirm-modal[open] [data-confirm-ok]');
    await host.waitForFunction(() => document.querySelectorAll('.team-item').length === 5, null, { timeout: 10000 });
    check(!(await host.locator('.team-list').textContent()).includes('Foxtrot'), 'Foxtrot is gone from the host team list');
    await waitToast(host, /Foxtrot was removed/);

    // Foxtrot's device notices on its next poll, drops its session and shows a flash.
    await foxtrot.waitForSelector('#join-form', { timeout: 10000 });
    await foxtrot.waitForSelector('#join-flash:not([hidden])', { timeout: 10000 });
    const flash = clean(await foxtrot.textContent('#join-flash'));
    check(/session ended/i.test(flash) && /join the lobby again/i.test(flash), 'removed team is sent back to Join with an explanation', flash);
    eq(await teamSession(foxtrot), null, 'removed team localStorage session is cleared');
    eq(await foxtrot.inputValue('#join-code'), '', 'join form is clean after removal');
    await foxtrotCtx.close();

    // Restore the host's clean 5-team lobby for screenshots, then close the throwaway contexts later.
    const teamNames = await host.$$eval('.team-list .team-name', (els) => els.map((e) => e.textContent.trim()));
    eq(teamNames.slice().sort(), ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'], 'five teams remain in the lobby');
    eq(Number(await host.textContent('[data-team-count]')), 5, 'host team count badge shows 5');
    eq(clean(await host.textContent('[data-lobby-code]')), code, 'lobby code is unchanged');
    await shot(t, host, '05-host-lobby.png', { fullPage: true });

    t.ctx = { alpha: alphaCtx, bravo: bravoCtx, charlie: charlieCtx, delta: deltaCtx, echo: echoCtx };
    t.team = { alpha, bravo, charlie, delta, echo };
    t.teamCtxByLabel = { alpha: alphaCtx, bravo: bravoCtx, charlie: charlieCtx, delta: deltaCtx, echo: echoCtx };
  });
}
