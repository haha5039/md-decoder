import './style.css';
import { monsterCards as allCards, dataGeneratedAt } from './cards_data.js';
import { renderCardSummary, STAT_KEYS as statKeys, getAnswerKey, getRevealedValue, hintsFromFeedback, getValidLevels, translateAttribute, translateFrame, translateRace, getTargetRulesLevel, filterCandidatesByHints, getGuessFeedback, escapeHTML, formatStat } from './utils.js';
import { renderDataStatus } from './data-status.js';
import { initializeI18n, localizeCardName, t } from './i18n.js';
import { initializeTheme } from './theme.js';
import './card-images.js';
import { bindCardSearch, searchCards } from './card-search.js';

// DOM Elements
const startGameBtn = document.getElementById('startGameBtn');
const getHintBtn = document.getElementById('getHintBtn');
const attemptCountEl = document.getElementById('attemptCount');
const hintUseCountEl = document.getElementById('hintUseCount');
const gameArea = document.getElementById('gameArea');
const guessInput = document.getElementById('guessInput');
const guessDropdown = document.getElementById('guessDropdown');
const historyTbody = document.getElementById('historyTbody');

const confirmModal = document.getElementById('confirmModal');
const confirmMsg = document.getElementById('confirmMsg');
const confirmImg = document.getElementById('confirmImg');

const victoryModal = document.getElementById('victoryModal');
const victoryMsg = document.getElementById('victoryMsg');
const undoGuessBtn = document.getElementById('undoGuessBtn');

const candidateGrid = document.getElementById('candidateGrid');
const candidateCount = document.getElementById('candidateCount');
const candidateSearch = document.getElementById('playCandidateSearch');
const candidateStatus = document.getElementById('playVisibleCount');
const showMore = document.getElementById('playShowMore');
const PAGE_SIZE = 48;
let candidateLimit = PAGE_SIZE;

const hintEls = {
  frameType: document.getElementById('hint-frameType'),
  level: document.getElementById('hint-level'),
  attribute: document.getElementById('hint-attribute'),
  race: document.getElementById('hint-race'),
  atk: document.getElementById('hint-atk'),
  def: document.getElementById('hint-def')
};

// State
let targetCard = null;
let gameWon = false;
let attempts = 0;
let hintUseCount = 0;
let pendingGuessCard = null;
let history = [];
let revealedHints = {
  frameType: false,
  level: false,
  attribute: false,
  race: false,
  atk: false,
  def: false
};

let candidates = [];


