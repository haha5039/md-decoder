import { createSolver } from './solver.js';
import { visibleScores } from './strategy.js';

let solve;

self.onmessage = ({ data }) => {
  try {
    if (data.cards) solve = createSolver(data.cards);
    const result = solve(data.request);
    self.postMessage({ id: data.id, result: {
      ...result,
      snipes: visibleScores(result.snipes),
      scouts: visibleScores(result.scouts)
    } });
  } catch (error) {
    self.postMessage({ id: data.id, error: error.message });
  }
};
