// Blizzard game data shared by the API and the scheduled recipe indexer.
export const API = 'https://us.api.blizzard.com';
export const NS = 'profile-forever-us';
const STATIC = 'static-forever-us';
export const RECIPE_V = 2; // bump to rebuild cached recipe details
export const COMPACT_V = 2; // bump to redo the short entries from stored details (no Blizzard calls)
export const STANDINGS = ['Hated', 'Hostile', 'Unfriendly', 'Neutral', 'Friendly', 'Honored', 'Revered', 'Exalted'];

export async function blizzToken(s) {
  const cached = await s.get('meta/blizz-token', { type: 'json' });
  if (cached && cached.expires > Date.now() + 60000) return cached.token;
  const id = process.env.BLIZZARD_CLIENT_ID, secret = process.env.BLIZZARD_CLIENT_SECRET;
  if (!id || !secret) return null;
  const r = await fetch('https://oauth.battle.net/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(id + ':' + secret).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials'
  });
  if (!r.ok) return null;
  const d = await r.json();
  await s.setJSON('meta/blizz-token', { token: d.access_token, expires: Date.now() + (d.expires_in || 3600) * 1000 });
  return d.access_token;
}

export async function bget(token, path, ns = NS) {
  const r = await fetch(`${API}${path}${path.includes('?') ? '&' : '?'}namespace=${ns}&locale=en_US`, { headers: { Authorization: 'Bearer ' + token } });
  if (!r.ok) return { status: r.status, body: null };
  return { status: 200, body: await r.json() };
}

// Item icons are static game data: look each one up once and keep it.
// Forever's own namespace first, then Classic and Retail (item ids are shared).
export async function iconFor(s, token, id) {
  let url = await s.get(`icon/${id}`);
  if (url && url.startsWith('none:') && Date.now() - Number(url.slice(5)) < 86400000) return '';
  if (!url || url.startsWith('none:')) {
    for (const ns of [STATIC, 'static-classic1x-us', 'static-us']) {
      const r = await bget(token, `/data/wow/media/item/${id}`, ns);
      url = (r.body?.assets || []).find(a => a.key === 'icon')?.value || '';
      if (url) break;
    }
    await s.set(`icon/${id}`, url || 'none:' + Date.now());
  }
  return /^https:\/\//.test(url || '') ? url : '';
}

// An item's item level from game data (the character API leaves it out for Forever). Kept forever once found.
export async function itemLevelFor(s, token, id) {
  const k = `ilvl/${id}`, got = await s.get(k);
  if (got && !got.startsWith('none:')) return Number(got) || null;
  if (got && Date.now() - Number(got.slice(5)) < 86400000) return null;
  let lvl = null;
  for (const ns of [STATIC, 'static-classic1x-us', 'static-us']) {
    const r = await bget(token, `/data/wow/item/${id}`, ns);
    if (r.body?.level) { lvl = r.body.level; break; }
  }
  await s.set(k, lvl ? String(lvl) : 'none:' + Date.now());
  return lvl;
}

const nm = o => (typeof o?.name === 'object' ? o.name?.en_US : o?.name) ?? '';
const ds = x => x?.display_string || x?.display?.display_string || '';

// The item that teaches a recipe ("Pattern: X", "Formula: X"…), found by name.
async function patternFor(token, recipeName) {
  const r = await bget(token, `/data/wow/search/item?name.en_US=${encodeURIComponent(recipeName)}&_pageSize=20`, STATIC);
  const want = ': ' + recipeName.toLowerCase();
  const hit = (r.body?.results || []).map(x => x.data).find(d => d?.item_class?.id === 9 && String(d.name?.en_US || '').toLowerCase().endsWith(want));
  if (!hit) return null;
  const it = (await bget(token, `/data/wow/item/${hit.id}`, STATIC)).body;
  const rq = it?.preview_item?.requirements || {};
  const rep = rq.reputation?.faction ? {
    faction: nm(rq.reputation.faction), fid: rq.reputation.faction.id, level: rq.reputation.min_reputation_level ?? null,
    text: rq.reputation.display_string || ''
  } : null;
  return { id: hit.id, name: hit.name?.en_US || '', quality: hit.quality?.type || '', skill: rq.skill?.level ?? null, rep };
}

