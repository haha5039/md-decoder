import { STAT_KEYS } from './utils.js';

// With two submissions, a path has the form "hints, guess, hints, final
// answer". A set of drawn fields and their values is sufficient both before
// and after the guess. After the guess also keep the complete judgment,
// including any frame and rule level that it reveals.
function hintLayers(labels, mask, limit, targets) {
  const n = targets.length, layers = [];
  for (let subset = 0; subset <= mask; subset++) {
    if (subset & ~mask) continue;
    const edges = [];
    for (let bits = subset; bits; bits &= bits - 1) {
      const bit = bits & -bits;
      edges.push({ bit, parent: layers[subset ^ bit] });
    }
    if (edges.length > limit) continue;
    const bucket = new Uint32Array(n), weights = [], examples = [];
    const groups = new Map();
    const first = edges[0], column = first && labels[Math.log2(first.bit)];
    for (let i = 0; i < n; i++) {
      const key = first ? first.parent.bucket[i] * n + column[i] : 0;
      if (!groups.has(key)) {
        groups.set(key, weights.length);
        weights.push(0);
        examples.push(i);
      }
      bucket[i] = groups.get(key);
      weights[bucket[i]] += targets[i].weight;
    }
    layers[subset] = {
      spent: edges.length, children: [], bucket, weights, examples, hidden: mask ^ subset, best: [],
      cell: new Uint32Array(n), representatives: new Uint32Array(n), count: 0,
      wins: new Float64Array(n), hints: new Float64Array(n), cost: new Float64Array(n)
    };
    for (const { bit, parent } of edges) parent.children.push({ bit, child: layers[subset] });
  }
  return layers.filter(Boolean);
}

