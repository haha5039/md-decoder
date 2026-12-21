import { createSolver } from './solver.js';
import { visibleScores } from './strategy.js';

let solve;

self.onmessage = ({ data }) => {
  try {
    if (data.cards) solve = createSolver(data.cards);
    let lastUpdate = 0;
    const result = solve(data.request, (stage, done, total) => {
      const now = performance.now();
      if (done && now - lastUpdate < 100) return;
      lastUpdate = now;
      self.postMessage({ id: data.id, progress: { stage, done, total } });
    });
    self.postMessage({ id: data.id, result: {
      ...result,
      snipes: visibleScores(result.snipes),
      scouts: visibleScores(result.scouts)
    } });
  } catch (error) {
    self.postMessage({ id: data.id, error: error.message });
  }
};