// Everything the site shows about one recipe: the item it makes, reagents, and how it’s learned.
export async function recipeDetail(s, token, id) {
  const rec = (await bget(token, `/data/wow/recipe/${id}`, STATIC)).body;
  if (!rec) return null;
  const itemRef = rec.crafted_item || rec.alliance_crafted_item || rec.horde_crafted_item;
  const out = {
    v: RECIPE_V, id, name: nm(rec), description: rec.description || '',
    quantity: rec.crafted_quantity?.value ?? rec.crafted_quantity?.minimum ?? null,
    reagents: (rec.reagents || []).map(r => ({ name: nm(r.reagent), qty: r.quantity })),
    item: null, pattern: null, icon: ''
  };
  const jobs = [patternFor(token, out.name).catch(() => null)];
  if (itemRef?.id) jobs.push(bget(token, `/data/wow/item/${itemRef.id}`, STATIC).then(r => r.body));
  const [pattern, it] = await Promise.all(jobs);
  out.pattern = pattern;
  if (it) {
    const pv = it.preview_item || {};
    out.item = {
      id: itemRef.id, name: nm(it), quality: it.quality?.type || pv.quality?.type || '',
      binding: nm(pv.binding), slot: nm(pv.inventory_type), type: nm(pv.item_subclass) || nm(it.item_subclass),
      armor: ds(pv.armor), damage: ds(pv.weapon?.damage), speed: ds(pv.weapon?.attack_speed), dps: ds(pv.weapon?.dps),
      stats: (pv.stats || []).map(ds).filter(Boolean),
      spells: (pv.spells || []).map(sp => sp.description).filter(Boolean),
      durability: ds(pv.durability), level: ds(pv.requirements?.level), skill: ds(pv.requirements?.skill),
      description: pv.description || '', icon: ''
    };
    out.item.icon = await iconFor(s, token, itemRef.id);
  }
  // Enchants and the like make no item: use the recipe item’s icon instead.
  out.icon = out.item?.icon || (pattern ? await iconFor(s, token, pattern.id) : '');
  return out;
}

// The short version every search needs: one line of stats and the words to search in.
export function compact(d, prof) {
  const it = d.item;
  const short = t => String(t).replace(/^(Equip|Use|Chance on hit): /i, '');
  const bits = it
    ? [it.slot && it.slot !== 'Non-equippable' ? it.slot : '', it.type && it.type !== it.slot ? it.type : '', it.armor, it.dps, ...it.stats, ...it.spells.map(short)]
    : [d.description];
  const line = bits.filter(Boolean).join(' · ');
  return {
    cv: COMPACT_V, b: /picked up/i.test(it?.binding || '') ? 1 : 0, n: d.name, p: prof, q: it?.quality || '', ic: d.icon || '', l: line.slice(0, 240),
    // Extra words to search beyond the name and stat line: flavor text and reagents.
    t: [it?.description, it ? d.description : '', ...(d.reagents || []).map(r => r.name)].filter(Boolean).join(' | ').toLowerCase().slice(0, 300),
    sk: d.pattern?.skill ?? null,
    src: d.pattern ? { id: d.pattern.id, name: d.pattern.name } : null,
    rep: d.pattern?.rep || null
  };
}

