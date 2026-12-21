import { monsterCards } from '../src/cards_data.js';
import { createSolver } from '../src/solver.js';
import { makeCampaigns, simulateCampaign } from '../src/simulation.js';

const [runs = 3, remainingHints = 11, attempts = 36, problems = 9, seed = 60127101] =
  process.argv.slice(2).map(Number);
if (![runs, remainingHints, attempts, problems, seed].every(Number.isSafeInteger)
  || runs < 1 || problems < 1 || attempts < 0 || remainingHints < 0) {
  throw new Error('Expected integer arguments: runs, hints, attempts, problems, seed');
}
const solve = createSolver(monsterCards);
const campaigns = makeCampaigns(monsterCards, runs, problems, seed);
const results = campaigns.map(series =>
  simulateCampaign(monsterCards, solve, series, { remainingHints, attempts }));
const mean = field => results.reduce((sum, result) => sum + result[field], 0) / runs;
const completed = results.filter(result => result.complete).length;
console.log(JSON.stringify({
  seed, runs, remainingHints, attempts, problems, completed, completionRate: completed / runs,
  meanSolved: mean('solved'), meanAttemptsLeft: mean('attempts'), meanHintsLeft: mean('remainingHints')
}, null, 2));
