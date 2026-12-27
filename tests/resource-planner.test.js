import assert from 'node:assert/strict';
import test from 'node:test';
import { createSolver, distinctScores, getHintOpportunityCost } from '../src/solver.js';
import { nextAction, visibleScores } from '../src/strategy.js';
import { comparePlans } from '../src/resource-planner.js';
import { getGuessFeedback, getRevealedValue, STAT_KEYS } from '../src/utils.js';
import { makeCard, ruleCards } from './fixtures/cards.js';

const ids = cards => cards.map(c => c.id);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

// Independent tree over named targets. Enumerate legal decisions after every
// observation, including a hint before the next guess or after a later miss.
function reference(cards, targets, request) {
  const { attempts, remainingHints, problemsLeft } = request;
  const turns = Math.min(attempts - problemsLeft + 1, 4);
  const urgent = attempts - problemsLeft + 1 <= 4;
  const memo = new Map();
  const moveTable = new Map(cards.map(c => [c, new Map(targets.map(t => [t, getGuessFeedback(c, t)]))]));
  function choose(options) {
    return options.reduce((a, b) => {
      const diff = b.wins - a.wins;
      if (urgent && Math.abs(diff) > 1e-10) return diff > 0 ? b : a;
      const delta = b.tries - a.tries + b.expense - a.expense - (urgent ? 0 : 2 * diff);
      if (Math.abs(delta) > 1e-10) return delta < 0 ? b : a;
      if (Math.abs(diff) > 1e-10) return diff > 0 ? b : a;
      return b.paid < a.paid - 1e-10 ? b : a;
    });
  }
  function solve(list, turns, hints, hidden, forced) {
    const key = [turns, hints, hidden.join(), ids(list).join()].join('/');
    if (!forced && memo.has(key)) return memo.get(key);
    const options = [];
    if (hints && hidden.length && (!forced || forced === 'hint')) {
      const price = problemsLeft === 1 ? 0 : getHintOpportunityCost(attempts, hints, problemsLeft);
      const x = { wins: 0, tries: 0, paid: list.length, expense: list.length * price };
      for (const stat of hidden) {
        for (const group of Map.groupBy(list, t => getRevealedValue(t, stat)).values()) {
          const child = solve(group, turns, hints - 1, hidden.filter(s => s !== stat));
          for (const field of Object.keys(x)) x[field] += child[field] / hidden.length;
        }
      }
      options.push(x);
    }
    if (forced !== 'hint') for (const c of forced ? [forced] : cards) {
      const x = { wins: 0, tries: list.length, paid: 0, expense: 0 };
      const table = moveTable.get(c);
      for (const group of Map.groupBy(list, t => JSON.stringify(table.get(t))).values()) {
        const feedback = table.get(group[0]);
        if (feedback.won) x.wins += group.length;
        else if (turns > 1) {
          const rest = hidden.filter(stat => !feedback.matches[stat]);
          const child = solve(group, turns - 1, hints, rest);
          for (const field of Object.keys(x)) x[field] += child[field];
        }
      }
      options.push(x);
    }
    const best = choose(options);
    if (!forced) memo.set(key, best);
    return best;
  }
  const hidden = STAT_KEYS.filter(stat => !request.revealedStats.includes(stat));
  return move => solve(targets, turns, remainingHints, hidden, move);
}

const links = [
  [2, 'DARK', 'Machine', 1200], [2, 'DARK', 'Cyberse', 1400],
  [2, 'DARK', 'Cyberse', 1400], [2, 'LIGHT', 'Cyberse', 1200],
  [2, 'WATER', 'Fiend', 900], [3, 'WATER', 'Machine', 1400],
  [3, 'FIRE', 'Fiend', 900], [3, 'LIGHT', 'Fiend', 900]
].map(([level, attribute, race, atk], i) => makeCard(i + 1, { level, attribute, race, atk, frameType: 'link', def: null }));

