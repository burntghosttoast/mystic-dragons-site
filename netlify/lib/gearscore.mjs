// GearScore, worked out the way the classic GearScore addon does it: only item level, quality and slot count.
// Enchants and stats don't change it, so two purples of the same item level in the same slot score the same.
// Also: which slots could be enchanted and which are.

const SCALE = 1.8618;
// Item level above 120 uses table A, otherwise table B. Keyed by quality (2 green, 3 blue, 4 purple).
const TABLE_A = { 4: [91.45, 0.65], 3: [81.375, 0.8125], 2: [73, 1] };
const TABLE_B = { 4: [26, 1.2], 3: [0.75, 1.8], 2: [8, 2], 1: [0, 2.25] };
const QUALITY = { POOR: 0, COMMON: 1, UNCOMMON: 2, RARE: 3, EPIC: 4, LEGENDARY: 5, ARTIFACT: 6, HEIRLOOM: 7 };

// How much each slot counts. Blizzard's slot type → weight.
const SLOT = {
  HEAD: 1, NECK: 0.5625, SHOULDER: 0.75, CHEST: 1, WAIST: 0.75, LEGS: 1, FEET: 0.75, WRIST: 0.5625, HANDS: 0.75,
  FINGER_1: 0.5625, FINGER_2: 0.5625, TRINKET_1: 0.5625, TRINKET_2: 0.5625, BACK: 0.5625,
  MAIN_HAND: 1, OFF_HAND: 1, RANGED: 0.3164, SHIRT: 0, TABARD: 0
};

export function itemScore(it, cls) {
  const slot = it.slotType || '', inv = it.inv || '';
  let w = SLOT[slot];
  if (w == null || !it.level) return 0;
  if (slot === 'MAIN_HAND' && /TWOHWEAPON/.test(inv)) w = 2;
  if (/hunter/i.test(cls || '')) { // hunters: ranged counts a lot, melee weapons little
    if (slot === 'RANGED') w = 5.3224;
    else if (slot === 'MAIN_HAND' || slot === 'OFF_HAND') w *= 0.3164;
  }
  let q = QUALITY[it.quality] ?? 2, qs = 1, lvl = it.level;
  if (q === 5) { qs = 1.3; q = 4; }
  else if (q === 7) { q = 3; lvl = 187.05; }
  else if (q <= 1) { qs = 0.005; q = 2; }
  else if (q === 6) { q = 4; }
  const tab = lvl > 120 ? TABLE_A : TABLE_B;
  const ab = tab[q] || tab[2];
  return Math.max(0, Math.floor(((lvl - ab[0]) / ab[1]) * w * SCALE * qs));
}

// Slots an enchanter can enchant (rings need the enchanter's own skill, so they're left out).
const ENCHANTABLE = new Set(['HEAD', 'SHOULDER', 'BACK', 'CHEST', 'WRIST', 'HANDS', 'LEGS', 'FEET', 'MAIN_HAND']);
export function canEnchant(it) {
  if (ENCHANTABLE.has(it.slotType)) return true;
  return it.slotType === 'OFF_HAND' && /WEAPON|SHIELD/.test(it.inv || '') && !/HOLDABLE/.test(it.inv || '');
}

// Total GearScore and enchant count for a list of equipped items.
export function gearSummary(items, cls) {
  let gs = 0, can = 0, has = 0;
  for (const it of items || []) {
    gs += itemScore(it, cls);
    if (canEnchant(it)) { can++; if ((it.enchant || []).length) has++; }
  }
  return { gs, ench: has, enchOf: can };
}

// Blizzard's equipped_items → the fields above.
export const fromBlizzard = it => ({
  slotType: it.slot?.type || '', slot: it.slot?.name || '', inv: it.inventory_type?.type || '',
  quality: it.quality?.type || '', level: it.level?.value ?? null, name: it.name || '', id: it.item?.id ?? null,
  stats: (it.stats || []).map(st => st.display?.display_string).filter(Boolean),
  enchant: (it.enchantments || []).filter(e => !/^Socket|gem/i.test(e.enchantment_slot?.type || '')).map(e => e.display_string).filter(Boolean)
});
