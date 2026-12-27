import { chooseCriteria, distinctScores, recommendHintUse, sortScores } from './solver.js';
import { comparePlans } from './resource-planner.js';
import { getAnswerKey, getGuessFeedback, getRevealedValue, getValidLevels, isFrameMatch, isLevelMatch } from './utils.js';

export const RECOMMENDATION_LIMIT = 5;

// On a shortlist, small changes in the replies we search can reverse a
// near-tie. Keep the option to spend the hint after seeing the first result
// when every challenge still has a full horizon's worth of guesses.
const SUCCESS_TOLERANCE = 0.01;
const SAVINGS_PER_HINT = 0.1;

function deferOpeningHint({ planning, budget, horizonDepth, hint }, wait) {
  const { now, exact } = planning;
  if (exact || wait.urgent || hint?.guessedCount !== 0 || budget.problems <= 1
    || budget.total < budget.problems * horizonDepth) return false;
  const extra = now.hints - wait.hints;
  return extra > 0 && now.prob <= wait.prob + SUCCESS_TOLERANCE
    && wait.cost - now.cost < extra * SAVINGS_PER_HINT;
}

// Keep every item the two responsive lists can show for any comparison. The
// worker need not copy thousands of scores back to the UI on each request.
export function visibleScores(scores) {
  const unique = new Map();
  for (const item of scores) {
    const previous = unique.get(item.profileKey);
    if (!previous || item.card.id < previous.card.id) unique.set(item.profileKey, item);
  }
  const list = [...unique.values()];
  const keep = new Set();
  for (const metric of ['oneShot', 'twoShot', 'horizon', 'plan', 'afterHint', 'entropy', 'expected', 'minimax']) {
    for (const item of distinctScores(list, metric).slice(0, RECOMMENDATION_LIMIT)) keep.add(item);
  }
  return [...keep].map(({ card, ...score }) => ({ ...score, cardId: card.id }));
}

// The banner and the two lists share the same eligible cards. In particular,
// changing a comparison metric cannot recommend a scout on the final attempt.
export function rankRecommendations(result, criteria, attempts) {
  const final = (result.budget?.available ?? attempts) <= 1;
  const snipes = distinctScores(result.snipes, criteria);
  const guaranteed = snipes.some(score => score.oneShotProb === 1);
  const scouts = final || guaranteed ? [] : distinctScores(result.scouts, criteria);
  if ((final || guaranteed) && snipes.length) {
    const first = sortScores(snipes, 'oneShot')[0];
    snipes.splice(snipes.indexOf(first), 1);
    snipes.unshift(first);
  }
  const best = sortScores([snipes[0], scouts[0]].filter(Boolean), criteria)[0];
  return { best, snipes, scouts, guaranteed, final };
}

// UI, worker results and multi-problem simulations must agree on the next
// action. Manual comparisons can change the card used for the hint timing.
export function nextAction(result, manualCriterion) {
  const { budget, hint, total, remainingHints, bestGuessExpectedRemaining } = result;
  const automatic = result.snipes.some(item => item.oneShotProb === 1)
    ? 'oneShot' : chooseCriteria({ ...result, candidateCount: total });
  const criterion = manualCriterion === 'plan' && !result.planning ? automatic : manualCriterion ?? automatic;
  const ranked = rankRecommendations(result, criterion, budget.available);
  if (criterion === 'plan' && ranked.best?.plan) {
    const wait = ranked.best.plan;
    const better = comparePlans(result.planning.now, wait) < 0;
    const use = better && !deferOpeningHint(result, wait);
    const reason = use ? 'planNow' : better ? 'openingTie' : 'planWait';
    return { criterion, ranked, advice: { decision: use ? 'use' : 'save',
      reason, plan: { wait, count: result.horizonDepth, ...result.planning } } };
  }
  const advice = recommendHintUse({
    attempts: budget.total, problemsLeft: budget.problems, remainingHints, candidateCount: total,
    hint: hint ? { ...hint, timing: ranked.best?.hintTiming ?? null } : null, bestGuessExpectedRemaining
  });
  return { criterion, ranked, advice };
}

// Public hint values are exact, but a guess can match several of them at once.
// Show the chance of a match separately from the effect of a random hint.
export function matchChances(guess, candidates, outcomes) {
  if (!guess || !candidates.length) return [];
  const levels = getValidLevels(guess);
  return outcomes.map(({ stat, expectedRemaining }) => {
    let count = 0;
    for (const target of candidates) {
      const match = stat === 'frameType' ? isFrameMatch(target, guess.frameType)
        : stat === 'level' ? isLevelMatch(target, levels)
          : target[stat] === guess[stat];
      if (match) count++;
    }
    return { stat, chance: count / candidates.length, expectedRemaining };
  });
}

// Materialize the branches for ONE selected move on demand. The scoring loop
// needs only totals, not a table of named follow-ups for every possible move.
export function previewFollowUps(guess, candidates, available = candidates, unknown = []) {
  const playable = new Map();
  const usable = new Set();
  for (const card of available) {
    if (card.id === guess.id) continue;
    usable.add(card.id);
    const key = getAnswerKey(card);
    const current = playable.get(key);
    if (!current || card.id < current.id) playable.set(key, card);
  }
  const branches = new Map();
  for (const target of candidates) {
    const { won, matches, revealed } = getGuessFeedback(guess, target);
    if (won) continue;
    const key = JSON.stringify([matches, revealed.frameType, revealed.level]);
    if (!branches.has(key)) branches.set(key, { matches, revealed, count: 0, wins: 0, card: null, counts: new Map() });
    const branch = branches.get(key);
    branch.count++;
    const answer = getAnswerKey(target);
    if (!playable.has(answer)) continue;
    const group = branch.counts.get(answer) ?? { count: 0, pick: null, target };
    group.count++;
    // Prefer a card in this particular branch (different printed levels can
    // share an answer); an equivalent outside card is a valid fallback.
    if (usable.has(target.id) && (!group.pick || target.id < group.pick.id)) group.pick = target;
    branch.counts.set(answer, group);
    const pick = group.pick ?? playable.get(answer);
    if (group.count > branch.wins || (group.count === branch.wins && pick.id < branch.card.id)) {
      branch.card = pick;
      branch.wins = group.count;
    }
  }
  return [...branches.values()].map(({ counts, ...branch }) => {
    const remaining = unknown.filter(stat => !branch.matches[stat]);
    if (remaining.length) {
      let solved = 0;
      for (const stat of remaining) {
        const largest = new Map();
        for (const { target, count } of counts.values()) {
          const value = getRevealedValue(target, stat);
          largest.set(value, Math.max(largest.get(value) ?? 0, count));
        }
        for (const count of largest.values()) solved += count;
      }
      if (solved > branch.wins * remaining.length) branch.withHint = solved / (remaining.length * branch.count);
    }
    return branch;
  }).sort((a, b) => b.count - a.count || b.wins - a.wins);
}
