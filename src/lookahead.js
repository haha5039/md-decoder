// Limit work by the number of guess/target comparisons, never by the catalog
// size. Shortlists reduce the number of guesses, not the set of possible answers.
// Three guesses need just one scan of possible replies per outcome. For
// four guesses use a cheaper three-guess pass to find additional openings,
// then spend the larger search on their adaptive continuations.
const THREE_WORK = 600_000_000_000;
const FOUR_WORK = 180_000_000;
const SCREEN_WORK = 800_000_000;
const MAX_CELLS = 80_000_000;
const TABLE_WORK = 6_000_000;

// Most searches keep only a handful of moves. Avoid sorting the entire
// catalog for each ordering in that case.
function leading(scores, limit, compare) {
  if (limit > 48 || scores.length <= limit * 2) return [...scores].sort(compare).slice(0, limit);
  const list = [];
  for (const score of scores) {
    if (list.length === limit && compare(score, list[limit - 1]) >= 0) continue;
    let i = list.length;
    while (i && compare(score, list[i - 1]) < 0) i--;
    list.splice(i, 0, score);
    if (list.length > limit) list.pop();
  }
  return list;
}

function by(metric) {
  return (a, b) => b[metric] - a[metric] || b.winning - a.winning
    || a.expectedRemaining - b.expectedRemaining || a.group[0].card.id - b.group[0].card.id;
}

export function shortlist(scores, limit, depth) {
  if (scores.length <= limit) return scores;
  // Blend immediate coverage, balanced splits and outcomes with a strong
  // follow-up. Include the previous entropy and minimum-average policies.
  const metrics = [depth === 3 ? 'spread' : 'balance', 'entropy', 'twoShotProb', 'winning'];
  const rankings = metrics.map(metric => leading(scores, limit, by(metric)));
  rankings.push(leading(scores, limit, (a, b) => a.expectedRemaining - b.expectedRemaining));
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
  if (depth <= 2) return scores;
  // For three guesses we can afford a larger table: each branch needs
  // just one scan. For deeper or very large states keep a diverse set of
  // continuations, including values the first move might rule in or out.
  const cells = scores.length * count;
  if (cells <= TABLE_WORK || (depth === 3 && cells <= 8_000_000)) return scores;
  const limit = Math.max(32, Math.floor(TABLE_WORK / count));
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
  const maxGroups = pool.reduce((v, s) => Math.max(v, s.outcomeCount), 0);
  const Row = maxGroups < 256 ? Uint8Array : maxGroups < 65536 ? Uint16Array : Uint32Array;
  const table = new Row(count * pool.length);
  const seen = new Uint32Array(capacity);
  const ids = new Uint32Array(capacity);
  const unique = new Map(), actions = [];
  let stamp = 0;
  for (const score of [...pool].sort(by('twoShotProb'))) {
    const offset = actions.length * count;
    const row = table.subarray(offset, offset + count);
    const guess = score.group[0];
    let id = 0, hash = 0;
    stamp++;
    for (let i = 0; i < count; i++) {
      if (guess.answerKey === targets[i].answerKey) {
        hash = Math.imul(hash, 16777619);
        row[i] = 0;
        continue;
      }
      const key = feedback(guess, i);
      if (seen[key] !== stamp) {
        seen[key] = stamp;
        ids[key] = ++id;
      }
      row[i] = ids[key];
      hash = Math.imul(hash ^ row[i], 16777619);
    }
    // A hash is only a lookup aid. Merge only byte-for-byte identical
    // partitions, including the position of the winning answer.
    const prior = unique.get(hash);
    if (prior && row.every((value, i) => prior.row[i] === value)) {
      prior.scores.push(score);
      continue;
    }
    const action = { ...score, row, scores: [score] };
    unique.set(hash, action);
    actions.push(action);
  }
  return actions;
}

