// Run against the built app, including its real worker and bundled card data.
// An external URL can be used to check the already-deployed artifact.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { preview } from 'vite';
import { monsterCards } from '../src/cards_data.js';
import { fetchCardManifest, isMonster } from '../src/data.js';
import { getAnswerKey, getGuessFeedback, getTargetRulesLevel } from '../src/utils.js';

const browser = await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' });
let server;
try {
  let base = process.env.UI_BASE_URL;
  let cards = monsterCards;
  if (base) {
    if (!base.endsWith('/')) base += '/';
    const deployed = await fetchCardManifest(new URL('master_duel_manifest.json', base));
    cards = deployed.cards.filter(isMonster);
  } else {
    server = await preview({ preview: { host: '127.0.0.1', port: 0, strictPort: true, open: false } });
    base = `http://127.0.0.1:${server.httpServer.address().port}${server.config.base}`;
  }
  const page = await browser.newPage({
    locale: 'ko-KR', viewport: { width: 390, height: 844 }, hasTouch: true, reducedMotion: 'reduce'
  });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // Images and fonts on third-party CDNs are not needed for the rule checks.
  await page.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
  const byId = id => page.locator('#' + id);
  const click = id => byId(id).click();
  const read = id => byId(id).innerText();
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('md-decoder-session-v1')));
  const input = async (id, value) => {
    await byId(id).fill(String(value));
    await byId(id).press('Tab');
  };
  const fitsScreen = async () => assert.ok(await page.evaluate(() =>
    document.documentElement.scrollWidth <= innerWidth), 'Page overflow on mobile');
  // Deep searches may take minutes. Only extend the wait for the worker,
  // keeping the usual interaction deadline for controls and results.
  const waitForSolver = () => byId('searchProgress').waitFor({ state: 'hidden', timeout: 600000 });
  const recommend = async () => {
    await click('calcRecBtn');
    await waitForSolver();
    await page.locator('#recContainer:not(.hidden) #snipeList button').first().waitFor();
  };

  // Check both the HTML fallback and options populated by the module.
  const initial = await browser.newPage({ javaScriptEnabled: false });
  await initial.route('**/*', route => route.request().isNavigationRequest() ? route.continue() : route.abort());
  await initial.goto(base, { waitUntil: 'domcontentloaded' });
  assert.equal(await initial.locator('#directAttribute option[value="FIRE"]').textContent(), '화염 (FIRE)');
  await initial.close();
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.locator('#candidateList button').first().waitFor();
  const fire = page.locator('#directAttribute option[value="FIRE"]');
  assert.equal(await fire.textContent(), '화염');
  await byId('directAttribute').selectOption('FIRE');
  await byId('localeSelect').selectOption('en');
  assert.equal(await fire.textContent(), 'FIRE');
  assert.equal(await byId('directAttribute').inputValue(), 'FIRE');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#candidateList button').first().waitFor();
  assert.equal(await fire.textContent(), 'FIRE');
  await byId('directAttribute').selectOption('FIRE');
  await byId('localeSelect').selectOption('ko');
  assert.equal(await byId('directAttribute').inputValue(), 'FIRE');
  assert.equal(await fire.textContent(), '화염');
  if (cards.some(c => c.attribute === 'FIRE')) {
    await click('applyDirectHintBtn');
    assert.equal(await page.locator('#candidateList [data-stat="attribute"]').first().textContent(), '화염');
    assert.equal((await stored()).hints[0].value, 'FIRE');
    await click('resetBtn');
  }
  await byId('directAttribute').selectOption('');
  console.log('FIRE attribute in initial HTML, language switches and filtering passed.');
  assert.equal(await read('candidatesCount'), `${cards.length}장 / ${cards.length}장`);
  await fitsScreen();
  const short = cards.reduce((a, b) => a.name.length <= b.name.length ? a : b);
  await byId('cardSearch').fill(short.name);
  assert.equal(await page.locator('#searchDropdown .search-dropdown-title').first().innerText(), short.name);
  await byId('cardSearch').press('ArrowDown');
  await byId('cardSearch').dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  assert.equal(await byId('selectedCardContainer').isVisible(), false);
  await byId('cardSearch').press('Enter');
  assert.equal(await read('infoName'), short.name);
  await click('resetBtn');

  const zero = cards.filter(c => c.level === 0);
  const guess = zero.find(c => zero.some(t => getTargetRulesLevel(t) !== getTargetRulesLevel(c)));
  if (guess) {
    const target = zero.find(c => getTargetRulesLevel(c) !== getTargetRulesLevel(guess));
    const feedback = getGuessFeedback(guess, target);
    await byId('cardSearch').fill(guess.name);
    await click('search-card-' + guess.id);
    for (const [stat, hit] of Object.entries(feedback.matches)) {
      await page.locator(`.status-row[data-stat="${stat}"] [data-val="${hit ? 'correct' : 'wrong'}"]`).click();
    }
    if (await byId('publicLevel').isVisible()) await byId('publicLevel').selectOption(String(getTargetRulesLevel(target)));
    await byId('localeSelect').selectOption('en');
    assert.equal(await read('judgmentProgress'), '6 / 6');
    await click('applyGuessBtn');
    await page.reload({ waitUntil: 'domcontentloaded' });
    const session = await stored();
    assert.equal(session.hints.find(h => h.type === 'direct' && h.stat === 'level').value, getTargetRulesLevel(target));
    assert.equal(session.attempts, 3);
    await byId('candidateSearch').fill(target.name);
    assert.equal(await page.locator(`#candidateList [data-card-id="${target.id}"]`).count(), 1);
    await click('undoHintBtn');
    assert.equal((await stored()).attempts, 4);
    await byId('localeSelect').selectOption('ko');
    console.log('Printed zero, public level, locale, restore and undo passed.');
  }

  // Draw the test cases from the current snapshot, without pinning totals or identities.
  const frames = Object.groupBy(cards, card => card.frameType);
  // Derive this scenario from the live catalog. Both the expected count and
  // the recommended card may change when the next batch of cards is added.
  const links = frames.link;
  if (links && new Set(links.map(getAnswerKey)).size > 1) {
    await click('resetBtn');
    await input('hintsLeft', 10);
    await input('totalAttemptsLeft', 29);
    await input('problemsLeft', 7);
    await byId('directFrame').selectOption('link');
    await click('applyDirectHintBtn');
    const before = await stored();
    // Cancel within the click task, so even a tiny test catalog cannot finish
    // in the worker before cancellation.
    await page.evaluate(() => {
      document.getElementById('calcRecBtn').click();
      document.getElementById('stopSearch').click();
    });
    assert.equal(await byId('searchProgress').isVisible(), false);
    assert.equal(await byId('calcRecBtn').isEnabled(), true);
    assert.deepEqual(await stored(), before);
    await recommend();
    const plan = page.locator('[data-criteria="plan"]');
    const comparison = page.locator('.plan-comparison');
    assert.equal(await plan.getAttribute('aria-pressed'), 'true');
    assert.equal(await byId('searchProgress').isVisible(), false);
    assert.equal(await comparison.locator('tbody tr').count(), 2);
    assert.equal(await comparison.locator('tbody tr.recommended').count(), 1);
    assert.match(await comparison.innerText(), /카드 먼저/);
    assert.match(await byId('searchSummary').textContent(), /첫 수 \d+가지.*도전 4회/);
    const id = await page.locator('.record-recommendation').getAttribute('data-card-id');
    assert.ok(links.some(c => String(c.id) === id) || await byId('scoutSection').isVisible());
    await page.locator('#moveDetails > summary').click();
    if (await byId('compareAll').isVisible()) {
      const previous = await read('searchSummary');
      await byId('compareAll').press('Enter');
      await byId('searchWork').waitFor();
      assert.equal(await byId('stopSearch').evaluate(el => el === document.activeElement), true);
      await click('stopSearch');
      assert.equal(await read('searchSummary'), previous);
      assert.equal(await byId('compareAll').evaluate(el => el === document.activeElement), true);
      assert.equal(await page.locator('.record-recommendation').getAttribute('data-card-id'), id);
      assert.deepEqual(await stored(), before);
    }
    await page.locator('#moveDetails > summary').click();
    await page.locator('[data-criteria="horizon"]').click();
    assert.equal(await comparison.isVisible(), false);
    await plan.focus();
    await plan.press('Space');
    assert.equal(await page.locator('.record-recommendation').getAttribute('data-card-id'), id);
    await byId('localeSelect').selectOption('en');
    await page.setViewportSize({ width: 320, height: 704 });
    assert.match(await comparison.innerText(), /Win rate/);
    assert.match(await byId('searchSummary').textContent(), /distinct opening moves over 4 guesses/);
    assert.doesNotMatch(await read('strategyMsg'), /NaN|undefined|hintMetrics\.|hintReason\.|planColumn\./);
    await fitsScreen();
    await byId('localeSelect').selectOption('ko');
    await page.setViewportSize({ width: 390, height: 844 });
    assert.deepEqual(await stored(), before);
    await click('resetBtn');
    console.log('Mixed hint planning, cancellation, keyboard and compact comparison passed.');
  }
  // One submission per challenge. Use a real multi-answer DEF group and
  // check the actual recommendation, persisted counts and worker refresh.
  const pool = Object.values(Object.groupBy(cards.filter(c => c.def >= 0 && c.def != null), c => c.def))
    .find(group => group.length >= 10 && new Set(group.map(getAnswerKey)).size > 2);
  if (pool) {
    await click('resetBtn');
    await input('hintsLeft', 10);
    await input('totalAttemptsLeft', 2);
    await input('problemsLeft', 2);
    await input('directDef', pool[0].def);
    await click('applyDirectHintBtn');
    await recommend();
    const checkPinned = async () => {
      await page.locator('#strategyMsg .record-recommendation').waitFor();
      assert.equal(await byId('scoutSection').isVisible(), false);
      assert.equal(await page.locator('[data-criteria="twoShot"]').isDisabled(), true);
      assert.equal(await page.locator('[data-criteria="afterHint"]').isVisible(), false);
      assert.equal(await byId('nextMove').isVisible(), false);
      const id = Number(await page.locator('.record-recommendation').getAttribute('data-card-id'));
      const answer = getAnswerKey(cards.find(c => c.id === id));
      const counts = Object.groupBy(pool, getAnswerKey);
      assert.equal(counts[answer].length, Math.max(...Object.values(counts).map(xs => xs.length)));
      await fitsScreen();
    };
    await checkPinned();
    assert.match(await read('strategyMsg'), /최대 10회/);
    await page.locator('[data-criteria="entropy"]').click();
    await checkPinned();
    await page.locator('.clue-link').click();
    assert.equal(await byId('clueHeading').evaluate(el => el === document.activeElement), true);
    assert.equal((await stored()).remainingHints, 10);
    await input('hintsLeft', 1);
    await page.locator('#strategyMsg .hint-metrics').waitFor();
    assert.match(await read('strategyMsg'), /전체 완주 확률/);
    await byId('localeSelect').selectOption('en');
    assert.match(await read('strategyMsg'), /Estimated chance to finish all/);
    await checkPinned();
    await input('totalAttemptsLeft', 3);
    await page.locator('[data-criteria="twoShot"]:enabled').waitFor();
    assert.match(await read('strategyMsg'), /at most 2 guesses/);
    await input('problemsLeft', 4);
    await waitForSolver();
    await page.locator('.campaign-budget[data-mode="shortfall"]').waitFor();
    assert.match(await read('strategyMsg'), /at least 1 more/);
    await input('totalAttemptsLeft', 0);
    await checkPinned();
    assert.equal(await page.locator('.hint-advice[data-decision="use"]').count(), 0);
    await byId('localeSelect').selectOption('ko');
    await click('resetBtn');
    console.log('Shared attempts, hint timing, manual rankings and shortfall passed.');
  }
  const pendulum = Object.values(frames).filter(group => group[0].frameType.endsWith('_pendulum'))
    .find(group => {
      const types = new Set(group.map(getAnswerKey));
      return types.size > 1 && types.size < group.length;
    }) ?? Object.values(frames).find(group => group.length > 1 && group[0].frameType.endsWith('_pendulum'));
  if (pendulum) {
    await click('resetBtn');
    await byId('directFrame').selectOption('pendulum');
    await click('applyDirectHintBtn');
    await byId('directFrame').selectOption(pendulum[0].frameType);
    await click('applyDirectHintBtn');
    assert.equal((await stored()).remainingHints, 1);
    await byId('directAttribute').selectOption(pendulum[0].attribute);
    await click('applyBonusHintBtn');
    assert.equal((await stored()).remainingHints, 1);
    await click('undoHintBtn');
    await input('totalAttemptsLeft', 1);
    await recommend();
    const groups = Object.groupBy(pendulum, getAnswerKey);
    const best = Math.max(...Object.values(groups).map(group => group.length));
    for (const metric of ['oneShot', 'entropy', 'minimax', 'expected']) {
      await page.locator(`[data-criteria="${metric}"]`).click();
      const first = page.locator('#snipeList button').first();
      const id = Number(await first.getAttribute('data-card-id'));
      const pick = cards.find(c => c.id === id);
      assert.equal(groups[getAnswerKey(pick)].length, best);
      assert.equal(await page.locator('.strategy-result strong').innerText(), pick.name);
      assert.equal(await byId('scoutSection').isVisible(), false);
      assert.equal(await page.locator('[data-criteria="twoShot"]').isDisabled(), true);
      assert.ok(!(await read('strategyMsg')).includes('2회 내'));
    }
    await input('totalAttemptsLeft', 2);
    await page.locator('[data-criteria="twoShot"]:enabled').waitFor();
    if (best < pendulum.length) {
      await page.locator('#moveDetails > summary').click();
      await page.locator('#matchChances tr').first().waitFor();
      assert.ok((await read('moveSummary')).includes(String(pendulum.length)));
      await click('nextMoveTitle');
      await page.locator('#followUps tr').first().waitFor();
      const remaining = await page.locator('#followUps tr td:first-of-type').allTextContents();
      const pickId = await page.locator('.record-recommendation').getAttribute('data-card-id');
      const recommended = cards.find(card => card.id === Number(pickId));
      assert.ok(recommended);
      const failed = pendulum.filter(target => !getGuessFeedback(recommended, target).won);
      assert.equal(remaining.reduce((sum, value) => sum + Number(value), 0), failed.length);
      const afterHint = page.locator('[data-criteria="afterHint"]');
      await afterHint.click();
      assert.equal(await afterHint.getAttribute('aria-pressed'), 'true');
      assert.match(await read('strategyMsg'), /힌트 포함 2회/);
      assert.ok(await page.locator('#followUps .hint-choice').count() > 0);
      await byId('localeSelect').selectOption('en');
      assert.match(await read('strategyMsg'), /within 2 with a hint/);
      await fitsScreen();
      await byId('localeSelect').selectOption('ko');
      await input('hintsLeft', 0);
      await page.locator('[data-criteria="twoShot"][aria-pressed="true"]:enabled').waitFor();
      assert.equal(await afterHint.isVisible(), false);
      assert.equal(await page.locator('#followUps .hint-choice').count(), 0);
      await input('totalAttemptsLeft', 4);
      await waitForSolver();
      await page.locator('[data-criteria="horizon"][aria-pressed="true"]:enabled').waitFor();
      assert.match(await read('strategyMsg'), /4회 내/);
      assert.doesNotMatch(await read('strategyMsg'), /undefined|NaN|dynamic\./);
      assert.match(await read('moveSummary'), /평균 .*회/);
      console.log('Conditional hint comparison, locale and four-guess planning passed.');
    }
    await fitsScreen();
    console.log('Frame completion, bonus, worker reuse, final attempt and comparisons passed.');
  }

  const otherStats = c => JSON.stringify([c.attribute, getTargetRulesLevel(c), c.race, c.atk, c.def]);
  const byStats = Object.groupBy(cards, otherStats);
  const target = cards.find(c => c.frameType.endsWith('_pendulum')
    && byStats[otherStats(c)].some(g => g.frameType === c.frameType.split('_')[0])) ?? cards[0];
  const near = byStats[otherStats(target)].find(c => c.frameType !== target.frameType
    && Object.values(getGuessFeedback(c, target).matches).every(Boolean));
  await page.goto(new URL('play.html', base).href, { waitUntil: 'domcontentloaded' });
  // Fix only the random target and initial hint in this isolated browser.
  await page.evaluate(([i, total]) => {
    const random = Math.random;
    const values = [(i + 0.5) / total, 0.4];
    try {
      Math.random = () => values.shift() ?? random();
      document.getElementById('startGameBtn').click();
    } finally { Math.random = random; }
  }, [cards.indexOf(target), cards.length]);
  const grid = page.locator('#candidateGrid button');
  const firstCount = await grid.count();
  // A narrow desktop viewport alone misses the coarse-pointer button styles.
  // Check the actual artwork and stat bounds, not just the document width.
  const checkGrid = async () => {
    const layout = await byId('candidateGrid').evaluate(async container => {
      await document.fonts.ready;
      const cards = [...container.querySelectorAll('button')];
      const outside = cards.filter(card => {
        const box = card.getBoundingClientRect();
        return [...card.querySelectorAll('img, .candidate-name, .candidate-stats, [data-stat]')].some(item => {
          const rect = item.getBoundingClientRect();
          return rect.height <= 0 || rect.top < box.top - 1 || rect.bottom > box.bottom + 1
            || rect.left < box.left - 1 || rect.right > box.right + 1;
        });
      });
      return {
        outside: outside.length,
        horizontalOverflow: container.scrollWidth > container.clientWidth + 1,
        fitsOneRow: cards[0].getBoundingClientRect().height <= container.clientHeight + 1
      };
    });
    assert.deepEqual(layout, { outside: 0, horizontalOverflow: false, fitsOneRow: true });
  };
  assert.ok(firstCount > 0);
  await checkGrid();
  await page.setViewportSize({ width: 320, height: 640 });
  await checkGrid();
  await page.setViewportSize({ width: 390, height: 844 });
  const first = grid.first();
  const firstName = await first.locator('.candidate-name').textContent();
  await first.locator('.candidate-stats-atkdef').tap();
  assert.equal(await page.locator('#confirmMsg strong').textContent(), firstName);
  await click('cancelConfirmBtn');
  if (await byId('playShowMore').isVisible()) {
    await click('playShowMore');
    assert.ok(await grid.count() > firstCount);
    await checkGrid();
    const added = grid.nth(firstCount);
    assert.ok(await added.evaluate(card => {
      const rect = card.getBoundingClientRect();
      const gridRect = card.parentElement.getBoundingClientRect();
      return rect.top >= Math.max(0, gridRect.top) - 1 && rect.bottom <= Math.min(innerHeight, gridRect.bottom) + 1;
    }), 'The first added card should be fully visible');
    await added.locator('img').tap();
    assert.equal(await page.locator('#confirmMsg strong').textContent(), await added.locator('.candidate-name').textContent());
    await click('cancelConfirmBtn');
    assert.equal(await read('attemptCount'), '0');
  }
  await page.setViewportSize({ width: 1100, height: 768 });
  await checkGrid();
  await page.setViewportSize({ width: 390, height: 844 });
  console.log('Touch grid layout, pagination and card hit testing passed.');
  await byId('playCandidateSearch').fill(target.name);
  const candidate = page.locator(`#candidateGrid [data-card-id="${target.id}"]`);
  await candidate.click();
  await click('cancelConfirmBtn');
  assert.ok(await candidate.evaluate(node => node === document.activeElement));
  if (near) {
    await byId('playCandidateSearch').fill(near.name);
    assert.ok(await grid.count() > 0);
    await byId('guessInput').fill(near.name);
    await click('guess-card-' + near.id);
    await click('okConfirmBtn');
    assert.equal(await read('attemptCount'), '1');
    assert.equal(await byId('victoryModal').isVisible(), false);
    assert.ok(await byId('playNotice').isVisible());
    assert.ok(await grid.count() > 0, 'A stale filter must not hide the remaining answers');
    await byId('playCandidateSearch').fill(target.name);
    await byId('localeSelect').selectOption('en');
    assert.equal(await byId('playCandidateSearch').inputValue(), target.name);
    assert.equal(await read('attemptCount'), '1');
  }
  await candidate.click();
  await click('okConfirmBtn');
  assert.ok(await byId('victoryModal').isVisible());
  await click('restartGameBtn');
  assert.equal(await read('attemptCount'), '0');
  await fitsScreen();
  assert.deepEqual(errors, []);
  console.log('Practice search, confirmation, history, win and restart passed.');
} finally {
  await browser.close();
  await server?.close();
}
