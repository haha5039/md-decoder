import test from 'node:test';
import assert from 'node:assert/strict';
import { searchCards } from '../src/card-search.js';
import { createSolver, PLANNER_LIMIT, sortScores } from '../src/solver.js';
import { matchChances, rankRecommendations, previewFollowUps } from '../src/strategy.js';
import { getAnswerKey, getGuessFeedback } from '../src/utils.js';
import { recordDirectHints, removeInputBatch, restoreSession } from '../src/session.js';
import { checkCardUpdate, mergeMasterDuelCards, validateCards } from '../src/data.js';
import { makeCard, ruleCards } from './fixtures/cards.js';

test('rank exact matches before truncating, even for one character and bilingual collisions', () => {
  const prefix = Array.from({ length: 70 }, (_, id) => makeCard(id, { name: '빙결계', nameEn: 'Battle' }));
  const first = makeCard(100, { name: '빙', nameEn: 'Bat' });
  const second = { ...first, id: 101, frameType: 'ritual' };
  const all = [...prefix, first, second];
  assert.deepEqual(searchCards(all, '빙', 1), [first]);
  assert.deepEqual(searchCards(all, ' BAT ', 2), [first, second]);
  assert.deepEqual(searchCards(all, '빙결', 1), [prefix[0]]);
  assert.deepEqual(searchCards(all, '없는 이름'), []);
  assert.deepEqual(searchCards(all, '  '), all);
});

test('search accepts punctuation, localized names, accents and alternate English spellings', () => {
  const card = makeCard(1, { name: 'FNo.0 미래황 호프－퓨처 슬래시', nameEn: 'Cú Chulainn', alternateNameEn: 'Utopic Future' });
  for (const name of ['ＦＮＯ０미래황호프', '호프-퓨처슬래시', 'cu chulainn', 'Utopic・Future']) {
    assert.deepEqual(searchCards([card], name), [card]);
  }
  assert.deepEqual(searchCards([card], '!?'), []);
});

test('completing a Pendulum hint is free, undoable, and cannot spend a bonus', () => {
  const frame = (batchId, value) => ({ batchId, type: 'direct', isCorrect: true, stat: 'frameType', value });
  const partial = recordDirectHints([], [frame('old', 'pendulum')], 3);
  const complete = frame('next', 'effect_pendulum');
  assert.throws(() => recordDirectHints(partial.hints, [complete], 3, { bonus: true }));
  const latest = recordDirectHints(partial.hints, [complete], 3);
  assert.equal(latest.remaining, 3);
  const stored = { hints: [...partial.hints, ...latest.hints], attempts: 4, remainingHints: 3, problems: 1 };
  const { hints } = restoreSession({ getItem: () => JSON.stringify(stored) }, []);
  assert.deepEqual(removeInputBatch(hints, 'next').hints, partial.hints);
  assert.equal(removeInputBatch(hints, 'next').hintsRefund, 0);
  assert.deepEqual(removeInputBatch(hints, 'old').hints, []);
  const mixed = recordDirectHints(partial.hints, [complete, { ...complete, stat: 'atk', value: 1500 }], 3);
  assert.equal(mixed.cost, 1);
  assert.deepEqual(removeInputBatch([...partial.hints, ...mixed.hints], 'old').hints, [mixed.hints[1]]);
});

test('manual comparisons never substitute a zero-chance or lower-chance card on the final try', () => {
  const score = (id, prob, gain) => ({ card: makeCard(id), profileKey: id, oneShotProb: prob,
    entropy: gain, expectedRemaining: 5 - gain, minimax: 5 - gain, twoShotProb: gain / 4 });
  const result = { snipes: [score(1, 0.25, 2), score(2, 0.75, 1)], scouts: [score(3, 0, 4)] };
  for (const criteria of ['entropy', 'twoShot', 'expected', 'oneShot', 'minimax']) {
    for (const tries of [0, 1]) {
      const ranked = rankRecommendations(result, criteria, tries);
      assert.equal(ranked.best.card.id, 2);
      assert.equal(ranked.snipes[0], ranked.best);
      assert.deepEqual(ranked.scouts, []);
    }
  }
  assert.equal(rankRecommendations(result, 'entropy', 2).best.card.id, 3);
});