// Evaluate every submission, reusing fixed-size buffers instead of retaining
// a decision tree per card. Memory depends on targets and reveal subsets,
// not on the number of legal first moves.
export function planTwoGuesses({ targets, scores, total, capacity, feedback, onProgress },
  { labels, mask, prices, result, average, comparePlans, urgent }) {
  const limit = prices.length, n = targets.length;
  const codes = labels.map(values => {
    const ids = new Map();
    return Uint32Array.from(values, v => {
      if (!ids.has(v)) ids.set(v, ids.size);
      return ids.get(v);
    });
  });
  const layers = hintLayers(codes, mask, limit, targets);
  const size = 1 << STAT_KEYS.length;
  const fields = Uint8Array.from({ length: size }, (_, m) => STAT_KEYS.filter((_, i) => m & (1 << i)).length);
  const outcomes = scores.reduce((max, s) => Math.max(max, s.outcomeCount), 0) + 1;
  const seen = new Uint32Array(capacity), code = new Uint32Array(capacity);
  const hit = new Uint32Array(n), branch = new Uint32Array(n);
  const marked = new Uint32Array(outcomes * n), first = new Uint32Array(marked.length);
  const answers = Uint32Array.from(targets, t => t.answerKey);
  const weights = Uint32Array.from(targets, t => t.weight);
  const mass = new Uint32Array(n), direct = new Uint32Array(n);
  const largest = new Uint32Array(n), last = new Int32Array(n), combined = new Uint32Array(n);
  const wins = new Float64Array(n), hints = new Float64Array(n), cost = new Float64Array(n);
  let stamp = 0;

  for (let s = 0; s < scores.length; s++) {
    if (s % 16 === 0) onProgress?.('plans', s, scores.length + 1);
    const score = scores[s], guess = score.group[0];
    let bins = 0;
    for (let i = 0; i < n; i++) {
      if (guess.answerKey === answers[i]) {
        hit[i] = mask;
        branch[i] = 0;
      } else {
        const key = feedback(guess, i);
        if (seen[key] !== s + 1) {
          seen[key] = s + 1;
          code[key] = ++bins;
        }
        hit[i] = key & mask;
        branch[i] = code[key];
      }
    }
    // Process children first. A cell is one (public hint values, judgment)
    // pair, represented by its first target. Equal answers are contiguous
    // even when different printed profiles split across judgments.
    for (let k = layers.length - 1; k >= 0; k--) {
      const layer = layers[k];
      const { bucket, cell, representatives, hidden, spent } = layer;
      let count = 0;
      stamp++;
      for (let i = 0; i < n; i++) {
        const j = bucket[i];
        const slot = j * outcomes + branch[i];
        if (marked[slot] !== stamp) {
          marked[slot] = stamp;
          first[slot] = i;
          representatives[count++] = i;
          mass[i] = largest[i] = 0;
          last[i] = -1;
          wins[i] = hints[i] = cost[i] = 0;
        }
        const r = first[slot];
        cell[i] = r;
        mass[r] += weights[i];
        combined[r] = weights[i] + (last[r] === answers[i] ? combined[r] : 0);
        last[r] = answers[i];
        if (combined[r] > largest[r]) largest[r] = combined[r];
      }
      layer.count = count;
      // Draw only fields still hidden after this judgment. A field with a
      // constant value is still eligible until it is actually revealed.
      for (const { bit, child } of layer.children) {
        for (let j = 0; j < child.count; j++) {
          const i = child.representatives[j];
          if (hit[i] & bit) continue;
          const r = cell[i];
          wins[r] += child.wins[i];
          hints[r] += child.hints[i];
          cost[r] += child.cost[i];
        }
      }
      const width = layer.weights.length;
      direct.fill(0, 0, width);
      // Fold posterior cells back into the corresponding pre-guess bucket.
      // Reuse the same arrays for the sums only after computing each cell.
      for (let j = 0; j < count; j++) {
        const i = representatives[j], choices = fields[hidden & ~hit[i]];
        // With one submission left, equal coverage always favors stopping.
        let draw = choices && wins[i] > largest[i] * choices + 1e-10;
        if (draw && !urgent) {
          const pay = result(wins[i] / choices, mass[i], mass[i] + hints[i] / choices,
            mass[i], mass[i] * prices[spent] + cost[i] / choices);
          draw = comparePlans(pay, result(largest[i], mass[i], 0, mass[i])) < 0;
        }
        layer.wins[i] = draw ? wins[i] / choices : largest[i];
        layer.hints[i] = draw ? mass[i] + hints[i] / choices : 0;
        layer.cost[i] = draw ? mass[i] * prices[spent] + cost[i] / choices : 0;
        if (!branch[i]) direct[bucket[i]] = mass[i];
      }
      wins.fill(0, 0, width);
      hints.fill(0, 0, width);
      cost.fill(0, 0, width);
      for (let j = 0; j < count; j++) {
        const i = representatives[j], b = bucket[i];
        wins[b] += layer.wins[i];
        hints[b] += layer.hints[i];
        cost[b] += layer.cost[i];
      }
      for (let j = 0; j < width; j++) {
        const w = layer.weights[j];
        if (urgent && layer.best[j] && wins[j] < layer.best[j].prob - 1e-10) continue;
        const value = result(wins[j], 2 * w - direct[j], hints[j], w, cost[j]);
        if (comparePlans(value, layer.best[j]) < 0) layer.best[j] = value;
      }
    }
    score.plan = average(result(wins[0], 2 * total - direct[0], hints[0], total, cost[0]));
  }

  // Before the first guess the best card can differ for each revealed value.
  // Compare it to drawing another hint and keep the forced root draw separate.
  onProgress?.('plans', scores.length, scores.length + 1);
  for (let k = layers.length - 1; k >= 0; k--) {
    const layer = layers[k];
    if (layer.spent === limit) continue;
    const draws = fields[layer.hidden];
    const options = layer.weights.map(w => result(0, 0, w, w, w * prices[layer.spent]));
    for (const { child } of layer.children) {
      for (const [b, i] of child.examples.entries()) {
        const p = options[layer.bucket[i]], q = child.best[b];
        p.prob += q.prob / draws;
        p.attempts += q.attempts / draws;
        p.hints += q.hints / draws;
        p.expense += q.expense / draws;
      }
    }
    if (!k) return { limit, exact: true, now: average(options[0]) };
    for (const [j, p] of options.entries()) {
      const draw = result(p.prob, p.attempts, p.hints, layer.weights[j], p.expense);
      if (comparePlans(draw, layer.best[j]) < 0) layer.best[j] = draw;
    }
  }
}
