import { getRevealedValue, STAT_KEYS } from './utils.js';

export const PLANNER_LIMIT = 60;

const mean = (list, metric) => list.reduce((sum, entry) => sum + entry[metric], 0) / list.length;
const maskOf = stats => stats.reduce((mask, stat) => mask | (1 << STAT_KEYS.indexOf(stat)), 0);

function timing(now, wait, total, count, exact, cost) {
  return {
    count, exact, nowProb: now.wins / total, waitProb: wait.wins / total,
    nowAttempts: now.spent / total, waitAttempts: wait.spent / total,
    waitHints: wait.hints / total,
    nowCost: now.spent / total + cost,
    waitCost: (wait.spent + cost * wait.hints) / total
  };
}

// For each guess, group targets by (judgment, hint property, revealed value).
// The largest playable answer in that cell wins on the last attempt. Summing
// along each axis compares hint-first and judgment-first in the SAME pass.
function planTwo(context, options, values, valueCount) {
  const { scores, targets, feedback, capacity, total, cost, onProgress, depth } = context;
  // Each first guess reuses the same scratch arrays, so we can check every
  // profile without storing the full guess-by-target table.
  const initial = targets.map((_, i) => i);
  const stats = options.length;
  const mask = maskOf(options.map(option => option.stat));
  const fields = Array.from({ length: 1 << STAT_KEYS.length }, (_, bits) =>
    STAT_KEYS.filter((_, i) => bits & (1 << i)).length);
  const branches = scores.reduce((max, s) => Math.max(max, s.outcomeCount), 1) + 1;
  const seen = new Uint32Array(capacity + 1), index = new Int32Array(capacity + 1);
  const sizes = new Int32Array(branches), missing = new Int32Array(branches);
  const last = new Int32Array(branches), combined = new Int32Array(branches);
  const best = new Int32Array(branches), after = new Float64Array(branches);
  const valueWins = new Int32Array(valueCount), valueDirect = new Int32Array(valueCount);
  const nowBest = new Int32Array(valueCount), nowDirect = new Int32Array(valueCount);
  const largest = new Int32Array(branches * valueCount), visited = new Uint32Array(largest.length);
  let stamp = 0;
  // Reuse this pass on smaller branches with one hint and two guesses
  // left. Only the initial pass needs the totals for drawing before play.
  function measure(score, ids, hidden, minimumGain = 0, collect = false) {
    stamp++;
    let count = 0, direct = 0;
    if (collect) {
      valueWins.fill(0);
      valueDirect.fill(0);
    }
    const guess = score.group[0];
    for (const i of ids) {
      const target = targets[i];
      const won = guess.answerKey === target.answerKey;
      const key = won ? capacity : feedback(guess, i);
      if (seen[key] !== stamp) {
        seen[key] = stamp;
        index[key] = count;
        missing[count] = won ? 0 : fields[hidden & ~key];
        sizes[count] = best[count] = after[count] = 0;
        last[count++] = -1;
      }
      const b = index[key];
      sizes[b] += target.weight;
      if (won) direct += target.weight;
      if (!target.playable) continue;
      // Two printed profiles of the same answer can land in one cell.
      const weight = target.weight + (last[b] === target.answerKey ? combined[b] : 0);
      last[b] = target.answerKey;
      combined[b] = weight;
      if (weight > best[b]) best[b] = weight;
      for (let j = 0; j < stats; j++) {
        const value = values[i * stats + j];
        const slot = b * valueCount + value;
        const previous = visited[slot] === stamp ? largest[slot] : 0;
        if (weight <= previous) continue;
        visited[slot] = stamp;
        largest[slot] = weight;
        if (collect) valueWins[value] += weight - previous;
        after[b] += weight - previous;
        if (collect && won) valueDirect[value] = weight;
      }
    }
    if (collect) for (let v = 0; v < valueCount; v++) {
      if (valueWins[v] > nowBest[v] || (valueWins[v] === nowBest[v] && valueDirect[v] > nowDirect[v])) {
        nowBest[v] = valueWins[v];
        nowDirect[v] = valueDirect[v];
      }
    }
    let wins = 0, hints = 0, spread = 0;
    for (let b = 0; b < count; b++) {
      wins += best[b];
      // A stat just matched is constant within the branch: it contributes
      // exactly best[b] to the sum, but cannot be drawn as a hint after it.
      const gain = after[b] - stats * best[b];
      const coverage = best[b] + (missing[b] ? gain / missing[b] : 0);
      spread += Math.sqrt(sizes[b] * coverage);
      if (missing[b] && gain > 0 && gain >= minimumGain * sizes[b] * missing[b] - 1e-10) {
        wins += gain / missing[b];
        hints += sizes[b];
      }
    }
    return { wins, hints, spread, direct };
  }
  for (const [i, score] of scores.entries()) {
    if (i % 32 === 0) onProgress?.('singleHint', i, scores.length);
    const { wins, hints, spread } = measure(score, initial, mask, 0, depth === 2);
    if (depth === 2) score.hintTiming = { wins, spent: 2 * total - score.winning, hints };
    else {
      score.withHint = wins;
      score.hintSpread = spread;
    }
  }
  if (depth > 2) {
    // Keep the scratch buffers in this search only. The public result is
    // copied through the worker and must not contain functions or tables.
    context.measureLastHint = measure;
    return;
  }
  for (const option of options) {
    option.expectedSolveProb = option.buckets.reduce((sum, b) => sum + nowBest[b.id], 0) / total;
    option.expectedAttempts = 2 - option.buckets.reduce((sum, b) => sum + nowDirect[b.id], 0) / total;
  }
  const now = { wins: total * mean(options, 'expectedSolveProb'), spent: total * mean(options, 'expectedAttempts') };
  for (const score of scores) score.hintTiming = timing(now, score.hintTiming, total, 2, true, cost);
}

