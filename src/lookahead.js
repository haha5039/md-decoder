// Limit work by the number of guess/target comparisons, never by the catalog
// size. Shortlists reduce the number of guesses, not the set of possible answers.
const SEARCH_WORK = 18_000_000;
const TABLE_WORK = 1_500_000;

function by(metric) {
  return (a, b) => b[metric] - a[metric] || b.winning - a.winning
    || a.expectedRemaining - b.expectedRemaining || a.group[0].card.id - b.group[0].card.id;
}

function shortlist(scores, limit, depth) {
  if (scores.length <= limit) return scores;
  // Blend immediate coverage, balanced splits and outcomes with a strong
  // follow-up. Include the previous entropy and minimum-average policies.
  const metrics = [depth === 3 ? 'spread' : 'balance', 'entropy', 'twoShotProb', 'winning'];
  const rankings = metrics.map(metric => [...scores].sort(by(metric)));
  rankings.push([...scores].sort((a, b) => a.expectedRemaining - b.expectedRemaining));
  const chosen = new Set();
  for (let i = 0; chosen.size < limit; i++) {
    for (const list of rankings) {
      chosen.add(list[i]);
      if (chosen.size === limit) break;
    }
  }
  return [...chosen];
}

export function replyPool(scores, count, depth) {
  // For three guesses we can afford a larger table: each branch needs
  // just one scan. For deeper or very large states keep a diverse set of
  // continuations, including values the first move might rule in or out.
  const cells = scores.length * count;
  const budget = depth === 2 ? 6_000_000 : TABLE_WORK;
  if (cells <= budget || (depth === 3 && cells <= 5_000_000)) return scores;
  const limit = Math.max(32, Math.floor(budget / count));
  if (limit >= scores.length) return scores;
  const selected = new Set(shortlist(scores, Math.max(16, Math.floor(limit / 3)), depth));
  const rest = scores.filter(score => !selected.has(score));
  const extra = limit - selected.size;
  for (let i = 0; i < extra; i++) selected.add(rest[Math.floor(i * rest.length / extra)]);
  return [...selected];
}

// Number the actual public results in order of first occurrence, reserving
// 0 for a win. For planning without a hint, only the partition matters.
function replyTable(pool, targets, feedback, capacity) {
  const count = targets.length;
  const Row = count < 256 ? Uint8Array : count < 65536 ? Uint16Array : Uint32Array;
  const table = new Row(count * pool.length);
  const seen = new Uint32Array(capacity);
  const ids = new Uint32Array(capacity);
  const unique = new Map(), actions = [];
  let stamp = 0;
  for (const score of pool) {
    const offset = actions.length * count;
    const row = table.subarray(offset, offset + count);
    const guess = score.group[0];
    let id = 0;
    stamp++;
    for (let i = 0; i < count; i++) {
      if (guess.answerKey === targets[i].answerKey) {
        row[i] = 0;
        continue;
      }
      const key = feedback(guess, i);
      if (seen[key] !== stamp) {
        seen[key] = stamp;
        ids[key] = ++id;
      }
      row[i] = ids[key];
    }
    const action = { ...score, row, scores: [score] };
    if (count <= 96) {
      const key = String.fromCharCode(...row);
      if (unique.has(key)) {
        unique.get(key).scores.push(score);
        continue;
      }
      unique.set(key, action);
    }
    actions.push(action);
  }
  return actions.sort(by('twoShotProb'));
}

