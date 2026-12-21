import { alternateCardName, localizeCardName } from './i18n.js';
import { escapeHTML, renderCardStatsHTML } from './utils.js';

const nameIndex = new WeakMap();
const literal = value => value.normalize('NFKC').trim().toLowerCase();
const compact = value => value.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC')
  .replace(/ω/g, 'omega').replace(/β/g, 'beta').replace(/[^\p{L}\p{N}]/gu, '');

function indexNames(card) {
  if (!nameIndex.has(card)) {
    const names = [card.name, card.nameEn, card.alternateNameEn].filter(Boolean).map(literal);
    nameIndex.set(card, names.map(name => ({ name, key: compact(name) })));
  }
  return nameIndex.get(card);
}

// Apply the limit after ranking in both languages. Keep equal names (including
// differently framed cards) in source order and never hide a one-letter match.
export function searchCards(cards, input, limit = Infinity) {
  const query = literal(input);
  const key = compact(query);
  if (!query) return limit >= cards.length ? cards : cards.slice(0, limit);
  const groups = [[], [], [], []];
  for (const card of cards) {
    let rank = Infinity;
    for (const item of indexNames(card)) {
      if (item.name === query) { rank = 0; break; }
      if (key && item.key === key) rank = Math.min(rank, 1);
      else if (key ? item.key.startsWith(key) : item.name.startsWith(query)) rank = Math.min(rank, 2);
      else if (key ? item.key.includes(key) : item.name.includes(query)) rank = Math.min(rank, 3);
    }
    if (rank !== Infinity) groups[rank].push(card);
  }
  const result = [];
  for (const group of groups) {
    for (const card of group) {
      if (result.length >= limit) return result;
      result.push(card);
    }
  }
  return result;
}

export function bindCardSearch({ input, list, cards, onSelect, prefix, limit }) {
  let active = -1;
  function close() {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    active = -1;
  }
  function render() {
    close();
    list.replaceChildren();
    if (!input.value.trim()) return;
    const results = searchCards(cards, input.value, limit);
    for (const card of results) {
      const option = document.createElement(list.tagName === 'UL' ? 'li' : 'div');
      option.className = list.tagName === 'UL' ? 'search-dropdown-item' : 'dropdown-item';
      option.id = `${prefix}-card-${card.id}`;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');
      option.innerHTML = `
        <img src="${escapeHTML(card.image_url || '')}" alt="" loading="lazy" width="42" height="42">
        <div class="search-dropdown-info">
          <div class="search-dropdown-title">${escapeHTML(localizeCardName(card))}</div>
          <div class="search-dropdown-subtitle">${escapeHTML(alternateCardName(card))}</div>
          ${renderCardStatsHTML(card)}
        </div>`;
      option.addEventListener('click', () => {
        input.focus({ preventScroll: true });
        input.value = '';
        close();
        onSelect(card);
      });
      list.append(option);
    }
    list.scrollTop = 0;
    list.hidden = !results.length;
    input.setAttribute('aria-expanded', String(!list.hidden));
  }
  input.addEventListener('input', render);
  input.addEventListener('keydown', event => {
    // WebKit can finish composition just before dispatching its confirming Enter.
    if (event.isComposing || (event.key === 'Enter' && event.keyCode === 229)) return;
    if (event.key === 'Escape') { close(); return; }
    const arrow = event.key === 'ArrowDown' || event.key === 'ArrowUp';
    if (list.hidden && arrow) render();
    if (list.hidden) return;
    const options = list.children;
    if (event.key === 'Enter' && active >= 0) {
      event.preventDefault();
      options[active].click();
    } else if (arrow) {
      event.preventDefault();
      if (active >= 0) options[active].setAttribute('aria-selected', 'false');
      active = event.key === 'ArrowDown' ? (active + 1) % options.length
        : (active <= 0 ? options.length : active) - 1;
      options[active].setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', options[active].id);
      options[active].scrollIntoView({ block: 'nearest' });
    }
  });
  input.addEventListener('focusout', event => { if (event.relatedTarget) close(); });
  document.addEventListener('click', event => {
    if (event.target !== input && !list.contains(event.target)) close();
  });
  close();
  return { close, refresh: () => { if (!list.hidden) render(); } };
}