// At a small endgame compare using a single hint now against waiting for a
// judgment, then deciding independently whether to pay in each miss branch.
function planLater({ scores, targets, total, feedback, planner, depth, cost }, options, values) {
  const mask = maskOf(options.map(option => option.stat));
  const now = { wins: total * mean(options, 'expectedSolveProb'), spent: total * mean(options, 'expectedAttempts') };
  const cache = new Map();
  for (const score of scores) {
    if (score.horizonProb == null) continue;
    const guess = score.group[0];
    const branches = new Map();
    for (let i = 0; i < targets.length; i++) {
      if (guess.answerKey === targets[i].answerKey) continue;
      const key = feedback(guess, i);
      if (!branches.has(key)) branches.set(key, []);
      branches.get(key).push(i);
    }
    const wait = { wins: score.winning, spent: total, hints: 0 };
    for (const [pattern, indices] of branches) {
      const missing = mask & ~pattern;
      const key = missing + '/' + indices.join(',');
      if (!cache.has(key)) {
        const baseline = planner.evaluate(indices, depth - 1);
        const hint = { wins: 0, spent: 0, hints: indices.reduce((sum, i) => sum + targets[i].weight, 0) };
        let count = 0;
        for (let j = 0; j < options.length; j++) {
          if (!(missing & options[j].bit)) continue;
          count++;
          const groups = new Map();
          for (const i of indices) {
            const value = values[i * options.length + j];
            if (!groups.has(value)) groups.set(value, []);
            groups.get(value).push(i);
          }
          for (const bucket of groups.values()) {
            const next = planner.evaluate(bucket, depth - 1);
            hint.wins += next.wins;
            hint.spent += next.spent;
          }
        }
        const pay = count && (hint.wins > baseline.wins * count ||
          (hint.wins === baseline.wins * count && hint.spent + cost * hint.hints * count < baseline.spent * count));
        cache.set(key, pay ? { wins: hint.wins / count, spent: hint.spent / count, hints: hint.hints } : baseline);
      }
      const next = cache.get(key);
      wait.wins += next.wins;
      wait.spent += next.spent;
      wait.hints += next.hints ?? 0;
    }
    score.hintTiming = timing(now, wait, total, depth, planner.exact, cost);
  }
}

// With only one attempt, drawing k hints without replacement is equivalent
// to choosing a uniform k-subset of the hidden properties. Order is irrelevant.
function finalAttempt(targets, values, width, draws, total) {
  let wins = 0, combinations = 0;
  for (let mask = 1; mask < (1 << width); mask++) {
    const columns = [];
    for (let j = 0; j < width; j++) if (mask & (1 << j)) columns.push(j);
    if (columns.length !== draws) continue;
    combinations++;
    const best = new Map();
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      if (!target.playable) continue;
      const key = columns.map(j => values[i * width + j]).join(',');
      best.set(key, Math.max(best.get(key) ?? 0, target.answerWeight));
    }
    for (const count of best.values()) wins += count;
  }
  return wins / (total * combinations);
}

