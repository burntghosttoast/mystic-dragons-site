import crypto from 'node:crypto';
import { canEnchant, gearSummary, fromBlizzard } from '../lib/gear.mjs';
import { instanceList, customPlaces, bannerFor } from '../lib/banners.mjs';
// Guild roster API for Mystic Dragons (WoW Forever).
// - Syncs the guild roster from Blizzard's Forever API (no realms; profile-forever-us).
// - Characters are claimed per browser (random device id); no logins.
// - Raid signups and a change log live in Netlify Blobs (store "guild").
import { getStore } from '@netlify/blobs';
import { DEFAULT_CODES } from '../lib/summary.mjs';
import { handleDiscord, refreshBoard, postReminder, registerCommands, voiceChannels, syncDiscordEvent, postBoard, deleteDiscordEvent, textChannels, postRecruit, updateRecruitPost, postRoster, guildRoles } from '../lib/discordbot.mjs';
import * as EV from '../lib/events.mjs';
import { backup as dkpBackup } from '../lib/dkpbackup.mjs';
import * as DKP from '../lib/dkp.mjs';
import { makeLock, checkLock, tooMany, failed } from '../lib/lock.mjs';
import { blizzToken, bget, iconFor, itemLevelFor, recipeDetail, instancesStep, sourcesStep, RECIPE_V, itemTip, learnItems, saveScan, scanTip, searchItems } from '../lib/gamedata.mjs';

const CLASSES = {
  Warrior: ['Tank', 'Melee DPS'], Paladin: ['Tank', 'Healer', 'Melee DPS'], Hunter: ['Ranged DPS', 'Melee DPS'],
  Rogue: ['Melee DPS'], Priest: ['Healer', 'Ranged DPS'], Shaman: ['Healer', 'Melee DPS', 'Ranged DPS'],
  Mage: ['Ranged DPS'], Warlock: ['Ranged DPS'], Druid: ['Tank', 'Healer', 'Melee DPS', 'Ranged DPS']
};
// Specs people pick on the site, and the raid role each one fills.
const SPECS = {
  Warrior: [['Arms', 'Melee DPS'], ['Fury', 'Melee DPS'], ['Protection', 'Tank']],
  Paladin: [['Holy', 'Healer'], ['Protection', 'Tank'], ['Retribution', 'Melee DPS']],
  Hunter: [['Beast Mastery', 'Ranged DPS'], ['Marksmanship', 'Ranged DPS'], ['Survival', 'Ranged DPS']],
  Rogue: [['Assassination', 'Melee DPS'], ['Combat', 'Melee DPS'], ['Subtlety', 'Melee DPS']],
  Priest: [['Discipline', 'Healer'], ['Holy', 'Healer'], ['Shadow', 'Ranged DPS']],
  Shaman: [['Elemental', 'Ranged DPS'], ['Enhancement', 'Melee DPS'], ['Restoration', 'Healer']],
  Mage: [['Arcane', 'Ranged DPS'], ['Fire', 'Ranged DPS'], ['Frost', 'Ranged DPS']],
  Warlock: [['Affliction', 'Ranged DPS'], ['Demonology', 'Ranged DPS'], ['Destruction', 'Ranged DPS']],
  Druid: [['Balance', 'Ranged DPS'], ['Feral (Cat)', 'Melee DPS'], ['Feral (Bear)', 'Tank'], ['Restoration', 'Healer']]
};
const CLASS_IDS = { 1: 'Warrior', 2: 'Paladin', 3: 'Hunter', 4: 'Rogue', 5: 'Priest', 7: 'Shaman', 8: 'Mage', 9: 'Warlock', 11: 'Druid' };
const DEC9 = ['Yes', 'Not sure yet', 'No'];
const LATER = ['Yes', 'Probably', 'Not sure yet', 'Not planning to raid'];
const ETA = ['Sometime in December', 'After the holidays', 'No idea yet'];
const ATTUNE = ['I’ve done it', 'I’ll try to do it', 'I’ll need help', 'What attunement?', 'Probably won’t have time'];

const GUILD = 'mystic-dragons';
const SYNC_EVERY_MS = 20 * 60 * 1000;
const CATCHUP_EVERY_MS = 60 * 1000; // while names/races are still missing
const PROFILE_EVERY_MS = 6 * 60 * 60 * 1000;
const PROF_EVERY_MS = 6 * 60 * 60 * 1000; // professions and known recipes
const PROF_V = 2; // bump to re-collect professions after format changes
const INFO_TTL_MS = 30 * 60 * 1000;
const INFO_V = 6; // bump to refresh cached game data after format changes

