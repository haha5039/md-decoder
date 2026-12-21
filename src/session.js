import { STAT_KEYS, filterCandidatesByHints, getGuessFeedback, getRevealedValue } from './utils.js';
import { t } from './i18n.js';
const SESSION_KEY = 'md-decoder-session-v1';
let batchSequence = 0;

export function createBatchId(prefix = 'input') {
  batchSequence = (batchSequence + 1) % Number.MAX_SAFE_INTEGER;
  return `${prefix}_${Date.now().toString(36)}_${batchSequence.toString(36)}`;
}

export function budget(value, minimum = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(999, Math.max(minimum, Math.floor(number))) : minimum;
}
export function consumeAttempt(value) {
  const available = budget(value);
  const cost = available > 0 ? 1 : 0;
  return { remaining: available - cost, cost };
}
// One newly recorded property corresponds to one in-game hint. Old sessions
// already containing a manual revelation have used their initial free hint.
export function initialHintAvailable(hints) {
  return !hints.some(hint => hint.type === 'direct' && !hint.supplemental && !hint.automatic
    && !['reveal', 'judgment'].includes(hint.source) && (hint.hintKind === 'initial' || !hint.hintKind));
}

export function recordDirectHints(hints, additions, remainingHints, { bonus = false } = {}) {
  const partial = hints.find(hint => hint.type === 'direct' && hint.stat === 'frameType'
    && hint.isCorrect && hint.value === 'pendulum');
  const refinesFrame = hint => partial && hint.stat === 'frameType' && hint.value.endsWith('_pendulum');
  if (bonus && (additions.length !== 1 || additions[0].supplemental || refinesFrame(additions[0]))) {
    throw new Error(t('dynamic.bonusRequiresOne'));
  }
  let remaining = budget(remainingHints);
  let free = initialHintAvailable(hints);
  const recorded = additions.map(hint => {
    if (hint.source === 'judgment' && hint.supplemental) {
      return { ...hint, hintKind: 'revealed', hintCost: 0 };
    }
    // Completing the same property must not spend a second hint. Keep a
    // separate undo step, tied to the original recording if that is removed.
    if (refinesFrame(hint)) {
      return { ...hint, hintKind: 'refinement', refinesBatchId: partial.batchId, hintCost: 0 };
    }
    const hintKind = bonus ? 'bonus' : free ? 'initial' : 'paid';
    if (!bonus) free = false;
    const hintCost = hintKind === 'paid' && remaining > 0 ? 1 : 0;
    remaining -= hintCost;
    return { ...hint, hintKind, hintCost };
  });
  return { hints: recorded, remaining, cost: budget(remainingHints) - remaining };
}
export function parseStatInput(value, stat) {
  const text = value.trim();
  if (!text) return undefined;
  if (!['level', 'atk', 'def'].includes(stat)) return text;
  if (text === '?' && stat !== 'level') return -1;
  const number = Number(text);
  const minimum = stat === 'level' ? 0 : -1;
  if (!Number.isSafeInteger(number) || number < minimum || (stat === 'level' && number > 13)) throw new Error(t('dynamic.invalidStats'));
  return number;
}
export function removeInputBatch(hints, batchId) {
  const belongs = hint => hint.batchId === batchId || hint.refinesBatchId === batchId;
  const removed = hints.filter(belongs);
  return { hints: hints.filter(hint => !belongs(hint)),
    attemptsRefund: removed.reduce((sum, hint) => sum + budget(hint.attemptCost), 0),
    hintsRefund: removed.reduce((sum, hint) => sum + budget(hint.hintCost), 0) };
}
export function saveSession(storage, state) {
  try { storage.setItem(SESSION_KEY, JSON.stringify(state)); return true; } catch { return false; }
}
export function restoreSession(storage, cards) {
  try {
    const saved = JSON.parse(storage.getItem(SESSION_KEY));
    if (!saved || !Array.isArray(saved.hints) || saved.hints.length > 500) return null;
    // Older versions invented exact values from partial frame/level matches.
    // Remove only generated constraints; retain user-entered values and input order.
    const retained = saved.hints.filter(hint => hint?.inferred !== true
      && !(hint?.type === 'direct' && hint.automatic === true));
    const ids = new Set(cards.map(card => card.id));
    const missingBatches = new Set();
    for (const hint of retained) {
      if (!hint || !['guess', 'direct'].includes(hint.type) || !STAT_KEYS.includes(hint.stat) || typeof hint.isCorrect !== 'boolean' || typeof hint.batchId !== 'string' || !hint.batchId) return null;
      if (hint.type === 'guess' && !ids.has(hint.cardId)) missingBatches.add(hint.batchId);
      if (['frameType', 'attribute', 'race'].includes(hint.stat)) {
        if (typeof hint.value !== 'string' || !hint.value) return null;
      } else if (hint.stat === 'level') {
        const values = hint.type === 'guess' ? hint.value : [hint.value];
        if (!Array.isArray(values) || !values.length || !values.every(value => Number.isInteger(value) && value >= 0 && value <= 13)) return null;
      } else if (hint.value !== null && (!Number.isSafeInteger(hint.value) || hint.value < -1)) return null;
      if (['attemptCost', 'hintCost'].some(key => hint[key] !== undefined && hint[key] !== 0 && hint[key] !== 1)) return null;
    }
    const hints = retained.flatMap(hint => {
      if (!missingBatches.has(hint.batchId)) return [hint];
      if (hint.type === 'guess') return [];
      // An observed public value remains valid even if its submitted card is gone.
      return [{ ...hint, supplemental: false }];
    });
    const migrated = hints.length !== saved.hints.length;
    return {
      hints, attempts: budget(saved.attempts), remainingHints: budget(saved.remainingHints), problems: budget(saved.problems, 1),
      ...(migrated ? { migrated: true } : {}),
      ...(missingBatches.size ? { skippedGuesses: missingBatches.size } : {})
    };
  } catch { return null; }
}

export function hasSolvedGuess(hints, cards = [], candidates = filterCandidatesByHints(cards, hints)) {
  const batches = new Map();
  for (const hint of hints) {
    if (hint.type !== 'guess') continue;
    if (!batches.has(hint.batchId)) batches.set(hint.batchId, new Map());
    batches.get(hint.batchId).set(hint.stat, hint);
  }
  return [...batches.values()].some(batch => {
    if (!STAT_KEYS.every(stat => batch.get(stat)?.isCorrect === true)) return false;
    const guess = cards.find(card => card.id === batch.get('frameType').cardId);
    if (!guess) return false;
    if (!hints.some(hint => hint.type === 'direct' && hint.isCorrect
      && hint.stat === 'frameType' && hint.value !== 'pendulum')) return false;
    // Old level-O logs can be ambiguous. Every remaining target must accept this guess.
    return candidates.length > 0 && candidates.every(target => getGuessFeedback(guess, target).won);
  });
}

export function nextChallenge(state) {
  return { hints: [], attempts: budget(state.attempts), remainingHints: budget(state.remainingHints), problems: Math.max(1, budget(state.problems, 1) - 1) };
}

export function addJudgmentReveals(judgments, revealed) {
  const batchId = judgments[0].batchId;
  return [...judgments, ...Object.entries(revealed).map(([stat, value]) => ({
    type: 'direct', stat, value, isCorrect: true, isExact: true,
    supplemental: true, source: 'judgment', hintCost: 0, batchId
  }))];
}

export function getPublicLevelOptions(candidates, judgments) {
  return [...new Set(filterCandidatesByHints(candidates, judgments)
    .map(target => getRevealedValue(target, 'level')))].sort((a, b) => a - b);
}