export function planMoves({ scores, targets, feedback, capacity, depth, total, onProgress, expandOpenings }) {
  const n = targets.length;
  const all = targets.map((_, i) => i);
  const weights = Int32Array.from(targets, target => target.weight);
  const answers = Int32Array.from(targets, target => target.answerKey);
  const values = Int32Array.from(targets, target => target.playable ? target.weight : 0);
  const pool = n * scores.length <= MAX_CELLS ? scores : replyPool(scores, n, depth);
  const openings = replyTable(pool, targets, feedback, capacity);
  const work = depth === 3 ? THREE_WORK : FOUR_WORK;
  const exact = pool.length === scores.length && openings.length ** (depth - 1) * n <= work;
  const replies = depth === 4 && !exact ? new Set(replyPool(pool, n, depth)) : null;
  const actions = replies && replies.size < pool.length
    ? openings.filter(a => a.scores.some(s => replies.has(s))) : openings;
  let options = actions;
  const memo = Array.from({ length: depth + 1 }, () => new Map());
  const cacheSize = new Uint32Array(depth + 1);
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
    if (indices.length === 1) {
      const i = indices[0];
      return { wins: values[i], spent: weights[i] + (turns - 1) * (weights[i] - values[i]) };
    }
    const key = indices.join(',');
    const cache = memo[turns];
    if (!cache.has(key)) {
      // Most large branches never recur. Bound the retained keys on phones.
      if (cacheSize[turns] > 6_000_000) {
        cache.clear();
        cacheSize[turns] = 0;
      }
      cacheSize[turns] += key.length + 80;
      cache.set(key, search(indices, turns));
    }
    return cache.get(key);
  }

  // Different moves can induce exactly the same partition after a judgment.
  // Deduplicate those replies before filling the shortlist for that branch.
  const remap = new Uint32Array(n + 1);
  const mark = new Uint32Array(n + 1);
  let generation = 0;
  function keep(list, action, value, width, indices) {
    if (list.length >= width && value <= list[width - 1].value) return;
    let key = '', label = 0;
    generation++;
    for (const i of indices) {
      const code = action.row[i];
      if (mark[code] !== generation) {
        mark[code] = generation;
        remap[code] = code ? ++label : 0;
      }
      key += String.fromCharCode(remap[code]);
    }
    if (list.some(item => item.key === key)) return;
    let k = list.length;
    while (k && value > list[k - 1].value) k--;
    list.splice(k, 0, { value, action, key });
    if (list.length > width) list.pop();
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
      // Once the weighted answers have been seen, each still-empty
      // outcome can add at most one win. This upper bound also applies to
      // scouts and to rows whose publicly revealed frames differ.
      let heavy = 0;
      while (heavy < sorted.length && values[sorted[heavy]] > 1) heavy++;
      for (let j = 0; j < options.length; j++) {
        const action = options[j];
        if (action.coverage < wins) break;
        const need = wins + Number(action.winning <= 2 * size - spent);
        if (action.coverage < need) continue;
        const row = action.row;
        let solved = 0, direct = 0, occupied = 0;
        stamp++;
        for (let k = 0; k < heavy; k++) {
          const i = sorted[k], code = row[i];
          if (seen[code] === stamp) continue;
          seen[code] = stamp;
          occupied++;
          solved += values[i];
          if (!code) direct = values[i];
        }
        const upper = solved + action.outcomeCount - occupied;
        if (upper < need) continue;
        for (let k = heavy; k < sorted.length && solved < upper; k++) {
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
      const width = Math.max(3, Math.min(32, Math.ceil(14_000_000 / (actions.length * indices.length))));
      const splits = [], finishes = [];
      for (const action of options) {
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
          let weight = values[i];
          if (multiple) {
            if (last[code] === answers[i]) weight += subtotal[code];
            subtotal[code] = weight;
            last[code] = answers[i];
          }
          if (weight > largest[code]) {
            solved += weight - largest[code];
            largest[code] = weight;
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
        keep(splits, action, spread, width, indices);
        keep(finishes, action, solved, Math.ceil(width / 2), indices);
      }
      if (turns === 2) return { wins, spent };
      choices = new Set([...finishes, ...splits].map(item => item.action));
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

  for (const a of openings) a.coverage = Math.round(a.twoShotProb * total);
  let roots = openings;
  if (!exact && !expandOpenings?.horizon) {
    // Test every available opening against the same set of continuations.
    // Select a reply separately for each possible public judgment. Keep the
    // first pass distinct from the deeper ranking, including its memo table.
    const count = Math.max(24, Math.floor(SCREEN_WORK / (openings.length * n)));
    const chosen = new Set(shortlist(actions, count, 3));
    options = actions.filter(a => chosen.has(a));
    for (const [index, a] of openings.entries()) {
      if (index % 16 === 0) onProgress?.('screen', index, openings.length);
      const { wins, spent } = play(all, a, 3, total);
      a.three = wins;
      a.spent = spent;
      if (depth === 3) for (const s of a.scores) {
        s.horizonProb = wins / total;
        s.horizonExpectedAttempts = spent / total;
      }
    }
    memo[2].clear();
    cacheSize[2] = 0;
    options = actions;
    const breadth = Math.floor(work / (actions.length * n * (depth === 4 ? 4 : 1)));
    const keep = Math.max(depth === 3 ? 48 : 44, Math.min(192, breadth));
    const extra = leading(openings, keep, (a, b) => b.three - a.three || a.spent - b.spent);
    roots = [...new Set([...shortlist(actions, keep, depth), ...extra])];
  }
  function evaluateOpening(action) {
    const result = play(all, action, depth, total);
    for (const score of action.scores) {
      score.horizonProb = result.wins / total;
      score.horizonExpectedAttempts = result.spent / total;
    }
  }
  // A large future catalog may not fit the table. Stream additional
  // openings in batches, using the same reply pool for every first guess.
  const extra = [];
  if (expandOpenings?.horizon && pool.length < scores.length) {
    const kept = new Set(pool);
    for (const score of scores) if (!kept.has(score)) extra.push(score);
  }
  const count = roots.length + extra.length;
  for (const [index, action] of roots.entries()) {
    onProgress?.('guesses', index, count);
    evaluateOpening(action);
  }
  const batch = Math.max(1, Math.floor(TABLE_WORK / n));
  for (let start = 0; start < extra.length; start += batch) {
    const rows = replyTable(extra.slice(start, start + batch), targets, feedback, capacity);
    for (const [i, action] of rows.entries()) {
      onProgress?.('guesses', roots.length + start + i, count);
      evaluateOpening(action);
    }
  }
  return { exact, evaluate, allReplies: actions.length === openings.length && pool.length === scores.length };
}
