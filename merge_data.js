import fs from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { allCards } from './src/cards_data.js';
import { buildCardModule } from './src/catalog.js';
import { MASTER_DUEL_DATA_URL, YGOPRO_ALL_DATA_URL, fetchCardData, fetchJson, fetchCardManifest,
  isMonster, mergeMasterDuelCards, checkCardUpdate } from './src/data.js';

const { values } = parseArgs({ options: {
  baseline: { type: 'string' },
  'allow-removals': { type: 'boolean', default: false }
} });
const [masterDuelRecords, ygoproCards, baseline] = await Promise.all([
  fetchJson(MASTER_DUEL_DATA_URL),
  fetchCardData(YGOPRO_ALL_DATA_URL),
  values.baseline ? fetchCardManifest(values.baseline) : null
]);
// Scheduled deployments do not commit their snapshot. Compare against the last
// successful deployment so a partial upstream response cannot roll back new IDs.
const previous = baseline?.cards ?? allCards;
const cards = mergeMasterDuelCards(masterDuelRecords, ygoproCards, previous);
const changes = checkCardUpdate(previous, cards, { allowRemovals: values['allow-removals'] });
for (const [kind, ids] of Object.entries(changes)) {
  const report = `${kind} (monsters): ${ids.length}${ids.length ? ' · ' + ids.slice(0, 20).join(', ') : ''}`;
  if (kind === 'missingImages' && ids.length) console.warn(report);
  else console.log(report);
}
const generatedAt = new Date().toISOString();
const monsters = cards.filter(isMonster);
const source = buildCardModule(cards, generatedAt);
const manifest = JSON.stringify({
  generatedAt,
  sources: { masterDuel: MASTER_DUEL_DATA_URL, cardDetails: YGOPRO_ALL_DATA_URL },
  counts: { cards: cards.length, monsters: monsters.length },
  cards
});
const files = [
  ['./src/cards_data.js', source],
  ['./public/master_duel_manifest.json', manifest]
].map(([path, contents]) => ({ target: new URL(path, import.meta.url), tmp: new URL(path + '.tmp', import.meta.url), contents }));

try {
  for (const file of files) await fs.writeFile(file.tmp, file.contents);
  for (const file of files) await fs.rename(file.tmp, file.target);
} finally {
  for (const file of files) await fs.rm(file.tmp, { force: true });
}
console.log(`Saved ${cards.length} cards (${monsters.length} monsters) from the Master Duel allowlist at ${generatedAt}.`);