// Every recipe each profession has, from Blizzard's profession data.
// Season of Discovery categories exist in the data but not on Forever, so they’re left out.
export async function buildCatalog(token) {
  const idx = (await bget(token, '/data/wow/profession/index', STATIC)).body;
  const profs = {};
  for (const p of (idx?.professions || []).filter(p => !/\[DNT\]|^test profession/i.test(p.name || ''))) {
    const pr = (await bget(token, `/data/wow/profession/${p.id}`, STATIC)).body;
    const recipes = [];
    for (const t of pr?.skill_tiers || []) {
      const tb = (await bget(token, `/data/wow/profession/${p.id}/skill-tier/${t.id}`, STATIC)).body;
      for (const c of tb?.categories || []) {
        if (/season of discovery/i.test(c.name || '')) continue;
        for (const r of c.recipes || []) if (r.id && r.name) recipes.push([r.id, r.name, c.name]);
      }
    }
    if (recipes.length) profs[p.name] = { id: p.id, recipes };
  }
  return { at: Date.now(), profs };
}


// Every dungeon and raid in Blizzard's journal: Forever's own data first (through the expansion list, or
// the plain instance list if that's all it has), then Classic's, then the Classic part of the main journal.
async function journalInstances(token) {
  for (const ns of [STATIC, 'static-classic1x-us', 'static-us']) {
    const out = [];
    const tiers = (await bget(token, '/data/wow/journal-expansion/index', ns)).body?.tiers || [];
    const pick = ns === 'static-us' ? tiers.filter(t => /classic/i.test(t.name || '')) : tiers;
    for (const t of pick) {
      const e = (await bget(token, `/data/wow/journal-expansion/${t.id}`, ns)).body;
      for (const x of e?.dungeons || []) out.push({ id: x.id, name: x.name, kind: 'dungeon' });
      for (const x of e?.raids || []) out.push({ id: x.id, name: x.name, kind: 'raid' });
    }
    if (!out.length && ns !== 'static-us') {
      for (const x of (await bget(token, '/data/wow/journal-instance/index', ns)).body?.instances || []) out.push({ id: x.id, name: x.name, kind: '' });
    }
    const seen = new Set(), list = out.filter(x => x.id && !seen.has(x.id) && seen.add(x.id));
    if (list.length) return { ns, list };
  }
  return { ns: '', list: [] };
}

// Where items drop: built a little at a time from Blizzard's dungeon journal (bosses and their loot).
// Forever's own journal if it has one; otherwise the Classic section of the main journal (item ids are shared).
export const SOURCES_V = 2;
export async function sourcesStep(s, token, left) {
  let st = await s.get('meta/item-sources', { type: 'json' });
  if (!st || st.v !== SOURCES_V) st = { v: SOURCES_V, ns: '', todo: null, items: {}, at: 0, done: false };
  if (st.done && Date.now() - st.at < 30 * 86400000) return st;
  if (st.done) { st.todo = null; st.done = false; }
  if (!st.todo) {
    const j = await journalInstances(token);
    st.ns = j.ns; st.todo = j.list.map(x => x.id);
    if (!st.todo.length) { st.done = true; st.at = Date.now(); await s.setJSON('meta/item-sources', st); return st; }
  }
  while (st.todo.length && left() > 4000) {
    const id = st.todo[0];
    const inst = (await bget(token, `/data/wow/journal-instance/${id}`, st.ns)).body;
    for (const enc of inst?.encounters || []) {
      const e = (await bget(token, `/data/wow/journal-encounter/${enc.id}`, st.ns)).body;
      for (const it of e?.items || []) {
        const iid = it.item?.id;
        if (iid) (st.items[iid] = st.items[iid] || []).push([enc.name || e?.name || '', inst?.name || '']);
      }
    }
    st.todo.shift();
  }
  if (!st.todo.length) { st.done = true; st.at = Date.now(); }
  await s.setJSON('meta/item-sources', st);
  return st;
}

