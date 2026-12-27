import './style.css';
import { monsterCards as allCards, dataGeneratedAt } from './cards_data.js';
import { renderCardSummary, getAnswerKey, getValidLevels, translateAttribute, translateFrame, translateRace, getTargetRulesLevel, filterCandidatesByHints, escapeHTML, formatStat } from './utils.js';
import { ATTRIBUTE_ORDER, FRAME_ORDER, RACE_ORDER, initializeI18n, localizeCardName, populateLocalizedSelect, t } from './i18n.js';
import { initializeTheme } from './theme.js';
import './card-images.js';
import { bindCardSearch, searchCards } from './card-search.js';

import { nextAction, matchChances, previewFollowUps, RECOMMENDATION_LIMIT } from './strategy.js';
import { chooseCriteria } from './solver.js';
import { challengeBudget } from './campaign.js';
import { renderDataStatus } from './data-status.js';
import { formatHintAdvice, finishPercent } from './hint-advice.js';
import { getFrameInput } from './frame-result.js';
import { addJudgmentReveals, getPublicLevelOptions, budget, consumeAttempt, createBatchId, recordDirectHints, nextChallenge, parseStatInput, removeInputBatch, saveSession, restoreSession, hasSolvedGuess } from './session.js';


// State
let candidates = [];
let hints = []; // Array of { type: 'guess'|'direct', stat, isCorrect, value, cardName }
let selectedCard = null;
let framePendulum = false;
let frameKindChoice = null;
let levelChoice = null;
let calculatedResults = null;
let ranked = null;
let answerCount = 0;
let activeCriteria = 'entropy';
let manualCriteria = false;
let calculating = false;
let previousSearch = null;
let progress = null;
let solverWorker = null;
let calculationId = 0;
const CANDIDATE_PAGE_SIZE = 60;
let candidateLimit = CANDIDATE_PAGE_SIZE;

// DOM Elements
const searchInput = document.getElementById('cardSearch');
const searchDropdown = document.getElementById('searchDropdown');
const selectedCardContainer = document.getElementById('selectedCardContainer');
const selectedCardImg = document.getElementById('selectedCardImg');
const infoName = document.getElementById('infoName');
const infoDetails = document.getElementById('infoDetails');
const statusToggles = () => document.querySelectorAll('.status-toggles .btn-toggle');
const applyGuessBtn = document.getElementById('applyGuessBtn');
const judgmentProgress = document.getElementById('judgmentProgress');

const candidatesCount = document.getElementById('candidatesCount');
const visibleCandidatesCount = document.getElementById('visibleCandidatesCount');
const candidateList = document.getElementById('candidateList');
const candidateSearch = document.getElementById('candidateSearch');
const showMoreCandidates = document.getElementById('showMoreCandidates');
const moveDetails = document.getElementById('moveDetails');
const compareAll = document.getElementById('compareAll');
const nextMove = document.getElementById('nextMove');
const cardsById = new Map(allCards.map(card => [card.id, card]));
const answerKeys = new Map(allCards.map(card => [card.id, getAnswerKey(card)]));
const appliedHintsContainer = document.getElementById('appliedHintsContainer');
const appliedHintsList = document.getElementById('appliedHintsList');
const resetBtn = document.getElementById('resetBtn');
const undoHintBtn = document.getElementById('undoHintBtn');
const calcRecBtn = document.getElementById('calcRecBtn');
const searchProgress = document.getElementById('searchProgress');
const searchWork = document.getElementById('searchWork');
const searchStage = document.getElementById('searchStage');
const recContainer = document.getElementById('recContainer');
const snipeList = document.getElementById('snipeList');
const scoutList = document.getElementById('scoutList');

const strategyMsg = document.getElementById('strategyMsg');
const totalAttemptsLeft = document.getElementById('totalAttemptsLeft');
const problemsLeft = document.getElementById('problemsLeft');
const hintsLeft = document.getElementById('hintsLeft');
const recCriteriaGroup = document.getElementById('recCriteriaGroup');
const criteriaDesc = document.getElementById('criteriaDesc');

// Direct Hint Elements
const directAttribute = document.getElementById('directAttribute');
const directFrame = document.getElementById('directFrame');
const directLevel = document.getElementById('directLevel');
const directRace = document.getElementById('directRace');
const directAtk = document.getElementById('directAtk');
const directDef = document.getElementById('directDef');
const directDefNone = document.getElementById('directDefNone');
const applyDirectHintBtn = document.getElementById('applyDirectHintBtn');

function populateInputs() {
  populateLocalizedSelect(directFrame, FRAME_ORDER, 'frames');
  populateLocalizedSelect(directAttribute, ATTRIBUTE_ORDER, 'attributes');
  populateLocalizedSelect(directRace, RACE_ORDER, 'races');
}

initializeI18n(() => {
  refreshTheme();
  renderDataStatus(dataGeneratedAt);
  populateInputs();
  updateUI();
  cardSearch.refresh();
  if (selectedCard) {
    renderSelectedCard(selectedCard);
    refreshMatchedInputs();
  }
  showInputMessage('');
  document.getElementById('sessionStatus').textContent = t(sessionMessage, sessionValues);
  calcRecBtn.textContent = t(calculating ? 'main.calculating' : 'main.calculate');
  if (calculating) renderProgress(progress);
  updateHintStrategy();
});
const refreshTheme = initializeTheme();
let sessionMessage = 'dynamic.sessionSaved';
let sessionValues = {};

function initGameData() {
  renderDataStatus(dataGeneratedAt);
  populateInputs();

  allCards.forEach(card => {
    card.validLevels = getValidLevels(card);
  });

  let saved = null;

  try { saved = restoreSession(localStorage, allCards); } catch { /* Storage can be disabled by the browser. */ }
  if (saved) {
    hints = saved.hints;
    totalAttemptsLeft.value = saved.attempts;
    hintsLeft.value = saved.remainingHints;
    problemsLeft.value = saved.problems;
  }
  applyFilters();
  if (saved && sessionMessage === 'dynamic.sessionSaved') {
    sessionMessage = saved.skippedGuesses ? 'dynamic.sessionSkipped'
      : saved.migrated ? 'dynamic.sessionMigrated' : 'dynamic.sessionRestored';
    sessionValues = { count: saved.skippedGuesses };
    const message = t(sessionMessage, sessionValues);
    document.getElementById('sessionStatus').textContent = message;
    if (saved.migrated) showInputMessage(message);
  }
}

