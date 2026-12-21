import { createSolver, sortScores, chooseCriteria } from './solver.js';
import { nextAction } from './strategy.js';
import { filterCandidatesByHints, getRevealedValue, STAT_KEYS, getGuessFeedback, hintsFromFeedback } from './utils.js';

// Draw the card and the entire clue order up front. Two strategies get the
// same problems even if they spend a different number of hints along the way.
export function makeCampaigns(cards, count, problems, seed) {
  const catalog = [...cards].sort((a, b) => a.id - b.id);
  let state = seed >>> 0;
  const draw = n => {
    let t = state = (state + 0x6D2B79F5) >>> 0;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return Math.floor(((t ^ t >>> 14) >>> 0) * n / 4294967296);
  };
  return Array.from({ length: count }, () => Array.from({ length: problems }, () => {
    const target = catalog[draw(catalog.length)];
    const order = [...STAT_KEYS];
    for (let i = order.length - 1; i > 0; i--) {
      const j = draw(i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }
    return { target, order };
  }));
}

export function simulateCampaign(cards, solve, problems, { attempts, remainingHints }) {
  let solved = 0;
  for (const { target, order } of problems) {
    if (!attempts) break;
    let candidates = cards;
    const used = [], revealed = new Set();
    const reveal = stat => {
      if (!stat || revealed.has(stat)) throw new Error('Invalid hint');
      revealed.add(stat);
      const value = getRevealedValue(target, stat);
      candidates = candidates.filter(c => getRevealedValue(c, stat) === value);
    };
    reveal(order[0]);
    while (attempts > 0) {
      const result = solve({ candidateIds: candidates.map(c => c.id), attempts, remainingHints,
        problemsLeft: problems.length - solved, guessedIds: used, revealedStats: [...revealed] });
      const { ranked, advice } = nextAction(result);
      if (advice.decision === 'use') {
        if (!remainingHints) throw new Error('No hint available');
        remainingHints--;
        reveal(order.find(stat => !revealed.has(stat)));
        continue;
      }
      const guess = ranked.best?.card;
      if (!guess || used.includes(guess.id)) throw new Error('No valid move');
      used.push(guess.id);
      attempts--;
      const feedback = getGuessFeedback(guess, target);
      if (feedback.won) {
        solved++;
        break;
      }
      for (const stat of Object.keys(feedback.revealed)) revealed.add(stat);
      candidates = filterCandidatesByHints(candidates, hintsFromFeedback(guess, feedback, String(used.length)));
      if (!candidates.includes(target)) throw new Error('Eliminated the target');
    }
  }
  return { complete: solved === problems.length, solved, attempts, remainingHints };
}

export function makeScenarios(cards, count = 12, seed = 20260926) {
  let state = seed >>> 0;
  return Array.from({ length: count }, (_, i) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return { target: cards[state % cards.length], initialStat: STAT_KEYS[i % STAT_KEYS.length] };
  });
}

export function simulateScenario(cards, solve, { target, initialStat }, criteria = 'adaptive', limit = 8) {
  let hints = [{ type: 'direct', stat: initialStat, value: getRevealedValue(target, initialStat), isCorrect: true }];
  const used = [];
  let durationMs = 0;
  for (let attempt = 1; attempt <= limit; attempt++) {
    const candidates = filterCandidatesByHints(cards, hints);
    if (!candidates.some(card => card.id === target.id)) {
      return { success: false, eliminated: true, attempts: attempt - 1, durationMs };
    }
    const result = solve({ candidateIds: candidates.map(card => card.id), guessedIds: used, remainingHints: 0,
      attempts: limit - attempt + 1,
      revealedStats: [...new Set(hints.filter(hint => hint.isCorrect).map(hint => hint.stat))] });
    durationMs += result.durationMs;
    let metric = criteria;
    if (criteria === 'adaptive') {
      metric = chooseCriteria({ attempts: limit - attempt + 1, twoTurnExact: result.twoTurnExact,
        horizonDepth: result.horizonDepth, candidateCount: candidates.length });
    }
    const guess = sortScores([...result.snipes, ...result.scouts], metric)[0]?.card;
    if (!guess) return { success: false, eliminated: false, attempts: attempt - 1, durationMs };
    if (used.includes(guess.id)) throw new Error('Repeated guess');
    used.push(guess.id);
    const feedback = getGuessFeedback(guess, target);
    if (feedback.won) return { success: true, eliminated: false, attempts: attempt, durationMs };
    hints.push(...hintsFromFeedback(guess, feedback, String(attempt)));
  }
  const eliminated = !filterCandidatesByHints(cards, hints).some(card => card.id === target.id);
  return { success: false, eliminated, attempts: limit, durationMs };
}

export function evaluateStrategies(cards, { count = 12, seed = 20260926, criteria = ['adaptive'], limit = 8 } = {}) {
  const scenarios = makeScenarios(cards, count, seed);
  const solve = createSolver(cards);
  return criteria.map(metric => {
    const results = scenarios.map(scenario => simulateScenario(cards, solve, scenario, metric, limit));
    const successes = results.filter(result => result.success);
    const sorted = successes.map(result => result.attempts).sort((a, b) => a - b);
    const within = n => results.filter(result => result.success && result.attempts <= n).length / count;
    return { criteria: metric, seed, games: count, maxAttempts: limit, failures: count - successes.length,
      eliminations: results.filter(result => result.eliminated).length,
      meanAttemptsSpent: results.reduce((sum, result) => sum + result.attempts, 0) / count,
      meanAttemptsOnSuccess: successes.length ? successes.reduce((sum, result) => sum + result.attempts, 0) / successes.length : null,
      p95AttemptsOnSuccess: sorted.length ? sorted[Math.ceil(sorted.length * 0.95) - 1] : null,
      within2: within(2), within3: within(3), within4: within(4),
      averageCalculationMs: results.reduce((sum, result) => sum + result.durationMs, 0) / count };
  });
}