test('mixed actions agree with a separate tree including constant hidden DEF, scouts and equivalent answers', () => {
  const special = ruleCards.filter(c => [1686814, 65305468, 52085072, 90036274, 82044280].includes(c.id));
  const exceptions = [...special, { ...special.find(c => c.id === 1686814), id: 95, level: 12 }];
  for (const [targets, attempts, remainingHints, revealedStats, problemsLeft = 1] of [
    [links, 2, 2, ['frameType']], [links, 3, 1, ['frameType']], [links, 4, 2, ['frameType']],
    [links, 12, 2, ['frameType'], 3], [links, 6, 3, ['frameType'], 4],
    [links, 29, 10, ['frameType'], 7], [exceptions, 3, 1, []],
    [links, 5, 3, ['frameType'], 4], [exceptions, 2, 3, []],
    [exceptions.filter(c => c.level === 12 || c.id === 1686814), 3, 2, ['level']]
  ]) {
    const cards = [...targets, makeCard(91, { level: 2, race: 'Cyberse', atk: 1400 })];
    const request = { candidateIds: ids(targets), attempts, remainingHints, problemsLeft, revealedStats };
    const result = createSolver(cards)(request);
    assert.ok(result.planning.exact);
    assert.equal(result.planning.limit, Math.min(remainingHints, STAT_KEYS.length - revealedStats.length));
    const oracle = reference(cards, targets, request);
    const compare = (plan, forced) => {
      const x = oracle(forced);
      close(plan.prob, x.wins / targets.length);
      close(plan.attempts, x.tries / targets.length);
      close(plan.hints, x.paid / targets.length);
      close(plan.expense, x.expense / targets.length);
    };
    compare(result.planning.now, 'hint');
    for (const score of [...result.snipes, ...result.scouts]) compare(score.plan, score.card);
  }
});

// A first move that maximizes wins without hints can lose when the hidden
// fields change the value of a later hint. No catalog identities are needed.
const profiles = [
  [2, 2, 0], [3, 2, 6], [3, 0, 1], [2, 0, 2], [2, 0, 1], [2, 2, 3],
  [2, 1, 6], [3, 1, 4], [2, 2, 4], [2, 1, 5], [3, 2, 4], [3, 1, 0]
];
const deck = profiles.map(([level, type, atk], i) => makeCard(i + 1, {
  frameType: 'link', level, race: ['Cyberse', 'Machine', 'Fiend'][type], atk: atk * 100, def: null
}));
const request = { candidateIds: ids(deck), revealedStats: ['frameType', 'attribute'],
  attempts: 3, remainingHints: 1, problemsLeft: 1 };

test('the optimal guess changes with the hint budget and may delay the hint until a later miss', () => {
  const solver = createSolver(deck);
  const result = solver(request);
  const plan = nextAction(result);
  const plain = nextAction(result, 'horizon');
  assert.equal(plan.criterion, 'plan');
  assert.equal(plan.advice.decision, 'save');
  assert.notEqual(plan.ranked.best.card.id, plain.ranked.best.card.id);
  close(plan.ranked.best.plan.prob, 1);
  close(plain.ranked.best.plan.prob, 35 / 36);
  close(plan.ranked.best.plan.hints, 2 / 3);
  close(plan.advice.plan.now.prob, 23 / 24);
  const early = nextAction(solver({ ...request, attempts: 4 }));
  assert.equal(early.advice.decision, 'use');
  assert.ok(early.advice.plan.now.attempts < early.advice.plan.wait.attempts);
  const run = remainingHints => nextAction(solver({ ...request, attempts: 12, problemsLeft: 3, remainingHints }));
  const scarce = run(1).ranked.best;
  const abundant = run(6).ranked.best;
  assert.notEqual(scarce.card.id, abundant.card.id);
  close(scarce.plan.hints, 0);
  assert.ok(abundant.plan.hints > 0);
  assert.deepEqual(run(1).ranked.best.plan, scarce.plan);
});

