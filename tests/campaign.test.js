import test from 'node:test';
import assert from 'node:assert/strict';
import { challengeBudget, hintsForCertainty } from '../src/campaign.js';
import { createSolver } from '../src/solver.js';
import { nextAction, visibleScores } from '../src/strategy.js';
import { formatHintAdvice } from '../src/hint-advice.js';
import { getAnswerKey, getRevealedValue, STAT_KEYS } from '../src/utils.js';
import { setLocale } from '../src/i18n.js';
import { makeCampaigns, simulateCampaign } from '../src/simulation.js';
import { makeCard, ruleCards } from './fixtures/cards.js';

const ids = cards => cards.map(c => c.id);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, `${a} != ${b}`);
const sample = [
  makeCard(1), makeCard(2), makeCard(3, { atk: 0 }), makeCard(4, { def: 0 }),
  makeCard(5, { atk: 0, def: 0 }), makeCard(6, { level: 3, atk: 500, def: 500 }),
  makeCard(7, { level: 2, def: 300, race: 'Fiend' }), makeCard(8, { frameType: 'fusion' })
];
const targets = sample.slice(0, -1);
const solve = createSolver(sample);
const request = { candidateIds: ids(targets), attempts: 2, problemsLeft: 2, remainingHints: 1, revealedStats: ['frameType'] };

test('a shared pool limits the local search only when future submissions need it', () => {
  for (const [attempts, problemsLeft, available, depth] of [
    [36, 9, 28, 4], [7, 3, 5, 4], [6, 4, 3, 3], [5, 4, 2, 2], [4, 4, 1, 1],
    [3, 4, 3, 3], [0, 2, 0, 1], [4, 1, 4, 4]
  ]) {
    const result = solve({ ...request, attempts, problemsLeft, remainingHints: 0 });
    assert.equal(result.budget.available, available);
    assert.equal(result.budget.shortfall, Math.max(0, problemsLeft - attempts));
    assert.equal(result.budget.available + result.budget.reserved, attempts);
    assert.equal(result.horizonDepth, depth);
    assert.equal(nextAction(result).criterion, depth === 1 ? 'oneShot' : depth === 2 ? 'twoShot' : 'horizon');
  }
  assert.equal(solve({ ...request, attempts: 4, resourceAttempts: 9, problemsLeft: 9 }).horizonDepth, 1);
  assert.deepEqual(challengeBudget(-1, '3'), { total: 0, problems: 3, available: 0, reserved: 0, shortfall: 3 });
});

test('a binding last guess pins the largest answer, including after compacting and manual comparisons', () => {
  const result = solve(request);
  assert.equal(result.canPlanHint, false);
  const compact = scores => visibleScores(scores).map(s => ({ ...s, card: sample.find(c => c.id === s.cardId) }));
  const hydrated = { ...result, snipes: compact(result.snipes), scouts: compact(result.scouts) };
  for (const source of [result, hydrated]) {
    for (const criterion of [undefined, 'oneShot', 'expected', 'minimax', 'entropy']) {
      const { ranked } = nextAction(source, criterion);
      close(ranked.best.oneShotProb, 2 / targets.length);
      assert.equal(ranked.final, true);
      assert.deepEqual(ranked.scouts, []);
    }
  }
});

test('enough hints to reveal every remaining answer takes priority, but confirmed cards are submitted immediately', () => {
  assert.equal(hintsForCertainty(5, 2), 10);
  const sure = nextAction(solve({ ...request, remainingHints: 10 }));
  assert.equal(sure.advice.reason, 'coverAll');
  assert.equal(sure.advice.needed, 10);
  assert.equal(sure.advice.decision, 'use');
  const confirmed = nextAction(solve({ ...request, remainingHints: 10, candidateIds: [1, 2] }));
  assert.equal(confirmed.ranked.guaranteed, true);
  assert.equal(confirmed.advice.decision, 'save');
  const blocked = solve({ ...request, remainingHints: 10, guessedIds: [3] });
  assert.notEqual(nextAction(blocked).advice.reason, 'coverAll');
  const none = nextAction(solve({ ...request, remainingHints: 10, attempts: 0 }));
  assert.equal(none.advice.reason, 'noAttempts');
  const short = nextAction(solve({ ...request, problemsLeft: 3, remainingHints: 10 }));
  assert.equal(short.advice.reason, 'coverReachable');
  assert.equal(short.advice.reachable, 2);
  assert.equal(short.advice.needed, 10);
  assert.equal(nextAction(solve({ ...request, remainingHints: 0 })).advice.reason, 'noHints');
  const partial = createSolver(ruleCards)({ candidateIds: ids(ruleCards.filter(c => c.frameType.endsWith('_pendulum'))),
    attempts: 2, problemsLeft: 2, remainingHints: 10, revealedStats: ['frameType'] });
  assert.equal(nextAction(partial).advice.reason, 'incomplete');
});

