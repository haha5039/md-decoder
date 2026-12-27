import { STAT_KEYS, getValidLevels, getTargetRulesLevel, getAnswerKey, getRevealedValue, isFrameMatch } from './utils.js';
import { planMoves } from './lookahead.js';
import { planResources, comparePlans } from './resource-planner.js';
import { evaluateHint, PLANNER_LIMIT } from './hint-planner.js';
import { challengeBudget, createFinishPlanner, hintsForCertainty } from './campaign.js';

export { PLANNER_LIMIT };

// The innermost loop visits every guess / target profile pair. Store the
// frequently read fields together, with integer codes preserving null, ? and 0.
const FRAME = 0, LEVEL = 1, ATTR = 2, RACE = 3, ATK = 4, DEF = 5;
const ANSWER = 6, WEIGHT = 7, PLAYABLE = 8, STRIDE = 9;
const MATCH_PATTERNS = 1 << STAT_KEYS.length;

function indexValue(map, value) {
  if (!map.has(value)) map.set(value, map.size);
  return map.get(value);
}

function prepareCards(cards) {
  const frames = new Map(), levels = new Map(), publicLevels = new Map();
  const answers = new Map(), stats = new Map(), profiles = new Map();
  const levelOptions = [];
  // The upstream feed can reorder rows on each refresh. Keep equivalent
  // guesses and the bounded search reproducible across those refreshes.
  const records = [...cards].sort((a, b) => a.id - b.id).map(card => {
    const options = getValidLevels(card);
    const rules = indexValue(publicLevels, getTargetRulesLevel(card));
    const level = indexValue(levels, JSON.stringify([rules, options]));
    levelOptions[level] = { options, rules };
    const answerKey = indexValue(answers, getAnswerKey(card));
    return {
      card, answerKey, key: indexValue(profiles, answerKey + '/' + level),
      frame: indexValue(frames, card.frameType), level,
      attribute: indexValue(stats, card.attribute), race: indexValue(stats, card.race),
      atk: indexValue(stats, card.atk), def: indexValue(stats, card.def)
    };
  });

  // The low bits are O/X flags. The high bits encode the public value when a
  // frame or level matches. Different printed profiles may reveal the same level.
  const frameNames = [...frames.keys()];
  const frameStride = frames.size + 1;
  const frameHits = frameNames.map(guess => Int32Array.from(frameNames, (target, i) =>
    isFrameMatch({ frameType: target }, guess) ? 1 + MATCH_PATTERNS * (i + 1) : 0));
  const levelHits = levelOptions.map(guess => Int32Array.from(levelOptions, target =>
    target.options.some(level => guess.options.includes(level))
      ? 2 + MATCH_PATTERNS * frameStride * (target.rules + 1) : 0));
  return { records, frameHits, levelHits, bucketCapacity: MATCH_PATTERNS * frameStride * (publicLevels.size + 1) };
}

function packTargets(targets) {
  const rows = new Int32Array(targets.length * STRIDE);
  targets.forEach((t, i) => {
    rows.set([t.frame, t.level, t.attribute, t.race, t.atk, t.def, t.answerKey, t.weight,
      Number(t.playable)], i * STRIDE);
  });
  return rows;
}