test('preserve exact endgames, partial observations and the manual hint-free comparison', () => {
  const solver = createSolver(deck);
  for (const [a, h, p, use] of [
    [0, 3, 1, false], [1, 2, 1, false], [4, 3, 4, false],
    [2, 1, 1, false], [2, 2, 1, true], [4, 3, 3, true],
    [4, 0, 1, false], [4, 4, 1, false], [6, 9, 2, false]
  ]) {
    const result = solver({ ...request, attempts: a, remainingHints: h, problemsLeft: p });
    assert.equal(Boolean(result.planning), use);
    assert.equal(nextAction(result).criterion === 'plan', use);
    if (use) {
      assert.equal(nextAction(result, 'entropy').criterion, 'entropy');
      assert.equal(nextAction(result, 'twoShot').criterion, 'twoShot');
    }
  }
  const blocked = solver({ ...request, guessedIds: [1] });
  assert.equal(blocked.planning, null);
  const sure = solver({ ...request, candidateIds: [1], remainingHints: 6 });
  assert.equal(nextAction(sure).ranked.guaranteed, true);
  assert.equal(nextAction(sure).advice.decision, 'save');
  assert.equal(sure.planning, null);
  const partial = solver({ ...request, revealedStats: ['frameType', 'attribute', 'level'] });
  assert.equal(partial.planning, null);
  assert.equal(nextAction(partial).advice.reason, 'incomplete');
});

test('two guesses with several hints keep all actions and match the independent decision tree', () => {
  const targets = [...deck, ...links.map(c => ({ ...c, id: c.id + deck.length }))];
  const cards = [...targets, makeCard(91, { atk: 100, race: 'Machine' }), makeCard(92)];
  const input = { candidateIds: ids(targets), attempts: 2, remainingHints: 2, problemsLeft: 1,
    revealedStats: ['frameType'], guessedIds: [92] };
  const progress = new Map();
  const result = createSolver(cards)(input, (stage, done, total) => {
    assert.ok(done >= 0 && done < total);
    assert.ok(done > (progress.get(stage) ?? -1));
    progress.set(stage, done);
  });
  assert.ok(progress.has('singleHint') && progress.has('plans'));
  assert.ok(result.planning.exact);
  const allowed = cards.filter(c => c.id !== 92);
  const check = reference(allowed, targets, input);
  const all = [...result.snipes, ...result.scouts];
  assert.deepEqual(new Set(all.map(s => s.card.id)), new Set(ids(allowed)));
  for (const [score, move] of [[result.planning.now, 'hint'], ...all.map(s => [s.plan, s.card])]) {
    const expected = check(move);
    close(score.prob, expected.wins / targets.length);
    close(score.attempts, expected.tries / targets.length);
    close(score.hints, expected.paid / targets.length);
  }
});

for (const [count, period, allFirstMoves] of [[73, 13, true], [325, 325, false]]) {
  test(`Bounded plans over ${count} cards retain every target, preserve worker rankings and exclude prior submissions`, () => {
    const cards = Array.from({ length: count }, (_, i) =>
      makeCard(i + 1, { ...deck[i % deck.length], id: i + 200, atk: 100 * (i % period) }));
    const byId = new Map(cards.map(c => [c.id, c]));
    const input = { ...request, candidateIds: ids(cards.slice(2, 190)), guessedIds: ids(cards.slice(0, 2)),
      attempts: 8, remainingHints: 4, problemsLeft: 3 };
    const progress = new Set();
    const result = createSolver(cards)(input, stage => progress.add(stage));
    assert.ok(progress.has('draw'));
    assert.equal(result.planning.exact, false);
    const compact = list => visibleScores(list).map(s => ({ ...s, card: byId.get(s.cardId) }));
    const variants = [
      { ...result, snipes: compact(result.snipes), scouts: compact(result.scouts) },
      createSolver([...cards].reverse())({ ...input, candidateIds: [...input.candidateIds].reverse() })
    ];
    const signature = source => {
      const { ranked, advice } = nextAction(source);
      return [ranked.best.card.id, ...ranked.snipes.slice(0, 5).map(x => x.card.id), advice.decision, ranked.best.plan];
    };
    for (const v of variants) assert.deepEqual(signature(v), signature(result));
    assert.equal(result.total, input.candidateIds.length);
    const all = [...result.snipes, ...result.scouts];
    assert.equal(all.every(s => s.plan), allFirstMoves);
    assert.equal(result.searchCounts.plan, distinctScores(all, 'plan').length);
    assert.ok(result.searchCounts.plan > 0);
    assert.equal(result.searchCounts.total, distinctScores(all, 'entropy').length);
    for (const score of distinctScores(all, 'plan')) {
      assert.ok(!input.guessedIds.includes(score.card.id));
      const { attempts, prob, hints } = score.plan;
      assert.ok(attempts >= 1 && attempts <= result.horizonDepth + 1e-9);
      assert.ok(prob >= score.oneShotProb - 1e-9 && prob <= 1 + 1e-9);
      assert.ok(hints >= 0 && hints <= result.planning.limit + 1e-9);
    }
  });
}