test('a common answer counts every matching card, including multiple printed profiles', () => {
  const tzolkin = ruleCards.find(card => card.id === 1686814);
  const targets = [tzolkin, ...[1, 2, 3].map(id => ({ ...tzolkin, id, level: 12 })), makeCard(4)];
  const result = createSolver(targets)({ candidateIds: targets.map(card => card.id), attempts: 1 });
  assert.equal(result.answerCount, 2);
  assert.equal(result.profileCount, 3);
  const best = sortScores(result.snipes, 'oneShot')[0];
  assert.equal(best.winningCount, 4);
  assert.equal(best.oneShotProb, 4 / 5);
});

test('the breakdown handles cross-level and Pendulum matches separately from exact values', () => {
  const tzolkin = ruleCards.find(card => card.id === 1686814);
  const future = ruleCards.find(card => card.id === 65305468);
  const guess = { ...future, frameType: 'xyz_pendulum' };
  const candidates = [tzolkin, { ...future, frameType: 'fusion_pendulum' }, { ...future, level: 0 }];
  const chances = matchChances(guess, candidates, ['frameType', 'level', 'attribute'].map(stat => ({ stat, expectedRemaining: 2 })));
  assert.deepEqual(chances.map(x => x.chance), [2 / 3, 1, 2 / 3]);
  assert.equal(chances[0].expectedRemaining, 2);
});

test('two-turn counts stay exact on larger pools with duplicates, blocked IDs and different public values', () => {
  const tzolkin = ruleCards.find(card => card.id === 1686814);
  const cards = [tzolkin, ...Array.from({ length: PLANNER_LIMIT + 2 }, (_, i) =>
    makeCard(i + 1, { atk: 100 + i, frameType: i % 2 ? 'synchro' : 'effect_pendulum' })),
    { ...tzolkin, id: 9001, level: 12 }, ...ruleCards.filter(c => c.id !== tzolkin.id),
    makeCard(9002, { atk: 100, frameType: 'effect_pendulum' })];
  const used = new Set([2, 3, 9002]);
  const available = cards.filter(c => !used.has(c.id));
  const result = createSolver(cards)({ candidateIds: cards.map(c => c.id), guessedIds: [...used], attempts: 2 });
  assert.ok(result.profileCount > PLANNER_LIMIT);
  assert.equal(result.twoTurnExact, true);
  assert.equal(result.hint.evaluationDepth, 2);
  assert.equal(result.hint.exact, true);
  assert.ok(result.hint.expectedSolveProb >= result.hint.currentSolveProb);
  const possible = new Set(available.map(getAnswerKey));
  for (const score of [...result.snipes, ...result.scouts]) {
    const branches = new Map();
    let wins = 0;
    for (const target of cards) {
      const feedback = getGuessFeedback(score.card, target);
      if (feedback.won) { wins++; continue; }
      const branch = JSON.stringify([feedback.matches, feedback.revealed]);
      if (!branches.has(branch)) branches.set(branch, new Map());
      const answers = branches.get(branch);
      const answer = getAnswerKey(target);
      if (possible.has(answer)) answers.set(answer, (answers.get(answer) || 0) + 1);
    }
    for (const answers of branches.values()) wins += Math.max(0, ...answers.values());
    assert.equal(score.twoShotProb, wins / cards.length);
  }
});

test('corrupt monster stats cannot masquerade as zero or missing DEF', () => {
  const card = makeCard(1);
  for (const change of [{ atk: null }, { atk: -2 }, { def: null }, { def: -10 }, { level: null },
    { frameType: 'link', level: 0, def: null }, { frameType: 'link', def: 0 }, { attribute: ' ' }]) {
    assert.throws(() => validateCards([{ ...card, ...change }]));
  }
  validateCards([{ ...card, atk: -1, def: 0 }, { ...card, id: 2, frameType: 'link', def: null }]);
  const raw = { en_name: 'Card 1', types: 'Dragon / Effect', attribute: 'DARK',
    level: '4', atk: '0', def: '?', yugipedia_page_id: 41 };
  for (const change of [{ level: '' }, { atk: null }, { def: ' ' }, { atk: false }, { def: 'unknown' }, { en_name: '' }]) {
    assert.throws(() => mergeMasterDuelCards([{ ...raw, ...change }], [card]));
  }
  const [ok] = mergeMasterDuelCards([raw], [card]);
  assert.equal(ok.atk, 0); assert.equal(ok.def, -1);
  assert.throws(() => checkCardUpdate([], [{ ...card, level: 0 }]), /rules level/);
});