export function createSolver(cards) {
  const { records, frameHits, levelHits, bucketCapacity } = prepareCards(cards);
  const compareFinish = createFinishPlanner(cards);

  return function solve({ candidateIds, guessedIds = [], revealedStats = [], attempts = 2,
    remainingHints = 1, problemsLeft = 1, resourceAttempts = attempts, expandOpenings = {} }, onProgress) {
    const started = performance.now();
    const ids = new Set(candidateIds);
    const used = new Set(guessedIds);
    const targetsByKey = new Map();
    for (const record of records) {
      if (!ids.has(record.card.id)) continue;
      const target = targetsByKey.get(record.key);
      if (target) target.weight++;
      else targetsByKey.set(record.key, { ...record, weight: 1 });
    }
    // A printed 0 and a normal printed level can share all six public values.
    // Adjacent equal answers can be accumulated per observed branch in one pass.
    const targets = [...targetsByKey.values()].sort((a, b) => a.answerKey - b.answerKey);
    const total = targets.reduce((sum, target) => sum + target.weight, 0);
    const availableByKey = new Map();
    for (const record of records) {
      if (used.has(record.card.id)) continue;
      if (!availableByKey.has(record.key)) availableByKey.set(record.key, []);
      availableByKey.get(record.key).push(record);
    }
    const groups = [...availableByKey.values()];
    const availableAnswers = new Set(groups.map(group => group[0].answerKey));
    const weights = new Map();
    for (const target of targets) weights.set(target.answerKey, (weights.get(target.answerKey) ?? 0) + target.weight);
    for (const target of targets) {
      target.playable = availableAnswers.has(target.answerKey);
      target.answerWeight = weights.get(target.answerKey);
    }
    const rows = packTargets(targets);
    const budget = challengeBudget(resourceAttempts, problemsLeft);
    remainingHints = Number.isFinite(Number(remainingHints)) ? Math.max(0, Math.floor(Number(remainingHints))) : 0;
    const depth = Math.max(1, Math.min(4, budget.available, Math.floor(Number(attempts) || 1)));
    const scores = [];
    if (!total) return { snipes: [], scouts: [], twoTurnExact: false, total, hint: null, budget, remainingHints, durationMs: 0 };
    const counts = new Int32Array(bucketCapacity);
    const touched = [];
    const nextWins = new Int32Array(bucketCapacity);
    const branchAnswer = new Int32Array(bucketCapacity);
    const branchWeight = new Int32Array(bucketCapacity);
    const feedback = (guess, j) => {
      const p = j * STRIDE;
      return frameHits[guess.frame][rows[p + FRAME]] + levelHits[guess.level][rows[p + LEVEL]]
        + ((guess.attribute === rows[p + ATTR]) << ATTR)
        + ((guess.race === rows[p + RACE]) << RACE)
        + ((guess.atk === rows[p + ATK]) << ATK)
        + ((guess.def === rows[p + DEF]) << DEF);
    };

    for (const group of groups) {
      const guess = group[0];
      let winning = 0;
      touched.length = 0;
      for (let j = 0, p = 0; j < targets.length; j++, p += STRIDE) {
        const answer = rows[p + ANSWER];
        const weight = rows[p + WEIGHT];
        if (guess.answerKey === answer) {
          winning += weight;
          continue;
        }
        const key = feedback(guess, j);
        if (counts[key] === 0) {
          touched.push(key);
          branchAnswer[key] = -1;
        }
        counts[key] += weight;
        // A follow-up can win the largest playable answer class in this
        // branch. The first card itself can never win in a failure branch.
        if (rows[p + PLAYABLE]) {
          if (branchAnswer[key] !== answer) {
            branchAnswer[key] = answer;
            branchWeight[key] = 0;
          }
          branchWeight[key] += weight;
          if (branchWeight[key] > nextWins[key]) nextWins[key] = branchWeight[key];
        }
      }
      let entropy = winning ? -(winning / total) * Math.log2(winning / total) : 0;
      let winsWithinTwo = winning;
      let squares = 0, spread = winning, balance = winning;
      let minimax = 0;
      for (const key of touched) {
        const count = counts[key];
        const probability = count / total;
        entropy -= probability * Math.log2(probability);
        squares += count * count;
        minimax = Math.max(minimax, count);
        // These interpolations between immediate coverage and branch size
        // select moves to explore. Only simulated wins enter the probability.
        if (depth >= 3) {
          spread += Math.sqrt(count * nextWins[key]);
          balance += Math.cbrt(count * count * nextWins[key]);
        }
        winsWithinTwo += nextWins[key];
        nextWins[key] = 0;
        counts[key] = 0;
      }
      const resolved = depth <= 2 || winsWithinTwo === total;
      scores.push({ group, card: guess.card, entropy, expectedRemaining: squares / total, minimax,
        outcomeCount: touched.length + Number(winning > 0),
        oneShotProb: winning / total, twoShotProb: winsWithinTwo / total, winning, spread, balance,
        horizonProb: !resolved ? null : (depth === 1 ? winning : winsWithinTwo) / total,
        horizonExpectedAttempts: !resolved ? null : depth === 1 ? 1 : 2 - winning / total
      });
    }

    const context = { scores, targets, feedback, capacity: bucketCapacity, depth, total, onProgress, expandOpenings };
    const planner = depth > 2 && scores.length ? planMoves(context) : null;
    const metric = depth === 1 ? 'oneShot' : depth === 2 ? 'twoShot' : 'horizon';
    const bestMove = sortScores(scores, metric)[0];
    const unknown = STAT_KEYS.filter(stat => !revealedStats.includes(stat));
    const price = budget.problems === 1 ? 0 : getHintOpportunityCost(resourceAttempts, remainingHints, problemsLeft);
    const search = { ...context, planner, bestMove, remainingHints, unknown, cost: price };
    const hint = evaluateHint(search);
    if (hint) {
      hint.guessedCount = used.size;
      // A legacy partial frame/level may be marked as revealed without a
      // single exact value. Ask to complete it before promising a sure answer.
      hint.incomplete = STAT_KEYS.filter(stat => revealedStats.includes(stat) &&
        targets.some(t => getRevealedValue(t.card, stat) !== getRevealedValue(targets[0].card, stat)));
      hint.allPlayable = targets.every(target => target.playable);
      if (budget.reserved && budget.available === 1 && !hint.incomplete.length && hint.currentOneShotProb < 1
        && remainingHints > 0 && remainingHints < hintsForCertainty(unknown.length, budget.problems)) {
        hint.finish = compareFinish({ targets, unknown, total, hint, problems: budget.problems, hints: remainingHints });
      }
    }
    const canPlanHint = depth === 2 && Boolean(hint?.timing) && bestMove.oneShotProb < 1;
    // Preserve the exact last-attempt and single-hint/two-guess policies.
    // A later hint costs more as the shared stock runs down. On the last
    // problem unused hints have no value beyond breaking ties.
    let planning = null;
    const mixed = depth >= 3 || (depth === 2 && remainingHints >= 2);
    const needed = hintsForCertainty(unknown.length, Math.min(budget.total, budget.problems));
    if (mixed && remainingHints > 0 && remainingHints < needed && hint?.allPlayable
      && !hint.incomplete.length && hint.currentOneShotProb < 1) {
      const prices = unknown.slice(0, remainingHints).map((_, spent) => budget.problems === 1
        ? 0 : getHintOpportunityCost(budget.total, remainingHints - spent, budget.problems));
      planning = planResources(search, { budget, unknown, prices });
    }
    // Optimize the final challenge for success with the available hint.
    // If resources are shared with other challenges, leave this comparison opt-in.
    const preferAfterHint = canPlanHint && budget.problems === 1 && scores.some(({ hintTiming: timing }) =>
      timing && (timing.waitProb > bestMove.twoShotProb + 1e-10 ||
        (Math.abs(timing.waitProb - bestMove.twoShotProb) < 1e-10 && timing.waitAttempts < bestMove.horizonExpectedAttempts - 1e-10)));
    const snipes = [], scouts = [];
    for (const { group, card: representative, winning, spread, balance, withHint, hintSpread, ...score } of scores) {
      for (const { card } of group) {
        const item = { card, profileKey: representative.id, equivalentChoices: group.length, winningCount: winning, ...score };
        // Different card IDs may be accepted only when all six exact values agree.
        (score.oneShotProb > 0 ? snipes : scouts).push(item);
      }
    }
    return {
      snipes, scouts, twoTurnExact: true, horizonDepth: depth, horizonExact: planner?.exact ?? true,
      canPlanHint, preferAfterHint, budget, remainingHints, planning, expandOpenings,
      planningAttempts: depth, profileCount: targets.length, answerCount: weights.size, total, hint,
      // Count distinct submissions before expanding names or trimming the worker response.
      searchCounts: {
        total: scores.length,
        horizon: scores.filter(s => s.horizonProb != null).length,
        plan: scores.filter(s => s.plan).length
      },
      bestGuessExpectedRemaining: Math.min(...scores.map(score => score.expectedRemaining)),
      durationMs: performance.now() - started
    };
  };
}