test('expanding the opening search includes scouts and keeps bounded replies labeled as estimates', () => {
  const cards = Array.from({ length: 210 }, (_, i) => makeCard(i + 1, {
    frameType: 'link', attribute: ['LIGHT', 'DARK', 'WATER'][i % 3],
    race: ['Machine', 'Fiend', 'Cyberse', 'Beast'][i % 4], level: i % 5 + 1, atk: 100 * (i % 35), def: null
  }));
  const solve = createSolver(cards);
  const input = { attempts: 4, remainingHints: 2, candidateIds: ids(cards.slice(0, 165)), revealedStats: ['frameType'] };
  const normal = solve(input);
  const expanded = solve({ ...input, expandOpenings: { plan: true, horizon: true } });
  assert.ok(normal.searchCounts.plan < normal.searchCounts.total);
  assert.ok(normal.searchCounts.horizon < normal.searchCounts.total);
  assert.equal(expanded.searchCounts.plan, expanded.searchCounts.total);
  assert.equal(expanded.searchCounts.horizon, expanded.searchCounts.total);
  assert.equal(expanded.planning.exact, false);
  assert.equal(expanded.horizonExact, false);
  assert.ok(expanded.scouts.length);
  for (const score of [...expanded.snipes, ...expanded.scouts]) {
    assert.ok(score.plan.prob >= score.horizonProb - 1e-9);
  }
  assert.ok(comparePlans(nextAction(expanded).ranked.best.plan, nextAction(normal).ranked.best.plan) <= 0);
});

test('only defer a marginal extra hint with a full horizon per problem and an estimated comparison', () => {
  const wait = { cost: 3, prob: 0.98, hints: 0.5, attempts: 2.5, urgent: false };
  const now = { cost: 2.96, prob: 0.985, hints: 1, attempts: 1.96, urgent: false };
  function choose({ attempts = 12, problems = 3, exact = false, guessedCount = 0, hint = {}, guess = {} } = {}) {
    const result = {
      budget: { total: attempts, problems, available: attempts - problems + 1 },
      remainingHints: 2, horizonDepth: 4, total: 3, hint: { guessedCount },
      snipes: [{ card: deck[0], oneShotProb: 1 / 3, plan: { ...wait, ...guess } }],
      scouts: [], planning: { exact, now: { ...now, ...hint } }
    };
    return nextAction(result).advice.decision;
  }
  assert.equal(choose(), 'save');
  assert.equal(choose({ guessedCount: 1 }), 'use');
  assert.equal(choose({ attempts: 11 }), 'use');
  assert.equal(choose({ exact: true }), 'use');
  assert.equal(choose({ problems: 1 }), 'use');
  assert.equal(choose({ attempts: 6, guess: { urgent: true }, hint: { urgent: true } }), 'use');
  assert.equal(choose({ hint: { prob: 1 } }), 'use');
  assert.equal(choose({ hint: { cost: 2.93 } }), 'use');
  assert.equal(choose({ guess: { hints: 1.5 } }), 'use');
});
