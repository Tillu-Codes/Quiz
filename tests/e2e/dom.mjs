// DOM readers, CSV parsing and JSON-shape checks for the E2E suite.
import { check, eq } from './helpers.mjs';

export const EXPECTED_TEAM_ORDER = ['Alpha', 'Delta', 'Bravo', 'Echo', 'Charlie'];

export function clean(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

/* ----------------------------- leaderboard ----------------------------- */

export async function extractBoard(page) {
  return page.$$eval('.board-list .board-row', (rows) => {
    const norm = (t) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
    return rows.map((r) => {
      const nameEl = r.querySelector('.board-name');
      const badge = nameEl ? nameEl.querySelector('.you-badge') : null;
      const clone = nameEl ? nameEl.cloneNode(true) : null;
      if (clone) { const b = clone.querySelector('.you-badge'); if (b) b.remove(); }
      return {
        rank: Number((r.querySelector('.board-rank') || {}).textContent),
        name: clone ? clone.textContent.trim() : '',
        hasYou: Boolean(badge),
        youText: badge ? badge.textContent.trim() : '',
        score: Number((r.querySelector('.board-score strong') || {}).textContent),
        meta: norm((r.querySelector('.board-meta') || {}).textContent),
        classes: Array.from(r.classList),
        isSelf: r.classList.contains('is-self'),
        isTop: r.classList.contains('is-top'),
        topClass: [1, 2, 3].map((n) => 'top-' + n).find((c) => r.classList.contains(c)) || null
      };
    });
  });
}

export async function extractPodium(page) {
  return page.$$eval('.podium .podium-card', (cards) => {
    const norm = (t) => String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
    return cards.map((c) => ({
      classes: Array.from(c.classList),
      place: norm((c.querySelector('.podium-place') || {}).textContent),
      medal: norm((c.querySelector('.podium-medal') || {}).textContent),
      name: norm((c.querySelector('.podium-name') || {}).textContent),
      score: Number((c.querySelector('.podium-score strong') || {}).textContent),
      meta: norm((c.querySelector('.podium-meta') || {}).textContent)
    }));
  });
}

// Common structural checks for any full leaderboard (host or team).
export function checkBoardShape(board, label, expectedNames = EXPECTED_TEAM_ORDER) {
  eq(board.map((r) => r.name), expectedNames, label + ': team order');
  eq(board.map((r) => r.rank), [1, 2, 3, 4, 5], label + ': ranks 1..5');
  for (let i = 0; i < board.length; i++) {
    const row = board[i];
    eq(row.topClass, i < 3 ? 'top-' + (i + 1) : null, label + ': top-3 class on row ' + (i + 1));
    eq(row.isTop, i < 3, label + ': is-top flag on row ' + (i + 1));
    if (i > 0) check(row.score < board[i - 1].score, label + ': scores strictly descending at row ' + (i + 1), board.map((r) => r.score));
  }
}

export function checkPodium(podium, board, label) {
  eq(podium.length, 3, label + ': podium has three cards');
  eq(podium.map((p) => p.name), board.slice(0, 3).map((r) => r.name), label + ': podium names follow the top three');
  eq(podium.map((p) => p.place), ['1st place', '2nd place', '3rd place'], label + ': podium places');
  eq(podium.map((p) => p.medal), ['1', '2', '3'], label + ': podium medals');
  for (let i = 0; i < 3; i++) {
    eq(podium[i].score, board[i].score, label + ': podium score for #' + (i + 1));
    check(podium[i].classes.includes('podium-rank-' + (i + 1)), label + ': podium-rank class for #' + (i + 1));
    check(podium[i].meta.includes(board[i].meta.split(' · ')[0]), label + ': podium meta shows correct count for #' + (i + 1));
  }
}

/* ----------------------------- answer review --------------------------- */

export async function extractReviewRows(page, detailIndex) {
  return page.$$eval('details.review-block[data-review-index="' + detailIndex + '"] .review-row', (rows) => rows.map((r) => {
    const right = r.querySelector('.grade-right');
    const wrong = r.querySelector('.grade-wrong');
    const pointsEl = r.querySelector('.review-points');
    const mainPoints = pointsEl && pointsEl.firstChild ? pointsEl.firstChild.textContent : '';
    const small = pointsEl ? pointsEl.querySelector('small') : null;
    const answer = r.querySelector('.review-answer');
    return {
      answerId: r.getAttribute('data-answer-id'),
      team: (r.querySelector('.review-team') || {}).textContent.trim(),
      answerText: answer && answer.firstChild ? answer.firstChild.textContent : '',
      answerSmall: answer && answer.querySelector('small') ? answer.querySelector('small').textContent : '',
      points: parseInt(mainPoints, 10),
      pointsMain: mainPoints.trim(),
      pointsSmall: small ? small.textContent.trim() : '',
      rightActive: right ? right.classList.contains('is-active') : false,
      rightDisabled: right ? right.disabled : null,
      wrongActive: wrong ? wrong.classList.contains('is-active') : false,
      wrongDisabled: wrong ? wrong.disabled : null,
      hasGradeButtons: Boolean(right && wrong),
      classes: Array.from(r.classList)
    };
  }));
}

export async function reviewBlockOpen(page) {
  return page.$$eval('details.review-block', (els) => els.map((d) => ({
    index: Number(d.getAttribute('data-review-index')),
    open: d.open,
    correctLine: (d.querySelector('.correct-line strong') || {}).textContent || '',
    correctLabel: (d.querySelector('.correct-line .label') || {}).textContent || '',
    meta: (d.querySelector('.review-meta') || {}).textContent || ''
  })));
}

export async function reviewTotals(page) {
  return page.$$eval('details.review-block', (blocks) => {
    const out = {};
    blocks.forEach((b) => {
      b.querySelectorAll('.review-row').forEach((r) => {
        const team = r.querySelector('.review-team').textContent.trim();
        const pts = parseInt(r.querySelector('.review-points').firstChild.textContent, 10) || 0;
        out[team] = (out[team] || 0) + pts;
      });
    });
    return out;
  });
}

/* ---------------------------------- CSV -------------------------------- */

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else inQuotes = false;
      } else cell += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\r' && text[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++; }
    else if (c === '\n' || c === '\r') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (inQuotes) throw new Error('CSV parse error: unterminated quoted cell');
  if (cell !== '' || row.length > 0) { row.push(cell); rows.push(row); }
  return rows;
}