export function sortScores(list, criteria) {
  return [...list].sort((a, b) => {
    let difference = 0;
    if (criteria === 'plan') difference = comparePlans(a.plan, b.plan);
    else if (criteria === 'oneShot') difference = b.oneShotProb - a.oneShotProb;
    else if (criteria === 'twoShot') difference = (b.twoShotProb ?? -1) - (a.twoShotProb ?? -1);
    else if (criteria === 'afterHint') {
      difference = (b.hintTiming?.waitProb ?? -1) - (a.hintTiming?.waitProb ?? -1);
      if (Math.abs(difference) < 1e-10) {
        difference = (a.hintTiming?.waitCost ?? 0) - (b.hintTiming?.waitCost ?? 0)
          || (a.hintTiming?.waitHints ?? 0) - (b.hintTiming?.waitHints ?? 0) || b.twoShotProb - a.twoShotProb;
      }
    }
    else if (criteria === 'horizon') difference = (b.horizonProb ?? -1) - (a.horizonProb ?? -1)
      || (a.horizonExpectedAttempts ?? Infinity) - (b.horizonExpectedAttempts ?? Infinity);
    else if (criteria === 'expected') difference = a.expectedRemaining - b.expectedRemaining;
    else if (criteria === 'minimax') difference = a.minimax - b.minimax;
    else difference = b.entropy - a.entropy;
    return difference || b.oneShotProb - a.oneShotProb || a.expectedRemaining - b.expectedRemaining || b.entropy - a.entropy || a.card.id - b.card.id;
  });
}

