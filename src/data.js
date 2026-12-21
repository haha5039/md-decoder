import { getAnswerKey, getTargetRulesLevel, mapFrameType } from './utils.js';

export const MASTER_DUEL_DATA_URL = 'https://dawnbrandbots.github.io/yaml-yugi/master-duel-raw.json';
export const YGOPRO_ALL_DATA_URL = 'https://db.ygoprodeck.com/api/v7/cardinfo.php?misc=yes';

const MASTER_DUEL_NAME_ALIASES = new Map(Object.entries({
  'Fairy Tale Tails': 'Fairy Tail Tales',
  'Layer 19 "Sudden Incursion! Super Quantum Black!!"': 'Layer 19: "Preventing the Invasion! The Pitch-Black Super Quantum!!"',
  'El Shaddoll Meshachrer': 'El Shaddoll Meshahrail',
  'Thorns of Violet Poison': 'Thorn Fangs of Violet Poison',
  'Arrow of Regulus': "Regulus' Arrow",
  'Reeshaddoll Wendikuruhu': 'Reeshaddoll Wendikurhu',
  'Synch Blast Wave': 'Synchro Blast Wave',
  'Empire of Endymion': 'Endymion Empire',
  'Stellarnova Binding': 'Stellarnova Bonds',
  'Synch Realm': 'Synchronized Realm',
  'Saiba the Soldier Swordsmith': 'Saiba the Fighting Swordsmith',
  'Brise the Lightning Lampreyer of Lukunas': 'Breeze the Electrovore of Rkunas'
}));

const MASTER_DUEL_IMAGE_OVERRIDES = new Map([
  ['Black Luster Soldier (Normal)', 'https://s3.duellinksmeta.com/cards/693f7ea0ce40358adaf90139_w420.webp']
]);

const FRAMES = new Set(['normal', 'effect', 'fusion', 'synchro', 'xyz', 'link', 'ritual',
  'normal_pendulum', 'effect_pendulum', 'fusion_pendulum', 'synchro_pendulum', 'xyz_pendulum', 'ritual_pendulum', 'spell', 'trap']);
export const isMonster = card => !['spell', 'trap'].includes(card.frameType);
const isStat = value => Number.isSafeInteger(value) && value >= -1;
const hasText = value => typeof value === 'string' && value.trim().length > 0;
export function validateCards(cards) {
  if (!Array.isArray(cards) || !cards.length) throw new Error('카드 데이터가 비어 있습니다.');
  const ids = new Set();
  for (const card of cards) {
    if (!card || !Number.isSafeInteger(card.id) || card.id <= 0 || ids.has(card.id) || !hasText(card.name) || !FRAMES.has(card.frameType)) {
      throw new Error('잘못된 카드 데이터입니다. 기존 데이터를 유지합니다.');
    }
    ids.add(card.id);
    if (!isMonster(card)) continue;
    const link = card.frameType === 'link';
    if (!hasText(card.attribute) || !hasText(card.race) || !isStat(card.atk)
      || (link ? card.def !== null : !isStat(card.def))
      || !Number.isInteger(card.level) || card.level < (link ? 1 : 0) || card.level > 13) {
      throw new Error(`몬스터 스테이터스가 올바르지 않습니다: ${card.name}`);
    }
  }
  if (!cards.some(isMonster)) throw new Error('몬스터 데이터가 없습니다.');
  return cards;
}