// Dungeons and raids with Blizzard's art for each (the journal "tile" image), for event banners.
// Built once in the hourly job, then refreshed monthly.
export async function instancesStep(s, token, left) {
  let st = await s.get('meta/instances', { type: 'json' });
  if (st?.v === 2 && st.done && Date.now() - st.at < 30 * 86400000) return st;
  if (!st || st.v !== 2 || st.done) st = { v: 2, ns: '', todo: null, list: [], at: 0, done: false };
  if (!st.todo) {
    const j = await journalInstances(token);
    st.ns = j.ns; st.todo = j.list;
    if (!st.todo.length) { st.done = true; st.at = Date.now(); await s.setJSON('meta/instances', st); return st; }
  }
  while (st.todo.length && left() > 3000) {
    const x = st.todo.shift();
    const [m, inst] = await Promise.all([bget(token, `/data/wow/media/journal-instance/${x.id}`, st.ns), x.kind ? null : bget(token, `/data/wow/journal-instance/${x.id}`, st.ns)]);
    const img = (m.body?.assets || []).find(a => a.key === 'tile')?.value || (m.body?.assets || [])[0]?.value || '';
    const kind = x.kind || (/raid/i.test(inst?.body?.category?.type || '') ? 'raid' : 'dungeon');
    if (!st.list.some(y => y.id === x.id)) st.list.push({ ...x, kind, img: /^https:\/\//.test(img) ? img : '' });
  }
  if (!st.todo.length) { st.done = true; st.at = Date.now(); }
  await s.setJSON('meta/instances', st);
  return st;
}

// An item's tooltip data, by id or (when an award was typed in by hand) by its name. Kept once found.
export async function itemTip(s, token, id, name, fromBlizzard) {
  const lname = String(name || '').toLowerCase().trim();
  if (!id && lname) {
    const known = await s.get(`itemname/${encodeURIComponent(lname)}`);
    if (known && !known.startsWith('none:')) id = Number(known);
    else if (!known || Date.now() - Number(known.slice(5)) > 86400000) {
      for (const ns of [STATIC, 'static-classic1x-us', 'static-us']) {
        const r = await bget(token, `/data/wow/search/item?name.en_US=${encodeURIComponent(name)}&_pageSize=50`, ns);
        const hits = (r.body?.results || []).map(x => x.data).filter(d => String(d?.name?.en_US || '').toLowerCase() === lname);
        if (hits.length) { id = hits.sort((a, b) => b.id - a.id)[0].id; break; }
      }
      await s.set(`itemname/${encodeURIComponent(lname)}`, id ? String(id) : 'none:' + Date.now());
    }
  }
  if (!id) return null;
  const cached = await s.get(`itemtip/${id}`, { type: 'json' });
  if (cached && (cached.fromGear || (cached.at && Date.now() - cached.at < 7 * 86400000))) return cached;
  for (const ns of [STATIC, 'static-classic1x-us', 'static-us']) {
    const r = await bget(token, `/data/wow/item/${id}`, ns);
    const it = r.body;
    if (!it?.preview_item) continue;
    const tip = { ...fromBlizzard({ ...it.preview_item, name: it.name, level: { value: it.level } }), id, icon: await iconFor(s, token, id), at: Date.now() };
    await s.setJSON(`itemtip/${id}`, tip);
    return tip;
  }
  return cached || null;
}

// New Forever items often aren't in Blizzard's item data yet, but characters wearing them carry the full
// tooltip. Keep those, so the item's hover card works once anyone in the guild has it equipped.
export async function learnItems(s, items) {
  for (const it of items || []) {
    if (!it?.id || !it.name) continue;
    const k = `itemtip/${it.id}`;
    // Refreshed at most daily: Blizzard reworks items with hotfixes (like the Dec 14 raid loot changes).
    const had = await s.get(k, { type: 'json' });
    if (!had || !had.at || Date.now() - had.at > 86400000) {
      const { slotType, slot, enchant, canEnchant, ...rest } = it;
      await s.setJSON(k, { ...rest, enchant: [], set: rest.set ? { ...rest.set, items: rest.set.items.map(x => ({ ...x, on: false })), bonus: rest.set.bonus.map(x => ({ ...x, on: false })) } : null, fromGear: true, at: Date.now() });
    }
    const nk = `itemname/${encodeURIComponent(it.name.toLowerCase())}`;
    const known = await s.get(nk);
    if (!known || known.startsWith('none:')) await s.set(nk, String(it.id));
  }
}

// Items read in game by the addon's /mdkp scan: the tooltip exactly as the game shows it. Kept in 32 shards
// by item number, plus a name index.
const SHARDS = 32;
export async function saveScan(s, text) {
  const m = /^MDITEMS1:(\d+)#([\s\S]*)$/.exec(String(text || ''));
  if (!m) return { error: 'That isn’t an item scan.' };
  const at = Number(m[1]) * 1000, shards = {}, names = {};
  let n = 0;
  for (const row of m[2].split(';')) {
    const [idS, q, body] = row.split('~');
    const id = parseInt(idS, 10);
    if (!id || !body) continue;
    const lines = body.split('^').map(x => x.trim()).filter(Boolean).slice(0, 30);
    if (!lines.length) continue;
    (shards[id % SHARDS] ||= {})[id] = { n: lines[0], q: q === '' ? null : Number(q), l: lines.slice(1) };
    names[lines[0].toLowerCase()] = id;
    n++;
  }
  for (const [k, items] of Object.entries(shards)) {
    const cur = (await s.get(`itemscan/${k}`, { type: 'json' })) || {};
    await s.setJSON(`itemscan/${k}`, { ...cur, ...items });
  }
  const idx = (await s.get('itemscan/names', { type: 'json' })) || {};
  await s.setJSON('itemscan/names', { ...idx, ...names });
  await s.setJSON('itemscan/meta', { at, count: Object.keys({ ...idx, ...names }).length });
  return { ok: true, items: n };
}
const QN = ['poor', 'common', 'uncommon', 'rare', 'epic', 'legendary', 'artifact', 'heirloom'];
export async function scanTip(s, id, name) {
  if (!id && name) id = ((await s.get('itemscan/names', { type: 'json' })) || {})[String(name).toLowerCase().trim()] || 0;
  if (!id) return null;
  const it = ((await s.get(`itemscan/${id % SHARDS}`, { type: 'json' })) || {})[id];
  return it ? { id, name: it.n, quality: it.q == null ? '' : QN[it.q] || '', lines: it.l, fromScan: true } : null;
}

// Name search for typing an item in: every scanned item's name, best matches first.
let listCache = null;
export async function searchItems(s, q, max = 12) {
  q = String(q || '').toLowerCase().trim();
  if (q.length < 2) return [];
  const meta = (await s.get('itemscan/meta', { type: 'json' })) || {};
  if (!listCache || listCache.at !== meta.at) {
    let list = await s.get('itemscan/list', { type: 'json' });
    if (!list || list.at !== meta.at) {
      const items = [];
      for (let k = 0; k < SHARDS; k++) {
        const sh = (await s.get(`itemscan/${k}`, { type: 'json' })) || {};
        for (const [id, it] of Object.entries(sh)) items.push([Number(id), it.n, it.q, (it.l || []).find(x => / \| /.test(x) || /^(Head|Neck|Shoulder|Back|Chest|Wrist|Hands|Waist|Legs|Feet|Finger|Trinket|One-Hand|Two-Hand|Main Hand|Off Hand|Held In Off-hand|Ranged|Relic)/.test(x)) || '']);
      }
      list = { at: meta.at, items };
      await s.setJSON('itemscan/list', list);
    }
    listCache = list;
  }
  const words = q.split(/\s+/);
  const hits = [];
  for (const [id, n, qual, slot] of listCache.items) {
    const ln = n.toLowerCase();
    if (!words.every(w => ln.includes(w))) continue;
    hits.push({ id, name: n, quality: QN[qual] || '', slot: slot.replace(' | ', ', '), score: (ln === q ? 0 : ln.startsWith(q) ? 1 : ln.split(' ').some(w => w.startsWith(words[0])) ? 2 : 3) * 1000 + n.length });
  }
  return hits.sort((a, b) => a.score - b.score).slice(0, max).map(({ score, ...h }) => h);
}