export function chooseCriteria({ attempts, twoTurnExact, horizonDepth = 2, candidateCount, preferAfterHint = false, budget, problemsLeft, planning }) {
  attempts = budget?.available ?? allocateAttempts(attempts, problemsLeft);
  if (attempts <= 1) return 'oneShot';
  if (planning) return 'plan';
  if (attempts === 2 && preferAfterHint) return 'afterHint';
  if (attempts >= 3 && horizonDepth >= 3) return 'horizon';
  if (attempts === 2 && twoTurnExact) return 'twoShot';
  return candidateCount <= PLANNER_LIMIT ? 'expected' : 'entropy';
}

export function allocateAttempts(totalAttempts, problemsLeft = 1) {
  return challengeBudget(totalAttempts, problemsLeft).available;
}

export function getHintOpportunityCost(attempts, remainingHints, problemsLeft = 1) {
  const tries = Number.isFinite(Number(attempts)) ? Math.max(0, Number(attempts)) : 0;
  const hints = Number.isFinite(Number(remainingHints)) ? Math.max(1, Number(remainingHints)) : 1;
  const problems = Number.isFinite(Number(problemsLeft)) ? Math.max(1, Number(problemsLeft)) : 1;
  return Math.min(2, Math.max(0.35, Math.sqrt(tries / (4 * hints))))
    + Math.min(0.5, Math.max(0, problems / hints - 1) * 0.1);
}

