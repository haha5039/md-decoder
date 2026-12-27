import { getRevealedValue, STAT_KEYS } from './utils.js';
import { planTwoGuesses } from './two-guess-planner.js';
import { shortlist } from './lookahead.js';

// Compare plans on the same horizon. A binding submission limit makes a miss
// terminal. With room to continue, charge for identifying and submitting an
// unresolved answer beyond the horizon instead of spending a hint at any cost.
const EPS = 1e-10;
const WIN = 1 << STAT_KEYS.length;
const OBSERVATIONS = WIN - 1;
// Exact subtrees use a bit per target for their memo keys. Limit the
// exponential search separately from the cost of comparing all openings.
const MAX_EXACT_PROFILES = 26;
const MAX_EXACT_WORK = 46_000;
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

function selectOpenings({ targets, scores, feedback, depth, expandOpenings }, mask) {
  const n = targets.length;
  const ranked = scores.filter(s => s.horizonProb != null).sort((a, b) => b.horizonProb - a.horizonProb
    || a.horizonExpectedAttempts - b.horizonExpectedAttempts || b.oneShotProb - a.oneShotProb);
  // Keep the win flag and every hidden hit. For already public fields
  // only differences across targets can give us information. Normalize the
  // constant part but preserve variation from alternative printed levels.
  const workLimit = depth === 3 ? MAX_EXACT_WORK * 2 : MAX_EXACT_WORK;
  const unique = new Map();
  const groupOpenings = expandOpenings?.plan
    ? n * scores.length <= 4_000_000
    : n <= 150 && n * scores.length <= 1_500_000;
  if (groupOpenings) for (const score of scores) {
    const guess = score.group[0];
    const fixed = feedback(guess, 0) & ~mask;
    let key = '';
    for (let i = 0; i < n; i++) {
      key += String.fromCharCode(targets[i].answerKey === guess.answerKey
        ? WIN : (feedback(guess, i) ^ fixed) & OBSERVATIONS);
    }
    if (!unique.has(key)) unique.set(key, []);
    unique.get(key).push(score);
  }
  const exact = n <= MAX_EXACT_PROFILES && groupOpenings && n * unique.size <= workLimit;
  const breadth = Math.max(36, Math.min(128, Math.round(1600 / Math.sqrt(n))));
  const secondary = Math.ceil(breadth / 3);
  const probes = exact ? scores : shortlist(scores, 2 * breadth, depth);
  // Enumerating every opening can still require a bounded set of replies.
  // For very large requests skip the matrix of signatures entirely.
  let roots;
  if (groupOpenings) roots = [...unique.values()].map(group => group[0]);
  else if (expandOpenings?.plan) roots = scores;
  else roots = [...new Set([
    ...(n * n <= 210_000 ? scores.filter(s => s.winning > 0) : []),
    ...ranked.slice(0, secondary),
    ...['withHint', 'hintSpread'].flatMap(key => [...scores].sort((a, b) => b[key] - a[key]
      || b.winning - a.winning || b.entropy - a.entropy).slice(0, secondary)),
    ...probes.slice(0, breadth),
    scores.reduce((a, b) => b.minimax < a.minimax || (b.minimax === a.minimax && b.entropy > a.entropy) ? b : a)
  ])];
  const lastProbes = exact ? null : new Set([...probes, ...ranked.slice(0, secondary)]);
  return { exact, unique, roots, probes, lastProbes };
}