/* ----------------------------- JSON key audits ------------------------- */

export function collectKeys(value, out = new Set()) {
  if (Array.isArray(value)) value.forEach((v) => collectKeys(v, out));
  else if (value && typeof value === 'object') {
    Object.keys(value).forEach((k) => { out.add(k); collectKeys(value[k], out); });
  }
  return out;
}

export function checkExactKeys(obj, expected, label) {
  eq(Object.keys(obj).sort(), expected.slice().sort(), label + ': exact keys');
}

export const FORBIDDEN_TEAM_KEYS = [
  'correct_index', 'accepted_answers', 'is_correct', 'points_awarded', 'points_possible',
  'graded_by_host', 'graded_at', 'time_left_ms', 'response_ms', 'token_hash',
  'normalized_name', 'device_id', 'answers', 'results'
];

// Controls the board and events when the host page is closed and the clock runs out.
export async function waitQuestionAndSubmit(page, kind, value) {
  if (kind === 'mcq') {
    await page.locator('.question-card .option-btn[data-option="' + value.index + '"]').click();
    await page.click('[data-submit]');
  } else {
    await page.fill('#text-answer', value.text);
    await page.click('[data-submit]');
  }
  await page.waitForSelector('[data-locked]:not([hidden])', { timeout: 10000 });
  const lockedAnswer = clean(await page.textContent('[data-locked-answer]'));
  await page.waitForSelector('#answer-form', { state: 'hidden' });
  return lockedAnswer;
}

export async function assertNoTableRows(res, label) {
  check(res.status >= 400 || (Array.isArray(res.body) && res.body.length === 0),
    label + ': request is denied or returns no rows (status ' + res.status + ')', res.body);
}
