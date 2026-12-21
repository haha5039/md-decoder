import { getAnswerKey, getRevealedValue, STAT_KEYS } from './utils.js';

const count = value => Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0;
const PAID_PER_PROBLEM = STAT_KEYS.length - 1; // Each new problem starts with a free reveal.

// A successful guess is required even when every property has been revealed.
// If completing everything is already impossible, keep the current problem playable.
export function challengeBudget(attempts, problemsLeft = 1) {
  const total = count(attempts);
  const problems = Math.max(1, count(problemsLeft));
  const shortfall = Math.max(0, problems - total);
  const reserved = shortfall ? 0 : problems - 1;
  return { total, problems, shortfall, reserved, available: total - reserved };
}

export function hintsForCertainty(unknown, problems) {
  return unknown + PAID_PER_PROBLEM * (problems - 1);
}

// One guess per remaining problem. A node is a set of answers sharing the
// values of a subset of properties. Store the heaviest playable answer at
// each node, and link it to the parent obtained by hiding each known value.
// An unexposed property stays in the draw even if its value is already implied.
function hintTree(answers, stats) {
  const values = stats.map(stat => {
    const codes = new Map();
    return Uint32Array.from(answers, ({ card }) => {
      const value = getRevealedValue(card, stat);
      if (!codes.has(value)) codes.set(value, codes.size);
      return codes.get(value);
    });
  });
  const width = stats.length;
  const layers = [{ ids: new Uint32Array(answers.length), known: 0 }];
  const best = [0];
  const links = [];
  for (let mask = 1; mask < (1 << width); mask++) {
    const bit = mask & -mask;
    const base = layers[mask ^ bit];
    const column = values[Math.log2(bit)];
    const start = best.length;
    const groups = new Map(), representatives = [];
    const ids = new Uint32Array(answers.length);
    for (let i = 0; i < answers.length; i++) {
      const key = base.ids[i] * answers.length + column[i];
      let id = groups.get(key);
      if (id === undefined) {
        id = best.length;
        groups.set(key, id);
        representatives.push(i);
        best.push(0);
      }
      ids[i] = id;
      best[id] = Math.max(best[id], answers[i].weight);
    }
    const known = base.known + 1;
    layers.push({ ids, known });
    for (let bits = mask; bits; bits &= bits - 1) {
      const parent = layers[mask ^ (bits & -bits)];
      const destinations = Uint32Array.from(representatives, i => parent.ids[i]);
      links.push({ start, destinations, draws: width - parent.known });
    }
  }
  return { wins: Uint32Array.from(best), links };
}

// future[h] is the probability of finishing the later problems with h hints.
// Work in weighted counts until the root. Guessing wins the largest answer
// class. A hint lets us decide again after seeing the actual value.
function revealValues(tree, future, total) {
  const { wins, links } = tree;
  let paid = new Float64Array(wins.length), next = new Float64Array(wins.length);
  const free = new Float64Array(future.length);
  for (let h = 0; h < future.length; h++) {
    next.fill(0);
    for (let i = 1; i < wins.length; i++) paid[i] = Math.max(wins[i] * future[h], paid[i]);
    for (const { start, destinations, draws } of links) {
      for (let i = 0; i < destinations.length; i++) next[destinations[i]] += paid[start + i] / draws;
    }
    // The first property of a fresh problem does not consume a hint.
    free[h] = next[0] / total;
    [paid, next] = [next, paid];
  }
  return free;
}

// Build the catalog table only when one attempt per problem actually binds.
// Bound the number of future problems for unusually large user-entered budgets.
const FUTURE_LIMIT = 10;

export function createFinishPlanner(cards) {
  let tree;
  const future = [Float64Array.of(1)];

  function futureChances(problems, hints) {
    if (!tree) {
      const answers = new Map();
      for (const card of cards) {
        const key = getAnswerKey(card);
        if (!answers.has(key)) answers.set(key, { card, weight: 0 });
        answers.get(key).weight++;
      }
      tree = hintTree([...answers.values()], STAT_KEYS);
    }
    for (let p = 1; p <= problems; p++) {
      const limit = Math.min(hints, p * PAID_PER_PROBLEM);
      if (future[p]?.length > limit) continue;
      const prior = future[p - 1];
      const continuation = Float64Array.from({ length: limit + 1 }, (_, h) => prior[h] ?? 1);
      future[p] = revealValues(tree, continuation, cards.length);
    }
    return future[problems];
  }

  return function compare({ targets, unknown, total, hint, problems, hints }) {
    const later = problems - 1;
    const modeled = Math.min(later, FUTURE_LIMIT);
    const allowance = later === modeled ? hints : Math.max(1, Math.round(hints * modeled / later));
    const chances = futureChances(modeled, allowance);
    const submit = hint.currentOneShotProb * (chances[allowance] ?? 1);
    let reveal = hint.expectedOneShotProb * (chances[allowance - 1] ?? 1);
    if (allowance > 1 && unknown.length > 1) {
      // Combine printed profiles that are indistinguishable to a direct hint.
      const answers = new Map();
      for (const t of targets) answers.set(t.answerKey, {
        card: t.card, weight: t.playable ? t.answerWeight : 0
      });
      const remaining = Math.min(allowance, unknown.length);
      const next = Float64Array.from({ length: remaining }, (_, h) =>
        chances[allowance - remaining + h] ?? 1);
      reveal = revealValues(hintTree([...answers.values()], unknown), next, total)[remaining - 1];
    }
    return { submit, reveal, bounded: modeled !== later };
  };
}