test('compare monster identities, even when removals and arrivals balance or totals increase', () => {
  const before = [makeCard(1), makeCard(2)];
  const after = [{ ...before[1], atk: 0 }, makeCard(3), makeCard(4, { frameType: 'spell' })];
  assert.throws(() => checkCardUpdate(before, after), /previously available/);
  assert.deepEqual(checkCardUpdate(before, after, { allowRemovals: true }), {
    added: [3], removed: [1], corrected: [2], missingImages: [2, 3]
  });
  assert.deepEqual(checkCardUpdate(before, [makeCard(3), ...before.reverse()]).added, [3]);
});

test('newly discovered artwork keeps a previously deployed fallback identity and original English name', () => {
  const record = { en_name: 'Example', types: 'Dragon / Effect', attribute: 'DARK',
    level: '4', atk: '0', def: '?', yugipedia_page_id: 42 };
  const old = mergeMasterDuelCards([record], [makeCard(1)]);
  const details = { ...makeCard(2), name: 'Example', card_images: [{ id: 2, image_url_cropped: 'https://example.org/2.jpg' }] };
  const [updated] = mergeMasterDuelCards([record], [details], old);
  assert.equal(updated.id, old[0].id);
  assert.equal(updated.image_url, 'https://example.org/2.jpg');
  assert.equal(updated.nameEn, record.en_name);
});

test('a missing detail row retains the same identity and art only for a matching frame', () => {
  const old = { ...makeCard(42), nameEn: 'Paired', image_url: 'https://example.org/42.jpg' };
  const raw = { en_name: 'Paired', ko_name: '신규 이름', types: 'Dragon / Effect', attribute: 'DARK',
    level: '4', atk: '2000', def: '0', yugipedia_page_id: 100 };
  const [card] = mergeMasterDuelCards([raw], [makeCard(17)], [old]);
  assert.equal(card.id, old.id);
  assert.equal(card.image_url, old.image_url);
  assert.equal(card.name, raw.ko_name);
  assert.equal(card.atk, 2000);
  const [other] = mergeMasterDuelCards([{ ...raw, types: 'Dragon / Ritual' }], [makeCard(17)], [old]);
  assert.notEqual(other.id, old.id);
  assert.equal(other.image_url, null);
});

test('follow-up preview partitions every miss and agrees with two-turn scoring for every tested guess', () => {
  const tzolkin = ruleCards.find(c => c.id === 1686814);
  const cards = [...ruleCards, { ...tzolkin, id: 501, level: 1 },
    { ...tzolkin, id: 502, level: 12 }, { ...tzolkin, id: 503, level: 12 }];
  const blocked = new Set([501, 502]);
  const available = cards.filter(c => !blocked.has(c.id));
  const result = createSolver(cards)({ candidateIds: cards.map(c => c.id), guessedIds: [...blocked] });
  for (const score of [...result.snipes, ...result.scouts]) {
    const branches = previewFollowUps(score.card, cards, available);
    assert.equal(branches.reduce((sum, b) => sum + b.count, score.winningCount), cards.length);
    assert.equal(branches.reduce((sum, b) => sum + b.wins, score.winningCount) / cards.length, score.twoShotProb);
    assert.equal(branches.length + Number(score.winningCount > 0), score.outcomeCount);
    for (const branch of branches) {
      if (branch.card) assert.ok(!blocked.has(branch.card.id) && branch.card !== score.card);
      else assert.equal(branch.wins, 0);
    }
  }
});
