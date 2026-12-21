import { createSolver } from './solver.js';

let solve;

// Interchangeable guesses have identical scores. Keep the same ID that the
// final tie-break in sortScores would select, including after a prior guess.
function representatives(scores) {
  const unique = new Map();
  for (const { card, ...score } of scores) {
    const previous = unique.get(score.profileKey);
    if (!previous || card.id < previous.cardId) unique.set(score.profileKey, { ...score, cardId: card.id });
  }
  return [...unique.values()];
}

self.onmessage = ({ data }) => {
  try {
    if (data.cards) solve = createSolver(data.cards);
    const result = solve(data.request);
    self.postMessage({ id: data.id, result: {
      ...result,
      snipes: representatives(result.snipes),
      scouts: representatives(result.scouts)
    } });
  } catch (error) {
    self.postMessage({ id: data.id, error: error.message });
  }
};