export function recommendHintUse({ attempts, remainingHints, problemsLeft = 1, candidateCount, hint, bestGuessExpectedRemaining,
  guessedCount = hint?.guessedCount ?? 0 }) {
  const hints = Number.isFinite(Number(remainingHints)) ? Math.max(0, Math.floor(Number(remainingHints))) : 0;
  const tries = Number.isFinite(Number(attempts)) ? Math.max(0, Math.floor(Number(attempts))) : 0;
  const problems = Number.isFinite(Number(problemsLeft)) ? Math.max(1, Math.floor(Number(problemsLeft))) : 1;
  const budget = challengeBudget(tries, problems);
  const candidates = Number.isFinite(Number(candidateCount)) ? Math.max(0, Number(candidateCount)) : 0;
  if (!hints) return { decision: 'unavailable', reason: 'noHints' };
  if (!hint?.unknownCount || candidates <= 1) return {
    decision: 'save', reason: 'noUnknownStats', expectedRemaining: candidates,
    reductionRate: 0, oneShotGain: 0, relativeToGuess: 0
  };

  const expectedRemaining = Math.min(candidates, Math.max(0, hint.expectedRemaining));
  const reductionRate = candidates ? (candidates - expectedRemaining) / candidates : 0;
  const oneShotGain = Math.max(0, hint.oneShotGain || 0);
  const guessRemaining = Number.isFinite(bestGuessExpectedRemaining) ? Math.max(0, bestGuessExpectedRemaining) : candidates;
  const guessReduction = Math.max(0, candidates - guessRemaining);
  const hintReduction = Math.max(0, candidates - expectedRemaining);
  const relativeToGuess = guessReduction > 0 ? hintReduction / guessReduction : (hintReduction > 0 ? Infinity : 0);
  const currentOneShotProb = Math.max(0, hint.currentOneShotProb || 0);
  const expectedOneShotProb = Math.max(currentOneShotProb, hint.expectedOneShotProb || currentOneShotProb);
  const hintAvailability = hints / problems;
  const scarcity = hintAvailability < 0.75 ? 'scarce' : hintAvailability < 1.5 ? 'balanced' : 'abundant';
  const evaluationDepth = hint.evaluationDepth ?? 1;
  const solveGain = Math.max(0, hint.solveGain ?? oneShotGain);
  const attemptsSaved = Math.max(0, hint.attemptsSaved ?? 0);
  const opportunityCost = getHintOpportunityCost(tries, hints, problems);
  const judgments = Number.isFinite(Number(guessedCount)) ? Math.max(0, Math.floor(Number(guessedCount))) : 0;
  const metrics = { lastAttempt: budget.available === 1, expectedRemaining, reductionRate, oneShotGain, relativeToGuess, currentOneShotProb,
    expectedOneShotProb, scarcity, evaluationDepth, solveGain, attemptsSaved, opportunityCost, guessedCount: judgments };

  // Hints are granted at one quarter of the daily attempt rate. Preserve their
  // option value until an attempt can immediately use the revealed property.
  if (tries === 0) return { decision: 'save', reason: 'noAttempts', ...metrics };

  if (currentOneShotProb >= 1 - 1e-10) return { decision: 'save', reason: 'guaranteedGuess', ...metrics };
  if (hint.incomplete?.length) return { decision: 'save', reason: 'incomplete', ...metrics };
  const reachable = Math.min(tries, problems);
  const needed = hintsForCertainty(hint.unknownCount, reachable);
  if (hints >= needed && hint.allPlayable !== false) {
    // Once there are enough hints to identify every reachable answer, further
    // attempts spent exploring cannot improve the number of solved challenges.
    const reason = budget.shortfall ? 'coverReachable' : problems > 1 ? 'coverAll' : 'finishRevealing';
    return { decision: 'use', reason, needed, reachable, ...metrics };
  }
  if (budget.reserved && budget.available === 1 && hint.finish) {
    const { submit, reveal } = hint.finish;
    const use = reveal > submit * (1 + 1e-10);
    return { decision: use ? 'use' : 'save', reason: use ? 'finishNow' : 'finishLater', finish: hint.finish, ...metrics };
  }
  if (tries === 1 && (hint.budgetProb ?? expectedOneShotProb) > currentOneShotProb + 1e-10) {
    return { decision: 'use', reason: 'protectLastAttempt', ...metrics };
  }
  const timing = hint.timing;
  if (timing) {
    // With no later challenge to save for, first maximize coverage and
    // then minimize submissions, even when a hint only rarely helps.
    const price = problems === 1 ? 0 : opportunityCost;
    const nowCost = timing.nowAttempts + price;
    const waitCost = timing.waitAttempts + price * timing.waitHints;
    const gainOverWaiting = timing.nowProb - timing.waitProb;
    if (gainOverWaiting < -1e-9 || (Math.abs(gainOverWaiting) <= 1e-9 && nowCost >= waitCost - 1e-9)) {
      return { decision: 'save', reason: 'waitForJudgment', ...metrics, timing };
    }
    const use = gainOverWaiting > (problems === 1 ? 1e-9 : 0.02 * opportunityCost)
      || (Math.abs(gainOverWaiting) <= 1e-9 && nowCost < waitCost - 1e-9);
    return { decision: use ? 'use' : 'save', reason: use ? (gainOverWaiting > 1e-9 ? 'betterThanWaiting' : 'saveAttempts') : 'weakValue', ...metrics, timing };
  }

  if (hintReduction < 0.5 && oneShotGain < 0.001) return { decision: 'save', reason: 'noValue', ...metrics };

  // A big initial pool supplies only a one-step estimate. Inspect the first
  // judgment before committing a scarce hint, unless the measured improvement
  // can already protect a short, nearly certain solution.
  const decisiveMeasuredGain = evaluationDepth >= 2 && hint.expectedSolveProb >= 0.9 && solveGain >= 0.25;
  if (tries > 1 && judgments === 0 && !decisiveMeasuredGain) {
    return { decision: 'save', reason: 'firstJudgment', ...metrics };
  }
  const informationValue = hint.informationEquivalentAttempts ?? 0;
  const protectsLastAttempt = budget.available === 1 && solveGain > 1e-10;
  const improvesSuccess = solveGain >= Math.min(0.35, 0.15 * opportunityCost);
  const savesAttempts = evaluationDepth >= 2 && attemptsSaved >= opportunityCost;
  const valuableInformation = judgments > 0 && evaluationDepth === 1 && informationValue >= opportunityCost
    && reductionRate >= 0.5 && oneShotGain >= 0.01;
  const use = protectsLastAttempt || improvesSuccess || savesAttempts || valuableInformation;
  return {
    decision: use ? 'use' : 'save',
    reason: use ? (protectsLastAttempt ? 'protectLastAttempt' : savesAttempts ? 'saveAttempts' : 'strongCurrentValue')
      : (scarcity === 'scarce' ? 'scarceResource' : 'weakValue'),
    ...metrics
  };
}

export function distinctScores(list, criteria) {
  const seen = new Set();
  return sortScores(list, criteria).filter(score => {
    if (criteria === 'horizon' && score.horizonProb == null) return false;
    if (criteria === 'plan' && !score.plan) return false;
    if (criteria === 'afterHint' && !score.hintTiming) return false;
    const key = score.profileKey ?? score.card.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