// Validate generated event data independently of the generic API normalizer.
export function checkCardUpdate(previous, cards, { allowRemovals = false } = {}) {
  validateCards(cards);
  const before = new Map(previous.filter(isMonster).map(card => [card.id, card]));
  const after = new Map();
  const added = [], corrected = [], missingImages = [];
  for (const card of cards) {
    if (!hasText(card.nameEn) || !hasText(card.type)
      || (card.image_url != null && !/^https:\/\/[^\s/]+\//.test(card.image_url))) {
      throw new Error(`Invalid card details for ${card.id}`);
    }
    if (!isMonster(card)) continue;
    if (!getTargetRulesLevel(card)) throw new Error(`Missing rules level for printed zero: ${card.nameEn}`);
    after.set(card.id, card);
    if (!card.image_url) missingImages.push(card.id);
    const old = before.get(card.id);
    if (!old) added.push(card.id);
    else if (getAnswerKey(old) !== getAnswerKey(card) || old.level !== card.level) corrected.push(card.id);
  }
  const removed = [...before.keys()].filter(id => !after.has(id));
  if (removed.length && !allowRemovals) {
    throw new Error(`Missing ${removed.length} previously available monster IDs: ${removed.slice(0, 20).join(', ')}. Check the source before accepting removals.`);
  }
  return { added, removed, corrected, missingImages };
}

export function normalizeCards(english, korean = [], previous = []) {
  if (!Array.isArray(english) || !english.length) throw new Error('영어 카드 데이터를 받지 못했습니다.');
  const ko = new Map(korean.map(card => [card.id, card.name]));
  const old = new Map(previous.map(card => [card.id, card.name]));
  const names = new Set();
  const ids = new Set();
  const cards = [];
  for (const card of english) {
    if (['Token', 'Skill Card'].includes(card.type) || names.has(card.name) || ids.has(card.id)) continue;
    names.add(card.name); ids.add(card.id);
    const image = card.card_images?.[0]?.image_url_cropped;
    cards.push({ id: card.id, name: ko.get(card.id) || old.get(card.id) || card.name, nameEn: card.name,
      frameType: mapFrameType(card.type, card.frameType), attribute: card.attribute ?? null,
      level: card.linkval ?? card.rank ?? card.level ?? null, race: card.race, type: card.type,
      atk: card.atk ?? null, def: card.def ?? null,
      image_url: typeof image === 'string' && image.startsWith('https://') ? image : null });
  }
  validateCards(cards);
  if (previous.length && cards.length < previous.length * 0.9) throw new Error('응답 카드 수가 지나치게 적어 업데이트를 중단했습니다.');
  return cards;
}

export function normalizeCardName(value) {
  return String(value || '').normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[\s·・\-—－_<>＜＞"'“”]/g, '').toLowerCase()
    .replace(/ω/g, 'omega').replace(/β/g, 'beta');
}

export function isCardDecoderEligible(source) {
  return !/collab campaign/i.test(source?.releases || '');
}

function sourceNumber(value) {
  if (value === '?' || value === '-1') return -1;
  if (typeof value === 'number') return value;
  return hasText(value) && /^\d+$/.test(value.trim()) ? Number(value) : null;
}

function cardFromMasterDuelSource(source) {
  if (source.card_type === 'Spell' || source.card_type === 'Trap') {
    const frameType = source.card_type.toLowerCase();
    return {
      id: 1_500_000_000 + Number(source.yugipedia_page_id),
      name: source.ko_name || source.en_name,
      nameEn: source.en_name,
      frameType,
      attribute: null,
      level: null,
      race: source.property || 'Normal',
      type: `${source.card_type} Card`,
      atk: null,
      def: null,
      image_url: MASTER_DUEL_IMAGE_OVERRIDES.get(source.main) || null
    };
  }
  const parts = String(source.types || '').split('/').map(part => part.trim()).filter(Boolean);
  const race = parts[0] || null;
  const tags = new Set(parts.slice(1).map(part => part.toLowerCase()));
  const isPendulum = tags.has('pendulum');
  let frameType = tags.has('link') ? 'link'
    : tags.has('xyz') ? 'xyz'
      : tags.has('synchro') ? 'synchro'
        : tags.has('fusion') ? 'fusion'
          : tags.has('ritual') ? 'ritual'
            : tags.has('normal') ? 'normal' : 'effect';
  if (isPendulum && frameType !== 'link') frameType += '_pendulum';
  const typeName = frameType === 'link' ? 'Link Monster'
    : frameType.startsWith('xyz') ? 'XYZ Monster'
      : frameType.startsWith('synchro') ? 'Synchro Monster'
        : frameType.startsWith('fusion') ? 'Fusion Monster'
          : frameType.startsWith('ritual') ? 'Ritual Monster'
            : frameType.startsWith('normal') ? 'Normal Monster' : 'Effect Monster';
  const linkValue = source.link_arrows
    ? String(source.link_arrows).split(',').map(arrow => arrow.trim()).filter(Boolean).length
    : null;
  const printedLevel = source.level ?? source.rank;
  return {
    id: 1_500_000_000 + Number(source.yugipedia_page_id),
    name: source.ko_name || source.en_name,
    nameEn: source.en_name,
    frameType,
    attribute: source.attribute || null,
    level: frameType === 'link' ? linkValue : sourceNumber(printedLevel),
    race,
    type: typeName,
    atk: sourceNumber(source.atk),
    def: frameType === 'link' ? null : sourceNumber(source.def),
    image_url: MASTER_DUEL_IMAGE_OVERRIDES.get(source.main) || null
  };
}

export function mergeMasterDuelCards(masterDuelRecords, ygoproCards, previous = []) {
  if (!Array.isArray(masterDuelRecords) || !masterDuelRecords.length) throw new Error('Master Duel 기준 데이터를 받지 못했습니다.');
  if (!Array.isArray(ygoproCards) || !ygoproCards.length) throw new Error('카드 상세 데이터를 받지 못했습니다.');
  const byName = new Map();
  for (const card of ygoproCards) {
    const key = normalizeCardName(card.name);
    if (!key) continue;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(card);
  }
  const previousById = new Map(previous.map(card => [card.id, card]));
  const previousByName = new Map();
  for (const card of previous) {
    for (const key of new Set([card.nameEn, card.alternateNameEn].filter(Boolean).map(normalizeCardName))) {
      if (!previousByName.has(key)) previousByName.set(key, []);
      previousByName.get(key).push(card);
    }
  }
  const seenSources = new Set();
  const seenIds = new Set();
  const cards = [];
  const unmatched = [];
  for (const source of masterDuelRecords) {
    if (!isCardDecoderEligible(source)) continue;
    if (!hasText(source?.en_name)) throw new Error('Missing Master Duel card name.');
    const sourceKey = source.title || `${source.en_name}:${source.main || ''}`;
    if (seenSources.has(sourceKey)) continue;
    seenSources.add(sourceKey);
    const sourceName = normalizeCardName(source.en_name);
    const alias = normalizeCardName(MASTER_DUEL_NAME_ALIASES.get(source.en_name));
    const sourceCard = source.yugipedia_page_id ? cardFromMasterDuelSource(source) : null;
    const sameFrame = item => !sourceCard || mapFrameType(item.type, item.frameType) === sourceCard.frameType;
    const card = byName.get(sourceName)?.find(sameFrame) ?? byName.get(alias)?.find(sameFrame);
    const previousCard = previousByName.get(sourceName)?.find(sameFrame) ?? previousByName.get(alias)?.find(sameFrame);
    const previousImage = previousCard && card?.card_images?.find(image => image.id === previousCard.id);
    // Keep the saved session ID when a formerly unmatched card gains artwork.
    const keepSourceId = sourceCard && previousById.has(sourceCard.id);
    const id = keepSourceId ? sourceCard.id : previousImage ? previousCard.id : card?.id;
    if (!card || seenIds.has(id)) {
      if (!sourceCard) {
        unmatched.push(source.en_name);
        continue;
      }
      // A temporarily missing detail row must not change the identity or art
      // of a known card. Require an exact name and frame before reusing them.
      const fallback = !card && previousCard
        && [previousCard.nameEn, previousCard.alternateNameEn].includes(source.en_name)
        && !seenIds.has(previousCard.id) ? previousCard : null;
      const entry = fallback ? { ...sourceCard, id: fallback.id,
        image_url: sourceCard.image_url || fallback.image_url } : sourceCard;
      if (seenIds.has(entry.id)) throw new Error(`Conflicting card ID: ${entry.id}`);
      seenIds.add(entry.id);
      cards.push(entry);
      continue;
    }
    seenIds.add(id);
    const image = (previousImage || card.card_images?.[0])?.image_url_cropped;
    // The Card Decoder runs on Master Duel's card values. YGOPRODeck is used
    // only for stable passcodes and images because its generic card details can
    // temporarily disagree with the version available in Master Duel.
    const eventCard = sourceCard && !['spell', 'trap'].includes(sourceCard.frameType) ? sourceCard : {
      frameType: mapFrameType(card.type, card.frameType),
      attribute: card.attribute ?? null,
      level: card.linkval ?? card.rank ?? card.level ?? null,
      race: card.race,
      type: card.type,
      atk: card.atk ?? null,
      def: card.def ?? null
    };
    cards.push({
      ...eventCard,
      id,
      name: source.ko_name || previousById.get(id)?.name || card.name,
      nameEn: keepSourceId ? source.en_name : card.name,
      ...(card.name !== source.en_name ? { alternateNameEn: keepSourceId ? card.name : source.en_name } : {}),
      image_url: typeof image === 'string' && image.startsWith('https://') ? image : previousById.get(id)?.image_url ?? null
    });
  }
  if (unmatched.length) throw new Error(`카드 상세 정보와 결합하지 못한 카드가 있습니다: ${unmatched.slice(0, 5).join(', ')}${unmatched.length > 5 ? ` 외 ${unmatched.length - 5}장` : ''}`);
  if (cards.length !== seenSources.size) throw new Error('서로 다른 카드가 하나의 ID로 병합되었습니다.');
  validateCards(cards);
  if (previous.length && cards.length < previous.length * 0.9) throw new Error('응답 카드 수가 지나치게 적어 업데이트를 중단했습니다.');
  return cards;
}

export async function fetchJson(url, timeoutMs = 120000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`카드 서버 오류 (${response.status})`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchCardData(url) {
  const json = await fetchJson(url);
  if (!Array.isArray(json.data) || !json.data.length) throw new Error('카드 서버가 빈 데이터를 반환했습니다.');
  return json.data;
}

export async function fetchCardManifest(url) {
  const manifest = await fetchJson(url, 30000);
  if (!manifest || !Array.isArray(manifest.cards)) throw new Error('배포된 카드 데이터 형식이 올바르지 않습니다.');
  validateCards(manifest.cards);
  if (manifest.counts?.cards !== manifest.cards.length
    || manifest.counts?.monsters !== manifest.cards.filter(isMonster).length
    || !Number.isFinite(Date.parse(manifest.generatedAt))) {
    throw new Error('배포된 카드 목록과 기준 정보가 일치하지 않습니다.');
  }
  return manifest;
}
