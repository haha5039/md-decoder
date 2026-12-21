import { distinctScores, sortScores } from './solver.js';
import { getAnswerKey, getGuessFeedback, getValidLevels, isFrameMatch, isLevelMatch } from './utils.js';

// The banner and the two lists share the same eligible cards. In particular,
// changing a comparison metric cannot recommend a scout on the final attempt.
export function rankRecommendations(result, criteria, attempts) {
  const final = attempts <= 1;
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
export function previewFollowUps(guess, candidates, available = candidates) {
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
    const group = branch.counts.get(answer) ?? { count: 0, pick: null };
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
  return [...branches.values()].map(({ counts, ...branch }) => branch)
    .sort((a, b) => b.count - a.count || b.wins - a.wins);
}