export function planResources(context, { budget, unknown, prices }) {
  const { targets, scores, feedback, capacity, depth, total, onProgress, planner, measureLastHint } = context;
  const n = targets.length;
  const urgent = budget.available <= depth;
  const limit = prices.length;
  const mask = unknown.reduce((bits, stat) => bits | (1 << STAT_KEYS.indexOf(stat)), 0);

  const all = targets.map((_, i) => i);
  const hiddenCount = Array.from({ length: WIN }, (_, b) => STAT_KEYS.filter((_, j) => b & (1 << j)).length);
  const labels = STAT_KEYS.map(stat => targets.map(t => getRevealedValue(t.card, stat)));
  // Keep weighted counts until the root, including unsuccessful paths.
  function result(prob, attempts, hints, mass, expense = 0) {
    return { prob, attempts, hints, urgent, expense, cost: attempts + expense + (urgent ? 0 : EXTRA_GUESSES * (mass - prob)) };
  }
  const average = r => result(r.prob / total, r.attempts / total, r.hints / total, 1, r.expense / total);

  if (depth === 2) {
    return planTwoGuesses(context, { labels, mask, prices, result, average, comparePlans, urgent });
  }
  const cache = new Map();
  const { exact, unique, roots, probes, lastProbes } = selectOpenings(context, mask);
  const byKey = new Map(scores.map(s => [s.group[0].key, s]));
  const local = targets.map(t => byKey.get(t.key) ?? scores.find(s => s.group[0].answerKey === t.answerKey));
  if (exact) roots.sort((a, b) => b.winning - a.winning || b.twoShotProb - a.twoShotProb);
  const compact = new Map();
  if (exact) {
    for (const [key, group] of unique) compact.set(group[0], key);
  }
  const seen = new Uint32Array(capacity), size = new Uint32Array(capacity);
  const last = new Int32Array(capacity), weight = new Uint32Array(capacity);
  const best = new Uint32Array(capacity), touched = new Uint32Array(n);
  let stamp = 0;
  const actions = new Map();
  let cacheWork = 0, actionWork = 0;

  // Score a bounded set of probes and a spread of answers in this particular
  // subset. This reduces branching, never the set of targets or their weights.
  function replies(ids, top, opening) {
    const key = (!exact && opening ? 'start/' : '') + ids.join(',');
    const previous = actions.get(key);
    if (previous) return previous;
    // In an exact state merge only identical judgments on this subset. In a
    // larger state probe the current subset as well as the global shortlist.
    const pool = exact ? roots : new Set(probes);
    const used = exact ? new Set() : null;
    let mostLikely;
    if (!exact) {
      const stride = Math.max(1, ids.length / (n > 1000 ? 96 : 256));
      for (let k = 0; k < ids.length; k += stride) pool.add(local[ids[Math.floor(k)]]);
      pool.add(local[top]);
    }
    let finish, solvedBest = -1, directBest = -1;
    const choices = [];
    const ahead = [];
    // A hint before any submission can leave the original pool nearly
    // intact. Give that decision a wider range of follow-up choices.
    const repliesPerBranch = n > 1800 ? 2 : n > 700 ? 3 : urgent ? 10 : 5;
    const width = opening ? (n > 1800 ? 5 : 16) : repliesPerBranch;
    for (const s of pool) {
      if (exact) {
        const row = compact.get(s);
        let code = '';
        for (const i of ids) code += row[i];
        if (used.has(code)) continue;
        used.add(code);
      }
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
      const candidate = { score: s, direct, wins, spread };
      if (exact) choices.push(candidate);
      else if (s === local[top]) mostLikely = candidate;
      if (wins > solvedBest || (wins === solvedBest && direct > directBest)) {
        solvedBest = wins; directBest = direct; finish = candidate;
      }
      if (exact) continue;
      if (ahead.length < width || spread > ahead[width - 1].spread) {
        let k = ahead.length;
        while (k && spread > ahead[k - 1].spread) k--;
        ahead.splice(k, 0, candidate);
        if (ahead.length > width) ahead.pop();
      }
    }
    if (exact) {
      choices.sort((a, b) => b.wins + b.direct - a.wins - a.direct || b.spread - a.spread);
    } else {
      choices.push(...ahead);
      if ((n <= 1000 || urgent) && !choices.includes(finish)) choices.push(finish);
      if (n <= 1000 && !choices.includes(mostLikely)) choices.push(mostLikely);
    }
    const picks = { finish: [finish], choices };
    if (actionWork > 6_000_000) { actions.clear(); actionWork = 0; }
    actionWork += key.length + 130 + 50 * choices.length;
    actions.set(key, picks);
    return picks;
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
      if (ids === all) onProgress?.('draw', fields, hiddenCount[bits]);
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

  // A heaviest answer that separates every miss attains the lower bound
  // for any card-first strategy. Check these inexpensive moves first.
  function finishesInTwo(ids, largest) {
    for (const i of ids) {
      const g = local[i].group[0];
      if (local[i].winning < largest) continue;
      stamp++;
      let direct = 0;
      for (const j of ids) {
        const t = targets[j];
        if (g.answerKey === t.answerKey) { direct += t.weight; continue; }
        const k = feedback(g, j);
        if (seen[k] === stamp && last[k] !== t.answerKey) { direct = -1; break; }
        last[k] = t.answerKey;
        seen[k] = stamp;
      }
      if (direct === largest) return true;
    }
    return false;
  }

  function lastPair(ids, mass, bits, largest, price) {
    const pool = new Set(lastProbes);
    for (const i of ids) pool.add(local[i]);
    let best;
    for (const score of pool) {
      const { direct, wins, hints } = measureLastHint(score, ids, bits, urgent ? 0 : price / EXTRA_GUESSES);
      const plan = result(wins, 2 * mass - direct, hints, mass, hints * price);
      if (comparePlans(plan, best) < 0) best = plan;
      if (wins === mass && !hints && direct === largest) break;
    }
    return best;
  }

  function decide(ids, bits, turns, hints) {
    if (ids.length === 1) {
      const mass = targets[ids[0]].weight;
      return result(mass, mass, 0, mass);
    }
    // Exact searches have few targets but revisit the same subsets many
    // times. Pack the subset and its resource state in a safe integer.
    let key;
    if (exact) {
      let subset = 0;
      for (const i of ids) subset |= 1 << i;
      key = ((turns * (limit + 1) + hints) * WIN + (hints ? bits : 0)) * (1 << n) + subset;
      const hit = cache.get(key);
      if (hit) return hit;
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
    if (!exact) {
      key = turns + '/' + hints + '/' + (hints ? bits : 0) + '/' + ids.join(',');
      const hit = cache.get(key);
      if (hit) return hit;
    }
    let best;
    const price = hints && bits ? prices[limit - hints] : Infinity;
    if (price === 0 && hints >= hiddenCount[bits]) {
      // On the final question, enough hints guarantee a one-guess win.
      // Drawing until the answer is certain also minimizes the hints used.
      best = draw(ids, mass, bits, turns, hints);
    } else if (turns === 1) best = result(largest, mass, 0, mass);
    else if (answers === 2 || (ids.length <= 24 && finishesInTwo(ids, largest))) {
      best = result(mass, 2 * mass - largest, 0, mass);
    } else if (!exact && turns === 2 && hints === 1 && bits && measureLastHint) {
      best = lastPair(ids, mass, bits, largest, price);
    } else if (!exact && turns === 2 && !hints && urgent && planner.allReplies) {
      const { wins, spent } = planner.evaluate(ids, 2);
      best = result(wins, spent, 0, mass);
    } else {
      const { finish, choices } = replies(ids, top, turns === depth);
      const moves = turns === 2 && !hints && urgent ? finish : choices;
      for (const { score, direct, wins } of moves) {
        // Every miss costs another submission. A target not covered by
        // the best two guesses in its branch must then cost at least a
        // hint, one more submission, or the unresolved-answer penalty.
        const lower = 2 * mass - direct + Math.min(1, price) * (mass - wins);
        if (best && (!urgent || best.prob >= mass - EPS) && best.cost < lower - EPS) continue;
        const move = play(ids, mass, bits, turns, hints, score);
        if (comparePlans(move, best) < 0) best = move;
      }
    }
    if (hints && bits && (best.prob < mass - EPS || best.cost > mass * (1 + price) + EPS)) {
      const move = draw(ids, mass, bits, turns, hints);
      if (comparePlans(move, best) < 0) best = move;
    }
    // Eviction only causes recomputation. Compact keys allow many more
    // of the small, frequently revisited exact states to stay cached.
    if (cacheWork > 14_000_000) { cache.clear(); cacheWork = 0; }
    cacheWork += exact ? 40 : key.length + 120;
    cache.set(key, best);
    return best;
  }

  for (const [index, score] of roots.entries()) {
    onProgress?.('plans', index, roots.length);
    const wait = average(play(all, total, mask, depth, limit, score));
    const plain = score.horizonProb == null ? null : result(score.horizonProb, score.horizonExpectedAttempts, 0, 1);
    score.plan = comparePlans(plain, wait) < 0 ? plain : wait;
  }
  const now = average(draw(all, total, mask, depth, limit));
  for (const group of unique.values()) {
    for (const score of group) score.plan = group[0].plan;
  }
  return { limit, exact, now };
}