export function evaluateHint(context) {
  const { targets, scores, total, unknown, depth, planner, bestMove, remainingHints } = context;
  if (!unknown.length) return null;
  const values = new Int32Array(targets.length * unknown.length);
  let valueCount = 0;
  const options = unknown.map((stat, j) => {
    const grouped = new Map();
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      const value = getRevealedValue(target.card, stat);
      if (!grouped.has(value)) grouped.set(value, { id: valueCount++, weight: 0, best: 0, indices: [] });
      const bucket = grouped.get(value);
      bucket.indices.push(i);
      values[i * unknown.length + j] = bucket.id;
      bucket.weight += target.weight;
      if (target.playable) bucket.best = Math.max(bucket.best, target.answerWeight);
    }
    const buckets = [...grouped.values()];
    return {
      stat, buckets, bit: maskOf([stat]),
      expectedRemaining: buckets.reduce((sum, b) => sum + b.weight * b.weight, 0) / total,
      expectedOneShotProb: buckets.reduce((sum, b) => sum + b.best, 0) / total,
      entropy: -buckets.reduce((sum, b) => sum + b.weight / total * Math.log2(b.weight / total), 0),
      expectedSolveProb: null, expectedAttempts: null
    };
  });
  // Include actual conditional hint coverage in the choice of deeper
  // openings, even for moves with low entropy or no immediate win.
  if (remainingHints > 0 && depth > 2 && targets.length > 1) {
    planTwo(context, options, values, valueCount);
  }
  let evaluationDepth = 1, exact = true;
  if (remainingHints > 0 && bestMove && depth === 2) {
    evaluationDepth = 2;
    planTwo(context, options, values, valueCount);
  } else if (remainingHints > 0 && planner && targets.length <= PLANNER_LIMIT) {
    // A new solution is needed for every possible hint. Keep a shorter,
    // explicitly labeled horizon when that would multiply a deep search.
    evaluationDepth = targets.length <= 30 ? depth : 2;
    exact = evaluationDepth === 2 ? planner.allReplies : planner.exact;
    for (const option of options) {
      const results = option.buckets.map(bucket => planner.evaluate(bucket.indices, evaluationDepth));
      option.expectedSolveProb = results.reduce((sum, result) => sum + result.wins, 0) / total;
      option.expectedAttempts = results.reduce((sum, result) => sum + result.spent, 0) / total;
    }
    if (targets.length <= 12) planLater(context, options, values);
  }
  const currentOneShotProb = Math.max(0, ...scores.map(score => score.oneShotProb));
  const expectedOneShotProb = mean(options, 'expectedOneShotProb');
  const multi = evaluationDepth > 1;
  const shorter = multi && evaluationDepth < depth;
  const currentSolveProb = shorter ? Math.max(...scores.map(score => score.twoShotProb))
    : multi ? bestMove.horizonProb : currentOneShotProb;
  const expectedSolveProb = multi ? mean(options, 'expectedSolveProb') : expectedOneShotProb;
  const currentExpectedAttempts = shorter
    ? 2 - Math.max(...scores.filter(score => score.twoShotProb === currentSolveProb).map(score => score.oneShotProb))
    : multi ? bestMove.horizonExpectedAttempts : null;
  const expectedAttemptsAfterHint = multi ? mean(options, 'expectedAttempts') : null;
  const budget = depth === 1 ? Math.min(unknown.length, Math.floor(remainingHints)) : 0;
  const budgetProb = budget >= 2 ? finalAttempt(targets, values, unknown.length, budget, total) : null;
  return {
    unknownCount: options.length,
    expectedRemaining: mean(options, 'expectedRemaining'),
    bestExpectedRemaining: Math.min(...options.map(option => option.expectedRemaining)),
    worstExpectedRemaining: Math.max(...options.map(option => option.expectedRemaining)),
    currentOneShotProb, expectedOneShotProb, oneShotGain: Math.max(0, expectedOneShotProb - currentOneShotProb),
    evaluationDepth, currentSolveProb, expectedSolveProb, currentExpectedAttempts, expectedAttemptsAfterHint,
    solveGain: Math.max(0, expectedSolveProb - currentSolveProb),
    attemptsSaved: multi ? Math.max(0, currentExpectedAttempts - expectedAttemptsAfterHint) : null,
    informationEquivalentAttempts: mean(options, 'entropy') / Math.max(0.1, ...scores.map(score => score.entropy)),
    outcomes: options.map(({ buckets, bit, ...outcome }) => outcome),
    exact, timing: bestMove?.hintTiming ?? null, budget, budgetProb
  };
}