export function planMoves({ scores, targets, feedback, capacity, depth, total }) {
  const n = targets.length;
  const all = targets.map((_, i) => i);
  const weights = Int32Array.from(targets, target => target.weight);
  const answers = Int32Array.from(targets, target => target.answerKey);
  const values = Int32Array.from(targets, target => target.playable ? target.weight : 0);
  const pool = replyPool(scores, n, depth);
  const actions = replyTable(pool, targets, feedback, capacity);
  const exact = pool.length === scores.length && actions.length ** (depth - 1) * n <= SEARCH_WORK;
  const breadth = Math.floor(SEARCH_WORK / (actions.length * n * (depth === 4 ? 4 : 1)));
  const roots = exact ? actions : shortlist(actions, Math.max(12, Math.min(128, breadth)), depth);
  const memo = Array.from({ length: depth + 1 }, () => new Map());
  const seen = new Uint32Array(n + 1), largest = new Int32Array(n + 1);
  const counts = new Int32Array(n + 1), touched = new Int32Array(n + 1);
  const last = new Int32Array(n + 1), subtotal = new Int32Array(n + 1);
  const sqrt = Float64Array.from({ length: total + 1 }, (_, i) => Math.sqrt(i));
  let stamp = 0;

  function play(indices, action, turns, size) {
    const outcomes = [];
    let wins = 0, spent = size;
    for (const i of indices) {
      const label = action.row[i];
      if (!label) wins += weights[i];
      else (outcomes[label] ??= []).push(i);
    }
    for (const branch of outcomes) {
      if (!branch) continue;
      const next = evaluate(branch, turns - 1);
      wins += next.wins;
      spent += next.spent;
    }
    return { wins, spent };
  }

  function evaluate(indices, turns) {
    const key = indices.join(',');
    const cache = memo[turns];
    if (!cache.has(key)) cache.set(key, search(indices, turns));
    return cache.get(key);
  }

  function search(indices, turns) {
    // A legal fallback is to submit the most common answers in order.
    const top = [0, 0, 0, 0];
    let size = 0, reachable = 0, multiple = false;
    for (let k = 0; k < indices.length;) {
      const first = indices[k++];
      size += weights[first];
      let value = values[first];
      while (k < indices.length && answers[indices[k]] === answers[first]) {
        const i = indices[k++];
        size += weights[i];
        value += values[i];
        multiple = true;
      }
      reachable += value;
      for (let j = 0; j < turns; j++) {
        if (value > top[j]) [top[j], value] = [value, top[j]];
      }
    }
    let wins = 0, spent = 0;
    for (let j = 0; j < turns; j++) {
      spent += size - wins;
      wins += top[j];
    }
    const minimum = 2 * size - top[0] + (turns - 2) * (size - reachable);
    if (turns === 1 || (wins === reachable && spent === minimum)) return { wins, spent };

    // When each answer has only one printed profile, visiting targets in
    // decreasing weight makes the first hit in each bucket the optimal reply.
    if (turns === 2 && !multiple) {
      const sorted = [...indices].sort((a, b) => values[b] - values[a]);
      for (const action of actions) {
        // Removing targets cannot increase a move's absolute two-turn coverage.
        if (Math.round(action.twoShotProb * total) < wins) break;
        const row = action.row;
        stamp++;
        let solved = 0, direct = 0;
        for (let k = 0; k < sorted.length; k++) {
          const i = sorted[k], code = row[i];
          if (seen[code] === stamp) continue;
          seen[code] = stamp;
          solved += values[i];
          if (!code) direct = values[i];
        }
        const cost = 2 * size - direct;
        if (solved > wins || (solved === wins && cost < spent)) {
          wins = solved;
          spent = cost;
          if (wins === reachable && spent === minimum) break;
        }
      }
      return { wins, spent };
    }

    // Re-rank on this particular branch. A good move before the previous
    // judgment may no longer provide any information here.
    let choices = actions;
    if (turns === 2 || !exact) {
      let bestSpread = -1, bestTwo = -1, split, finish;
      for (const action of actions) {
        const row = action.row;
        let count = 0, direct = 0, solved = 0;
        stamp++;
        for (const i of indices) {
          const code = row[i];
          if (!code) {
            direct += weights[i];
            solved += weights[i];
            continue;
          }
          if (seen[code] !== stamp) {
            seen[code] = stamp;
            largest[code] = 0;
            last[code] = -1;
            counts[code] = 0;
            touched[count++] = code;
          }
          counts[code] += weights[i];
          // Equal public answers are adjacent even when printed levels differ.
          subtotal[code] = (last[code] === answers[i] ? subtotal[code] : 0) + values[i];
          last[code] = answers[i];
          if (subtotal[code] > largest[code]) {
            solved += subtotal[code] - largest[code];
            largest[code] = subtotal[code];
          }
        }
        if (solved === reachable && direct === top[0]) return { wins: solved, spent: minimum };
        if (turns === 2) {
          const cost = 2 * size - direct;
          if (solved > wins || (solved === wins && cost < spent)) {
            wins = solved;
            spent = cost;
          }
          continue;
        }
        if (!direct && count === 1) continue;
        let spread = direct;
        for (let j = 0; j < count; j++) {
          const code = touched[j];
          spread += sqrt[counts[code]] * sqrt[largest[code]];
        }
        if (spread > bestSpread) { bestSpread = spread; split = action; }
        if (solved > bestTwo) { bestTwo = solved; finish = action; }
      }
      if (turns === 2) return { wins, spent };
      choices = new Set([split, finish]);
    }
    for (const action of choices) {
      if (!action) continue;
      const result = play(indices, action, turns, size);
      if (result.wins > wins || (result.wins === wins && result.spent < spent)) {
        wins = result.wins;
        spent = result.spent;
        if (wins === reachable && spent === minimum) break;
      }
    }
    return { wins, spent };
  }

  for (const action of roots) {
    const result = play(all, action, depth, total);
    for (const score of action.scores) {
      score.horizonProb = result.wins / total;
      score.horizonExpectedAttempts = result.spent / total;
    }
  }
  return { exact, evaluate, allReplies: pool.length === scores.length };
}
