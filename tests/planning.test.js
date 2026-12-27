import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseCriteria, createSolver, sortScores } from '../src/solver.js';
import { nextAction, previewFollowUps, rankRecommendations, visibleScores, RECOMMENDATION_LIMIT } from '../src/strategy.js';
import { getGuessFeedback } from '../src/utils.js';
import { makeCard, ruleCards } from './fixtures/cards.js';

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);
const ids = cards => cards.map(card => card.id);
const examples = n => Array.from({ length: n }, (_, i) =>
  makeCard(i + 1, { atk: 100 * (i % 4), def: 200 * Math.floor(i / 4), level: 2 + i % 3 }));

// Independent decision tree using the public game feedback and all legal moves.
// Keep repeated names separate so multiplicity is exercised at every depth.
function reference(cards, targets, attempts) {
  const feedback = new Map(cards.map(guess => [guess, new Map(targets.map(target => {
    const result = getGuessFeedback(guess, target);
    return [target, result.won ? null : JSON.stringify(result)];
  }))]));
  const memo = new Map();
  function play(guess, subset, depth) {
    let wins = 0, spent = subset.length;
    const groups = new Map();
    for (const target of subset) {
      const result = feedback.get(guess).get(target);
      if (!result) wins++;
      else if (depth > 1) {
        if (!groups.has(result)) groups.set(result, []);
        groups.get(result).push(target);
      }
    }
    for (const branch of groups.values()) {
      const key = depth + '/' + ids(branch).join(',');
      if (!memo.has(key)) {
        const results = cards.map(next => play(next, branch, depth - 1));
        memo.set(key, results.sort((a, b) => b.wins - a.wins || a.spent - b.spent)[0]);
      }
      const child = memo.get(key);
      wins += child.wins;
      spent += child.spent;
    }
    return { wins, spent };
  }
  return guess => play(guess, targets, attempts);
}

test('3 and 4 guesses agree with an independent tree, including printed levels, scouts and equivalent answers', () => {
  const special = ruleCards.find(card => card.id === 1686814);
  for (const [attempts, cards] of [
    [3, examples(36)],
    [3, [...examples(17), ...examples(8).map((c, i) => ({ ...c, id: 100 + i }))]],
    [4, [...ruleCards, { ...special, level: 12, id: 80 }, { ...special, id: 81 }, ...examples(5)]]
  ]) {
    const targets = cards.slice(1);
    const result = createSolver(cards)({ candidateIds: ids(targets), attempts, remainingHints: 0 });
    assert.equal(result.horizonDepth, attempts);
    assert.equal(result.horizonExact, true);
    const expected = reference(cards, targets, attempts);
    for (const score of [...result.snipes, ...result.scouts]) {
      const { wins, spent } = expected(score.card);
      close(score.horizonProb, wins / targets.length);
      close(score.horizonExpectedAttempts, spent / targets.length);
      assert.ok(score.horizonProb >= score.twoShotProb);
    }
  }
});

test('a hint after the first guess can change which card should be played', () => {
  const cards = examples(6);
  const request = { candidateIds: ids(cards), attempts: 2, remainingHints: 1, problemsLeft: 1,
    revealedStats: ['frameType', 'attribute', 'race'] };
  const solve = createSolver(cards);
  const result = solve(request);
  const criterion = r => chooseCriteria({ ...r, attempts: 2, candidateCount: cards.length });
  const plain = sortScores(result.snipes, 'twoShot')[0];
  const best = rankRecommendations(result, criterion(result), 2).best;
  assert.equal(criterion(result), 'afterHint');
  assert.notEqual(plain.card.id, best.card.id);
  close(plain.hintTiming.waitProb, 17 / 18);
  close(best.hintTiming.waitProb, 1);
  close(best.hintTiming.nowProb, 17 / 18);
  close(best.twoShotProb, 5 / 6);
  assert.equal(criterion(solve({ ...request, problemsLeft: 3 })), 'twoShot');
  assert.equal(criterion(solve({ ...request, remainingHints: 0 })), 'twoShot');
  for (const score of result.snipes) {
    const branches = previewFollowUps(score.card, cards, cards, ['level', 'atk', 'def']);
    const solved = branches.reduce((sum, b) => sum + (b.withHint == null ? b.wins : b.withHint * b.count), score.winningCount);
    close(score.hintTiming.waitProb, solved / cards.length);
    close(score.hintTiming.waitHints, branches.filter(b => b.withHint).reduce((sum, b) => sum + b.count, 0) / cards.length);
  }
});

test('a last-problem hint can save submissions at equal success even when most draws reveal a constant', () => {
  const cards = [makeCard(1), makeCard(2, { atk: 900 }), makeCard(3)];
  const solve = createSolver(cards);
  const request = { candidateIds: ids(cards), revealedStats: ['frameType'], remainingHints: 1 };
  const final = solve({ ...request, attempts: 2, problemsLeft: 1 });
  const shared = solve({ ...request, attempts: 3, problemsLeft: 2 });
  close(final.hint.timing.nowProb, 1);
  close(final.hint.timing.waitProb, 1);
  close(final.hint.timing.nowAttempts, 19 / 15);
  close(final.hint.timing.waitAttempts, 4 / 3);
  assert.equal(nextAction(final).advice.decision, 'use');
  assert.equal(nextAction(shared).advice.decision, 'save');
});

test('a last guess with multiple hints uses random distinct properties and accounts for equivalent answers', () => {
  const cards = [makeCard(1), makeCard(2), makeCard(3, { def: 0 }), makeCard(4, { atk: 0 })];
  const result = createSolver(cards)({ candidateIds: ids(cards), attempts: 1, remainingHints: 5,
    revealedStats: ['frameType', 'attribute', 'race', 'level'] });
  assert.equal(result.canPlanHint, false);
  close(result.hint.currentOneShotProb, 0.5);
  close(result.hint.expectedOneShotProb, 0.75);
  assert.equal(result.hint.budget, 2);
  close(result.hint.budgetProb, 1);
});

for (const [size, count, exact] of [[140, 96, true], [250, 210, false]]) {
  test(`Search with ${count} profiles keeps rankings stable after a reorder and sends all visible options to the UI`, () => {
    const cards = [...examples(size), ...ruleCards, makeCard(500), makeCard(501)];
    const byId = new Map(cards.map(c => [c.id, c]));
    for (const attempts of [2, 4]) {
      const request = { candidateIds: ids(cards.slice(0, count)), attempts, guessedIds: [count + 2] };
      const result = createSolver(cards)(request);
      if (attempts === 4) assert.equal(result.horizonExact, exact);
      const reverse = createSolver([...cards].reverse())(request);
      const compact = list => visibleScores(list).map(item => ({ ...item, card: byId.get(item.cardId) }));
      const hydrated = { snipes: compact(result.snipes), scouts: compact(result.scouts) };
      for (const criterion of ['entropy', 'expected', 'minimax', 'oneShot', 'twoShot', attempts === 2 ? 'afterHint' : 'horizon']) {
        const visible = source => {
          const { snipes, scouts, best } = rankRecommendations(source, criterion, attempts);
          const top = list => list.slice(0, RECOMMENDATION_LIMIT).map(score => score.card.id);
          return [best.card.id, top(snipes), top(scouts)];
        };
        assert.deepEqual(visible(hydrated), visible(result));
        assert.deepEqual(visible(reverse), visible(result));
      }
    }
  });
}