let noticeKey = '';
function showPlayMessage(key, scroll = true) {
  noticeKey = key;
  const message = key ? t(key) : '';
  const notice = document.getElementById('playNotice');
  notice.textContent = message;
  notice.hidden = !message;
  if (message && scroll) notice.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// Initialize game
function initGame() {
  if (!allCards.length) return;
  gameWon = false;
  showPlayMessage('');
  // Randomly select a card
  const randomIndex = Math.floor(Math.random() * allCards.length);
  targetCard = allCards[randomIndex];
  
  // Reset state
  attempts = 0;
  hintUseCount = 0;
  pendingGuessCard = null;
  history = [];
  statKeys.forEach(k => revealedHints[k] = false);
  candidates = [...allCards];
  
  // UI Reset
  attemptCountEl.textContent = '0';
  hintUseCountEl.textContent = '0';
  historyTbody.innerHTML = '';
  guessInput.value = '';
  candidateSearch.value = '';
  cardSearch.close();
  
  // Reveal exactly 1 random hint at the start
  revealRandomHint(true);
  
  // Update UI Layout
  startGameBtn.textContent = t('play.restartRandom');
  gameArea.style.display = 'grid';
}

function selectCardForGuess(card) {
  if (gameWon) return;
  if (history.some(row => !row.isHint && row.card.id === card.id)) { showPlayMessage('dynamic.playDuplicate'); return; }
  showPlayMessage('');
  pendingGuessCard = card;
  renderConfirmation();
  confirmModal.showModal();
}

function renderConfirmation() {
  const name = localizeCardName(pendingGuessCard);
  confirmMsg.innerHTML = t('dynamic.playConfirm', { card: `<strong>${escapeHTML(name)}</strong>` });
  confirmImg.src = pendingGuessCard.image_url || '';
  confirmImg.alt = name;
}

confirmModal.addEventListener('submit', event => {
  event.preventDefault();
  const card = pendingGuessCard;
  pendingGuessCard = null;
  confirmModal.close();
  if (event.submitter?.value === 'submit' && card) submitGuess(card);
});
confirmModal.addEventListener('cancel', () => { pendingGuessCard = null; });

function revealRandomHint(isInitial = false) {
  const unrevealed = statKeys.filter(k => !revealedHints[k]);
  if (unrevealed.length === 0) return;
  
  const randomKey = unrevealed[Math.floor(Math.random() * unrevealed.length)];
  revealedHints[randomKey] = true;
  
  // Push virtual hint row to history
  const hintRow = {
    isHint: true,
    hintType: isInitial ? 'initial' : 'random',
    key: randomKey
  };
  history.unshift(hintRow);
  
  updateHintUI();
  updateCandidates();
  renderHistory();
}

getHintBtn.addEventListener('click', () => {
  if (gameWon) return;
  const unrevealed = statKeys.filter(k => !revealedHints[k]);
  if (unrevealed.length > 0) {
    hintUseCount++;
    hintUseCountEl.textContent = hintUseCount;
    revealRandomHint(false);
  }
});

function getStatDisplay(val) {
  return formatStat(val);
}

function updateHintUI() {
  statKeys.forEach(key => {
    if (revealedHints[key]) {
      let val = (key === 'level') ? getTargetRulesLevel(targetCard) : targetCard[key];
      if (key === 'frameType') val = translateFrame(val);
      else if (key === 'attribute') val = translateAttribute(val);
      else if (key === 'race') val = translateRace(val);
      
      hintEls[key].textContent = getStatDisplay(val);
      hintEls[key].classList.add('is-revealed');
    } else {
      hintEls[key].textContent = '???';
      hintEls[key].classList.remove('is-revealed');
    }
  });
  
  const unrevealed = statKeys.filter(k => !revealedHints[k]);
  getHintBtn.disabled = gameWon || unrevealed.length === 0;
  if (unrevealed.length === 0) {
    getHintBtn.textContent = t('play.allHints');
    getHintBtn.style.opacity = '0.5';
  } else {
    getHintBtn.textContent = t('play.randomHint');
    getHintBtn.style.opacity = '1';
  }
}

const cardSearch = bindCardSearch({ input: guessInput, list: guessDropdown, cards: allCards,
  onSelect: selectCardForGuess, prefix: 'guess', limit: 50 });

function submitGuess(guessCard) {
  if (!targetCard || gameWon || history.some(row => !row.isHint && row.card.id === guessCard.id)) return;
  
  attempts++;
  attemptCountEl.textContent = attempts;
  
  const feedback = getGuessFeedback(guessCard, targetCard);
  const result = { card: guessCard, ...feedback };
  gameWon = feedback.won;

  for (const stat of statKeys) if (feedback.matches[stat]) revealedHints[stat] = true;
  if (!feedback.won && statKeys.every(stat => feedback.matches[stat])) {
    showPlayMessage('play.partialMatch', false);
  }

  history.unshift(result); // Add to top of history
  updateHintUI(); // Refresh revealed information boxes on top
  renderHistory();
  updateCandidates();
  
  guessInput.focus({ preventScroll: true });
  if (result.won) {
    renderVictory(guessCard);
    victoryModal.showModal();
  }

  // Keep the outcome in view without moving the page behind the win dialog.
  const target = document.getElementById('historySection');
  if (target && !result.won) {
    setTimeout(() => {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 100);
  }
}

function updateCandidates() {
  const gameHints = history.flatMap((row, index) => row.isHint
    ? [{ type: 'direct', stat: row.key, isCorrect: true, value: getRevealedValue(targetCard, row.key) }]
    : hintsFromFeedback(row.card, row, String(index)));
  candidates = filterCandidatesByHints(allCards, gameHints);
  // An exact search for a just-eliminated card should not leave an empty
  // grid. Keep the user's search if it still matches any remaining card.
  if (candidateSearch.value && candidateGrid.childElementCount && !searchCards(candidates, candidateSearch.value, 1).length) {
    candidateSearch.value = '';
  }
  candidateLimit = PAGE_SIZE;
  renderCandidates();
}

candidateSearch.addEventListener('input', () => {
  candidateLimit = PAGE_SIZE;
  renderCandidates();
});
showMore.addEventListener('click', () => {
  candidateLimit += PAGE_SIZE;
  renderCandidates(true);
});

function renderCandidates(append = false) {
  candidateCount.textContent = t('common.cardCount', { count: candidates.length });
  const list = searchCards(candidates, candidateSearch.value);
  const shown = Math.min(candidateLimit, list.length);
  candidateStatus.textContent = list.length ? t('main.visibleCount', { count: shown, total: list.length })
    : t('dynamic.nameNotFound');
  showMore.hidden = shown >= list.length;
  showMore.textContent = t('main.showMore', { count: Math.min(PAGE_SIZE, list.length - shown) });
  if (!append) {
    candidateGrid.replaceChildren();
    candidateGrid.scrollTop = 0;
  }
  const start = candidateGrid.childElementCount;
  const displayList = list.slice(start, shown);

  displayList.forEach(card => {
    const cardEl = document.createElement('button');
    cardEl.type = 'button';
    cardEl.dataset.cardId = card.id;
    cardEl.className = 'candidate-card';
    
    const imgUrl = escapeHTML(card.image_url || '');
    const displayName = localizeCardName(card);
    cardEl.innerHTML = `
      <img src="${imgUrl}" alt="" loading="lazy">
      <span class="candidate-name" title="${escapeHTML(displayName)}">${escapeHTML(displayName)}</span>
      ${renderCardSummary(card)}
    `;

    cardEl.addEventListener('click', () => {
      cardEl.focus({ preventScroll: true });
      selectCardForGuess(card);
    });
    
    candidateGrid.appendChild(cardEl);
  });
  if (append) {
    const firstAdded = candidateGrid.children[start];
    if (firstAdded) {
      firstAdded.focus({ preventScroll: true });
      // Align the new row inside the list before moving the outer page.
      const padding = parseFloat(getComputedStyle(candidateGrid).paddingTop);
      candidateGrid.scrollTop += firstAdded.getBoundingClientRect().top - candidateGrid.getBoundingClientRect().top - padding;
      firstAdded.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
}

function getEquivalentCards(target) {
  const key = getAnswerKey(target);
  return allCards.filter(card => card.id !== target.id && getAnswerKey(card) === key);
}

function rebuildGameStateFromHistory() {
  attempts = 0;
  hintUseCount = 0;
  gameWon = false;
  statKeys.forEach(k => revealedHints[k] = false);
  
  showPlayMessage('');
  // Rebuild in chronological order: oldest to newest
  // history is [latest, ..., oldest]
  for (let i = history.length - 1; i >= 0; i--) {
    const row = history[i];
    if (row.isHint) {
      revealedHints[row.key] = true;
      if (row.hintType === 'random') {
        hintUseCount++;
      }
    } else {
      attempts++;
      
      for (const stat of statKeys) if (row.matches[stat]) revealedHints[stat] = true;
      gameWon ||= row.won;
    }
  }
  
  attemptCountEl.textContent = attempts;
  hintUseCountEl.textContent = hintUseCount;
  
  updateHintUI();
  updateCandidates();
  renderHistory();
}

function renderHistory() {
  historyTbody.innerHTML = '';
  
  history.forEach(row => {
    const tr = document.createElement('tr');
    if (row.isHint) tr.className = 'history-hint';
    
    // Image cell
    const imgTd = document.createElement('td');
    
    if (row.isHint) {
      imgTd.innerHTML = '<span aria-hidden="true">💡</span>';
    } else {
      const imgUrl = escapeHTML(row.card.image_url || '');
      imgTd.innerHTML = `<img src="${imgUrl}" alt="" style="width: 40px; border-radius: 3px;" loading="lazy">`;
    }
    tr.appendChild(imgTd);
    
    // Name cell
    const nameTd = document.createElement('th');
    nameTd.scope = 'row';
    nameTd.textContent = row.isHint
      ? t(row.hintType === 'initial' ? 'dynamic.initialHintRow' : 'dynamic.randomHintRow')
      : localizeCardName(row.card);
    tr.appendChild(nameTd);
    
    // A green O may have revealed a different full frame or rules level.
    const display = (card, stat) => {
      const value = getRevealedValue(card, stat);
      if (stat === 'frameType') return translateFrame(value);
      if (stat === 'attribute') return translateAttribute(value);
      if (stat === 'race') return translateRace(value);
      return formatStat(value);
    };
    for (const stat of ['frameType', 'attribute', 'level', 'race', 'atk', 'def']) {
      const td = document.createElement('td');
      td.dataset.label = t('stats.' + stat);
      if (row.isHint) {
        td.textContent = row.key === stat ? display(targetCard, stat) : '–';
        if (row.key === stat) td.className = 'is-match';
      } else {
        const hit = row.matches[stat];
        const guess = display(row.card, stat);
        const actual = display(targetCard, stat);
        td.className = hit ? 'is-match' : 'is-miss';
        td.textContent = `${hit ? 'O' : 'X'} · ${guess}`;
        if (hit && actual !== guess) {
          const reveal = document.createElement('small');
          reveal.textContent = t('play.historyReveal', { value: actual });
          td.append(reveal);
        }
      }
      tr.append(td);
    }

    // The initial hint cannot be undone.
    const actionTd = document.createElement('td');
    
    if (row.isHint && row.hintType === 'initial') {
      actionTd.textContent = '–';
    } else {
      const delBtn = document.createElement('button');
      delBtn.className = 'btn-delete-history';
      delBtn.type = 'button';
      delBtn.textContent = t('common.cancel');
      delBtn.setAttribute('aria-label', nameTd.textContent + ' · ' + t('common.cancel'));
      delBtn.onclick = () => {
        const index = history.indexOf(row);
        if (index > -1) {
          history.splice(index, 1);
          rebuildGameStateFromHistory();
        }
      };
      actionTd.appendChild(delBtn);
    }
    tr.appendChild(actionTd);
    
    historyTbody.appendChild(tr);
  });
}

function renderVictory(guessCard) {
  const equivalentCards = getEquivalentCards(targetCard);
  
  victoryMsg.innerHTML = t('dynamic.victoryStats', { attempts, hints: hintUseCount });
  
  const container = document.getElementById('victoryCardsContainer');
  container.innerHTML = '';
  
  // 1. Target Card Section
  const targetDiv = document.createElement('div');
  targetDiv.style.marginBottom = '1rem';
  const targetName = localizeCardName(targetCard);
  targetDiv.innerHTML = `
    <div style="font-weight: bold; color: var(--accent-gold); margin-bottom: 0.5rem; font-size: 1.1rem;">${t('dynamic.targetCard')}</div>
    <img src="${escapeHTML(targetCard.image_url)}" alt="${escapeHTML(targetName)}" style="max-width: 140px; border-radius: var(--radius); border: 2px solid var(--accent-gold);">
    <div style="font-weight: 600; margin-top: 0.25rem; font-size: 1rem;">${escapeHTML(targetName)}</div>
  `;
  container.appendChild(targetDiv);
  
  // 2. Equivalent Cards (includes guessCard if different from targetCard)
  const others = equivalentCards;
  if (others.length > 0) {
    const othersDiv = document.createElement('div');
    othersDiv.innerHTML = `
      <div style="font-weight: bold; color: var(--text-muted); margin-bottom: 0.5rem; font-size: 1.1rem;">${t('dynamic.equivalentCards', { count: others.length })}</div>
      <div style="display: flex; gap: 0.75rem; justify-content: center; flex-wrap: wrap; max-height: 180px; overflow-y: auto; padding: 0.5rem; background: rgba(0,0,0,0.15); border-radius: 8px;">
        ${others.map(c => {
          const isMyGuess = guessCard && c.id === guessCard.id;
          const borderStyle = isMyGuess 
            ? 'border: 2px solid #2ecc71; box-shadow: 0 0 10px rgba(46, 204, 113, 0.6);' 
            : 'border: 1px solid var(--border);';
          const nameColor = isMyGuess ? 'var(--match-text)' : 'var(--text-main)';
          const nameWeight = isMyGuess ? 'bold' : 'normal';
          
          const displayName = localizeCardName(c);
          return `
            <div style="text-align: center; width: 75px;">
              <img src="${escapeHTML(c.image_url || '')}" alt="${escapeHTML(displayName)}" style="width: 55px; border-radius: 4px; ${borderStyle}">
              <div style="font-size: 0.65rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 0.15rem; color: ${nameColor}; font-weight: ${nameWeight};" title="${escapeHTML(displayName)}">${escapeHTML(displayName)}</div>
            </div>
          `;
        }).join('')}
      </div>
    `;
    container.appendChild(othersDiv);
  }

}

// Event Listeners
startGameBtn.addEventListener('click', initGame);
victoryModal.addEventListener('submit', event => {
  event.preventDefault();
  victoryModal.close();
  if (event.submitter?.value === 'restart') {
    initGame();
    startGameBtn.focus();
  }
});
if (undoGuessBtn) {
  undoGuessBtn.addEventListener('click', () => {
    if (history.length === 0) return;
    const latest = history[0];
    if (latest.isHint && latest.hintType === 'initial') {
      showPlayMessage('dynamic.initialUndoBlocked');
      return;
    }
    history.shift();
    rebuildGameStateFromHistory();
  });
}

function loadGameDatabase() {
  startGameBtn.disabled = true;
  startGameBtn.textContent = t('play.loadingData');
  renderDataStatus(dataGeneratedAt);

  // Pre-calculate valid levels
  allCards.forEach(card => {
    card.validLevels = getValidLevels(card);
  });

  startGameBtn.disabled = false;
  startGameBtn.textContent = t('play.startRandom');
}

initializeI18n(() => {
  refreshTheme();
  renderDataStatus(dataGeneratedAt);
  showPlayMessage(noticeKey, false);
  if (!targetCard) return;
  startGameBtn.textContent = t('play.restartRandom');
  updateHintUI();
  const scroll = candidateGrid.scrollTop;
  renderCandidates();
  candidateGrid.scrollTop = scroll;
  renderHistory();
  cardSearch.refresh();
  if (confirmModal.open) renderConfirmation();
  if (victoryModal.open) renderVictory(history.find(row => row.won)?.card);
});
const refreshTheme = initializeTheme();
loadGameDatabase();