// A small independent oracle: enumerate actual cards and every ordering of
// unrevealed fields. The player sees only the chosen property and its value.
function reference(cards) {
  const cache = new Map();
  function reveal(list, remaining, hints, later) {
    let sum = 0;
    for (const stat of remaining) {
      const groups = Map.groupBy(list, c => getRevealedValue(c, stat));
      for (const subset of groups.values()) {
        sum += subset.length * decide(subset, remaining.filter(k => k !== stat), hints, later).best;
      }
    }
    return sum / (remaining.length * list.length);
  }
  function decide(list, remaining, hints, later) {
    const key = JSON.stringify([ids(list), remaining, hints, later]);
    if (cache.has(key)) return cache.get(key);
    const largest = Math.max(...[...Map.groupBy(list, getAnswerKey).values()].map(group => group.length));
    const submit = largest / list.length * (later ? reveal(cards, STAT_KEYS, hints, later - 1) : 1);
    const hint = hints && remaining.length ? reveal(list, remaining, hints - 1, later) : 0;
    const result = { submit, hint, best: Math.max(submit, hint) };
    cache.set(key, result);
    return result;
  }
  return decide;
}

test('one guess per problem matches an independent recursive policy across hint budgets and different catalog sizes', () => {
  for (const cards of [sample, [...sample, ...ruleCards.slice(-3), { ...ruleCards.at(-1), id: 73, level: 12 }]]) {
    const oracle = reference(cards);
    const solver = createSolver(cards);
    for (const [problemsLeft, remainingHints] of [[2, 1], [2, 4], [3, 2], [2, 8], [3, 5], [2, 1]]) {
      const q = solver({ ...request, problemsLeft, attempts: problemsLeft, remainingHints });
      const expected = oracle(targets, STAT_KEYS.filter(s => s !== 'frameType'), remainingHints, problemsLeft - 1);
      close(q.hint.finish.submit, expected.submit);
      close(q.hint.finish.reveal, expected.hint);
      assert.equal(nextAction(q).advice.decision, expected.hint > expected.submit + 1e-10 ? 'use' : 'save');
    }
  }
});

test('with equal resource counts, the current clue determines when to spend the remaining hint', () => {
  const cards = Array.from({ length: 12 }, (_, i) => makeCard(i + 1, {
    level: i % 4 + 1, attribute: ['DARK', 'LIGHT', 'EARTH'][i % 3],
    atk: i * 100, def: i % 2 ? 0 : 500, race: ['Dragon', 'Fiend', 'Warrior'][i % 3]
  }));
  const solver = createSolver(cards);
  const compare = subset => nextAction(solver({ ...request, candidateIds: ids(subset) }));
  const hard = compare(cards);
  const easy = compare([cards[0], cards[4]]);
  assert.equal(hard.advice.reason, 'finishNow');
  assert.equal(easy.advice.reason, 'finishLater');
});

test('full campaign follows the automatic advice and charges only the paid clues needed', () => {
  const cards = [1, 2, 3].map(id => makeCard(id, { atk: id * 100 }));
  const solver = createSolver(cards);
  const seed = 7453;
  const cases = makeCampaigns(cards, 4, 2, seed);
  assert.deepEqual(cases, makeCampaigns([...cards].reverse(), 4, 2, seed));
  for (const series of cases) {
    const result = simulateCampaign(cards, solver, series, { attempts: 2, remainingHints: 10 });
    const cost = series.reduce((sum, question) => sum + question.order.indexOf('atk'), 0);
    assert.deepEqual(result, { complete: true, solved: 2, attempts: 0, remainingHints: 10 - cost });
  }
  const noGuesses = simulateCampaign(cards, solver, cases[0], { attempts: 0, remainingHints: 10 });
  assert.deepEqual(noGuesses, { complete: false, solved: 0, attempts: 0, remainingHints: 10 });
});

test('large budgets stay bounded, and a small completion chance is never rounded down to zero', () => {
  const result = solve({ ...request, attempts: 999, problemsLeft: 999, remainingHints: 20 });
  assert.equal(result.hint.finish.bounded, true);
  assert.ok(Number.isFinite(result.hint.finish.reveal));
  for (const locale of ['en', 'ko']) {
    setLocale(locale);
    const notice = formatHintAdvice({ decision: 'use', reason: 'finishNow',
      finish: { submit: 0.000001, reveal: 0.000003 } }, result.hint);
    assert.doesNotMatch(notice.detail, /0\.00%|NaN|hintMetrics|undefined/);
    assert.doesNotMatch(notice.reason, /hintReason|undefined/);
  }
  setLocale('ko');
});
