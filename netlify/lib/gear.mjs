// Gear summary for the roster and character pages: average item level and enchants.
// (We tried GearScore, but it only weighs item level, quality and slot, and it mis-scores melee hunters.)

const SKIP = new Set(['SHIRT', 'TABARD']);
// Average item level of what's equipped, like the character sheet: a two-hander counts for both hands.
export function avgItemLevel(items) {
  let sum = 0, n = 0, twoHand = false, off = false;
  for (const it of items || []) {
    if (SKIP.has(it.slotType) || !it.level) continue;
    sum += it.level; n++;
    if (it.slotType === 'MAIN_HAND' && /TWOHWEAPON/.test(it.inv || '')) twoHand = it.level;
    if (it.slotType === 'OFF_HAND') off = true;
  }
  if (twoHand && !off) { sum += twoHand; n++; }
  return n ? Math.round(sum / n * 10) / 10 : null;
}

// Slots an enchanter can enchant (rings need the enchanter's own skill, so they're left out).
const ENCHANTABLE = new Set(['HEAD', 'SHOULDER', 'BACK', 'CHEST', 'WRIST', 'HANDS', 'LEGS', 'FEET', 'MAIN_HAND']);
export function canEnchant(it) {
  if (ENCHANTABLE.has(it.slotType)) return true;
  return it.slotType === 'OFF_HAND' && /WEAPON|SHIELD/.test(it.inv || '') && !/HOLDABLE/.test(it.inv || '');
}

// Average item level and enchant count for a list of equipped items.
export function gearSummary(items) {
  let can = 0, has = 0;
  for (const it of items || []) if (canEnchant(it)) { can++; if ((it.enchant || []).length) has++; }
  return { ilvl: avgItemLevel(items), ench: has, enchOf: can };
}

// Blizzard's equipped_items → the fields above.
export const fromBlizzard = it => ({
  slotType: it.slot?.type || '', slot: it.slot?.name || '', inv: it.inventory_type?.type || '',
  quality: it.quality?.type || '', level: it.level?.value ?? null, name: it.name || '', id: it.item?.id ?? null,
  stats: (it.stats || []).map(st => st.display?.display_string).filter(Boolean),
  enchant: (it.enchantments || []).filter(e => !/^Socket|gem/i.test(e.enchantment_slot?.type || '')).map(e => e.display_string).filter(Boolean)
});