const store = () => getStore({ name: 'guild', consistency: 'strong' });
const slug = n => String(n || '').trim().toLowerCase().normalize('NFKC').replace(/\s+/g, ' ');
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const pick = (v, list) => (list.includes(v) ? v : '');
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const manualKey = name => 'm-' + slug(name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Sync runs take a while; write only the fields it changed onto a fresh copy, so edits made meanwhile
// (a removed password, a claim, specs) aren't undone by the copy the sync read at the start.
async function patchChar(s, key, before, after) {
  const cur = await s.get(`char/${key}`, { type: 'json' });
  if (!cur) return s.setJSON(`char/${key}`, after);
  const out = { ...cur };
  for (const k of new Set([...Object.keys(before || {}), ...Object.keys(after)])) {
    if (JSON.stringify(before?.[k]) === JSON.stringify(after[k])) continue;
    if (k in after) out[k] = after[k]; else delete out[k];
  }
  return s.setJSON(`char/${key}`, out);
}
// Loot the game hadn't named yet when it was synced ("Item 278239"): name it from the item scan.
const UNNAMED = /^Item \d+$/;
async function nameItems(s, list) {
  for (const t of list) {
    if (t.kind !== 'award' || !t.itemId || (t.item && !UNNAMED.test(t.item))) continue;
    const tip = await scanTip(s, t.itemId).catch(() => null);
    if (tip?.name) t.item = tip.name;
  }
  return list;
}
async function allChars(s) {
  const { blobs } = await s.list({ prefix: 'char/' });
  const docs = await Promise.all(blobs.map(b => s.get(b.key, { type: 'json' })));
  return docs.filter(Boolean);
}
async function log(s, action, name, device, details = {}) {
  const at = new Date().toISOString();
  await s.setJSON(`log/${at}-${Math.random().toString(36).slice(2, 8)}`, { at, action, character: name, device: String(device).slice(0, 12), ...details });
}
function roleFields(body, cls, prev = {}) {
  const specs = SPECS[cls] || [], roleOf = n => (specs.find(x => x[0] === n) || [])[1];
  if (typeof body.main_spec === 'string') {
    // Specs picked: the roles follow from them.
    const main = roleOf(body.main_spec) ? body.main_spec : '';
    const also = [...new Set((Array.isArray(body.also_specs) ? body.also_specs : []).map(String).filter(x => roleOf(x) && x !== main))];
    const mainRole = main ? roleOf(main) : '';
    return { main_spec: main, also_specs: also, main_role: mainRole, also_play: [...new Set(also.map(roleOf))].filter(r => r !== mainRole) };
  }
  const roles = CLASSES[cls] || [];
  const main = roles.includes(body.main_role) ? body.main_role : (roles.length === 1 ? roles[0] : (roles.includes(prev.main_role) ? prev.main_role : ''));
  const also = (Array.isArray(body.also_play) ? body.also_play : String(body.also_play || '').split(','))
    .map(x => String(x).trim()).filter(x => roles.includes(x) && x !== main);
  return { main_role: main, also_play: [...new Set(also)], main_spec: prev.main_spec && roleOf(prev.main_spec) === main ? prev.main_spec : '', also_specs: prev.also_specs || [] };
}
const publicChar = c => ({
  key: c.key, name: c.name, first: c.first || c.name, cls: c.cls, level: c.level, race: c.race || '', rank: c.rank ?? null,
  main_role: c.main_role || '', also_play: c.also_play || [], main_spec: c.main_spec || '', also_specs: c.also_specs || [], synced: !!c.synced, in_guild: c.in_guild !== false,
  claimed: (c.claims || []).length > 0, locked: !!c.lock, alt_of: c.alt_of || '', updated_at: c.updated_at,
  gear: c.gear ? { ilvl: c.gear.ilvl ?? null, ench: c.gear.ench, enchOf: c.gear.enchOf } : null
});
async function moveSignup(s, fromKey, toKey) {
  for (const ev of await EV.allEvents(s)) {
    const sign = await s.get(`signup/${ev.id}/${fromKey}`, { type: 'json' });
    if (sign && !(await s.get(`signup/${ev.id}/${toKey}`))) await s.setJSON(`signup/${ev.id}/${toKey}`, sign);
    if (sign) await s.delete(`signup/${ev.id}/${fromKey}`);
  }
}
const evPublic = e => ({ id: e.id, title: e.title, type: e.type, optional: !!e.optional, pts: e.pts || null, date: e.date, start: e.start, end: e.end, note: e.note || '', extras: !!e.extras,
  when: EV.whenLabel(e), discord: e.discord?.id ? `https://discord.com/events/${e.discord.guild}/${e.discord.id}` : '', board: !!e.board, channel: e.channel || '', archived: !!e.archived });
const signPublic = sg => sg ? { answer: EV.answerOf(sg), dec9: EV.answerOf(sg), attune: sg.attune || '', later: sg.later || '', eta: sg.eta || '', discord: sg.discord || '' } : null;

/* ---------- Blizzard ---------- */
// The Forever character slug is "first-last"; take it from the roster's link when it has one.
const slugFromHref = href => { const m = /\/profile\/wow\/character\/(?:[^/?]+\/)?([^/?]+)\?/.exec(String(href || '')); return m ? decodeURIComponent(m[1]) : ''; };
const titleCase = sl => sl.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

function syncDue(meta, force) {
  if (force || !meta) return true;
  return Date.now() - meta.at > (meta.pending ? CATCHUP_EVERY_MS : SYNC_EVERY_MS);
}
async function syncGuild(s, force) {
  const meta = await s.get('meta/sync', { type: 'json' });
  if (!syncDue(meta, force)) return meta;
  await s.setJSON('meta/sync', { ...(meta || {}), at: Date.now() });
  try {
    const token = await blizzToken(s);
    if (!token) return meta;
    const res = await bget(token, `/data/wow/guild/${GUILD}/roster`);
    if (!res.body) return meta;
    const members = (res.body.members || []).map(m => ({
      id: m.character?.id, first: clean(m.character?.name, 24), level: parseInt(m.character?.level, 10) || 1,
      cls: CLASS_IDS[m.character?.playable_class?.id] || '', rank: m.rank, bslug: slugFromHref(m.character?.key?.href)
    })).filter(m => m.id && m.first && m.cls);

    let existing = await allChars(s);
    const byKey = new Map(existing.map(c => [c.key, c]));
    const now = new Date().toISOString();
    const firstCount = {};
    members.forEach(m => { firstCount[slug(m.first)] = (firstCount[slug(m.first)] || 0) + 1; });

    const writes = [];
    for (const m of members) {
      const key = 'b' + m.id;
      let doc = byKey.get(key);
      const fresh = !doc;
      if (!doc) {
        // Carry over anything saved before the sync existed (keyed by first or full name).
        const legacy = existing.find(c => !c.bid && c.key !== key && (
          slug(c.name) === slug(m.first) || (firstCount[slug(m.first)] === 1 && slug(c.name).split(' ')[0] === slug(m.first))));
        doc = { key, claims: [], created_at: now };
        if (legacy) {
          doc.claims = legacy.claims || [];
          if (legacy.cls === m.cls) { doc.main_role = legacy.main_role; doc.also_play = legacy.also_play; doc.main_spec = legacy.main_spec || ''; doc.also_specs = legacy.also_specs || []; doc.cls = m.cls; }
          if (slug(legacy.name).includes(' ')) doc.typed_name = legacy.name;
          await moveSignup(s, legacy.key || slug(legacy.name), key);
          await s.delete(`char/${legacy.key || slug(legacy.name)}`);
          existing = existing.filter(c => c !== legacy);
          byKey.delete(legacy.key);
          await log(s, 'merge', m.first, 'system', { from: legacy.name });
        }
      }
      const roles = CLASSES[m.cls];
      const keepRoles = doc.cls ? doc.cls === m.cls : false;
      const bslug = m.bslug && m.bslug.includes('-') ? m.bslug : (doc.bslug || '');
      const next = {
        ...doc, key, bid: m.id, first: m.first, cls: m.cls, level: Math.max(m.level, doc.cls === m.cls ? doc.profile_level || 0 : 0), rank: m.rank, synced: true, in_guild: true,
        bslug, name: doc.surname ? `${m.first} ${doc.surname}` : (bslug ? titleCase(bslug) : (doc.typed_name || m.first)),
        main_role: keepRoles ? doc.main_role || '' : (roles.length === 1 ? roles[0] : ''),
        also_play: keepRoles ? doc.also_play || [] : [],
        main_spec: keepRoles ? doc.main_spec || '' : '',
        also_specs: keepRoles ? doc.also_specs || [] : [],
        updated_at: !fresh && doc.level === Math.max(m.level, doc.profile_level || 0) && doc.cls === m.cls ? doc.updated_at : now
      };
      if (JSON.stringify(doc) !== JSON.stringify(next)) writes.push([key, doc, next]);
      byKey.set(key, next);
    }
    for (let i = 0; i < writes.length; i += 25) await Promise.all(writes.slice(i, i + 25).map(([k, b, v]) => patchChar(s, k, b, v)));
    const ids = new Set(members.map(m => 'b' + m.id));
    for (const c of byKey.values()) if (c.synced && c.in_guild && !ids.has(c.key)) await patchChar(s, c.key, c, { ...c, in_guild: false });

    // Fold any remaining hand-added or older copies into the matching guild character.
    const aliases = (await s.get('meta/aliases', { type: 'json' })) || {};
    for (const c of [...byKey.values()]) {
      if (c.bid || !c.key) continue;
      const first = slug(c.name).split(' ')[0];
      const twin = members.filter(m => slug(m.first) === first && (!c.cls || m.cls === c.cls));
      if (twin.length !== 1) continue;
      const key = 'b' + twin[0].id, target = byKey.get(key);
      if (!target) continue;
      target.claims = [...new Set([...(target.claims || []), ...(c.claims || [])])].slice(-10);
      if (!target.main_role && c.cls === target.cls) { target.main_role = c.main_role || ''; target.also_play = c.also_play || []; target.main_spec = c.main_spec || ''; target.also_specs = c.also_specs || []; }
      if (!target.typed_name && slug(c.name).includes(' ')) target.typed_name = c.name;
      await s.setJSON(`char/${key}`, target);
      await moveSignup(s, c.key, key);
      await s.delete(`char/${c.key}`);
      byKey.delete(c.key);
      aliases[c.key] = key;
      await log(s, 'merge', target.first, 'system', { from: c.name });
    }
    await s.setJSON('meta/aliases', aliases);

    // Fill in surnames and race from character profiles, a few per sync.
    const todo = [...byKey.values()].filter(c => c.synced && ids.has(c.key) && (!c.profile_at || Date.now() - c.profile_at > PROFILE_EVERY_MS || (!c.gear && (c.level || 0) >= 50)))
      .sort((a, b) => (a.profile_at || 0) - (b.profile_at || 0));
    const batchTodo = todo.slice(0, 30);
    for (let i = 0; i < batchTodo.length; i += 10) {
      await Promise.all(batchTodo.slice(i, i + 10).map(async c => {
        const tries = [c.bslug, c.typed_name && slug(c.typed_name).replace(/ /g, '-')].filter(Boolean);
        let prof = null;
        for (const t of tries) { const r = await bget(token, `/profile/wow/character/${encodeURIComponent(t)}`); if (r.body) { prof = r.body; c.bslug = t; break; } }
        const upd = { ...c, profile_at: Date.now() };
        if (prof) {
          upd.surname = clean(prof.surname, 24);
          upd.name = upd.surname ? `${c.first} ${upd.surname}` : (c.bslug ? titleCase(c.bslug) : c.first);
          upd.race = clean(prof.race?.name, 24);
          if (prof.level) { upd.profile_level = prof.level; upd.level = Math.max(upd.level || 1, prof.level); }
          upd.faction = clean(prof.faction?.name, 16);
          if ((prof.level || 0) >= 50) { // item level and enchants for the roster
            const eq = await bget(token, `/profile/wow/character/${encodeURIComponent(c.bslug)}/equipment`);
            if ((eq.body?.equipped_items || []).length) {
              const items = eq.body.equipped_items.map(fromBlizzard);
              await Promise.all(items.map(async it => { if (!it.level && it.id) it.level = await itemLevelFor(s, token, it.id).catch(() => null); }));
              const g = gearSummary(items); upd.gear = { ...g, ilvl: g.ilvl ?? prof.equipped_item_level ?? null, at: Date.now() };
              await learnItems(s, items).catch(() => {});
            }
          }
        }
        await patchChar(s, c.key, c, upd);
      }));
    }
    // Professions and known recipes for the crafting directory, a few per sync.
    const profTodo = [...byKey.values()].filter(c => c.synced && ids.has(c.key) && c.bslug && (!c.prof_at || c.prof_v !== PROF_V || Date.now() - c.prof_at > PROF_EVERY_MS))
      .sort((a, b) => (a.prof_at || 0) - (b.prof_at || 0));
    const profBatch = profTodo.slice(0, 30);
    for (let i = 0; i < profBatch.length; i += 10) {
      await Promise.all(profBatch.slice(i, i + 10).map(async c => {
        const r = await bget(token, `/profile/wow/character/${encodeURIComponent(c.bslug)}/professions`);
        if (r.body) await s.setJSON(`prof/${c.key}`, profList(r.body));
        else if (r.status === 404) await s.setJSON(`prof/${c.key}`, []);
        const cur = (await s.get(`char/${c.key}`, { type: 'json' })) || c;
        await s.setJSON(`char/${c.key}`, { ...cur, prof_at: Date.now(), prof_v: PROF_V });
      }));
    }
    const out = { at: Date.now(), ok: true, members: members.length, pending: todo.length > batchTodo.length || profTodo.length > profBatch.length };
    await s.setJSON('meta/sync', out);
    return out;
  } catch (_) { return meta; }
}

// Item icons are static game data: look each one up once and keep it.
// Forever's own namespace first, then Classic and Retail (item ids are shared).
async function addIcons(s, token, info) {
  const ids = [...new Set((info.equipment || []).map(it => it.id).filter(Boolean))];
  const got = await Promise.all(ids.map(async id => [id, await iconFor(s, token, id), await itemLevelFor(s, token, id).catch(() => null)]));
  const icon = Object.fromEntries(got.map(g => [g[0], g[1]])), lvl = Object.fromEntries(got.map(g => [g[0], g[2]]));
  (info.equipment || []).forEach(it => { it.icon = icon[it.id] || ''; if (!it.level && lvl[it.id]) it.level = lvl[it.id]; });
  info.gear = gearSummary(info.equipment);
  if (info.gear.ilvl == null && info.profile?.item_level) info.gear.ilvl = info.profile.item_level;
  info.icons_v = 3;
}

// Everything Blizzard has on one character, cached for half an hour.
async function characterInfo(s, c) {
  const cached = await s.get(`info/${c.key}`, { type: 'json' });
  if (cached && cached.v === INFO_V && Date.now() - cached.at < INFO_TTL_MS) {
    if (cached.available && cached.icons_v !== 3) {
      const token = await blizzToken(s);
      if (token) { await addIcons(s, token, cached); await s.setJSON(`info/${c.key}`, cached); }
    }
    return cached;
  }
  const token = await blizzToken(s);
  if (!token || !c.bslug) return { at: Date.now(), available: false };
  const base = `/profile/wow/character/${encodeURIComponent(c.bslug)}`;
  const parts = ['', '/character-media', '/equipment', '/professions', '/specializations', '/reputations', '/pvp-summary', '/titles',
    '/encounters/raids', '/encounters/dungeons', '/collections/mounts', '/collections/pets', '/collections/toys', '/achievements', '/achievements/statistics', '/quests/completed'];
  const res = {};
  for (let i = 0; i < parts.length; i += 6) {
    const batch = await Promise.all(parts.slice(i, i + 6).map(p => bget(token, base + p)));
    batch.forEach((r, j) => { res[parts[i + j] || 'profile'] = r.body; });
  }
  const p = res.profile || {};
  const nm = o => o?.name ?? '';
  const info = {
    v: INFO_V, at: Date.now(), available: !!res.profile,
    profile: res.profile && {
      name: p.name, surname: p.surname, level: p.level, experience: p.experience, race: nm(p.race), cls: nm(p.character_class),
      gender: nm(p.gender), faction: nm(p.faction), guild: nm(p.guild), ruleset: nm(p.ruleset), title: p.active_title?.display_string || '',
      item_level: p.equipped_item_level ?? p.average_item_level ?? null, achievement_points: p.achievement_points ?? null,
      last_login: p.last_login_timestamp || null
    },
    media: (res['/character-media']?.assets || []).map(a => ({ key: a.key, url: a.value })).filter(a => /^https:\/\//.test(a.url)),
    equipment: (res['/equipment']?.equipped_items || []).map(fromBlizzard).map(it => ({ ...it, canEnchant: canEnchant(it) })),
    professions: ['primaries', 'secondaries'].flatMap(k => (res['/professions']?.[k] || []).map(pr => ({
      name: nm(pr.profession), primary: k === 'primaries',
      tiers: (pr.tiers || [pr]).map(t => ({ name: nm(t.tier) || nm(pr.profession), skill: t.skill_points ?? null, max: t.max_skill_points ?? null,
        recipes: Array.isArray(t.known_recipes) ? t.known_recipes.map(nm).filter(Boolean) : null }))
    }))),
    specs: (res['/specializations']?.specialization_groups || []).map(g => ({
      active: !!g.is_active,
      trees: (g.specializations || []).map(sp => ({ name: sp.specialization_name || nm(sp.specialization), points: sp.spent_points ?? null }))
    })),
    reputations: (res['/reputations']?.reputations || []).map(r => ({ name: nm(r.faction), standing: nm(r.standing), value: r.standing?.value ?? null, max: r.standing?.max ?? null })),
    pvp: res['/pvp-summary'] ? { honorable_kills: res['/pvp-summary'].honorable_kills ?? null, rank: res['/pvp-summary'].pvp_rank ?? null } : null,
    titles: (res['/titles']?.titles || []).map(nm),
    raids: (res['/encounters/raids']?.expansions || []).flatMap(x => (x.instances || []).map(inst => ({
      name: nm(inst.instance),
      modes: (inst.modes || []).map(md => ({ mode: nm(md.difficulty), status: nm(md.status), done: md.progress?.completed_count ?? null, total: md.progress?.total_count ?? null }))
    }))),
    dungeons: (res['/encounters/dungeons']?.expansions || []).flatMap(x => (x.instances || []).map(inst => ({
      name: nm(inst.instance),
      kills: (inst.modes || []).reduce((n, md) => n + (md.progress?.encounters || []).reduce((a, e) => a + (e.completed_count || 0), 0), 0)
    }))),
    collections: {
      mounts: (res['/collections/mounts']?.mounts || []).length,
      pets: (res['/collections/pets']?.pets || []).length,
      toys: (res['/collections/toys']?.toys || []).length
    },
    achievements: res['/achievements'] ? { points: res['/achievements'].total_points ?? null, count: res['/achievements'].total_quantity ?? null } : null,
    quests_completed: (res['/quests/completed']?.quests || []).length,
    statistics: (res['/achievements/statistics']?.categories || []).map(cat => ({
      name: cat.name,
      stats: [...(cat.statistics || []), ...(cat.sub_categories || []).flatMap(sc => sc.statistics || [])].map(st => ({ name: st.name, value: st.quantity }))
    })).filter(cat => cat.stats.length)
  };

  await addIcons(s, token, info);
  await s.setJSON(`info/${c.key}`, info);
  await learnItems(s, info.equipment).catch(() => {});
  // Keep the roster's item level and level as fresh as the character page.
  const cur = await s.get(`char/${c.key}`, { type: 'json' });
  const lvl = Math.min(60, parseInt(info.profile?.level, 10) || 0);
  // Missing surname (the roster only had a first name): take it from the profile while we have it.
  const sur = clean(info.profile?.surname || '', 24);
  const needName = sur && !cur?.surname && cur?.first;
  if (cur && (info.equipment.length || lvl > (cur.level || 0) || needName)) {
    await s.setJSON(`char/${c.key}`, { ...cur, ...(info.equipment.length ? { gear: { ...info.gear, at: Date.now() } } : {}),
      ...(lvl > (cur.level || 0) ? { level: lvl, profile_level: lvl } : {}),
      ...(needName ? { surname: sur, name: `${cur.first} ${sur}` } : {}) });
  }
  return info;
}

// One-time import of signups made through the old Netlify form.
async function seedFromForms(s, context) {
  if (await s.get('meta/seeded')) return;
  await s.set('meta/seeded', new Date().toISOString());
  const token = process.env.NETLIFY_TOKEN;
  if (!token) return;
  const headers = { Authorization: `Bearer ${token}` };
  const siteId = context?.site?.id || process.env.SITE_ID;
  try {
    const forms = await (await fetch(`https://api.netlify.com/api/v1/sites/${siteId}/forms`, { headers })).json();
    const form = Array.isArray(forms) && forms.find(f => f.name === 'raid-signup');
    if (!form) return;
    let subs = [];
    for (let page = 1; page < 20; page++) {
      const b = await (await fetch(`https://api.netlify.com/api/v1/forms/${form.id}/submissions?per_page=100&page=${page}`, { headers })).json();
      if (!Array.isArray(b) || !b.length) break;
      subs = subs.concat(b);
      if (b.length < 100) break;
    }
    subs.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    const latest = new Map();
    for (const sub of subs) { const d = sub.data || {}; if (d.character && CLASSES[d.class]) latest.set(slug(d.character), { d, at: sub.created_at }); }
    for (const [, { d, at }] of latest) {
      const name = clean(d.character, 32), key = manualKey(name);
      await s.setJSON(`char/${key}`, { key, name, cls: d.class, level: Math.min(60, parseInt(d.level, 10) || 1), ...roleFields(d, d.class), claims: [], created_at: at, updated_at: at });
      await s.setJSON(`signup/dec9/${key}`, {
        dec9: pick(d.dec9, DEC9), later: pick(d.raid_after, LATER), eta: pick(d.ready_by, ETA),
        attune: pick(d.attunement, ATTUNE), discord: clean(d.discord, 40), notes: clean(d.notes, 1000), at
      });
    }
    await log(s, 'import', `${latest.size} characters`, 'system');
  } catch (_) { /* keep whatever was imported */ }
}

// Earlier versions stored characters under their name; give them keys.
async function migrateKeys(s) {
  if (await s.get('meta/keys-v2')) return;
  for (const c of await allChars(s)) {
    if (c.key) continue;
    const oldKey = slug(c.name), key = manualKey(c.name);
    const { synced, ...rest } = c;
    await s.setJSON(`char/${key}`, { ...rest, key });
    await moveSignup(s, oldKey, key);
    await s.delete(`char/${oldKey}`);
  }
  await s.set('meta/keys-v2', '1');
}

function profList(body) {
  const nm = o => o?.name ?? '';
  return ['primaries', 'secondaries'].flatMap(k => (body?.[k] || []).map(pr => {
    const tiers = pr.tiers || [pr];
    return {
      name: nm(pr.profession), primary: k === 'primaries',
      skill: Math.max(0, ...tiers.map(t => t.skill_points || 0)), max: Math.max(0, ...tiers.map(t => t.max_skill_points || 0)),
      recipes: [...new Map(tiers.flatMap(t => (t.known_recipes || []).filter(r => nm(r)).map(r => [nm(r), { id: r.id ?? null, name: nm(r) }]))).values()]
        .sort((a, b) => a.name.localeCompare(b.name))
    };
  })).filter(p => p.name);
}

/* ---------- Officers ---------- */
const rid = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
async function officerRoute(s, route, body, reqUrl = '') {
  if (route === 'officer/login') {
    const expected = process.env.OFFICER_PASSWORD;
    if (!expected) return json({ error: 'The officer password hasn’t been set up yet.' }, 503);
    const who = clean(body.name, 40);
    const key = 'officer-tries/' + clean(body.device, 64);
    const tries = (await s.get(key, { type: 'json' })) || { n: 0, at: 0 };
    if (tries.n >= 5 && Date.now() - tries.at < 10 * 60 * 1000) return json({ error: 'Too many tries. Wait a few minutes.' }, 429);
    if (String(body.password || '') !== expected) {
      await s.setJSON(key, { n: Date.now() - tries.at > 10 * 60 * 1000 ? 1 : tries.n + 1, at: Date.now() });
      return json({ error: 'That’s not the officer password.' }, 403);
    }
    const token = rid() + rid();
    await s.setJSON(`officer-session/${token}`, { who: who || 'Officer', at: Date.now() });
    await log(s, 'officer-login', who || 'Officer', body.device || 'web');
    return json({ ok: true, token, who: who || 'Officer' });
  }
  const sess = body.token ? await s.get(`officer-session/${clean(body.token, 100)}`, { type: 'json' }) : null;
  if (!sess || Date.now() - sess.at > 60 * 24 * 60 * 60 * 1000) return json({ error: 'Officer login expired. Log in again.', needsLogin: true }, 401);
  const who = sess.who;

  if (route === 'officer/data') {
    const chars = await allChars(s);
    const ev = await EV.pickEvent(s, clean(body.event, 80));
    const signs = ev ? await EV.backfillFirst(s, ev, chars, await EV.signupsFor(s, ev, chars)) : chars.map(() => null);
    const { blobs } = await s.list({ prefix: 'log/' });
    const recent = blobs.map(b => b.key).sort().reverse().slice(0, 200);
    const logs = (await Promise.all(recent.map(k => s.get(k, { type: 'json' })))).filter(Boolean);
    return json({
      who,
      characters: chars.filter(c => c.key).map((c, i) => ({ ...publicChar(c), claims: (c.claims || []).length, signup: signs[i] ? { ...signs[i], answer: EV.answerOf(signs[i]), dec9: EV.answerOf(signs[i]) } : null })),
      event: ev ? evPublic(ev) : null,
      events: await Promise.all((await EV.allEvents(s)).map(async e => {
        // Counts for upcoming events (the event cards show them).
        if (e.date < EV.todayISO()) return evPublic(e);
        const post = e.board ? await s.get(`meta/board-status/${e.id}`, { type: 'json' }) : null;
        const { blobs } = await s.list({ prefix: `signup/${e.id}/` });
        const ans = (await Promise.all(blobs.map(b => s.get(b.key, { type: 'json' })))).map(EV.answerOf);
        return { ...evPublic(e), post: post ? { at: post.at, ok: post.ok, status: post.status, error: post.error || '' } : null, counts: { yes: ans.filter(a => a === 'Yes').length, maybe: ans.filter(a => a === 'Not sure yet').length, total: ans.length } };
      })),
      log: logs,
      groups: (await DKP.settings(s)).groups,
      instances: (await instanceList(s)).map(x => ({ id: x.id, name: x.name, kind: x.kind })),
      instancesFrom: await (async () => { const st = await s.get('meta/instances', { type: 'json' }); return st ? { ns: st.ns, done: !!st.done, left: (st.todo || []).length, total: (st.list || []).length } : null; })()
    });
  }
  if (route === 'officer/plan') {
    // Raid planner: who answered what for an event, and which group each character is planned for.
    // Saving also sets the Group on signups, so the Events tab shows the same plan.
    const ev = body.event ? await EV.getEvent(s, clean(body.event, 80)) : null;
    if (!ev) return json({ answers: {}, plan: {} });
    const key = `plan/${ev.id}`;
    let plan = (await s.get(key, { type: 'json' })) || { groups: {} };
    const { blobs } = await s.list({ prefix: `signup/${ev.id}/` });
    const signs = Object.fromEntries((await Promise.all(blobs.map(async b => [b.key.split('/').pop(), await s.get(b.key, { type: 'json' })]))).filter(x => x[1]));
    if ([10, 20, 40].includes(Number(body.size))) { plan = { ...plan, size: Number(body.size), by: who, at: new Date().toISOString() }; await s.setJSON(key, plan); }
    if (body.set && typeof body.set === 'object') {
      for (const [k, g] of Object.entries(body.set).slice(0, 80)) {
        const ck = clean(k, 40), grp = clean(g, 50), gname = grp.split('|')[0]; // "Fang|Tank": group and slot
        if (grp) plan.groups[ck] = grp; else delete plan.groups[ck];
        if (signs[ck]) { signs[ck] = { ...signs[ck], group: gname || undefined }; await s.setJSON(`signup/${ev.id}/${ck}`, signs[ck]); }
      }
      plan = { ...plan, by: who, at: new Date().toISOString() };
      await s.setJSON(key, plan);
    }
    // Signups planned on the Events tab count too.
    for (const [k, sg] of Object.entries(signs)) if (sg.group && !plan.groups[k]) plan.groups[k] = sg.group; // no slot yet: the planner uses their main role
    return json({ answers: Object.fromEntries(Object.entries(signs).map(([k, sg]) => [k, EV.answerOf(sg)])), plan: plan.groups, size: plan.size || 0, by: plan.by || '', at: plan.at || '', roster: ev.roster || null });
  }
  if (route === 'officer/plan-post') {
    // Post (or update) the final roster for an event in Discord, from the saved plan.
    const ev = await EV.getEvent(s, clean(body.event, 80));
    if (!ev) return json({ error: 'That event isn’t there anymore.' }, 404);
    const planDoc = (await s.get(`plan/${ev.id}`, { type: 'json' })) || {}, plan = planDoc.groups || {};
    const chars = Object.fromEntries((await allChars(s)).map(c => [c.key, c]));
    // Groups: whatever the plan actually uses (one "Raid" for 20 and 40, the 10-man group names otherwise), in the usual order.
    const usual = ['Raid', ...String((await DKP.settings(s)).groups || 'Fang, Claw').split(',').map(x => x.trim()).filter(Boolean)];
    const used = [...new Set(Object.values(plan).map(v => String(v).split('|')[0]).filter(g => g && g !== 'Bench'))];
    const names = [...usual.filter(g => used.includes(g)), ...used.filter(g => !usual.includes(g))];
    const slotOf = c => c.main_role === 'Tank' || c.main_role === 'Healer' ? c.main_role : 'DPS';
    const byName = (a, b) => a.name.localeCompare(b.name);
    const groups = [...names.map(g => ({ name: g, slots: ['Tank', 'Healer', 'DPS'].map(sl => ({ slot: sl === 'Tank' ? 'Tanks' : sl === 'Healer' ? 'Healers' : 'DPS',
      people: Object.entries(plan).filter(([k, v]) => chars[k] && v.split('|')[0] === g && (v.split('|')[1] || slotOf(chars[k])) === sl).map(([k]) => chars[k]).sort(byName) })) })),
      { name: 'Bench', slots: [{ slot: '', people: Object.entries(plan).filter(([k, v]) => chars[k] && v === 'Bench').map(([k]) => chars[k]).sort(byName) }] }];
    // A channel picked on the page wins (and posts fresh there); otherwise the roster goes where it went before, or beside the signup post.
    const picked = /^\d{5,25}$/.test(body.channel || '') && body.channel !== ev.roster?.channel ? body.channel : '';
    const r = await postRoster(s, ev, groups, picked || (body.fresh ? (ev.roster?.channel || ev.board?.channel) : ''), typeof body.text === 'string' ? body.text : undefined, clean(body.role, 30));
    if (r.error) return json({ error: r.error }, 400);
    // What's posted is what the Events page shows; work-in-progress edits stay private until posted again.
    const fresh = (await EV.getEvent(s, ev.id)) || ev;
    fresh.rosterSnap = { at: new Date().toISOString(), groups: groups.map(g => ({ name: g.name, slots: g.slots.map(x => ({ slot: x.slot, people: x.people.map(c => ({ key: c.key, name: c.name, cls: c.cls, spec: c.main_spec || '' })) })).filter(x => x.people.length) })).filter(g => g.slots.length) };
    await EV.saveEvent(s, fresh);
    await log(s, 'roster-post', ev.title, 'officer', { by: who, event: ev.id });
    return json({ ok: true, updated: !!r.updated });
  }
  const c = body.key ? await s.get(`char/${clean(body.key, 40)}`, { type: 'json' }) : null;
  if (route === 'officer/signup-group') {
    // Optional: which group someone's planned for. A planning aid only; attendance comes from who was really in the raid.
    if (!c) return json({ error: 'Character not found' }, 404);
    const ev = await EV.pickEvent(s, clean(body.event, 80));
    const sg = await s.get(`signup/${ev.id}/${c.key}`, { type: 'json' });
    if (!sg) return json({ error: `${c.name} isn’t signed up for that event.` }, 404);
    const group = clean(body.group, 30);
    await s.setJSON(`signup/${ev.id}/${c.key}`, { ...sg, group: group || undefined });
    return json({ ok: true });
  }
  if (route === 'officer/add-signup') {
    // Sign someone up by hand (they said yes in voice or Discord but never signed up). Keeps their group and anything else already there.
    if (!c) return json({ error: 'Pick a character from the list.' }, 404);
    const ev = await EV.pickEvent(s, clean(body.event, 80));
    if (!ev) return json({ error: 'That event isn’t there anymore.' }, 404);
    const answer = pick(body.answer, DEC9);
    if (!answer) return json({ error: 'Pick an answer.' }, 400);
    const prev = await s.get(`signup/${ev.id}/${c.key}`, { type: 'json' });
    const at = new Date().toISOString();
    const note = clean(body.notes, 300);
    // Who added it and the officer's note stay officer-only (the player's own Notes box is left alone).
    const doc = { attune: '', later: '', eta: '', discord: '', notes: '', ...(prev || {}), answer, at, addedBy: who,
      officerNote: note || prev?.officerNote || '', ...EV.firstStamp(prev, answer, at) };
    if (ev.id === 'dec9') doc.dec9 = answer;
    await s.setJSON(`signup/${ev.id}/${c.key}`, doc);
    await log(s, 'officer-add-signup', c.name, 'officer', { by: who, event: ev.id, answer });
    await refreshBoard(s, ev.id).catch(() => {});
    return json({ ok: true, name: c.name });
  }
  if (route === 'officer/remove-signup') {
    if (!c) return json({ error: 'Character not found' }, 404);
    const ev = await EV.pickEvent(s, clean(body.event, 80));
    await s.delete(`signup/${ev.id}/${c.key}`);
    await log(s, 'officer-remove-signup', c.name, 'officer', { by: who, event: ev.id });
    await refreshBoard(s, ev.id).catch(() => {});
    return json({ ok: true });
  }
  if (route === 'officer/clear-lock') {
    if (!c) return json({ error: 'Character not found' }, 404);
    const { lock, ...rest } = c;
    await s.setJSON(`char/${c.key}`, rest);
    await log(s, 'officer-clear-lock', c.name, 'officer', { by: who });
    return json({ ok: true });
  }
  if (route === 'officer/release') {
    if (!c) return json({ error: 'Character not found' }, 404);
    await s.setJSON(`char/${c.key}`, { ...c, claims: [] });
    await log(s, 'officer-release', c.name, 'officer', { by: who });
    return json({ ok: true });
  }
  if (route === 'officer/delete-char') {
    if (!c) return json({ error: 'Character not found' }, 404);
    if (c.synced && c.in_guild !== false) return json({ error: 'This character is in the guild roster, so it would come right back on the next sync. Release the claim or remove the signup instead.' }, 400);
    await s.delete(`char/${c.key}`);
    for (const ev of await EV.allEvents(s)) await s.delete(`signup/${ev.id}/${c.key}`);
    await s.delete(`info/${c.key}`);
    await log(s, 'officer-delete', c.name, 'officer', { by: who });
    return json({ ok: true });
  }
  if (route === 'officer/emojis') {
    // Server emoji codes for the Discord summary: paste any text holding <:name:id> codes.
    const cur = (await s.get('meta/emoji-codes', { type: 'json' })) || {};
    if (typeof body.text === 'string') {
      const found = {};
      for (const m of body.text.slice(0, 20000).matchAll(/<(a?):(\w{2,32}):(\d{5,25})>/g)) found[m[2]] = `<${m[1]}:${m[2]}:${m[3]}>`;
      if (!Object.keys(found).length) return json({ error: 'No emoji codes found. They look like <:paladin_holy:1234567890>.' }, 400);
      const next = { ...cur, ...found };
      await s.setJSON('meta/emoji-codes', next);
      return json({ ok: true, added: Object.keys(found), codes: { ...DEFAULT_CODES, ...next } });
    }
    return json({ codes: { ...DEFAULT_CODES, ...cur } });
  }
  if (route === 'officer/board') {
    // Old-school bulletin board for site and officer ideas.
    const action = body.action;
    if (action === 'add') {
      const text = clean(body.text, 1000);
      if (!text) return json({ error: 'Write something first' }, 400);
      const id = new Date().toISOString() + '-' + Math.random().toString(36).slice(2, 6);
      await s.setJSON(`board/${id}`, { id, text, tag: ['site', 'officer', 'other'].includes(body.tag) ? body.tag : 'site', by: clean(body.by, 40) || who, status: 'open', at: new Date().toISOString() });
    } else if (action === 'status' || action === 'delete') {
      const id = clean(body.id, 80), doc = await s.get(`board/${id}`, { type: 'json' });
      if (!doc) return json({ error: 'Post not found' }, 404);
      if (action === 'delete') await s.delete(`board/${id}`);
      else await s.setJSON(`board/${id}`, { ...doc, status: ['open', 'doing', 'done'].includes(body.status) ? body.status : doc.status });
    }
    const { blobs } = await s.list({ prefix: 'board/' });
    const posts = (await Promise.all(blobs.map(b => s.get(b.key, { type: 'json' })))).filter(Boolean).sort((a, b) => b.at.localeCompare(a.at));
    return json({ ok: true, posts });
  }
  /* ---------- DKP ---------- */
  if (route === 'officer/item-scan') {
    // Items read in game by /mdkp scan, sent in parts by the officer page's sync.
    const r = await saveScan(s, String(body.text || '').slice(0, 4000000));
    if (r.error) return json({ error: r.error }, 400);
    return json(r);
  }
  if (route.startsWith('officer/dkp-')) {
    const chars = (await allChars(s)).filter(x => x.key);
    const byKey = Object.fromEntries(chars.map(x => [x.key, x]));
    const pname = p => byKey[p]?.name || p;
    const num = (v, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
    if (route === 'officer/dkp-data') {
      const missed = await DKP.missedWeeks(s, 'Site');
      if (missed.length) await DKP.audit(s, 'missed-weeks', 'Site', `Drafted ${missed.length} missed-week decay${missed.length === 1 ? '' : 's'}: ` + missed.map(t => `${pname(t.person)} ${t.delta} (week of ${t.week})`).join(', '), { lines: missed.map(t => ({ person: t.person, delta: t.delta, week: t.week })) });
      const { cfg, st, drafts, balances } = await DKP.draftSheet(s);
      const { blobs: nb } = await s.list({ prefix: 'dkp/nights/' });
      const nights = (await Promise.all(nb.map(b => s.get(b.key, { type: 'json' })))).filter(Boolean).sort((a, b) => b.at.localeCompare(a.at));
      const people = [...new Set([...Object.keys(st.approved), ...Object.keys(balances)])].map(p => ({
        person: p, name: pname(p), cls: byKey[p]?.cls || '', role: byKey[p]?.main_role || '', alts: chars.filter(x => x.alt_of === p).map(x => x.name),
        approved: st.approved[p] || 0, draft: balances[p] || 0
      })).sort((a, b) => b.draft - a.draft || a.name.localeCompare(b.name));
      // Every change, approved and draft, in order, for the officer views.
      const tx = (await nameItems(s, await DKP.allTx(s))).map(t => ({ id: t.id, at: t.at, person: t.person, delta: t.delta, kind: t.kind, bids: t.bids || undefined, status: t.status, night: t.night || '', item: t.item || '', note: t.note || '', undo: t.undo || '', source: t.source || 'manual', entered: t.entered || t.at, by: t.by || '', char: t.char || '', charName: byKey[t.char]?.name || '' }));
      return json({ settings: cfg, approvedAt: st.approvedAt || null, approvedBy: st.approvedBy || '', people, nights, tx,
        drafts: drafts.map(t => ({ ...t, name: pname(t.person), charName: byKey[t.char]?.name || '' })),
        links: chars.filter(x => x.alt_of).map(x => ({ key: x.key, name: x.name, main: x.alt_of, mainName: pname(x.alt_of) })) });
    }
    if (route === 'officer/dkp-night') {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : new Date().toISOString().slice(0, 10);
      const list = k => (Array.isArray(body[k]) ? body[k] : []).map(x => clean(x, 40)).filter(x => byKey[x]);
      const pts = body.kind === 'optional' ? { start: Math.min(50, Math.max(0, parseInt(body.ptsStart, 10) || 0)), end: Math.min(50, Math.max(0, parseInt(body.ptsEnd, 10) || 0)) } : null;
      const r = await DKP.recordNight(s, { date, group: clean(body.group, 40), kind: ['optional', 'other'].includes(body.kind) ? body.kind : 'raid', pts, start: list('start'), end: list('end'), bench: list('bench'), by: who }, byKey);
      if (r.people) { const n = k => byKey[k]?.name || k; await DKP.audit(s, 'night', who, `Raid night ${date}${r.night.group ? ' (' + r.night.group + ')' : ''} entered for ${r.people} ${r.people === 1 ? 'person' : 'people'}`, { night: r.night.id, date, group: r.night.group, start: list('start').map(n), end: list('end').map(n), bench: list('bench').map(n) }); }
      if (r.duplicate) return json({ error: `That night (${date}${r.duplicate.group ? ', ' + r.duplicate.group : ''}) is already entered. To change who was there, open it under Raid nights and press Edit attendance. If it was a second raid that night, give it a group name.` }, 409);
      if (!r.people) return json({ error: 'Tick at least one person.' }, 400);
      await log(s, 'dkp-night', `${date}${r.night.group ? ' ' + r.night.group : ''}`, 'officer', { by: who, people: r.people });
      return json({ ok: true, people: r.people });
    }
    if (route === 'officer/dkp-night-delete') {
      // A test or mistaken night: only while nothing from it has been approved. The addon won't send it again.
      const id = clean(body.night, 60);
      const night = await s.get(`dkp/nights/${id}`, { type: 'json' });
      if (!night) return json({ error: 'That night isn’t there anymore.' }, 404);
      const mine = (await DKP.allTx(s)).filter(t => t.night === id);
      if (mine.some(t => t.status === 'approved')) return json({ error: 'Part of that night is already approved, so it can’t be deleted. Use Edit attendance and take the loot back instead.' }, 400);
      for (const t of mine) await s.delete(`dkp/tx/${t.id}`);
      await s.delete(`dkp/nights/${id}`);
      if (night.ext) await s.setJSON(`dkpignore/${encodeURIComponent(night.ext)}`, { at: new Date().toISOString(), by: who });
      await DKP.audit(s, 'night-delete', who, `Deleted raid night ${night.date}${night.group ? ' (' + night.group + ')' : ''} and ${mine.length} draft change${mine.length === 1 ? '' : 's'}`);
      await log(s, 'dkp-night-delete', `${night.date}${night.group ? ' ' + night.group : ''}`, 'officer', { by: who });
      return json({ ok: true, removed: mine.length });
    }
    if (route === 'officer/dkp-night-edit') {
      const list = k => (Array.isArray(body[k]) ? body[k] : []).map(x => clean(x, 40)).filter(x => byKey[x]);
      const r = await DKP.editNight(s, clean(body.night, 60), { start: list('start'), end: list('end'), bench: list('bench'), by: who }, byKey);
      if (r.error) return json({ error: r.error }, 404);
      const L = { 'attend-start': 'start', 'attend-end': 'end', bench: 'bench' }, say = a => a.length ? a.map(k => L[k]).join(' + ') : 'not there';
      if (r.changes.length) await DKP.audit(s, 'night-edit', who, `Edited raid night ${r.night.date}${r.night.group ? ' (' + r.night.group + ')' : ''}: ` + r.changes.map(c => `${byKey[c.person]?.name || c.person} ${say(c.before)} → ${say(c.after)}`).join('; '), { night: r.night.id, changes: r.changes });
      return json({ ok: true, changes: r.changes.length });
    }
    if (route === 'officer/dkp-award' || route === 'officer/dkp-adjust') {
      const ch = byKey[clean(body.char, 40)];
      if (!ch) return json({ error: 'Pick a character from the list.' }, 400);
      const award = route === 'officer/dkp-award';
      const amt = num(body.amount, award ? 0 : -1000, 1000);
      if (amt === null) return json({ error: 'Enter a whole number.' }, 400);
      if (award && !clean(body.item, 80)) return json({ error: 'Enter the item name.' }, 400);
      if (!award && !clean(body.note, 120)) return json({ error: 'Add a short reason.' }, 400);
      if (award) {
        // Spendable = last approved balance, minus anything already spent or taken since.
        // Points earned since then don't count until the sheet is approved; starting DKP counts right away.
        const { cfg, st, drafts } = await DKP.draftSheet(s);
        const have = DKP.apply(st.approved, drafts.filter(t => t.delta < 0 || t.kind === 'start'), cfg.cap)[DKP.personOf(ch)] || 0;
        // New raiders can't spend during their first week of raids (weeks run Tuesday to Monday).
        // The exception is the guild's very first week, when everyone is new.
        const person = DKP.personOf(ch), all = await DKP.allTx(s);
        const nightDate = id => id ? (id.match(/^\d{4}-\d{2}-\d{2}/) || [''])[0] : '';
        const firstNight = all.find(t => t.kind === 'start' && t.person === person);
        const awardDate = nightDate(clean(body.night, 60)) || DKP.todayET();
        const guildFirst = all.filter(t => t.night).map(t => nightDate(t.night)).sort()[0];
        const from = firstNight ? DKP.spendFrom(nightDate(firstNight.night), cfg.newWait) : '';
        if (from && awardDate < from && !(guildFirst && awardDate < DKP.weekAfter(guildFirst)))
          return json({ error: `${byKey[person]?.name || ch.name} is still new, and new raiders can’t spend DKP until ${from} (change this under Settings).` }, 400);
        if (amt > have) return json({ error: `${byKey[DKP.personOf(ch)]?.name || ch.name} only has ${have} DKP to spend. Points from raids since the last approved sheet don’t count yet.` }, 400);
      }
      // Adjustment types: plain adjustment (either way), decay (for going MIA / leaving early) or a fine. Decay and fines only take away.
      const type = award ? 'award' : ['decay', 'fine'].includes(body.type) ? body.type : 'adjust';
      if ((type === 'decay' || type === 'fine') && amt > 0) return json({ error: `A ${type} takes DKP away, so use a negative number, like -5.` }, 400);
      // A typed-in item: find the real one so it gets its stats (and the game's spelling) like addon awards.
      let item = award ? clean(body.item, 80) : undefined, itemId;
      if (award && item) {
        let tip = await scanTip(s, 0, item).catch(() => null);
        const token = tip ? null : await blizzToken(s).catch(() => null);
        if (!tip && token) tip = await itemTip(s, token, 0, item, fromBlizzard).catch(() => null);
        if (tip?.id) { itemId = tip.id; if (tip.name) item = tip.name; }
      }
      const t = await DKP.addTx(s, { person: DKP.personOf(ch), char: ch.key, delta: award ? -amt : amt, kind: type,
        item, ...(itemId ? { itemId } : {}), night: clean(body.night, 40) || undefined, note: clean(body.note, 120) || undefined, by: who });
      const pname = byKey[DKP.personOf(ch)]?.name || ch.name;
      await DKP.audit(s, award ? 'award' : 'adjust', who, award ? `${pname} won ${t.item} for ${amt}${ch.name !== pname ? ' (on ' + ch.name + ')' : ''}` : `${pname} ${type === 'adjust' ? '' : type + ' '}${t.delta > 0 ? '+' : ''}${t.delta}: ${t.note}`, { tx: t });
      await log(s, award ? 'dkp-award' : 'dkp-adjust', ch.name, 'officer', { by: who, delta: t.delta, item: t.item, note: t.note });
      return json({ ok: true });
    }
    if (route === 'officer/dkp-addon-import') {
      // Results pasted from the in-game addon (/mdkp export). The page checks the paste; here each row
      // becomes a draft loot line, matched to its raid night by date. Rows already imported are skipped.
      // Either rows the page already checked, or the raw export text (the companion app sends that).
      // MDKPR1:head#awards#check, or MDKPR2:head#awards#nights#check (nights = attendance the addon took).
      if (typeof body.text === 'string') {
        const t = body.text.replace(/\s*\n\s*/g, '').trim();
        const m1 = t.match(/^MDKPR1:([^#]*)#(.*)#(\d+)$/), m2 = t.match(/^MDKPR2:([^#]*)#([^#]*)#([^#]*)#(\d+)$/);
        if (!m1 && !m2) return json({ error: 'That isn’t an export from the addon.' }, 400);
        const summed = m2 ? `${m2[2]}#${m2[3]}` : m1[2], want = m2 ? m2[4] : m1[3];
        let sum = 0; for (const b of Buffer.from(summed, 'utf8')) sum = (sum * 31 + b) % 1000003;
        if (String(sum) !== want) return json({ error: 'The export got cut off or changed.' }, 400);
        const head = Object.fromEntries((m2 || m1)[1].split(',').map(x => x.split('=')));
        body.lm = head.lm; body.group = head.g || '';
        const aw = (m2 || m1)[2];
        body.rows = aw ? aw.split(';').map(r => { const [seq, at, itemId, item, winner, price, kind, from, bids] = r.split('='); return { seq, at, itemId, item, winner, price, kind, lm: from, bids }; }) : [];
        body.nights = m2 && m2[3] ? m2[3].split(';').map(r => { const [id, date, startAt, endAt, how, group, start, end] = r.split('='); return { id, date, startAt, endAt, how, group, start: (start || '').split('/').filter(Boolean), end: (end || '').split('/').filter(Boolean) }; }) : [];
      }
      const lm = clean(body.lm, 40) || 'addon';
      const rows = (Array.isArray(body.rows) ? body.rows : []).slice(-1000);
      const all = await DKP.allTx(s);
      const have = new Set(all.filter(t => t.ext).map(t => t.ext));
      const { blobs: nb } = await s.list({ prefix: 'dkp/nights/' });
      const nights = (await Promise.all(nb.map(b => s.get(b.key, { type: 'json' })))).filter(Boolean);
      const byName = Object.fromEntries(chars.map(c => [c.name.toLowerCase(), c]));
      const out = { added: 0, skipped: 0, nights: 0, problems: [] };
      // Anything from before the last Start over is test data the addon still has: leave it out.
      const resetAt = Math.floor((Date.parse((await DKP.state(s)).resetAt || '') || 0) / 1000);
      // Attendance first, so tonight's loot lands on tonight's night.
      for (const n of (Array.isArray(body.nights) ? body.nights : []).slice(-60)) {
        const startAt = num(n.startAt, 0, 4e9), endAt = num(n.endAt, 0, 4e9) || 0;
        const date = /^\d{4}-\d{2}-\d{2}$/.test(n.date || '') ? n.date : null;
        if (!startAt || !date) { out.problems.push('A night from the addon couldn’t be read.'); continue; }
        const ext = `${lm}|night|${startAt}`;
        // The game sometimes gives only a first name ("Gog"): match it when exactly one character has that first name.
        const findChar = nm => { const lo = clean(nm, 40).toLowerCase(); if (byName[lo]) return byName[lo];
          const hits = chars.filter(c => c.name.toLowerCase().split(' ')[0] === lo); return hits.length === 1 ? hits[0] : null; };
        const keys = list => { const ks = [], miss = []; for (const nm of list) { const c = findChar(nm); c ? ks.push(c.key) : miss.push(clean(nm, 40)); } return [ks, miss]; };
        const [start, m1] = keys(n.start), [end, m2] = keys(n.end);
        const missing = [...new Set([...m1, ...m2])];
        if (missing.length) out.problems.push(`Not on the site, so left out of ${date}’s attendance: ${missing.join(', ')}.`);
        const sig = JSON.stringify([start, end, endAt]);
        if (startAt < resetAt) { out.skipped++; continue; }
        if (await s.get(`dkpignore/${encodeURIComponent(ext)}`)) continue; // deleted on the site: don't bring it back
        const mine = nights.find(x => x.ext === ext);
        if (mine) {
          if (mine.sig === sig) continue;
          // The night was sent before it ended (or more people turned up in a recovery): update it.
          await DKP.editNight(s, mine.id, { start, end: endAt ? end : [], bench: [], keepBench: true, by: `${who} (from ${lm}'s addon)` }, byKey);
          await s.setJSON(`dkp/nights/${mine.id}`, { ...(await s.get(`dkp/nights/${mine.id}`, { type: 'json' })), sig, endAt, how: clean(n.how, 12) });
          out.nights++;
          continue;
        }
        // Night type and points come from that day's event, if there is one.
        const evs = (await EV.allEvents(s)).filter(e => e.date === date);
        const ev = evs.find(e => e.type === 'raid') || evs[0];
        const kind = !ev ? 'raid' : ev.type !== 'raid' ? 'other' : ev.optional ? 'optional' : 'raid';
        // Two raids the same night (say two 10s): each is labeled with its group (the addon asks which one at the start).
        // If the label is missing or already used that night, it becomes "Group 2", "Group 3"...
        let group = clean(n.group || body.group, 40);
        if (nights.some(x => x.date === date && (x.group || '') === group)) {
          const handEntered = nights.find(x => x.date === date && (x.group || '') === group && !x.ext);
          if (handEntered && !group) { out.problems.push(`${date} was already entered by hand, so the addon’s attendance for it wasn’t added. Check it under Raid nights.`); continue; }
          let k = 2; while (nights.some(x => x.date === date && (x.group || '') === `${group ? group + ' ' : 'Group '}${k}`)) k++;
          group = `${group ? group + ' ' : 'Group '}${k}`;
        }
        const r = await DKP.recordNight(s, { date, group, kind, pts: ev?.pts || null, start, end: endAt ? end : [], bench: [], by: `${who} (from ${lm}'s addon)`, at: new Date(startAt * 1000).toISOString() }, byKey);
        if (r.duplicate) { out.problems.push(`${date}${group ? ' (' + group + ')' : ''} is already entered.`); continue; }
        if (!r.night) continue;
        const saved = { ...r.night, ext, sig, lm, endAt, how: clean(n.how, 12) };
        await s.setJSON(`dkp/nights/${r.night.id}`, saved);
        nights.push(saved);
        if (!endAt) out.problems.push(`${date}’s night has no end yet, so only start points were given. It updates when the addon sends the end.`);
        out.nights++;
      }
      for (const r of rows) {
        const seq = num(r.seq, 0, 1e9), at = num(r.at, 0, 4e9), price = num(r.price, 0, 10000);
        let item = clean(r.item, 80); const winner = clean(r.winner, 40);
        if (UNNAMED.test(item) && num(r.itemId, 0, 1e7)) { const tip = await scanTip(s, num(r.itemId, 0, 1e7)).catch(() => null); if (tip?.name) item = tip.name; }
        if (seq === null || at === null || price === null || !item || !winner) { out.problems.push(`A row couldn't be read: ${JSON.stringify(r).slice(0, 80)}`); continue; }
        const from = clean(r.lm, 40) || lm; // an award another loot master gave, passed along by this addon
        const ext = `${from}|${seq}|${at}`;
        if (have.has(ext) || at < resetAt) { out.skipped++; continue; }
        const ch = byName[winner.toLowerCase()] || (() => { const hits = chars.filter(c => c.name.toLowerCase().split(' ')[0] === winner.toLowerCase()); return hits.length === 1 ? hits[0] : null; })();
        if (!ch) { out.problems.push(`${winner} (won ${item}) isn't a character on the site. Add them, then paste again.`); continue; }
        const person = DKP.personOf(ch);
        // Raid night: the one on that date (US Eastern), preferring one this person was at.
        const date = new Date(at * 1000 - 5 * 3600e3).toISOString().slice(0, 10);
        const same = nights.filter(n => n.date === date);
        const night = same.find(n => all.some(t => t.night === n.id && t.person === person)) || same[0];
        const when = new Date(at * 1000).toISOString();
        const kindNote = { live: 'live auction', roll: 'rolled off' }[r.kind] || '';
        // Who bid what on it (from the addon): "Name:30/Name:pass/...", kept as a record.
        // Each entry: a bid ("30"), "pass", a roll in a roll-off ("r57"), or a bid and a roll ("20r57").
        const bids = String(r.bids || '').split('/').map(x => {
          const [n, a = ''] = x.split(':'); if (!n) return null;
          const m = a.match(/^(pass|\d+)?(?:r(\d+))?$/); if (!m || (!m[1] && !m[2])) return null;
          return { name: clean(n, 40), amount: m[1] === 'pass' ? 'pass' : m[1] ? num(m[1], 0, 10000) : null, ...(m[2] ? { roll: num(m[2], 1, 100) } : {}) };
        }).filter(Boolean).slice(0, 60);
        await DKP.addTx(s, { at: when, person, char: ch.key, delta: -price, kind: 'award', item, itemId: num(r.itemId, 0, 1e7) || undefined, ...(bids.length ? { bids } : {}),
          night: night?.id, note: kindNote || undefined, by: `${who} (from ${lm}'s addon)`, source: 'addon', ext });
        have.add(ext); out.added++;
      }
      if (out.added || out.nights) await DKP.audit(s, 'addon-import', who, `Imported ${out.added} loot award${out.added === 1 ? '' : 's'}${out.nights ? ` and ${out.nights} night${out.nights === 1 ? '' : 's'} of attendance` : ''} from ${lm}'s addon`, { lm, added: out.added, skipped: out.skipped, nights: out.nights });
      return json({ ok: true, ...out });
    }
    if (route === 'officer/dkp-addon-sheet') {
      // The approved sheet for the addon: approved balances only (points since the last approval don't count yet).
      const { cfg, st } = await DKP.draftSheet(s);
      const safe = v => String(v || '').replace(/[=;#,/:\n|]/g, ' ').trim();
      // Each person: name=balance=alts=date they can start spending (blank once they can).
      // New raiders can't spend during their first week of raids; the guild's own first week is the exception (until=).
      const allT = await DKP.allTx(s), drafts = allT.filter(t => t.status === 'draft');
      const nightDate = id => id ? (id.match(/^\d{4}-\d{2}-\d{2}/) || [''])[0] : '';
      const today = DKP.todayET();
      const firstOf = {};
      for (const t of allT) if (t.kind === 'start' && t.night) firstOf[t.person] = nightDate(t.night);
      const people = Object.entries(st.approved || {}).map(([p, bal]) => {
        const main = byKey[p]; if (!main) return null;
        const alts = chars.filter(c => c.alt_of === p).map(c => safe(c.name)).filter(Boolean);
        const from = firstOf[p] ? DKP.spendFrom(firstOf[p], cfg.newWait) : '';
        return `${safe(main.name)}=${Math.max(0, Math.round(bal))}=${alts.join('/')}=${from > today ? from : ''}`;
      }).filter(Boolean);
      const { blobs: nb } = await s.list({ prefix: 'dkp/nights/' });
      const guildFirst = nb.map(b => nightDate(b.key.slice('dkp/nights/'.length))).filter(Boolean).sort()[0];
      const body2 = people.join(';');
      let sum = 0; for (const b of Buffer.from(body2, 'utf8')) sum = (sum * 31 + b) % 1000003;
      // Raid events from yesterday through the next week, as start-end in unix seconds (US Eastern, daylight time included),
      // so the addon can ask for the end of night when the raid is scheduled to end.
      const etUnix = (date, hm) => { const g = new Date(`${date}T${hm}:00Z`); const off = new Date(g.toLocaleString('en-US', { timeZone: 'America/New_York' })) - new Date(g.toLocaleString('en-US', { timeZone: 'UTC' })); return Math.round((g.getTime() - off) / 1000); };
      const soon = new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10), back = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
      const raidTimes = (await EV.allEvents(s)).filter(e => e.type === 'raid' && e.date >= back && e.date <= soon)
        .map(e => `${etUnix(e.date, e.start)}-${etUnix(e.date, e.end)}`).slice(0, 12);
      // pend=: loot from the addon that isn't approved yet (loot master~number). The addon keeps taking it off
      // people's balances even when it happened before this sheet (say, the other group's night isn't approved yet).
      const pend = drafts.filter(t => t.kind === 'award' && t.ext).map(t => { const [lm, seq] = t.ext.split('|'); return `${safe(lm)}~${seq}`; }).slice(0, 300);
      // ga=: who's planned for which group for the next raid (name~group), from the officer signups list.
      // The addon uses it only to guess which group a raid is; who's really there is what counts.
      const nextRaid = (await EV.allEvents(s)).filter(e => e.type === 'raid' && e.date >= back).sort((a, b) => a.date.localeCompare(b.date))[0];
      const planned = [];
      if (nextRaid) {
        const { blobs: sb } = await s.list({ prefix: `signup/${nextRaid.id}/` });
        for (const b of sb.slice(0, 80)) { const sg = await s.get(b.key, { type: 'json' }); const ch = byKey[b.key.split('/').pop()];
          if (sg?.group && ch) planned.push(`${safe(ch.name)}~${safe(sg.group)}`); }
      }
      // drafts= / since= let the addon warn that there are changes nobody has approved yet.
      const since = drafts.map(t => (t.entered || t.at || '').slice(0, 10)).filter(Boolean).sort()[0] || '';
      const head = `at=${st.approvedAt || st.resetAt || new Date(0).toISOString()},by=${safe(st.approvedBy)},start=${cfg.start},first=${nb.length ? 0 : 1}`
        + `,until=${guildFirst ? DKP.weekAfter(guildFirst) : ''},wait=${cfg.newWait},drafts=${drafts.length},since=${since}`
        + `,raids=${raidTimes.join('/')},pend=${pend.join('/')},groups=${String(cfg.groups || '').split(',').map(x => safe(x)).filter(Boolean).join('/')},ga=${planned.join('/')}`;
      return json({ text: `MDKP1:${head}#${body2}#${sum}`, people: people.length, approvedAt: st.approvedAt || null });
    }
    if (route === 'officer/dkp-tx-edit') {
      // Change a draft's amount and its note (or item, for loot) before it's approved. Attendance lines are fixed
      // through the night's attendance instead, so their points always match who was there.
      const t = await s.get(`dkp/tx/${clean(body.id, 80)}`, { type: 'json' });
      if (!t) return json({ error: 'That change isn’t there anymore.' }, 404);
      if (t.status !== 'draft') return json({ error: 'Approved changes can’t be edited. Add an adjustment instead.' }, 400);
      if (!['award', 'adjust', 'decay', 'fine'].includes(t.kind)) return json({ error: 'Change attendance under Raid nights → Edit attendance.' }, 400);
      const amt = num(body.amount, t.kind === 'adjust' ? -1000 : 0, 1000);
      if (amt === null) return json({ error: 'Enter a whole number.' }, 400);
      const text = clean(body.text, 120);
      if (!text) return json({ error: t.kind === 'award' ? 'Enter the item name.' : 'Add a short reason.' }, 400);
      // Loot, decay and fines always take away; an adjustment keeps the sign you typed.
      const delta = t.kind === 'adjust' ? amt : -Math.abs(amt);
      // An item renamed by hand: match it to the real item, like new awards.
      let itemFix = {};
      if (t.kind === 'award' && text !== t.item) {
        const tip = await scanTip(s, 0, text).catch(() => null);
        itemFix = tip?.id ? { item: tip.name, itemId: tip.id } : { item: text, itemId: undefined };
      }
      const next = { ...t, delta, ...(t.kind === 'award' ? { item: text, ...itemFix } : { note: text }), source: t.source === 'manual' ? 'manual' : 'edit', editedBy: who, edited: new Date().toISOString() };
      await s.setJSON(`dkp/tx/${t.id}`, next);
      await DKP.audit(s, 'edit', who, `Edited draft: ${byKey[t.person]?.name || t.person} ${t.delta > 0 ? '+' : ''}${t.delta} → ${delta > 0 ? '+' : ''}${delta} (${text})`, { before: t, after: next });
      return json({ ok: true });
    }
    if (route === 'officer/dkp-tx-delete') {
      const t = await s.get(`dkp/tx/${clean(body.id, 80)}`, { type: 'json' });
      if (!t) return json({ error: 'Already gone.' }, 404);
      if (t.status !== 'draft') return json({ error: 'Approved changes can’t be removed. Add an adjustment instead.' }, 400);
      await s.delete(`dkp/tx/${t.id}`);
      await DKP.audit(s, 'remove', who, `Removed draft: ${byKey[t.person]?.name || t.person} ${t.delta > 0 ? '+' : ''}${t.delta} ${t.item || t.note || t.kind}`, { tx: t });
      return json({ ok: true });
    }
    if (route === 'officer/dkp-approve') {
      // body.night: approve only that raid night's changes. body.other: only the changes not tied to a night
      // (decay, bonuses, fines, adjustments). Neither: everything waiting.
      const nid = clean(body.night, 60);
      const pick = nid ? (t => t.night === nid) : body.other ? (t => !t.night) : null;
      const r = await DKP.approve(s, who, undefined, pick);
      if (!r.changes) return json({ error: 'Nothing new to approve.' }, 400);
      const what = nid ? `the night of ${nid.slice(0, 10)}` : body.other ? 'changes not tied to a night' : 'the sheet';
      await DKP.audit(s, 'approve', who, `Approved ${what} (${r.changes} changes${r.left ? `, ${r.left} still waiting` : ''})`, { changes: r.changes, balances: Object.fromEntries(Object.entries(r.balances || {}).map(([k, v]) => [byKey[k]?.name || k, v])) });
      await log(s, 'dkp-approve', `${r.changes} changes`, 'officer', { by: who });
      let saved = null; try { saved = await dkpBackup(s, `sheet approved by ${who}`); } catch (e) { saved = { error: String(e.message || e) }; }
      return json({ ok: true, ...r, balances: undefined, backup: saved });
    }
    if (route === 'officer/dkp-main') {
      const r = await DKP.makeMain(s, chars, clean(body.key, 40));
      if (r.error) return json({ error: r.error }, 400);
      await DKP.audit(s, 'main', who, `Made ${r.to} the main instead of ${r.from}`, { main: r.to, was: r.from });
      await log(s, 'dkp-main', r.to, 'officer', { by: who, was: r.from });
      return json({ ok: true });
    }
    if (route === 'officer/dkp-link') {
      const alt = byKey[clean(body.alt, 40)];
      if (!alt) return json({ error: 'Pick the alt from the list.' }, 400);
      if (body.main) {
        const main = byKey[clean(body.main, 40)];
        if (!main) return json({ error: 'Pick the main from the list.' }, 400);
        const root = DKP.personOf(main);
        if (root === alt.key) return json({ error: 'That would make a character its own alt.' }, 400);
        if (chars.some(x => x.alt_of === alt.key)) return json({ error: `${alt.name} has alts of its own. Move those first.` }, 400);
        await s.setJSON(`char/${alt.key}`, { ...alt, alt_of: root });
        await DKP.audit(s, 'link', who, `Linked ${alt.name} as an alt of ${byKey[root]?.name || root}`, { alt: alt.name, main: byKey[root]?.name });
        await log(s, 'dkp-link', alt.name, 'officer', { by: who, main: byKey[root]?.name });
      } else {
        const { alt_of, ...rest } = alt;
        await s.setJSON(`char/${alt.key}`, rest);
        await DKP.audit(s, 'unlink', who, `Unlinked ${alt.name} from ${byKey[alt.alt_of]?.name || alt.alt_of}`, { alt: alt.name });
        await log(s, 'dkp-unlink', alt.name, 'officer', { by: who });
      }
      return json({ ok: true });
    }
    if (route === 'officer/dkp-demo') {
      // Example data, only on preview sites (never the live site). Built in parts: the page calls part 0, 1, 2... until done.
      if (!/^dev--|localhost/.test(new URL(reqUrl).hostname)) return json({ error: 'Example data only works on the preview site.' }, 403);
      const part = num(body.part, 0, 20) || 0;
      const signs = await Promise.all(chars.map(x => s.get(`signup/dec9/${x.key}`, { type: 'json' })));
      const raiders = chars.filter((x, i) => signs[i] && signs[i].dec9 !== 'No').sort((a, b) => a.key.localeCompare(b.key));
      if (raiders.length < 3) return json({ error: 'Need at least 3 people signed up for Dec 9 to build examples from.' }, 400);
      // One build at a time: a second click while the first is running doubled everything.
      const busy = await s.get('dkp/demo-lock', { type: 'json' });
      if (part === 0 && busy && Date.now() - busy.at < 120e3) return json({ error: 'Example data is already being built. Give it a minute, then hit Refresh.' }, 409);
      await s.setJSON('dkp/demo-lock', { at: Date.now() });
      let r;
      try { r = await DKP.seedDemo(s, raiders, byKey, who, part); } finally { if (r?.done) await s.delete('dkp/demo-lock'); }
      if (r.done) {
        await DKP.audit(s, 'demo', who, `Filled with example data (${r.nights} nights; ${r.vanished} stops coming after week 1, ${r.vacation} misses weeks 2–4)`);
        await log(s, 'dkp-demo', `${r.nights} example nights`, 'officer', { by: who });
      }
      return json({ ok: true, ...r });
    }
    if (route === 'officer/dkp-backup') {
      const r = await dkpBackup(s, `by hand by ${who}`);
      if (r.skipped || r.error) return json({ error: r.skipped || r.error }, 400);
      return json(r);
    }
    if (route === 'officer/dkp-audit') return json({ entries: await DKP.auditAll(s) });
    if (route === 'officer/dkp-archives') {
      const { blobs } = await s.list({ prefix: 'dkparchive/' });
      if (body.at) { const a = await s.get(`dkparchive/${clean(body.at, 40)}`, { type: 'json' }); return a ? json(a) : json({ error: 'Backup not found.' }, 404); }
      const list = (await Promise.all(blobs.map(b => s.get(b.key, { type: 'json' })))).filter(Boolean).map(a => ({ at: a.at, by: a.by, why: a.why, lines: a.tx.length, nights: a.nights.length }));
      return json({ archives: list.sort((a, b) => b.at.localeCompare(a.at)) });
    }
    if (route === 'officer/dkp-archive-delete') {
      // Delete one backup (for example, ones made while trying out example data). Preview site only; the paper trail notes it.
      if (!/^dev--|localhost/.test(new URL(reqUrl).hostname)) return json({ error: 'Backups can only be deleted on the preview site.' }, 403);
      const at = clean(body.at, 40), a = await s.get(`dkparchive/${at}`, { type: 'json' });
      if (!a) return json({ error: 'That backup is already gone.' }, 404);
      await s.delete(`dkparchive/${at}`);
      await DKP.audit(s, 'backup-delete', who, `Deleted the backup from ${at} (made before “${a.why || 'a wipe'}”, ${a.tx.length} lines, ${a.nights.length} nights)`);
      return json({ ok: true });
    }
    if (route === 'officer/dkp-reset') {
      // Wiping all DKP is only possible from the preview site, so nobody can do it by accident on the live one.
      if (!/^dev--|localhost/.test(new URL(reqUrl).hostname)) return json({ error: 'Start over only works on the preview site.' }, 403);
      if (body.confirm !== 'RESET') return json({ error: 'Type RESET to confirm.' }, 400);
      const n = await DKP.resetAll(s, who, 'Start over');
      await DKP.audit(s, 'reset', who, `Start over: deleted ${n} records (backup saved first)`);
      await log(s, 'dkp-reset', `${n} records`, 'officer', { by: who });
      return json({ ok: true, removed: n });
    }
    if (route === 'officer/dkp-settings') {
      const cur = await DKP.settings(s), next = { ...cur };
      for (const [k, lo, hi] of [['cap', 1, 10000], ['start', 0, 1000], ['attendStart', 0, 100], ['attendEnd', 0, 100], ['decay', 0, 100], ['missFree', 0, 52], ['missDecay', 0, 100], ['newWait', 0, 8]]) {
        if (body[k] !== undefined) { const n = num(body[k], lo, hi); if (n === null) return json({ error: `Check the ${k} number.` }, 400); next[k] = n; }
      }
      if (body.groups !== undefined) next.groups = String(body.groups).split(/[,/]/).map(x => clean(x, 20)).filter(Boolean).slice(0, 4).join(', ') || DKP.DEFAULTS.groups;
      await s.setJSON('dkp/settings', next);
      const diff = Object.keys(next).filter(k => next[k] !== cur[k]).map(k => `${k} ${cur[k]} → ${next[k]}`);
      if (diff.length) await DKP.audit(s, 'settings', who, `Settings changed: ${diff.join(', ')}`, { before: cur, after: next });
      await log(s, 'dkp-settings', 'DKP settings', 'officer', { by: who, ...next });
      return json({ ok: true, settings: next });
    }
    return json({ error: 'Not found' }, 404);
  }
  // Events: raid nights and everything else. Each has its own signups, Discord signup message and Discord event.
  if (route === 'officer/discord-roles') {
    const r = await guildRoles(s);
    return json(r.error ? { error: r.error } : { roles: r.roles });
  }
  if (route === 'officer/discord-channels') {
    const [v, t] = await Promise.all([voiceChannels(s), textChannels(s)]);
    if (v.error) return json({ error: v.error });
    return json({ voice: v.channels, text: t.channels || [] });
  }
  if (route === 'officer/event-save') {
    const date = clean(body.date, 10), start = clean(body.start, 5) || '21:00', end = clean(body.end, 5) || '23:00', title = clean(body.title, 100);
    if (!title) return json({ error: 'Give the event a title.' }, 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end)) return json({ error: 'Pick a date and times.' }, 400);
    if (end <= start) return json({ error: 'The end time has to be after the start.' }, 400);
    const old = body.id ? await EV.getEvent(s, clean(body.id, 80)) : null;
    const ev = { ...(old || { id: EV.newId(title, date), created: new Date().toISOString(), by: who }), title, date, start, end,
      type: body.type === 'other' ? 'other' : 'raid', optional: body.type === 'optional', note: clean(body.note, 600),
      banner: /^(auto|none|\d{1,8}|c\d{1,4})$/.test(String(body.banner || '')) ? String(body.banner) : 'auto' };
    if (ev.optional) ev.pts = { start: Math.min(50, Math.max(0, parseInt(body.ptsStart, 10) || 0)), end: Math.min(50, Math.max(0, parseInt(body.ptsEnd, 10) || 0)) };
    else delete ev.pts;
    delete ev.builtIn;
    await EV.saveEvent(s, ev);
    await log(s, old ? 'event-edit' : 'event', ev.title, 'officer', { by: who, date, type: ev.type });
    // Keep what's already in Discord in step with the change.
    let discord = null;
    if (body.discord || ev.discord?.id) discord = await syncDiscordEvent(s, ev, body.channel !== undefined ? clean(body.channel, 30) : undefined);
    if (ev.board) await refreshBoard(s, ev.id).catch(() => {});
    return json({ ok: true, event: evPublic(await EV.getEvent(s, ev.id)), discordError: discord?.error || null });
  }
  if (route === 'officer/recruits') {
    // Join us messages: where the bot posts them, and the latest ones (in case a post didn't make it).
    if (body.channel !== undefined) {
      const id = clean(body.channel, 30);
      if (id) await s.setJSON('meta/recruit-channel', { id, by: who, at: new Date().toISOString() }); else await s.delete('meta/recruit-channel');
    }
    if (body.take || body.drop) {
      // Same as the buttons on the Discord post: one officer takes it, and the post shows who.
      const r = await s.get(`recruit/${clean(body.take || body.drop, 40)}`, { type: 'json' });
      if (r) {
        if (body.take && r.takenBy && r.takenBy !== who) return json({ error: `${r.takenBy} already has this one.` }, 409);
        Object.assign(r, body.take ? { takenBy: who, takenById: 'site:' + who, takenAt: new Date().toISOString() } : { takenBy: '', takenById: '', takenAt: '' });
        await s.setJSON(`recruit/${r.id}`, r);
        await updateRecruitPost(r);
      }
    }
    if (body.resend) {
      const r = await s.get(`recruit/${clean(body.resend, 40)}`, { type: 'json' });
      if (r) { const p = await postRecruit(s, r); r.postError = p.error || ''; await s.setJSON(`recruit/${r.id}`, r); if (p.error) return json({ error: p.error }, 400); }
    }
    const { blobs } = await s.list({ prefix: 'recruit/' });
    const keys = blobs.map(b => b.key).sort().reverse().slice(0, 20);
    const list = (await Promise.all(keys.map(k => s.get(k, { type: 'json' })))).filter(Boolean);
    return json({ channel: (await s.get('meta/recruit-channel', { type: 'json' }))?.id || '', recruits: list });
  }
  if (route === 'officer/art-check') {
    // What Blizzard's web data actually has for dungeons and raids, per data set (to see whether Forever's are there).
    const token = await blizzToken(s);
    if (!token) return json({ error: 'Blizzard game data isn’t available right now.' }, 503);
    const out = [];
    for (const ns of ['static-forever-us', 'static-classic1x-us', 'static-us']) {
      const [ex, ix] = await Promise.all([bget(token, '/data/wow/journal-expansion/index', ns), bget(token, '/data/wow/journal-instance/index', ns)]);
      const names = (ix.body?.instances || []).map(x => x.name);
      out.push({ ns, expansions: ex.status, expansionNames: (ex.body?.tiers || []).map(x => x.name), instances: ix.status, count: names.length,
        forever: names.filter(n => /thanes|lordaeron|excavation|dalaran|drowned|krol|alcaz|blackmaw|shaper|barrow|hyjal/i.test(n)) });
    }
    return json({ out });
  }
  if (route === 'officer/banners') {
    // Officers' own banner images per place. body: { save: {id?, name, kind, aliases, image?: dataURL}, remove: id }
    let list = await customPlaces(s);
    if (body.save) {
      const b = body.save, name = clean(b.name, 60);
      if (!name) return json({ error: 'Give the place a name.' }, 400);
      let x = list.find(y => y.id === b.id);
      if (!x) { x = { id: 'c' + (Math.max(0, ...list.map(y => Number(String(y.id).slice(1)) || 0)) + 1), v: 0 }; list.push(x); }
      Object.assign(x, { name, kind: b.kind === 'raid' ? 'raid' : 'dungeon', aliases: clean(b.aliases, 120) });
      if (b.image) {
        const m = String(b.image).match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
        if (!m) return json({ error: 'That image didn’t come through. Try a JPG or PNG.' }, 400);
        const buf = Buffer.from(m[2], 'base64');
        if (buf.length > 1.5 * 1024 * 1024) return json({ error: 'That image is too big even after shrinking. Try a smaller one.' }, 400);
        await s.set(`bannerimg/${x.id}`, buf, { metadata: { type: m[1] } });
        x.v = Date.now();
      }
    }
    if (body.clearImage) {
      const x = list.find(y => y.id === body.clearImage);
      if (x) { await s.delete(`bannerimg/${x.id}`); x.v = 0; }
    }
    if (body.remove) {
      await s.delete(`bannerimg/${clean(body.remove, 20)}`);
      list = list.filter(y => y.id !== body.remove);
    }
    if (body.save || body.remove || body.clearImage) { await s.setJSON('meta/custom-banners', list); await log(s, 'banners', who, 'officer', {}); }
    return json({ list: list.map(x => ({ ...x, img: x.v ? `/api/banner?id=${encodeURIComponent(x.id)}&v=${x.v}` : '' })) });
  }
  if (route === 'officer/art-refresh') {
    // Build the dungeon and raid art list now instead of waiting for the hourly job (about 20 seconds per click).
    const token = await blizzToken(s);
    if (!token) return json({ error: 'Blizzard game data isn’t available right now.' }, 503);
    const start = Date.now(), left = () => 20000 - (Date.now() - start);
    const st = await instancesStep(s, token, left);
    if (st.done && left() > 6000) await sourcesStep(s, token, left).catch(() => null);
    return json({ ns: st.ns, done: !!st.done, left: (st.todo || []).length, total: (st.list || []).length,
      instances: (await instanceList(s)).map(x => ({ id: x.id, name: x.name, kind: x.kind })) });
  }
  if (route === 'officer/board-refresh') {
    const ev = await EV.getEvent(s, clean(body.id, 80));
    if (!ev) return json({ error: 'That event isn’t there anymore.' }, 404);
    if (!ev.board) return json({ error: 'This event has no signup post in Discord yet.' }, 400);
    const r = await refreshBoard(s, ev.id);
    if (r?.error) return json({ error: r.error }, 400);
    return json({ ok: true });
  }
  if (route === 'officer/event-post') {
    const ev = await EV.getEvent(s, clean(body.id, 80));
    if (!ev) return json({ error: 'That event isn’t there anymore.' }, 404);
    const r = await postBoard(s, ev, clean(body.channel, 30), { role: clean(body.role, 30), text: typeof body.text === 'string' ? body.text : '' });
    if (r.error) return json({ error: r.error }, 400);
    await log(s, 'event-post', ev.title, 'officer', { by: who });
    return json({ ok: true });
  }
  if (route === 'officer/event-archive') {
    // Archive: hidden from the site, Discord pickers and reminders, signups closed; everything is kept and can be restored.
    const ev = await EV.getEvent(s, clean(body.id, 80));
    if (!ev) return json({ error: 'That event isn’t there anymore.' }, 404);
    const on = body.archived !== false;
    if (on) ev.archived = { at: new Date().toISOString(), by: who }; else delete ev.archived;
    await EV.saveEvent(s, ev);
    if (ev.board) await refreshBoard(s, ev.id).catch(() => {}); // swaps the buttons for "Signups closed" (or puts them back)
    await log(s, on ? 'event-archive' : 'event-restore', ev.title, 'officer', { by: who });
    return json({ ok: true, archived: on });
  }
  if (route === 'officer/event-delete') {
    const ev = await EV.getEvent(s, clean(body.id, 80));
    if (!ev) return json({ error: 'That event isn’t there anymore.' }, 404);
    if (clean(body.confirm, 10) !== 'DELETE') return json({ error: 'Type DELETE to confirm.' }, 400);
    await deleteDiscordEvent(s, ev);
    const { blobs } = await s.list({ prefix: `signup/${ev.id}/` });
    for (const b of blobs) await s.delete(b.key);
    await s.delete(`event/${ev.id}`);
    if (ev.id === 'dec9') { await s.setJSON('meta/dec9-deleted', { at: new Date().toISOString(), by: who }); await s.delete('meta/discord-board'); }
    await log(s, 'event-delete', ev.title, 'officer', { by: who, signups: blobs.length });
    return json({ ok: true });
  }
  if (route === 'officer/discord-setup') {
    // Adds the bot's /signup commands to Discord and hands back the invite link.
    const r = await registerCommands();
    if (!r.ok) return json({ error: r.error }, 400);
    const board = await s.get('meta/discord-board', { type: 'json' });
    return json({ ok: true, invite: r.invite, board: !!board });
  }
  if (route === 'officer/post-summary') {
    const r = await postReminder(s, await EV.pickEvent(s, clean(body.event, 80)));
    if (r.ok) await log(s, 'officer-post-summary', 'Discord', 'officer', { by: who });
    return r.ok ? json({ ok: true }) : json({ error: r.error }, 400);
  }
  return json({ error: 'Not found' }, 404);
}

export default async (req, context) => {
  const s = store();
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/?/, '');

  try {
    if (req.method === 'POST' && route === 'discord') {
      // Discord bot: clicks and commands, checked against Discord's signature.
      return await handleDiscord(req, s, context, { clean, slug, allChars, roleFields, SPECS, DEC9, ATTUNE, LATER, ETA, log });
    }
    await migrateKeys(s);

    if (req.method === 'POST' && route === 'contact') {
      // Join us page: a message to the officers, posted by the bot in their recruit channel.
      const b = await req.json().catch(() => ({}));
      if (b.website) return json({ ok: true }); // filled only by bots
      const discord = clean(b.discord, 40), message = clean(b.message, 1500);
      if (discord.length < 2) return json({ error: 'Add your Discord username so we can reach you.' }, 400);
      if (message.length < 10) return json({ error: 'Tell us a bit more in your message.' }, 400);
      const ip = crypto.createHash('sha256').update(String(context?.ip || req.headers.get('x-nf-client-connection-ip') || 'x')).digest('hex').slice(0, 16);
      const rate = (await s.get(`contact-rate/${ip}`, { type: 'json' })) || [];
      const recent = rate.filter(at => Date.now() - at < 60 * 60 * 1000);
      if (recent.length >= 3) return json({ error: 'You’ve sent a few already. We’ll get back to you, so give us a little time.' }, 429);
      await s.setJSON(`contact-rate/${ip}`, [...recent, Date.now()]);
      const at = new Date().toISOString();
      const r = { id: at.replace(/\D/g, '').slice(0, 14) + Math.random().toString(36).slice(2, 6), at, game: b.game === 'retail' ? 'retail' : 'forever',
        discord, character: clean(b.character, 40), cls: ['Warrior','Paladin','Hunter','Rogue','Priest','Shaman','Mage','Warlock','Druid'].includes(b.cls) ? b.cls : '',
        main: clean(b.specs?.main_spec, 30), mainRole: clean(b.specs?.main_role, 20), also: (Array.isArray(b.specs?.also_specs) ? b.specs.also_specs : []).map(x => clean(x, 30)).filter(Boolean).slice(0, 4), raid: ['yes', 'no', 'maybe'].includes(b.raid) ? b.raid : '', message, takenBy: '' };
      const posted = await postRecruit(s, r).catch(e => ({ error: String(e.message || e) }));
      if (posted.error) r.postError = posted.error;
      await s.setJSON(`recruit/${r.id}`, r);
      await log(s, 'contact', discord, 'web', { game: r.game });
      return json({ ok: true });
    }

    if (req.method === 'GET' && route === 'roster') {
      await seedFromForms(s, context);
      const force = url.searchParams.get('sync') === '1';
      let sync = await s.get('meta/sync', { type: 'json' });
      if (!sync || !sync.ok) sync = await syncGuild(s, force); // very first sync: wait for it
      else if (syncDue(sync, force)) { const job = syncGuild(s, force); if (context?.waitUntil) context.waitUntil(job); else await job; }
      const chars = (await allChars(s)).filter(c => c.key && (c.in_guild !== false || (c.claims || []).length));
      const ev = await EV.pickEvent(s, url.searchParams.get('event'));
      const sign = ev ? await EV.signupsFor(s, ev, chars) : chars.map(() => null);
      const lockedMain = new Set(chars.filter(c => c.lock).map(c => c.key));
      return json({
        characters: chars.map((c, i) => ({
          ...publicChar(c), locked: !!c.lock || lockedMain.has(c.alt_of), lock_via: !c.lock && lockedMain.has(c.alt_of) ? c.alt_of : undefined,
          signup: signPublic(sign[i])
        })),
        event: ev ? { ...evPublic(ev), banner: await bannerFor(s, ev).catch(() => ''), roster: ev.rosterSnap || null } : null,
        events: (await EV.upcoming(s)).map(evPublic),
        synced_at: sync && sync.ok ? sync.at : null,
        aliases: (await s.get('meta/aliases', { type: 'json' })) || {}
      });
    }

    if (req.method === 'GET' && route === 'banner') {
      // An officer-uploaded banner image, used in Discord signup posts.
      const id = clean(url.searchParams.get('id'), 20);
      const got = id ? await s.getWithMetadata(`bannerimg/${id}`, { type: 'arrayBuffer' }) : null;
      if (!got?.data) return new Response('Not found', { status: 404 });
      return new Response(got.data, { headers: { 'Content-Type': got.metadata?.type || 'image/jpeg', 'Cache-Control': 'public, max-age=86400' } });
    }

    if (req.method === 'GET' && route === 'item-search') {
      const items = await searchItems(s, String(url.searchParams.get('q') || '').slice(0, 60)).catch(() => []);
      return Response.json({ items }, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (req.method === 'GET' && route === 'item-tip') {
      // An item's stats for a hover card, by id or name.
      const id = parseInt(url.searchParams.get('id'), 10) || 0, name = String(url.searchParams.get('name') || '').slice(0, 80);
      // The addon's in-game scan first (it's what the game itself shows), then Blizzard's data, then worn gear.
      let tip = await scanTip(s, id, name).catch(() => null);
      const token = tip ? null : await blizzToken(s);
      if (!tip && token) tip = await itemTip(s, token, id, name, fromBlizzard).catch(() => null);
      if (!tip) {
        // Not in the game data yet: maybe someone's character page has it equipped.
        const lname = name.toLowerCase();
        const { blobs } = await s.list({ prefix: 'info/' });
        for (const b of blobs) {
          const inf = await s.get(b.key, { type: 'json' });
          const hit = (inf?.equipment || []).find(it => (id && it.id === id) || (lname && String(it.name).toLowerCase() === lname));
          if (hit) { await learnItems(s, [hit]); tip = await s.get(`itemtip/${hit.id}`, { type: 'json' }); break; }
        }
      }
      return Response.json({ tip }, { headers: { 'Cache-Control': tip ? 'private, max-age=3600' : 'no-store' } });
    }
    if (req.method === 'GET' && route === 'item-source') {
      // How to get an item: boss drops from the journal, or a recipe someone in the guild can craft.
      const id = parseInt(url.searchParams.get('id'), 10), name = String(url.searchParams.get('name') || '').toLowerCase().trim();
      const out = { drops: [], crafted: null };
      const src = await s.get('meta/item-sources', { type: 'json' });
      if (id && src?.items?.[id]) out.drops = src.items[id].slice(0, 6).map(([boss, place]) => ({ boss, place }));
      if (name) {
        const idx = await s.get('meta/recipe-index', { type: 'json' });
        const hit = Object.entries(idx?.e || {}).find(([, e]) => e.q && String(e.n).toLowerCase() === name);
        if (hit) {
          const [rid, e] = hit;
          const known = (await s.get('meta/craft-known', { type: 'json' })) || {};
          const who = (known.r?.['i' + rid]?.k || []).map(([k]) => known.c?.[k]?.name).filter(Boolean);
          out.crafted = { prof: e.p, recipe: e.n, rid: Number(rid), crafters: who.slice(0, 8), learn: e.src?.name || '' };
        }
      }
      out.indexing = !src?.done;
      return Response.json(out, { headers: { 'Cache-Control': 'public, max-age=3600' } });
    }

    if (req.method === 'GET' && route === 'recipe') {
      const id = parseInt(url.searchParams.get('id'), 10);
      if (!id) return json({ error: 'Missing recipe id' }, 400);
      const cached = await s.get(`recipe/${id}`, { type: 'json' });
      if (cached && cached.v === RECIPE_V) return Response.json(cached, { headers: { 'Cache-Control': 'public, max-age=86400' } });
      const token = await blizzToken(s);
      if (!token) return json({ error: 'Game data unavailable' }, 503);
      const out = await recipeDetail(s, token, id);
      if (!out) return json({ error: 'Recipe not found' }, 404);
      await s.setJSON(`recipe/${id}`, out);
      return Response.json(out, { headers: { 'Cache-Control': 'public, max-age=86400' } });
    }

    if (req.method === 'GET' && route === 'class-icons') {
      let icons = await s.get('meta/class-icons', { type: 'json' });
      if (!icons) {
        const token = await blizzToken(s);
        if (!token) return json({ error: 'Game data unavailable' }, 503);
        icons = {};
        await Promise.all(Object.entries(CLASS_IDS).map(async ([id, cls]) => {
          for (const ns of ['static-forever-us', 'static-classic1x-us', 'static-us']) {
            const r = await bget(token, `/data/wow/media/playable-class/${id}`, ns);
            const u = (r.body?.assets || []).find(a => a.key === 'icon')?.value;
            if (u) { icons[cls] = u; break; }
          }
        }));
        if (Object.keys(icons).length) await s.setJSON('meta/class-icons', icons);
      }
      return Response.json(icons, { headers: { 'Cache-Control': 'public, max-age=86400' } });
    }

    if (req.method === 'GET' && route === 'recipe-index') {
      // Every recipe in the game (by profession) plus the short details the search uses.
      const [cat, idx] = await Promise.all([s.get('meta/recipe-catalog', { type: 'json' }), s.get('meta/recipe-index', { type: 'json' })]);
      const entries = idx?.e || {};
      const total = new Set(Object.values(cat?.profs || {}).flatMap(p => p.recipes.map(r => r[0]))).size;
      return Response.json({ catalog: cat?.profs || {}, index: entries, done: Object.keys(entries).length, total },
        { headers: { 'Cache-Control': 'public, max-age=300' } });
    }

    if (req.method === 'GET' && route === 'crafting') {
      const meta = await s.get('meta/sync', { type: 'json' });
      if (syncDue(meta, false)) { const job = syncGuild(s, false); if (context?.waitUntil) context.waitUntil(job); else await job; }
      const chars = (await allChars(s)).filter(c => c.key && c.synced && c.in_guild !== false);
      const profs = await Promise.all(chars.map(c => s.get(`prof/${c.key}`, { type: 'json' })));
      const out = {};
      chars.forEach((c, i) => (profs[i] || []).forEach(p => {
        const P = out[p.name] || (out[p.name] = { primary: p.primary, crafters: [], recipes: {} });
        const P2 = out[p.name]; P2.ids = P2.ids || {};
        P.crafters.push({ key: c.key, name: c.name, cls: c.cls, level: c.level, skill: p.skill, max: p.max, count: p.recipes.length });
        p.recipes.forEach(r => {
          const name = typeof r === 'string' ? r : r.name;
          if (r && r.id) P2.ids[name] = r.id;
          (P.recipes[name] || (P.recipes[name] = [])).push(c.key);
        });
      }));
      const scanned = chars.filter(c => c.prof_at).length;
      // Standings with the factions that sell recipes, for everyone who crafts.
      const idx = await s.get('meta/recipe-index', { type: 'json' });
      const fids = new Set(Object.values(idx?.e || {}).map(e => e.rep?.fid).filter(Boolean).map(String));
      const crafters = chars.filter((c, i) => (profs[i] || []).length);
      const repDocs = await Promise.all(crafters.map(c => s.get(`rep/${c.key}`, { type: 'json' })));
      const reps = {};
      crafters.forEach((c, i) => { const r = repDocs[i]; if (!r) return; reps[c.key] = Object.fromEntries(Object.entries(r.f || {}).filter(([f]) => fids.has(f))); });
      return json({ professions: out, scanned, total: chars.length, reps });
    }

    if (req.method !== 'POST') return json({ error: 'Not found' }, 404);
    const body = await req.json().catch(() => ({}));
    if (route.startsWith('officer/')) return await officerRoute(s, route, body, req.url);
    const device = clean(body.device, 64);
    if (device.length < 8) return json({ error: 'Missing device id' }, 400);

    if (route === 'verify') {
      // One-time guild check per browser: Discord name + the guild password (GUILD_PASSWORD env var).
      const expected = process.env.GUILD_PASSWORD;
      if (!expected) return json({ error: 'The guild password hasn’t been set up yet. Ask an officer.' }, 503);
      const discord = clean(body.discord, 40);
      if (!discord) return json({ error: 'Add your Discord name' }, 400);
      const tries = (await s.get(`tries/${device}`, { type: 'json' })) || { n: 0, at: 0 };
      if (tries.n >= 5 && Date.now() - tries.at < 10 * 60 * 1000) return json({ error: 'Too many tries. Wait a few minutes and try again.' }, 429);
      const ok = String(body.password || '') === expected;
      if (!ok) {
        await s.setJSON(`tries/${device}`, { n: Date.now() - tries.at > 10 * 60 * 1000 ? 1 : tries.n + 1, at: Date.now() });
        return json({ error: 'That’s not the guild password. Ask in Discord if you’re not sure.' }, 403);
      }
      await s.setJSON(`verified/${device}`, { discord, at: new Date().toISOString() });
      await s.delete(`tries/${device}`);
      await log(s, 'verify', discord, device);
      return json({ ok: true, discord });
    }

    if (route === 'discord') {
      // Change the Discord name tied to this browser (and its saved signups).
      const discord = clean(body.discord, 40);
      if (!discord) return json({ error: 'Add your Discord name' }, 400);
      const verified = await s.get(`verified/${device}`, { type: 'json' });
      const all = await allChars(s);
      const owned = all.filter(c => (c.claims || []).includes(device));
      if (!verified && !owned.length) return json({ error: 'Claim a character first.' }, 403);
      if (verified) await s.setJSON(`verified/${device}`, { ...verified, discord });
      else await s.setJSON(`discord/${device}`, { discord, at: new Date().toISOString() });
      for (const c of owned) {
        for (const ev of await EV.upcoming(s)) {
          const sg = await s.get(`signup/${ev.id}/${c.key}`, { type: 'json' });
          if (sg) await s.setJSON(`signup/${ev.id}/${c.key}`, { ...sg, discord });
        }
      }
      await log(s, 'discord', discord, device, { from: verified?.discord || '' });
      return json({ ok: true, discord });
    }

    if (route === 'claim') {
      const verified = await s.get(`verified/${device}`, { type: 'json' });
      if (!verified) return json({ error: 'Enter your Discord name and the guild password first.', needsVerify: true }, 403);
      let c = body.key ? await s.get(`char/${clean(body.key, 40)}`, { type: 'json' }) : null;
      if (!c && !body.key) {
        // Not in the guild roster: add it by hand.
        const name = clean(body.name, 32);
        if (!name) return json({ error: 'Add your character’s name' }, 400);
        c = (await allChars(s)).find(x => slug(x.name) === slug(name));
        if (!c) {
          if (!CLASSES[body.cls]) return json({ error: 'Pick a class' }, 400);
          const f = roleFields(body, body.cls);
          if (!f.main_role) return json({ error: 'Pick a main spec' }, 400);
          const key = manualKey(name), now = new Date().toISOString();
          c = { key, name, cls: body.cls, level: Math.max(1, Math.min(60, parseInt(body.level, 10) || 1)), ...f, claims: [device], created_at: now, updated_at: now };
          await s.setJSON(`char/${key}`, c);
          await log(s, 'create', name, device, { discord: verified.discord });
          return json({ ok: true, created: true, firstClaim: true, character: publicChar(c) });
        }
      }
      if (!c) return json({ error: 'That character isn’t on the roster' }, 404);
      const claims = c.claims || [];
      // Alts linked to a main use the main's password.
      const lockOwner = c.alt_of ? (await s.get(`char/${c.alt_of}`, { type: 'json' })) : null;
      const lock = lockOwner?.lock || c.lock;
      if (lock && !claims.includes(device)) {
        // Locked by its owner: the password replaces the pinky promise.
        if (!body.charPassword) return json({ needsPassword: true, name: c.name, key: c.key });
        if (await tooMany(s, device)) return json({ error: 'Too many wrong tries. Wait a few minutes.' }, 429);
        if (!checkLock(lock, body.charPassword)) { await failed(s, device); return json({ error: `That’s not the password for ${c.name}${lockOwner?.lock ? ` (it uses ${lockOwner.name}’s password)` : ''}.` }, 403); }
      } else if (claims.length && !claims.includes(device) && !body.confirm) return json({ needsConfirm: true, name: c.name, key: c.key });
      if (!claims.includes(device)) {
        c.claims = [...claims, device].slice(-10);
        await s.setJSON(`char/${c.key}`, c);
        await log(s, claims.length ? 'claim-again' : 'claim', c.name, device, { discord: verified.discord });
      }
      return json({ ok: true, firstClaim: !claims.length, character: publicChar(c) });
    }

    const c = await s.get(`char/${clean(body.key, 40)}`, { type: 'json' });
    if (!c) return json({ error: 'That character isn’t on the roster anymore' }, 404);
    if (route === 'info') {
      const info = await characterInfo(s, c);
      // The character profile is fresher than the guild roster; keep the higher level (cached data too).
      const pl = info.profile?.level;
      if (pl && (pl > (c.level || 0) || pl !== c.profile_level)) {
        Object.assign(c, { profile_level: pl, level: Math.max(c.level || 0, pl), updated_at: new Date().toISOString() });
        await s.setJSON(`char/${c.key}`, c);
      }
      return json({ ok: true, character: publicChar(c), info });
    }
    if (!(c.claims || []).includes(device)) return json({ error: 'Claim this character first' }, 403);

    if (route === 'make-main') {
      // A player makes one of their linked characters the main (it shares the same DKP either way).
      const r = await DKP.makeMain(s, await allChars(s), c.key);
      if (r.error) return json({ error: r.error }, 400);
      await DKP.audit(s, 'main', c.name, `Made ${r.to} the main instead of ${r.from} (by the player)`, { main: r.to, was: r.from });
      await log(s, 'make-main', c.name, device, { was: r.from });
      return json({ ok: true });
    }
    if (route === 'lock') {
      // Set, change or remove this character's password. Browsers that already claimed it keep access.
      const pw = String(body.password || '');
      if (pw && pw.length < 4) return json({ error: 'Use at least 4 characters.' }, 400);
      if (pw.length > 100) return json({ error: 'That’s too long.' }, 400);
      // A linked alt shares its main's password, so set it on the main.
      const owner = c.alt_of ? (await s.get(`char/${c.alt_of}`, { type: 'json' })) || c : c;
      const next = { ...owner };
      if (pw) next.lock = makeLock(pw); else delete next.lock;
      await s.setJSON(`char/${owner.key}`, next);
      if (owner.key !== c.key && c.lock) { const { lock: _l, ...rest } = c; await s.setJSON(`char/${c.key}`, rest); }
      await log(s, pw ? 'lock' : 'unlock', owner.name, device, owner.key !== c.key ? { from: c.name } : undefined);
      return json({ ok: true, via: owner.key !== c.key ? owner.name : '', character: { ...publicChar(c), locked: !!pw } });
    }

    if (route === 'unclaim') {
      c.claims = (c.claims || []).filter(d => d !== device);
      await s.setJSON(`char/${c.key}`, c);
      await log(s, 'unclaim', c.name, device);
      return json({ ok: true });
    }

    if (route === 'character') {
      const cls = c.synced ? c.cls : (CLASSES[body.cls] ? body.cls : c.cls);
      const level = c.synced ? c.level : Math.max(1, Math.min(60, parseInt(body.level, 10) || c.level || 1));
      const f = roleFields(body, cls, c);
      const next = { ...c, cls, level, ...f };
      const changed = ['cls', 'level', 'main_role', 'also_play', 'main_spec', 'also_specs'].filter(k => JSON.stringify(next[k]) !== JSON.stringify(c[k]));
      if (changed.length) { next.updated_at = new Date().toISOString(); await s.setJSON(`char/${c.key}`, next); await log(s, 'update', c.name, device, { changed }); }
      return json({ ok: true, character: publicChar(next) });
    }

    if (route === 'signup') {
      const ev = await EV.pickEvent(s, clean(body.event, 80));
      if (!ev) return json({ error: 'That event isn’t there anymore.' }, 404);
      if (ev.archived) return json({ error: `Signups for ${ev.title} are closed.` }, 400);
      const answer = pick(body.answer || body.dec9, DEC9);
      if (!answer) return json({ error: `Pick an answer for ${ev.title}` }, 400);
      const x = !!ev.extras; // the first raid's extra questions
      const doc = {
        answer,
        attune: x && answer === 'Yes' ? pick(body.attune, ATTUNE) : '',
        later: x && answer === 'No' ? pick(body.later, LATER) : '',
        eta: x && answer === 'No' ? pick(body.eta, ETA) : '',
        discord: '', notes: clean(body.notes, 1000), at: new Date().toISOString()
      };
      if (ev.id === 'dec9') doc.dec9 = answer; // older code paths read this name
      // Discord name comes from the one-time guild check; older browsers can still send it.
      const verified = await s.get(`verified/${device}`, { type: 'json' });
      const prevSign = await s.get(`signup/${ev.id}/${c.key}`, { type: 'json' });
      const named = verified ? null : await s.get(`discord/${device}`, { type: 'json' });
      doc.discord = clean(verified?.discord || named?.discord || body.discord || prevSign?.discord, 40);
      Object.assign(doc, EV.firstStamp(prevSign, answer, doc.at));
      if (prevSign?.officerNote) doc.officerNote = prevSign.officerNote; // officers' own note survives the player's changes
      await s.setJSON(`signup/${ev.id}/${c.key}`, doc);
      await log(s, 'signup', c.name, device, { event: ev.id, answer });
      await refreshBoard(s, ev.id).catch(() => {});
      return json({ ok: true });
    }

    if (route === 'withdraw') {
      const ev = await EV.pickEvent(s, clean(body.event, 80));
      await s.delete(`signup/${ev.id}/${c.key}`);
      await log(s, 'withdraw', c.name, device, { event: ev.id });
      await refreshBoard(s, ev.id).catch(() => {});
      return json({ ok: true });
    }

    if (route === 'mine') {
      const ev = await EV.pickEvent(s, clean(body.event, 80));
      const sg = ev ? await s.get(`signup/${ev.id}/${c.key}`, { type: 'json' }) : null;
      const { addedBy, officerNote, ...own } = sg || {};
      return json({ ok: true, signup: sg ? { ...own, answer: EV.answerOf(sg), dec9: EV.answerOf(sg) } : null, event: ev ? evPublic(ev) : null });
    }

    if (route === 'dkp') {
      // Approved DKP for this character's person (main plus alts), with recent history.
      const person = DKP.personOf(c);
      const [st, main, txs] = await Promise.all([DKP.state(s), s.get(`char/${person}`, { type: 'json' }), DKP.allTx(s, 'approved')]);
      const mine = (await nameItems(s, txs.filter(t => t.person === person).slice(-40).reverse()))
        .map(t => ({ at: t.at, delta: t.delta, kind: t.kind, item: t.item || '', note: t.note || '' }));
      const alts = (await allChars(s)).filter(x => x.alt_of === person).map(x => x.name).sort();
      // Nobody's started yet (no approved DKP for this person): they bring the starting DKP to their first raid.
      const cfg = await DKP.settings(s);
      const starting = !(person in (st.approved || {})) && !st.started?.[person];
      return json({ ok: true, person, main: main?.name || c.name, alts, balance: starting ? cfg.start : (st.approved[person] || 0), starting, wait: cfg.newWait,
        approvedAt: st.approvedAt || null, history: mine });
    }

    return json({ error: 'Not found' }, 404);
  } catch (e) {
    return json({ error: 'Something went wrong. Try again in a moment.' }, 500);
  }
};

export const config = { path: '/api/*' };
