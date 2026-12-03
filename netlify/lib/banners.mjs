// Picks a banner for an event's Discord post: the art of the dungeon or raid its title or note mentions.
// An officer can also pick one by hand on the site, or turn it off.
const ALIASES = {
  'molten core': ['mc'], 'blackwing lair': ['bwl'], 'zul gurub': ['zg'], 'onyxia s lair': ['ony', 'onyxia', 'onyxia lair'],
  'temple of ahn qiraj': ['aq40', 'aq 40'], 'ahn qiraj temple': ['aq40', 'aq 40'], 'ruins of ahn qiraj': ['aq20', 'aq 20'], 'naxxramas': ['naxx'],
  'blackrock depths': ['brd'], 'lower blackrock spire': ['lbrs'], 'upper blackrock spire': ['ubrs'], 'blackrock spire': ['lbrs', 'ubrs'],
  'stratholme': ['strat'], 'scholomance': ['scholo'], 'dire maul': ['dm'], 'scarlet monastery': ['sm'], 'ragefire chasm': ['rfc'],
  'wailing caverns': ['wc'], 'deadmines': ['vc'], 'shadowfang keep': ['sfk'], 'blackfathom deeps': ['bfd'], 'stockade': ['stocks', 'stockades'],
  'gnomeregan': ['gnomer'], 'razorfen kraul': ['rfk'], 'razorfen downs': ['rfd'], 'uldaman': ['ulda'], 'zul farrak': ['zf'],
  'maraudon': ['mara'], 'sunken temple': ['st'], 'temple of atal hakkar': ['st', 'sunken temple'],
  // New in Forever
  'hall of thanes': ['thanes'], 'ruins of lordaeron': ['lordaeron'], 'excavation site': ['excavation'], 'city of dalaran': ['dalaran'],
  'drowned city': ['drowned'], 'krol dok stronghold': ['krol dok', 'kroldok'], 'alcaz island prison': ['alcaz'], 'blackmaw hold': ['blackmaw'],
  'shaper s terrace': ['shapers terrace', 'shapers'], 'barrow deeps': ['barrow'], 'hyjal summit': ['hyjal']
};
const norm = t => ' ' + String(t || '').toLowerCase().replace(/[’'`]/g, ' ').replace(/^the\s+|\s+the\s+/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim() + ' ';

// Officers' own banners, for places Blizzard's web data doesn't have (Forever's new dungeons and raids).
export const FOREVER_PLACES = [
  ['Hall of Thanes', 'dungeon', 'thanes'], ['Ruins of Lordaeron', 'dungeon', 'lordaeron'], ['Excavation Site', 'dungeon', 'excavation'],
  ['City of Dalaran', 'dungeon', 'dalaran'], ['The Drowned City', 'dungeon', 'drowned'], ["Krol'dok Stronghold", 'dungeon', "krol'dok, kroldok"],
  ['Alcaz Island Prison', 'dungeon', 'alcaz'], ['Blackmaw Hold', 'dungeon', 'blackmaw'], ["Shaper's Terrace", 'dungeon', 'shapers terrace, shapers'],
  ['Barrow Deeps', 'raid', 'barrow'], ['Hyjal Summit', 'raid', 'hyjal']
];
export async function customPlaces(s) {
  let list = await s.get('meta/custom-banners', { type: 'json' });
  if (!list) list = FOREVER_PLACES.map(([name, kind, al], i) => ({ id: 'c' + (i + 1), name, kind, aliases: al, v: 0 }));
  return list;
}
const SITE = 'https://mysticdragons.org';
const customImg = x => x.v ? `${SITE}/api/banner?id=${encodeURIComponent(x.id)}&v=${x.v}` : '';

export async function instanceList(s) {
  const custom = (await customPlaces(s)).filter(x => x.v).map(x => ({ id: x.id, name: x.name, kind: x.kind, img: customImg(x), aliases: x.aliases, custom: true }));
  const names = new Set(custom.map(x => norm(x.name)));
  const blizz = ((await s.get('meta/instances', { type: 'json' }))?.list || []).filter(x => x.img && !names.has(norm(x.name)));
  return [...custom, ...blizz];
}
export async function bannerFor(s, ev) {
  if (!ev || ev.banner === 'none') return '';
  const list = await instanceList(s);
  if (ev.banner && ev.banner !== 'auto') return list.find(x => String(x.id) === String(ev.banner))?.img || '';
  const text = norm(`${ev.title} ${ev.note || ''}`);
  let best = null, bestLen = 0;
  for (const x of list) {
    const n = norm(x.name).trim();
    const extra = String(x.aliases || '').split(',').map(a => norm(a).trim()).filter(Boolean);
    for (const k of [n, ...(ALIASES[n] || []), ...extra]) {
      if (k && text.includes(' ' + k + ' ') && k.length > bestLen) { best = x; bestLen = k.length; }
    }
  }
  return best?.img || '';
}