function updateUI() {
  candidatesCount.textContent = t('common.countOfTotal', { count: candidates.length, total: allCards.length });
  document.getElementById('databaseScopeText').textContent = t('dynamic.databaseScope', { count: allCards.length, answers: answerCount });
  renderCandidatePage();
  renderKnownStats();
  
  if (hints.length > 0) {
    appliedHintsContainer.classList.remove('hidden');
    renderHints();
  } else {
    appliedHintsContainer.classList.add('hidden');
  }
}

function createCardButton(card) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'card-item animate-fade-in';
  button.dataset.cardId = card.id;
  button.addEventListener('click', () => selectCard(card));
  return button;
}

function renderKnownStats() {
  document.getElementById('knownStats').innerHTML = ['frameType', 'attribute', 'level', 'race', 'atk', 'def'].map(stat => {
    let known = hints.find(hint => hint.type === 'direct' && hint.stat === stat && hint.isCorrect
      && (stat !== 'frameType' || hint.value !== 'pendulum'))
      || hints.find(hint => hint.type === 'direct' && hint.stat === stat && hint.isCorrect)
      || hints.find(hint => hint.stat === stat && hint.isCorrect);
    if (known?.type === 'guess' && ['frameType', 'level'].includes(stat)) {
      const values = stat === 'level' ? getPublicLevelOptions(candidates, [])
        : [...new Set(candidates.map(card => card.frameType))];
      known = values.length === 1 ? { value: values[0] } : null;
    }
    return `<div class="known-stat${known ? ' is-known' : ''}"><span>${getStatName(stat)}</span><strong>${known ? escapeHTML(getTranslatedValue(stat, known.value)) : t('common.hidden')}</strong></div>`;
  }).join('');
}

function renderCandidateList(list, container) {
  list.forEach(card => {
    const div = createCardButton(card);
    const imgUrl = escapeHTML(card.image_url || '');
    const displayName = localizeCardName(card);

    div.innerHTML = `
      <img src="${imgUrl}" alt="" loading="lazy">
      <span class="card-item-title" title="${escapeHTML(displayName)}">${escapeHTML(displayName)}</span>
      ${renderCardSummary(card)}
    `;
    container.appendChild(div);
  });
}

function getStatName(stat) {
  return t(`stats.${stat}`);
}

function getTranslatedValue(stat, value) {
  if (stat === 'def' && value === null) return t('common.none');
  if (value === -1) return '?';
  if (value === null || value === undefined) return '?';
  if (Array.isArray(value)) {
    return value.map(val => {
      if (stat === 'frameType') return translateFrame(val);
      if (stat === 'attribute') return translateAttribute(val);
      if (stat === 'race') return translateRace(val);
      return val;
    }).join('/');
  }
  if (stat === 'frameType') return translateFrame(value);
  if (stat === 'attribute') return translateAttribute(value);
  if (stat === 'race') return translateRace(value);
  return value;
}

