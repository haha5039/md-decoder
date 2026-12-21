import { getRevealedValue, STAT_KEYS } from './utils.js';
import { shortlist } from './lookahead.js';

// Compare plans on the same horizon. A binding submission limit makes a miss
// terminal. With room to continue, charge for identifying and submitting an
// unresolved answer beyond the horizon instead of spending a hint at any cost.
const EPS = 1e-10;
const WIN = 1 << STAT_KEYS.length;
const OBSERVATIONS = WIN - 1;
const MAX_EXACT_WORK = 18_000;
// If there are spare attempts, a miss at the search horizon still requires
// another submission and may require more information first.
const EXTRA_GUESSES = 2;

export function comparePlans(a, b) {
  if (!a || !b) return Number(!a) - Number(!b);
  if (a.urgent && Math.abs(a.prob - b.prob) > EPS) return b.prob - a.prob;
  if (Math.abs(a.cost - b.cost) > EPS) return a.cost - b.cost;
  if (Math.abs(a.prob - b.prob) > EPS) return b.prob - a.prob;
  return Math.abs(a.hints - b.hints) > EPS ? a.hints - b.hints : 0;
}

export function planResources({ targets, scores, feedback, capacity, depth, total, onProgress },
  { budget, unknown, prices }) {
  const n = targets.length;
  const urgent = budget.available <= depth;
  const limit = prices.length;
  const mask = unknown.reduce((bits, stat) => bits | (1 << STAT_KEYS.indexOf(stat)), 0);

  const all = targets.map((_, i) => i);
  const labels = STAT_KEYS.map(stat => targets.map(t => getRevealedValue(t.card, stat)));
  const cache = new Map();
  const ranked = scores.filter(s => s.horizonProb != null).sort((a, b) => b.horizonProb - a.horizonProb
    || a.horizonExpectedAttempts - b.horizonExpectedAttempts || b.oneShotProb - a.oneShotProb);
  // Keep every match bit, even on a known level with multiple printed values.
  // Public frame and level values on a hit are determined by the target.
  const unique = new Map();
  for (const score of scores) {
    if (n > 14 || unique.size * n > MAX_EXACT_WORK) break;
    const guess = score.group[0];
    const key = String.fromCharCode(...targets.map((t, i) => t.answerKey === guess.answerKey
      ? WIN : feedback(guess, i) & OBSERVATIONS));
    if (!unique.has(key)) unique.set(key, []);
    unique.get(key).push(score);
  }
  const exact = unique.size > 0 && n * unique.size <= MAX_EXACT_WORK;
  const probes = exact ? scores : shortlist(scores, n > 1000 ? 24 : 52, depth);
  const roots = exact ? [...unique.values()].map(g => g[0]) : [...new Set([
    ...ranked.slice(0, 6),
    ...(depth === 2 ? [...scores].filter(s => s.hintTiming)
      .sort((a, b) => b.hintTiming.waitProb - a.hintTiming.waitProb).slice(0, 6) : []),
    ...probes.slice(0, n > 1000 ? 14 : 28),
    scores.reduce((a, b) => b.minimax < a.minimax || (b.minimax === a.minimax && b.entropy > a.entropy) ? b : a)
  ])];
  const byKey = new Map(scores.map(s => [s.group[0].key, s]));
  const local = targets.map(t => byKey.get(t.key) ?? scores.find(s => s.group[0].answerKey === t.answerKey));
  if (exact) roots.sort((a, b) => b.winning - a.winning);
  const compact = new Map();
  if (exact) for (const [key, group] of unique) {
    for (const s of group) compact.set(s, key);
  }
  const seen = new Uint32Array(capacity), size = new Uint32Array(capacity);
  const last = new Int32Array(capacity), weight = new Uint32Array(capacity);
  const best = new Uint32Array(capacity), touched = new Uint32Array(n);
  let stamp = 0;
  const actions = new Map();

  // Keep weighted counts until the root, including unsuccessful paths.
  function result(prob, attempts, hints, mass, expense = 0) {
    return { prob, attempts, hints, urgent, expense, cost: attempts + expense + (urgent ? 0 : EXTRA_GUESSES * (mass - prob)) };
  }
  const average = r => result(r.prob / total, r.attempts / total, r.hints / total, 1, r.expense / total);

  // Score a bounded set of probes and a spread of answers in this particular
  // subset. This reduces branching, never the set of targets or their weights.
  function replies(ids, turns, top, hints) {
    if (exact) {
      // Small branches recur with different hint budgets. The projection
      // preserves the win flag and hit mask for every remaining target.
      const k = ids.join(',');
      if (actions.has(k)) return actions.get(k);
      const used = new Set(), reduced = [];
      for (const s of roots) {
        const row = compact.get(s);
        let key = '';
        for (const i of ids) key += row[i];
        if (!used.has(key)) { used.add(key); reduced.push(s); }
      }
      actions.set(k, reduced);
      return reduced;
    }
    const key = ids.join(',');
    const previous = actions.get(key);
    if (previous) return turns === 2 && !hints ? previous.finish : previous.choices;
    const pool = new Set(probes);
    const stride = Math.max(1, ids.length / (n > 1000 ? 48 : 128));
    for (let k = 0; k < ids.length; k += stride) pool.add(local[ids[Math.floor(k)]]);
    pool.add(local[top]);
    let finish, solvedBest = -1, directBest = -1;
    const ahead = [], width = n <= 700 ? (urgent ? 6 : 3) : 1;
    for (const s of pool) {
      if (!s) continue;
      const g = s.group[0];
      let direct = 0, bins = 0;
      stamp++;
      for (const i of ids) {
        const t = targets[i];
        if (g.answerKey === t.answerKey) { direct += t.weight; continue; }
        const k = feedback(g, i);
        if (seen[k] !== stamp) {
          seen[k] = stamp;
          touched[bins++] = k;
          size[k] = best[k] = 0;
          last[k] = -1;
        }
        size[k] += t.weight;
        weight[k] = t.weight + (last[k] === t.answerKey ? weight[k] : 0);
        last[k] = t.answerKey;
        if (weight[k] > best[k]) best[k] = weight[k];
      }
      let wins = direct, spread = direct;
      for (let j = 0; j < bins; j++) {
        const k = touched[j];
        wins += best[k];
        spread += Math.sqrt(best[k] * size[k]);
      }
      if (wins > solvedBest || (wins === solvedBest && direct > directBest)) {
        solvedBest = wins; directBest = direct; finish = s;
      }
      if (ahead.length < width || spread > ahead[width - 1].spread) {
        let k = ahead.length;
        while (k && spread > ahead[k - 1].spread) k--;
        ahead.splice(k, 0, { s, spread });
        if (ahead.length > width) ahead.pop();
      }
    }
    const choices = new Set(ahead.map(item => item.s));
    if (n <= 1000 || urgent) choices.add(finish);
    if (n <= 1000) choices.add(local[top]);
    const picks = { finish: [finish], choices: [...choices] };
    actions.set(key, picks);
    return turns === 2 && !hints ? picks.finish : picks.choices;
  }

  function play(ids, mass, bits, turns, hints, score) {
    const g = score.group[0], branches = new Map();
    let wins = 0, spent = mass, paid = 0, expense = 0;
    for (const i of ids) {
      if (g.answerKey === targets[i].answerKey) { wins += targets[i].weight; continue; }
      const k = feedback(g, i);
      if (!branches.has(k)) branches.set(k, []);
      branches.get(k).push(i);
    }
    for (const [k, branch] of branches) {
      const child = decide(branch, bits & ~k, turns - 1, hints);
      wins += child.prob;
      spent += child.attempts;
      paid += child.hints;
      expense += child.expense;
    }
    return result(wins, spent, paid, mass, expense);
  }

  function draw(ids, mass, bits, turns, hints) {
    let wins = 0, spent = 0, paid = 0, expense = 0, fields = 0;
    for (let remaining = bits; remaining; remaining &= remaining - 1) {
      const bit = remaining & -remaining, values = labels[Math.log2(bit)];
      const groups = new Map();
      for (const i of ids) {
        const v = values[i];
        if (!groups.has(v)) groups.set(v, []);
        groups.get(v).push(i);
      }
      fields++;
      for (const group of groups.values()) {
        const child = decide(group, bits ^ bit, turns, hints - 1);
        wins += child.prob;
        spent += child.attempts;
        paid += child.hints;
        expense += child.expense;
      }
    }
    return result(wins / fields, spent / fields, mass + paid / fields, mass, mass * prices[limit - hints] + expense / fields);
  }

  function decide(ids, bits, turns, hints) {
    if (ids.length === 1) {
      const mass = targets[ids[0]].weight;
      return result(mass, mass, 0, mass);
    }
    let mass = 0, largest = 0, answers = 0, top;
    for (let j = 0; j < ids.length;) {
      const i = ids[j++];
      const t = targets[i];
      let w = t.weight;
      while (j < ids.length && targets[ids[j]].answerKey === t.answerKey) w += targets[ids[j++]].weight;
      mass += w;
      if (w > largest) { largest = w; top = i; }
      answers++;
    }
    if (answers === 1) return result(mass, mass, 0, mass);
    if (turns === 1 && (!bits || !hints)) return result(largest, mass, 0, mass);
    const key = turns + '/' + hints + '/' + (hints ? bits : 0) + '/' + ids.join(',');
    if (cache.has(key)) return cache.get(key);
    let best;
    if (turns === 1) best = result(largest, mass, 0, mass);
    else if (answers === 2) best = result(mass, 2 * mass - largest, 0, mass);
    else {
      const moves = replies(ids, turns, top, hints);
      // A first miss always needs at least one more submission. When a plan
      // already wins for all targets, this lower bound can rule out scouts.
      const floor = 2 * mass - largest;
      for (const score of moves) {
        if (best && best.prob >= mass - EPS) {
          if (best.cost <= floor + EPS && best.hints === 0) break;
          if (best.cost < 2 * mass - score.winning - EPS) continue;
        }
        const move = play(ids, mass, bits, turns, hints, score);
        if (comparePlans(move, best) < 0) best = move;
      }
    }
    if (hints && bits && (best.prob < mass - EPS || best.cost > mass * (1 + prices[limit - hints]) - EPS)) {
      const move = draw(ids, mass, bits, turns, hints);
      if (comparePlans(move, best) < 0) best = move;
    }
    cache.set(key, best);
    return best;
  }

  for (const [index, score] of roots.entries()) {
    onProgress?.('plans', index, roots.length + 1);
    const wait = average(play(all, total, mask, depth, limit, score));
    const plain = score.horizonProb == null ? null : result(score.horizonProb, score.horizonExpectedAttempts, 0, 1);
    score.plan = comparePlans(plain, wait) < 0 ? plain : wait;
  }
  onProgress?.('plans', roots.length, roots.length + 1);
  const now = average(draw(all, total, mask, depth, limit));
  if (exact) for (const group of unique.values()) {
    for (const score of group) score.plan = group[0].plan;
  }
  return { limit, exact, now };
}