function showInputMessage(message) {
  const notice = document.getElementById('inputNotice');
  notice.textContent = message;
  notice.hidden = !message;
  if (message) notice.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function showJudgmentMessage(message) {
  const notice = document.getElementById('judgmentNotice');
  if (notice.textContent !== message) notice.textContent = message;
  notice.hidden = !message;
}

function persistSession() {
  try {
    const ok = saveSession(localStorage, { hints, attempts: budget(totalAttemptsLeft.value), remainingHints: budget(hintsLeft.value), problems: budget(problemsLeft.value, 1) });
    sessionMessage = ok ? 'dynamic.sessionSaved' : 'dynamic.sessionSaveFailed';
  } catch { sessionMessage = 'dynamic.sessionUnavailable'; }
  document.getElementById('sessionStatus').textContent = t(sessionMessage);
}

function deleteHintItem(index) {
  const hint = hints[index];
  if (!hint) return;
  const removed = removeInputBatch(hints, hint.batchId);
  hints = removed.hints;
  totalAttemptsLeft.value = budget(budget(totalAttemptsLeft.value) + removed.attemptsRefund);
  hintsLeft.value = budget(budget(hintsLeft.value) + removed.hintsRefund);
  applyFilters();
}

function undoLastInput() { if (hints.length) deleteHintItem(hints.length - 1); }

function renderCandidatePage(append = false) {
  const list = searchCards(candidates, candidateSearch.value);
  const shown = Math.min(list.length, candidateLimit);
  visibleCandidatesCount.textContent = t('main.visibleCount', { count: shown, total: list.length });
  if (!append) candidateList.replaceChildren();
  const start = candidateList.childElementCount;
  renderCandidateList(list.slice(start, shown), candidateList);
  showMoreCandidates.hidden = shown >= list.length;
  showMoreCandidates.textContent = t('main.showMore', { count: Math.min(CANDIDATE_PAGE_SIZE, list.length - shown) });
  if (append) candidateList.children[start]?.focus();
  const notice = document.getElementById('candidateNotice');
  notice.hidden = list.length > 0;
  notice.textContent = list.length ? '' : t(candidates.length ? 'dynamic.nameNotFound' : 'dynamic.noCandidates');
}

function renderHints() {
  appliedHintsList.innerHTML = '';
  const batches = new Map();
  hints.forEach((hint, index) => {
    if (hint.inferred || hint.supplemental) return;
    if (!batches.has(hint.batchId)) batches.set(hint.batchId, []);
    batches.get(hint.batchId).push({ hint, index });
  });
  for (const entries of batches.values()) {
    const { hint, index } = entries[0];
    const li = document.createElement('li');
    li.className = 'history-batch';
    const guessedCard = cardsById.get(hint.cardId);
    const title = hint.type === 'guess' ? (guessedCard ? localizeCardName(guessedCard) : hint.cardName)
      : t(hint.hintKind === 'bonus' ? 'dynamic.bonusHint'
        : hint.hintKind === 'refinement' && entries.length === 1 ? 'dynamic.frameRefined' : 'dynamic.confirmedHint');
    const cost = entries.reduce((sum, entry) => sum + (entry.hint.hintCost || 0), 0);
    li.innerHTML = `<div class="history-batch-heading"><strong>${escapeHTML(title)}</strong>${hint.type === 'direct' ? `<span class="history-cost">${t('dynamic.hintCost', { count: cost })}</span>` : ''}</div>
      <div class="history-stats">${entries.map(({ hint: entry }) => {
        const isPublicValue = entry.type === 'guess' && entry.isCorrect && ['frameType', 'level'].includes(entry.stat);
        const publicValue = isPublicValue && hints.find(item => item.type === 'direct' && item.isCorrect
          && item.stat === entry.stat && (entry.stat !== 'frameType' || item.value !== 'pendulum'));
        const value = isPublicValue ? publicValue?.value : entry.value;
        return `<span class="history-stat ${entry.isCorrect ? 'res-correct' : 'res-wrong'}"><span>${getStatName(entry.stat)}</span><strong>${escapeHTML(getTranslatedValue(entry.stat, value))}</strong>${entry.type === 'guess' ? `<b>${entry.isCorrect ? 'O' : 'X'}</b>` : ''}</span>`;
      }).join('')}</div>`;
    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'btn-delete-hint';
    deleteBtn.textContent = t(hint.type === 'guess' ? 'dynamic.cancelGuess' : 'dynamic.cancelInput');
    deleteBtn.onclick = () => deleteHintItem(index);
    li.querySelector('.history-batch-heading').appendChild(deleteBtn);
    appliedHintsList.appendChild(li);
  }
}

// ------------------------------------------------------------------
// DIRECT HINT LOGIC
// ------------------------------------------------------------------
function applyDirectHints(bonus = false) {
  if (!allCards.length) return;
  const fields = [['frameType', directFrame], ['attribute', directAttribute], ['level', directLevel], ['race', directRace], ['atk', directAtk], ['def', directDef]];
  const batchId = createBatchId('direct');
  const additions = [];
  try {
    for (const [stat, input] of fields) {
      const value = stat === 'def' && directDefNone.checked ? null : parseStatInput(input.value, stat);
      if (value === undefined) continue;
      const existing = hints.find(hint => hint.type === 'direct' && hint.stat === stat
        && !(stat === 'frameType' && hint.value === 'pendulum' && value !== 'pendulum'));
      if (existing) {
        if (existing.value !== value) throw new Error(t('dynamic.statConflict', { stat: getStatName(stat) }));
        continue;
      }
      const revealedJudgment = ['frameType', 'level'].includes(stat) ? hints.find(hint => hint.type === 'guess' && hint.stat === stat
        && hint.isCorrect) : null;
      if (revealedJudgment && value !== 'pendulum') {
        additions.push({ type: 'direct', stat, value, isCorrect: true, isExact: true,
          batchId: revealedJudgment.batchId, source: 'judgment', supplemental: true, hintCost: 0 });
        continue;
      }
      if (hints.some(hint => hint.type === 'guess' && hint.stat === stat && hint.isCorrect
        && hint.value === value)) continue;
      additions.push({ type: 'direct', stat, value, isCorrect: true, isExact: true, batchId });
    }
    if (!additions.length) {
      showInputMessage(t('dynamic.alreadyApplied'));
      return;
    }
    if (!filterCandidatesByHints(candidates, additions).length) {
      showInputMessage(t('dynamic.directConflict'));
      return;
    }
    const recorded = recordDirectHints(hints, additions, hintsLeft.value, { bonus });
    hints.push(...recorded.hints);
    hintsLeft.value = recorded.remaining;
    fields.forEach(([, input]) => { input.value = ''; });
    directDefNone.checked = false; directDef.disabled = false;
    applyFilters();
  } catch (error) { showInputMessage(error.message); }
}
applyDirectHintBtn.addEventListener('click', () => applyDirectHints());
document.getElementById('applyBonusHintBtn').addEventListener('click', () => applyDirectHints(true));

if (directDefNone) {
  directDefNone.addEventListener('change', (e) => {
    if (e.target.checked) {
      directDef.value = "";
      directDef.disabled = true;
    } else {
      directDef.disabled = false;
    }
  });
}

// ------------------------------------------------------------------
// SEARCH & SELECT (GUESS INPUT)
// ------------------------------------------------------------------
const cardSearch = bindCardSearch({ input: searchInput, list: searchDropdown, cards: allCards,
  onSelect: selectCard, prefix: 'search', limit: 20 });

function selectCard(card) {
  showInputMessage('');

  selectedCard = card;
  framePendulum = false;
  frameKindChoice = null;
  levelChoice = null;
  selectedCardContainer.classList.remove('hidden');
  renderSelectedCard(card);
  statusToggles().forEach(btn => {
    btn.classList.remove('active');
    btn.dataset.selected = "false";
    btn.setAttribute('aria-pressed', 'false');
  });
  refreshMatchedInputs();

  // Scroll to input section when selecting a card
  const target = document.getElementById('guessResultSection');
  if (target) {
    setTimeout(() => {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 100);
  }
}

function renderSelectedCard(card) {
  selectedCardImg.src = card.image_url || '';
  selectedCardImg.alt = localizeCardName(card);
  infoName.textContent = localizeCardName(card);

  const levelLabel = card.frameType === 'link' ? 'Lnk' : (card.frameType.startsWith('xyz') ? 'Rk' : 'Lv');
  const lvText = getTargetRulesLevel(card) != null ? `${levelLabel}.${getTargetRulesLevel(card)}` : '';
  const atkText = formatStat(card.atk);
  const defText = formatStat(card.def);
  
  const frameText = translateFrame(card.frameType) || '';
  const attrText = translateAttribute(card.attribute) || '';
  const raceText = translateRace(card.race) || '';
  
  infoDetails.innerHTML = `
    <div class="candidate-stats" style="margin-top: 0.35rem; text-align: left; align-items: flex-start; gap: 0.35rem;">
      <div style="display: flex; gap: 0.35rem; flex-wrap: wrap;">
        <span class="stat-badge frame-${card.frameType.toLowerCase().replace('_pendulum', '')}" style="font-size: 0.72rem; padding: 0.15rem 0.45rem;">${escapeHTML(frameText)}</span>
        ${attrText ? `<span class="stat-badge attr" style="font-size: 0.72rem; padding: 0.15rem 0.45rem;">${escapeHTML(attrText)}</span>` : ''}
        ${lvText ? `<span class="stat-badge level" style="font-size: 0.72rem; padding: 0.15rem 0.45rem;">${lvText}</span>` : ''}
      </div>
      <div style="display: flex; gap: 0.45rem; align-items: center; flex-wrap: wrap; margin-top: 0.1rem;">
        ${raceText ? `<span class="stat-badge race" style="font-size: 0.72rem; padding: 0.15rem 0.45rem;">${escapeHTML(raceText)}</span>` : ''}
        <span class="candidate-stats-atkdef" style="font-size: 0.75rem; color: var(--accent-gold); font-weight: 600; text-align: left; margin-left: 0.1rem;">⚔️ ${atkText} / 🛡️ ${defText}</span>
      </div>
    </div>
  `;
  
}

document.querySelector('.status-toggles').addEventListener('click', event => {
    const btn = event.target.closest('.btn-toggle');
    if (!btn || btn.disabled) return;
    const parent = btn.parentElement;
    parent.querySelectorAll('.btn-toggle').forEach(b => {
      b.classList.remove('active');
      b.dataset.selected = "false";
      b.setAttribute('aria-pressed', 'false');
    });
    btn.classList.add('active');
    btn.dataset.selected = "true";
    btn.setAttribute('aria-pressed', 'true');
    if (btn.dataset.pendulum !== undefined) {
      const next = btn.dataset.pendulum === 'true';
      if (next !== framePendulum) frameKindChoice = null;
      framePendulum = next;
    } else if (btn.closest('.status-row')?.dataset.stat === 'frameType' && btn.dataset.val === 'wrong') {
      framePendulum = false;
      frameKindChoice = null;
    }
    refreshMatchedInputs();
});

document.getElementById('frameKind').addEventListener('change', event => {
  frameKindChoice = event.target.value || null;
  refreshMatchedInputs();
});

const publicLevel = document.getElementById('publicLevel');
publicLevel.addEventListener('change', () => {
  levelChoice = publicLevel.value === '' ? null : Number(publicLevel.value);
  refreshMatchedInputs();
});

function readJudgments() {
  return [...document.querySelectorAll('.status-row')].flatMap(row => {
    const active = row.querySelector('.btn-toggle.active');
    const stat = row.dataset.stat;
    if (!active) return [];
    return [{ type: 'guess', stat, isCorrect: active.dataset.val === 'correct',
      value: stat === 'level' ? selectedCard.validLevels : selectedCard[stat] }];
  });
}

function refreshFrameResults(judgments) {
  const other = judgments.filter(row => row.stat !== 'frameType');
  const frame = judgments.find(row => row.stat === 'frameType');
  const judgment = frame ? (frame.isCorrect ? 'correct' : 'wrong') : null;
  const knownFrame = hints.find(hint => hint.type === 'direct' && hint.stat === 'frameType'
    && hint.isCorrect && hint.value !== 'pendulum')?.value;
  const result = getFrameInput(candidates, selectedCard, {
    judgment, pendulum: framePendulum, frame: frameKindChoice, knownFrame, otherJudgments: other
  });
  document.getElementById('frameDetails').classList.toggle('hidden', !result.showPendulum);
  document.querySelectorAll('#framePendulumChoices .btn-toggle').forEach(button => {
    const active = (button.dataset.pendulum === 'true') === framePendulum;
    button.classList.toggle('active', active);
    button.dataset.selected = String(active);
    button.setAttribute('aria-pressed', String(active));
  });
  document.getElementById('frameKindRow').classList.toggle('hidden', !result.showKinds);
  const select = document.getElementById('frameKind');
  select.innerHTML = `<option value="">${escapeHTML(t('main.selectFrame'))}</option>`
    + result.frames.map(value => `<option value="${escapeHTML(value)}">${escapeHTML(translateFrame(value))}</option>`).join('');
  select.value = result.showKinds && result.frames.includes(result.result) ? result.result : '';
  const note = document.getElementById('frameResultNote');
  note.classList.toggle('hidden', !result.showPendulum || result.conflict);
  note.textContent = t(result.automaticKind ? 'dynamic.frameKindAutomatic'
      : result.showKinds ? 'main.selectFrame' : 'main.frameResultHelp');
  return result;
}

function refreshMatchedInputs() {
  if (!selectedCard) return;
  const judgments = readJudgments();
  const frame = refreshFrameResults(judgments);
  const revealed = frame.ready && frame.result !== 'wrong' ? { frameType: frame.result } : {};
  const levelMatched = judgments.some(row => row.stat === 'level' && row.isCorrect);
  const needsLevel = judgments.length === 6 && frame.ready && levelMatched;
  const levelConstraints = revealed.frameType
    ? [...judgments, { type: 'direct', stat: 'frameType', isCorrect: true, value: revealed.frameType }]
    : judgments;
  const levels = needsLevel ? getPublicLevelOptions(candidates, levelConstraints) : [];
  const askLevel = levels.length > 1;
  document.getElementById('publicLevelRow').classList.toggle('hidden', !askLevel);
  if (!askLevel || !levels.includes(levelChoice)) levelChoice = null;
  if (askLevel) {
    publicLevel.replaceChildren(new Option(t('main.selectPublicLevel'), ''), ...levels.map(value => new Option(value, value)));
    publicLevel.value = levelChoice ?? '';
  }
  const level = levels.length === 1 ? levels[0] : askLevel ? levelChoice : null;
  if (level !== null) revealed.level = level;
  const ready = judgments.length === 6 && frame.ready && (!levelMatched || level !== null);
  judgmentProgress.textContent = `${judgments.length} / 6`;
  applyGuessBtn.disabled = !ready;
  showJudgmentMessage(frame.conflict ? t('dynamic.frameConflict') : '');
  return { ready, judgments, revealed };
}

applyGuessBtn.addEventListener('click', () => {
  if (!selectedCard) return;
  if (hints.some(hint => hint.type === 'guess' && hint.cardId === selectedCard.id)) {
    showJudgmentMessage(t('dynamic.duplicateGuess'));
    return;
  }
  const input = refreshMatchedInputs();
  if (!input.ready) return;
  const batchId = createBatchId('guess');
  const newHints = input.judgments.map(judgment => ({
    ...judgment, cardName: selectedCard.name, cardId: selectedCard.id, batchId
  }));
  const completedHints = addJudgmentReveals(newHints, input.revealed);
  const provisionalCandidates = filterCandidatesByHints(candidates, completedHints);
  if (!provisionalCandidates.length) {
    showJudgmentMessage(t('dynamic.impossibleFeedback'));
    return;
  }
  const attempt = consumeAttempt(totalAttemptsLeft.value);
  newHints[0].attemptCost = attempt.cost;
  totalAttemptsLeft.value = attempt.remaining;
  
  hints = [...hints, ...completedHints];
  selectedCardContainer.classList.add('hidden');
  selectedCard = null;
  applyFilters();

  // Scroll to recommendations section after submitting judgment
  const target = document.getElementById('recommendationsSection');
  if (target) {
    setTimeout(() => {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 150);
  }
});

// ------------------------------------------------------------------
// FILTERING
// ------------------------------------------------------------------
function applyFilters() {
  showInputMessage('');
  candidates = filterCandidatesByHints(allCards, hints);
  answerCount = new Set(candidates.map(card => answerKeys.get(card.id))).size;
  candidateLimit = CANDIDATE_PAGE_SIZE;
  cancelCalculation();
  calculatedResults = null;
  ranked = null;
  manualCriteria = false;
  updateUI();
  recContainer.classList.add('hidden');
  snipeList.innerHTML = '';
  scoutList.innerHTML = '';
  strategyMsg.classList.remove('guaranteed-result');
  persistSession();
  updateHintStrategy(true);
  if (selectedCard) refreshMatchedInputs();
}

function resetChallenge(preserveResources = false) {
  const resources = preserveResources ? nextChallenge({ attempts: totalAttemptsLeft.value, remainingHints: hintsLeft.value, problems: problemsLeft.value }) : { attempts: 4, remainingHints: 1, problems: 1 };
  hints = [];
  candidates = [...allCards];
  calculatedResults = null;
  recContainer.classList.add('hidden');
  snipeList.innerHTML = '';
  scoutList.innerHTML = '';
  
  // Reset direct inputs (Mode 1)
  if (directAttribute) directAttribute.value = "";
  if (directFrame) directFrame.value = "";
  if (directLevel) directLevel.value = "";
  if (directRace) directRace.value = "";
  if (directAtk) directAtk.value = "";
  if (directDefNone) directDefNone.checked = false;
  if (directDef) {
    directDef.disabled = false;
    directDef.value = "";
  }
  
  // Reset search & selectedCard (Mode 2)
  searchInput.value = '';
  cardSearch.close();
  selectedCard = null;
  framePendulum = false;
  frameKindChoice = null;
  levelChoice = null;
  if (selectedCardContainer) selectedCardContainer.classList.add('hidden');
  
  // Reset toggles (Mode 2)
  statusToggles().forEach(btn => {
    btn.classList.remove('active');
    btn.dataset.selected = "false";
    btn.setAttribute('aria-pressed', 'false');
  });
  judgmentProgress.textContent = '0 / 6';
  applyGuessBtn.disabled = true;
  document.getElementById('frameDetails').classList.add('hidden');
  document.getElementById('frameKindRow').classList.add('hidden');
  document.getElementById('frameKind').innerHTML = '';
  document.getElementById('publicLevelRow').classList.add('hidden');
  document.getElementById('frameResultNote').classList.add('hidden');
  document.getElementById('frameResultNote').textContent = '';
  showJudgmentMessage('');
  
  // Reset numeric settings (0. 남은 횟수 설정)
  hintsLeft.value = resources.remainingHints;
  totalAttemptsLeft.value = resources.attempts;
  problemsLeft.value = resources.problems;
  
  document.getElementById('candidateSearch').value = '';
  applyFilters();
}
resetBtn.addEventListener('click', () => resetChallenge());
document.getElementById('nextChallengeBtn').addEventListener('click', () => resetChallenge(true));

if (undoHintBtn) {
  undoHintBtn.addEventListener('click', undoLastInput);
}

function updateCriteriaUI(attempts) {
  recCriteriaGroup.querySelector('[data-criteria="plan"]').hidden = !calculatedResults?.planning;
  const afterHint = recCriteriaGroup.querySelector('[data-criteria="afterHint"]');
  afterHint.hidden = !calculatedResults?.canPlanHint;
  const two = recCriteriaGroup.querySelector('[data-criteria="twoShot"]');
  two.disabled = attempts < 2 || !calculatedResults?.twoTurnExact;
  two.title = attempts < 2 ? t('dynamic.needTwoAttempts') : two.disabled ? t('dynamic.criteriaPending') : '';
  const horizon = recCriteriaGroup.querySelector('[data-criteria="horizon"]');
  horizon.disabled = !(calculatedResults?.horizonDepth >= 3);
  horizon.textContent = horizon.disabled ? t('criteria.horizon')
    : t('criteria.noHintHorizon', { count: calculatedResults.horizonDepth });
  horizon.title = !calculatedResults ? t('dynamic.criteriaPending') : horizon.disabled ? t('dynamic.horizonLimit') : '';
  for (const button of recCriteriaGroup.querySelectorAll('[data-criteria]')) {
    const active = button.dataset.criteria === activeCriteria && (!calculating || manualCriteria);
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  criteriaDesc.hidden = calculating && !manualCriteria;
  const description = activeCriteria === 'plan' && ranked?.best?.plan?.urgent ? 'planUrgent' : activeCriteria;
  criteriaDesc.innerHTML = `<strong>${t('criteria.' + activeCriteria)}</strong> · ${t('criteriaDesc.' + description)}`;
}

function getRecommendationLimit(container) {
  // Both lists use the same responsive grid. Keep its reserved columns even
  // when fewer recommendations exist, so individual cards retain their width.
  const columns = getComputedStyle(container).gridTemplateColumns;
  if (!columns || columns === 'none') return 1;
  return Math.max(1, Math.min(RECOMMENDATION_LIMIT, columns.split(/\s+/).filter(Boolean).length));
}

function renderRecommendationList(list, container) {
  container.innerHTML = '';
  const visibleCount = Math.min(getRecommendationLimit(container), list.length);
  list.slice(0, visibleCount).forEach(item => {
    const card = item.card;
    const div = createCardButton(card);
    const imgUrl = escapeHTML(card.image_url || '');
    const displayName = localizeCardName(card);

    const entropyText = `${t('dynamic.info')}: ${item.entropy.toFixed(2)} Bits`;
    const expectedText = `${t('dynamic.average')}: ${t('common.cardCount', { count: item.expectedRemaining.toFixed(1) })}`;
    const minimaxText = `${t('dynamic.worst')}: ${t('common.cardCount', { count: item.minimax })}`;
    const oneShotText = `${t('dynamic.immediateWin')}: ${(item.oneShotProb * 100).toFixed(2)}%`;
    const twoShotText = item.twoShotProb === null ? '' : `${t('dynamic.twoWin')}: ${(item.twoShotProb * 100).toFixed(2)}%`;
    const horizonText = item.horizonProb == null ? t('dynamic.notEvaluated')
      : `${t('dynamic.horizonWin', { count: calculatedResults.horizonDepth })}: ${(item.horizonProb * 100).toFixed(2)}%${calculatedResults.horizonExact ? '' : ` (${t('dynamic.estimate')})`}`;
    const hintText = item.hintTiming && t('dynamic.afterHintWin', {
      chance: (100 * item.hintTiming.waitProb).toFixed(2) + '%',
      estimate: item.hintTiming.exact ? '' : ` (${t('dynamic.estimate')})`
    });
    const planText = item.plan && t('dynamic.planWin', {
      count: calculatedResults.horizonDepth, chance: finishPercent(item.plan.prob),
      estimate: calculatedResults.planning.exact ? '' : ` (${t('dynamic.estimate')})`
    });
    const primaryText = activeCriteria === 'plan' ? planText : activeCriteria === 'entropy' ? entropyText
      : activeCriteria === 'minimax' ? minimaxText
        : activeCriteria === 'oneShot' ? oneShotText
          : activeCriteria === 'twoShot' ? twoShotText : activeCriteria === 'afterHint' ? hintText
            : activeCriteria === 'horizon' ? horizonText : expectedText;
    const secondaryText = activeCriteria === 'plan' ? t('dynamic.planSpend', {
      attempts: item.plan.attempts.toFixed(2), hints: item.plan.hints.toFixed(2)
    }) : activeCriteria === 'oneShot'
      ? expectedText
      : item.oneShotProb > 0 ? oneShotText : '';
    const count = item.winningCount || item.equivalentChoices;
    const equivalentHTML = count > 1
      ? `<span class="card-item-stats recommendation-equivalent">${t(item.winningCount
        ? 'dynamic.equivalentAnswers' : 'dynamic.equivalent', { count })}</span>` : '';
    const secondaryHTML = secondaryText && secondaryText !== primaryText
      ? `<span class="recommendation-secondary">${secondaryText}</span>` : '';
    
    div.innerHTML = `
      <img src="${imgUrl}" alt="" loading="lazy">
      <span class="card-item-title" title="${escapeHTML(displayName)}">${escapeHTML(displayName)}</span>
      ${renderCardSummary(card)}
      <span class="recommendation-primary">${primaryText}</span>
      ${activeCriteria === 'oneShot' ? equivalentHTML + secondaryHTML : secondaryHTML + equivalentHTML}
    `;
    container.appendChild(div);
  });
}

function renderRecommendations() {
  recContainer.classList.toggle('hidden', !ranked);
  if (!ranked) return;
  document.getElementById('scoutSection').hidden = !ranked.scouts.length;
  renderRecommendationList(ranked.snipes, snipeList);
  renderRecommendationList(ranked.scouts, scoutList);
}

function renderMoveDetails() {
  const best = ranked?.best;
  moveDetails.hidden = !best || candidates.length < 2 || ranked.guaranteed;
  nextMove.hidden = moveDetails.hidden || ranked.final;
  if (moveDetails.hidden) {
    document.getElementById('followUps').replaceChildren();
    return;
  }
  document.getElementById('moveSummary').textContent = t('main.moveSummary', {
    total: candidates.length, wins: best.winningCount, outcomes: best.outcomeCount,
    mean: best.expectedRemaining.toFixed(1), worst: best.minimax
  }) + ' ' + t('main.moveSummaryNote');
  const { searchCounts, horizonDepth, planning, horizonExact } = calculatedResults;
  const limited = activeCriteria === 'plan' || activeCriteria === 'horizon';
  const exact = activeCriteria === 'plan' ? planning.exact : activeCriteria !== 'horizon' || horizonExact;
  const count = limited ? searchCounts[activeCriteria] : searchCounts.total;
  const depth = limited ? horizonDepth : ['twoShot', 'afterHint'].includes(activeCriteria) ? 2 : 1;
  const summary = depth === 1 ? 'main.searchOne' : exact ? 'main.searchAll'
    : count === searchCounts.total ? 'main.searchReplies' : 'main.searchEstimate';
  document.getElementById('searchSummary').textContent = t(summary, {
    count, total: searchCounts.total, depth
  });
  document.getElementById('expandSearch').hidden = count === searchCounts.total;
  if (activeCriteria === 'horizon') {
    document.getElementById('moveSummary').textContent += ' ' + t('main.expectedAttempts', {
      count: calculatedResults.horizonDepth, attempts: best.horizonExpectedAttempts.toFixed(2)
    });
  }
  document.getElementById('nextMoveNote').textContent = t(activeCriteria === 'afterHint'
    ? 'main.afterHintNote' : 'main.nextMoveNote');
  const rows = matchChances(best.card, candidates, calculatedResults.hint?.outcomes || []);
  document.getElementById('moveTable').hidden = !rows.length;
  document.getElementById('matchChances').innerHTML = rows.map(({ stat, chance, expectedRemaining }) => `
    <tr><th scope="row">${t('stats.' + stat)}</th>
      <td><meter min="0" max="1" value="${chance}" aria-hidden="true"></meter>${(chance * 100).toFixed(1)}%</td>
      <td>${t('common.cardCount', { count: expectedRemaining.toFixed(1) })}</td></tr>`).join('');
  renderFollowUps();
}

function renderFollowUps() {
  if (!nextMove.open || nextMove.hidden || !moveDetails.open) return;
  const submitted = new Set(hints.filter(hint => hint.type === 'guess').map(hint => hint.cardId));
  const unknown = activeCriteria === 'afterHint' ? calculatedResults.hint.outcomes.map(option => option.stat) : [];
  const branches = previewFollowUps(ranked.best.card, candidates, allCards.filter(card => !submitted.has(card.id)), unknown);
  const list = document.getElementById('followUps');
  list.innerHTML = branches.map(({ matches, revealed, card, count, wins, withHint }) => {
    const hits = ['frameType', 'attribute', 'level', 'race', 'atk', 'def'].filter(stat => matches[stat])
      .map(stat => ['frameType', 'level'].includes(stat)
        ? `${getStatName(stat)} ${getTranslatedValue(stat, revealed[stat])}` : getStatName(stat));
    const pick = card ? localizeCardName(card) : t('main.nextUnavailable');
    const advice = withHint ? t('main.hintBranch', { chance: (100 * withHint).toFixed(2) + '%' }) : t('main.keepHint');
    return `<tr><th scope="row">${escapeHTML(hits.join(' · ') || t('main.allWrong'))}</th>
      <td>${count}</td><td>${escapeHTML(pick)} <strong>${(100 * wins / count).toFixed(2)}%</strong>
        ${unknown.length ? `<span class="hint-choice">${escapeHTML(advice)}</span>` : ''}</td></tr>`;
  }).join('');
  list.closest('.follow-ups').scrollTop = 0;
}
nextMove.addEventListener('toggle', renderFollowUps);
moveDetails.addEventListener('toggle', renderFollowUps);

let recommendationResizeFrame = 0;
const recommendationWidths = new WeakMap();
const handleRecommendationResize = entries => {
  if (!calculatedResults || recContainer.classList.contains('hidden')) return;
  let changed = false;
  for (const { target, contentRect } of entries) {
    if (recommendationWidths.get(target) !== contentRect.width) {
      recommendationWidths.set(target, contentRect.width);
      changed = true;
    }
  }
  if (!changed) return;
  cancelAnimationFrame(recommendationResizeFrame);
  recommendationResizeFrame = requestAnimationFrame(renderRecommendations);
};
if ('ResizeObserver' in window) {
  const recommendationResizeObserver = new ResizeObserver(handleRecommendationResize);
  recommendationResizeObserver.observe(snipeList);
  recommendationResizeObserver.observe(scoutList);
} else {
  window.addEventListener('resize', () => handleRecommendationResize([
    { target: snipeList, contentRect: snipeList.getBoundingClientRect() },
    { target: scoutList, contentRect: scoutList.getBoundingClientRect() }
  ]));
}

recCriteriaGroup.addEventListener('click', (e) => {
  const btn = e.target.closest('.btn-toggle');
  if (btn) {
    if (btn.disabled) return;
    manualCriteria = true;
    activeCriteria = btn.dataset.criteria;
    updateHintStrategy();
  }
});

// ------------------------------------------------------------------
// RECOMMENDATION SOLVER
// ------------------------------------------------------------------
function renderProgress(value) {
  progress = value;
  searchProgress.hidden = !calculating;
  searchStage.textContent = value ? t('progress.' + value.stage, value) : t('main.calculating');
  if (value) {
    searchWork.max = value.total;
    searchWork.value = value.done;
  } else searchWork.removeAttribute('value');
}

function restorePreviousSearch() {
  if (!previousSearch) return;
  ({ calculatedResults, manualCriteria, activeCriteria } = previousSearch);
  previousSearch = null;
}

function cancelCalculation() {
  calculationId++;
  if (calculating) {
    solverWorker?.terminate();
    solverWorker = null;
  }
  calculating = false;
  restorePreviousSearch();
  renderProgress(null);
  calcRecBtn.disabled = false;
  calcRecBtn.textContent = t('main.calculate');
}

function calculationFailed(message) {
  cancelCalculation();
  updateHintStrategy(true);
  const warning = document.createElement('p');
  warning.className = 'strategy-advice';
  warning.textContent = message;
  strategyMsg.prepend(warning);
}

function hydrateSolverResult(result) {
  const hydrate = item => ({ ...item, card: cardsById.get(item.cardId) });
  return { ...result, snipes: result.snipes.map(hydrate), scouts: result.scouts.map(hydrate) };
}

function requestSolver() {
  if (solverWorker) return solverWorker;
  const worker = new Worker(new URL('./solver.worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    if (worker !== solverWorker || data.id !== calculationId) return;
    if (data.progress) {
      renderProgress(data.progress);
      return;
    }
    if (data.error) {
      calculationFailed(t('dynamic.calcFailed', { error: data.error }));
      return;
    }
    calculating = false;
    renderProgress(null);
    calcRecBtn.disabled = false;
    calcRecBtn.textContent = t('main.calculate');
    restorePreviousSearch();
    calculatedResults = hydrateSolverResult(data.result);
    updateHintStrategy(true);
  };
  worker.onerror = () => {
    if (worker !== solverWorker) return;
    worker.terminate();
    solverWorker = null;
    calculationFailed(t('dynamic.calcUnavailable'));
  };
  solverWorker = worker;
  return worker;
}

function calculateRecommendations(expand = false) {
  if (!candidates.length || hasSolvedGuess(hints, allCards, candidates)) return;
  const attempts = budget(totalAttemptsLeft.value);
  const problems = budget(problemsLeft.value, 1);
  cancelCalculation();
  // Keep only the compact display result during an extended search. A change
  // of clues or resources always starts a fresh calculation.
  if (expand) previousSearch = { calculatedResults, manualCriteria, activeCriteria };
  const expandOpenings = expand ? { ...calculatedResults.expandOpenings, [activeCriteria]: true } : {};
  manualCriteria = false;
  calculatedResults = null;
  calculating = true;
  renderProgress(null);
  calcRecBtn.disabled = true;
  calcRecBtn.textContent = t('main.calculating');
  updateHintStrategy(true);
  try {
    const initialize = !solverWorker;
    const worker = requestSolver();
    // A completed worker keeps its precomputed catalog. Cancel only a pending
    // search, and never clone artwork, labels or DOM-only data into the worker.
    worker.postMessage({ id: calculationId,
      cards: initialize ? allCards.map(({ id, frameType, level, attribute, race, atk, def }) =>
        ({ id, frameType, level, attribute, race, atk, def })) : undefined,
      request: {
        candidateIds: candidates.map(card => card.id),
        guessedIds: [...new Set(hints.filter(hint => hint.type === 'guess').map(hint => hint.cardId))],
        revealedStats: [...new Set(hints.filter(hint => hint.isCorrect).map(hint => hint.stat))],
        attempts, remainingHints: budget(hintsLeft.value), problemsLeft: problems, expandOpenings
      }
    });
  } catch (error) {
    calculationFailed(t('dynamic.calcFailed', { error: error.message }));
  }
}
calcRecBtn.addEventListener('click', () => calculateRecommendations());
compareAll.addEventListener('click', () => {
  if (calculating || !calculatedResults) return;
  calculateRecommendations(true);
  if (calculating) document.getElementById('stopSearch').focus();
});
document.getElementById('stopSearch').addEventListener('click', () => {
  const restore = Boolean(previousSearch);
  cancelCalculation();
  updateHintStrategy(true);
  if (restore) compareAll.focus();
  else calcRecBtn.focus({ preventScroll: true });
});

function renderPlanComparison({ caption, rows, selected }) {
  const columns = ['first', 'chance', 'guesses', 'hints'];
  return `<table class="hint-metrics plan-comparison">
    <caption>${escapeHTML(caption)}</caption>
    <thead><tr>${columns.map(key => `<th scope="col">${escapeHTML(t('planColumn.' + key))}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(({ label, chance, attempts, hints }, i) => `
      <tr${selected === i ? ' class="recommended"' : ''}>
        <th scope="row">${escapeHTML(label)}</th>
        <td>${escapeHTML(chance)}</td><td>${attempts}</td><td>${hints}</td>
      </tr>`).join('')}</tbody>
  </table>`;
}

function updateHintStrategy(autoSelect = false) {
  const attempts = budget(totalAttemptsLeft.value);
  const remainingHints = budget(hintsLeft.value);
  const problems = budget(problemsLeft.value, 1);
  const plan = calculatedResults?.budget ?? challengeBudget(attempts, problems);
  const { available, reserved, shortfall } = plan;
  const unavailable = (activeCriteria === 'twoShot' && (available < 2 || !calculatedResults?.twoTurnExact))
    || (activeCriteria === 'plan' && !calculatedResults?.planning)
    || (activeCriteria === 'afterHint' && !calculatedResults?.canPlanHint)
    || (activeCriteria === 'horizon' && !(calculatedResults?.horizonDepth >= 3));
  if (unavailable) manualCriteria = false;
  const action = calculatedResults && nextAction(calculatedResults, manualCriteria ? activeCriteria : undefined);
  if (action) activeCriteria = action.criterion;
  else if ((autoSelect && !manualCriteria) || unavailable) {
    activeCriteria = chooseCriteria({ attempts: available, candidateCount: candidates.length });
  }
  ranked = action?.ranked;
  updateCriteriaUI(available);
  const guaranteed = ranked?.guaranteed;
  renderRecommendations();
  renderMoveDetails();
  document.getElementById('autoCriteriaReason').textContent = calculating && !manualCriteria ? t('dynamic.comparing')
    : !attempts ? t('dynamic.previewCriteria')
    : manualCriteria ? t(available === 1 ? 'dynamic.lastCriteria' : 'dynamic.manualCriteria')
      : t('dynamic.autoCriteriaReason', { attempts, problems, criterion: t(`criteria.${activeCriteria}`) });
  const messages = [];
  let hintAdviceHTML = '';
  let hintFirst = false;
  if (hasSolvedGuess(hints, allCards, candidates)) {
    calcRecBtn.disabled = true;
    strategyMsg.textContent = t('dynamic.solved');
    return;
  }
  const budgetKey = shortfall ? 'shortfall' : available === 1 ? 'oneEach'
    : available <= 4 ? 'limited' : 'shared';
  const budgetNote = !attempts ? t('dynamic.previewCriteria') : problems > 1 ? t('campaign.' + budgetKey, {
    attempts, problems, shortfall, reserved, available, hints: remainingHints,
    average: (attempts / problems).toFixed(1)
  }) : '';
  if (!candidates.length) {
    calcRecBtn.disabled = true;
    messages.push(t('dynamic.noCandidates'));
  } else if (calculating) {
    strategyMsg.replaceChildren();
    return;
  } else if (candidates.length === 1) messages.push(t('dynamic.oneCandidate', { card: escapeHTML(localizeCardName(candidates[0])) }));
  else if (!calculatedResults) messages.push(t('dynamic.calculatePrompt', { count: candidates.length }));
  else {
    const best = ranked.best;
    const summaryKey = guaranteed ? 'dynamic.guaranteed'
      : ranked.final ? 'dynamic.bestOneShotCompact'
        : activeCriteria === 'plan' ? 'dynamic.bestPlan'
          : activeCriteria === 'afterHint' ? 'dynamic.bestAfterHint'
            : activeCriteria === 'horizon' ? 'dynamic.bestHorizonCompact' : 'dynamic.bestCompact';
    if (!best) messages.push(t('dynamic.noOptions'));
    else {
      messages.push(t(summaryKey, {
        card: `<strong>${escapeHTML(localizeCardName(best.card))}</strong>`,
        oneShot: `${(best.oneShotProb * 100).toFixed(2)}%`,
        twoShot: `${(best.twoShotProb * 100).toFixed(2)}%`,
        count: calculatedResults.horizonDepth,
        probability: activeCriteria === 'plan' ? finishPercent(best.plan.prob)
          : `${((activeCriteria === 'afterHint' ? best.hintTiming.waitProb : best.horizonProb ?? 0) * 100).toFixed(2)}%`,
        estimate: (activeCriteria === 'plan' ? calculatedResults.planning.exact
          : activeCriteria === 'afterHint' ? best.hintTiming.exact : calculatedResults.horizonExact)
          ? '' : ` (${t('dynamic.estimate')})`
      }));
      if (!candidates.includes(best.card)) messages.push(t('main.filterOff'));
    }
    const hintAdvice = action.advice;
    if (!hints.length && attempts) {
      hintFirst = true;
      hintAdviceHTML = `<aside class="hint-advice">${escapeHTML(t('campaign.initial'))}</aside>`;
    } else if (calculatedResults.hint && remainingHints && !guaranteed && attempts) {
      const notice = formatHintAdvice(hintAdvice, calculatedResults.hint);
      hintFirst = hintAdvice.decision === 'use';
      if (best && hintFirst) {
        messages[0] = t('main.saveFallback') + ' ' + messages[0];
      }
      if (hintFirst) notice.reason += ' ' + t('main.recalculateHint');
      hintAdviceHTML = `<aside class="hint-advice" data-decision="${hintAdvice.decision}">
        <strong>${escapeHTML(notice.title)}</strong>
        <p>${escapeHTML(notice.reason)}</p>
        ${notice.comparison ? renderPlanComparison(notice.comparison)
          : notice.detail ? `<p class="hint-metrics">${escapeHTML(notice.detail)}</p>` : ''}
      </aside>`;
    }
  }
  const planHTML = budgetNote ? `<p class="campaign-budget" data-mode="${budgetKey}">${escapeHTML(budgetNote)}</p>` : '';
  const cardsHTML = messages.map((message, index) => `<p class="${index === 0 ? 'strategy-result' : 'strategy-advice'}">${message}</p>`).join('');
  strategyMsg.innerHTML = planHTML + (hintFirst ? hintAdviceHTML + cardsHTML : cardsHTML + hintAdviceHTML);
  strategyMsg.classList.toggle('guaranteed-result', Boolean(guaranteed));
  if (hintFirst) {
    const link = document.createElement('a');
    link.href = '#clueHeading';
    link.className = 'clue-link';
    link.textContent = t('campaign.enterClue');
    strategyMsg.querySelector('.hint-advice').append(link);
  }
  if (ranked?.best && candidates.length > 1) {
    const card = ranked.best.card;
    const record = document.createElement('button');
    record.type = 'button';
    record.className = 'record-recommendation';
    record.dataset.cardId = card.id;
    record.textContent = t('main.selectRecommendation');
    record.addEventListener('click', () => selectCard(card));
    strategyMsg.querySelector('.strategy-result').append(' ', record);
  }
}

for (const input of [totalAttemptsLeft, hintsLeft, problemsLeft]) {
  input.addEventListener('change', () => {
    input.value = budget(input.value, input === problemsLeft ? 1 : 0);
    persistSession();
    if (calculatedResults || calculating) calculateRecommendations();
    else updateHintStrategy(true);
  });
}
candidateSearch.addEventListener('input', () => { candidateLimit = CANDIDATE_PAGE_SIZE; renderCandidatePage(); });
showMoreCandidates.addEventListener('click', () => { candidateLimit += CANDIDATE_PAGE_SIZE; renderCandidatePage(true); });

// Init
initGameData();
