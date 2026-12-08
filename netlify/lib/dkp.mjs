// DKP: one balance per person (a main plus its alts), kept as a ledger of changes.
// Officers enter raid nights, awards and adjustments as drafts; approving the sheet
// makes them official. Weekly decay is added as a draft early each Tuesday.
//
//   dkp/settings     { cap, start, attendStart, attendEnd, decay }
//   dkp/state        { approved: {person: balance}, approvedAt, approvedBy, started: {person: true} }
//   dkp/tx/<id>      { id, at, entered, source, person, delta, kind, status: draft|approved, night?, char?, item?, note?, by }  (drafts)
//   dkp/ledger       [ every approved change, same shape ]  (one file, so reading the history is one read, not hundreds)
//                    source: manual (officer form), edit (changed after the night was entered), example; later addon/bot
//   dkp/nights/<id>  { id, date, group, by, at }
//   dkp/sheets/<at>  snapshot of balances at each approval
//   dkpaudit/<at>-<id>   append-only trail of every DKP action (never deleted, not even by Start over)
//   dkparchive/<at>      full copy of all DKP data, saved right before any wipe
// A character's person is its main: char.alt_of when set, otherwise its own key.

// newWait: weeks a new raider waits before they can spend (0 = right away). Weeks run Tuesday to Monday.
// groups: names for raid groups when two raid the same night (the addon asks which one a night is).
export const DEFAULTS = { cap: 100, start: 20, attendStart: 5, attendEnd: 5, decay: 5, missFree: 2, missDecay: 10, newWait: 0, groups: 'Fang, Claw' };
const rid = () => Math.random().toString(36).slice(2, 8);
const stamp = (t = Date.now()) => new Date(t).toISOString();

// Paper trail. Lives outside dkp/ so nothing that wipes DKP data can touch it.
export async function audit(s, action, by, summary, detail = {}) {
  const at = stamp();
  await s.setJSON(`dkpaudit/${at}-${rid()}`, { at, action, by: by || '', summary, ...detail });
}
export async function auditAll(s) {
  const { blobs } = await s.list({ prefix: 'dkpaudit/' });
  return (await Promise.all(blobs.map(b => s.get(b.key, { type: 'json' })))).filter(Boolean).sort((a, b) => a.at.localeCompare(b.at));
}
// Everything, in one object: used for backups before a wipe.
export async function snapshot(s) {
  const out = { settings: await s.get('dkp/settings', { type: 'json' }), state: await s.get('dkp/state', { type: 'json' }) };
  out.tx = await allTx(s); // the ledger plus drafts
  for (const k of ['nights', 'sheets']) {
    const { blobs } = await s.list({ prefix: `dkp/${k}/` });
    out[k] = (await Promise.all(blobs.map(b => s.get(b.key, { type: 'json' })))).filter(Boolean);
  }
  return out;
}

export const personOf = c => (c && c.alt_of) || (c && c.key) || '';

// Make an alt the main of its group: the old main and the other alts become its alts, and the group's DKP
// (approved balance, history and drafts) moves to the new main's key, so the balance stays the same.
// The password moves too, since alts use their main's.
export async function makeMain(s, chars, key) {
  const c = chars.find(x => x.key === key);
  if (!c) return { error: 'Character not found.' };
  const from = c.alt_of;
  if (!from) return { error: `${c.name} is already the main.` };
  const old = chars.find(x => x.key === from);
  for (const x of chars.filter(x => x.alt_of === from && x.key !== key)) await s.setJSON(`char/${x.key}`, { ...x, alt_of: key });
  if (old) { const { lock, ...rest } = old; await s.setJSON(`char/${old.key}`, { ...rest, alt_of: key }); }
  const { alt_of, ...mine } = c;
  await s.setJSON(`char/${key}`, { ...mine, ...(old?.lock && !c.lock ? { lock: old.lock } : {}) });
  // Move the DKP over to the new key.
  const ledger = (await s.get('dkp/ledger', { type: 'json' })) || [];
  if (ledger.some(t => t.person === from)) await s.setJSON('dkp/ledger', ledger.map(t => t.person === from ? { ...t, person: key } : t));
  const { blobs } = await s.list({ prefix: 'dkp/tx/' });
  for (const b of blobs) {
    const t = await s.get(b.key, { type: 'json' });
    if (t && t.person === from) await s.setJSON(b.key, { ...t, person: key });
  }
  const st = await s.get('dkp/state', { type: 'json' });
  if (st) {
    const mv = o => { if (!o || !(from in o)) return o; const { [from]: v, ...r } = o; return { ...r, [key]: v }; };
    await s.setJSON('dkp/state', { ...st, approved: mv(st.approved), started: mv(st.started) });
  }
  return { ok: true, from: old?.name || from, to: c.name };
}

export async function settings(s) {
  return { ...DEFAULTS, ...((await s.get('dkp/settings', { type: 'json' })) || {}) };
}
export async function state(s) {
  return { approved: {}, started: {}, ...((await s.get('dkp/state', { type: 'json' })) || {}) };
}

// Approved changes live together in dkp/ledger; drafts are one file each (they get edited and removed).
// Older data may still have approved changes as single files: those are read too, and folded into the ledger
// at the next approval.
export async function allTx(s, status) {
  const ledger = status === 'draft' ? [] : ((await s.get('dkp/ledger', { type: 'json' })) || []);
  const { blobs } = await s.list({ prefix: 'dkp/tx/' });
  const singles = (await Promise.all(blobs.map(b => s.get(b.key, { type: 'json' })))).filter(Boolean);
  const seen = new Set(ledger.map(t => t.id));
  const list = [...ledger, ...singles.filter(t => !seen.has(t.id))];
  return list.filter(t => !status || t.status === status).sort((a, b) => a.at.localeCompare(b.at) || (a.ord || 0) - (b.ord || 0) || a.id.localeCompare(b.id));
}

// Balances after applying changes in order: gains stop at the cap, spending stops at 0.
export function apply(balances, txs, cap) {
  const out = { ...balances };
  for (const t of txs) {
    const cur = out[t.person] || 0;
    out[t.person] = t.delta >= 0 ? Math.min(cap, cur + t.delta) : Math.max(0, cur + t.delta);
  }
  return out;
}

let SRC = 'manual';
export async function addTx(s, t) {
  const at = t.at || stamp();
  const id = `${at.replace(/[:.]/g, '')}-${rid()}`;
  // entered = when it was really typed in (at can be back-dated to the raid). source says how it got here.
  const doc = { id, status: 'draft', source: SRC, ...t, at, entered: stamp() };
  await s.setJSON(`dkp/tx/${id}`, doc);
  return doc;
}

// Attendance for one raid night. Each person counts once even if several of their
// characters are listed. Bench gets both start and end points.
// kind: 'raid' (a regular raid night; missing a week of these can cost DKP) or 'optional' (an extra night:
// earns pts.start / pts.end, which can be lower or 0, and never counts against anyone).
// 'other' is a non-raid event: attendance is kept for the record, at 0 points.
const nightPts = (night, cfg) => night?.kind === 'other' ? { start: 0, end: 0 } : night?.kind === 'optional' ? (night.pts || { start: 0, end: 0 }) : { start: cfg.attendStart, end: cfg.attendEnd };
export async function recordNight(s, { date, group, kind = 'raid', pts = null, start = [], end = [], bench = [], by, at: when }, charsByKey) {
  const cfg = await settings(s), st = await state(s);
  const drafts = await allTx(s, 'draft');
  const startedDraft = new Set(drafts.filter(t => t.kind === 'start').map(t => t.person));
  // Same date and group already entered: refuse rather than double-count.
  const { blobs: existing } = await s.list({ prefix: `dkp/nights/${date}-` });
  for (const b of existing) { const n = await s.get(b.key, { type: 'json' }); if (n && (n.group || '') === (group || '')) return { duplicate: n }; }
  const night = { id: `${date}-${rid()}`, date, group: group || '', kind: ['optional', 'other'].includes(kind) ? kind : 'raid', by, at: when || stamp() };
  if (night.kind === 'optional') night.pts = { start: Math.max(0, pts?.start ?? 0), end: Math.max(0, pts?.end ?? 0) }; // optional nights earn nothing unless an officer adds points
  const P = nightPts(night, cfg);
  await s.setJSON(`dkp/nights/${night.id}`, night);
  const people = new Map();
  const mark = (keys, field) => keys.forEach(k => { const c = charsByKey[k]; if (!c) return; const p = personOf(c); const e = people.get(p) || { char: c.key }; e[field] = true; people.set(p, e); });
  mark(start, 'start'); mark(end, 'end'); mark(bench, 'bench');
  // One timestamp for the whole night; ord keeps each person's lines in order.
  const at = when || stamp();
  let n = 0;
  for (const [person, e] of people) {
    const o = n * 3; n++;
    if (night.kind !== 'other' && !st.started[person] && !startedDraft.has(person)) await addTx(s, { at, ord: o, person, delta: cfg.start, kind: 'start', night: night.id, char: e.char, note: 'Starting DKP', by });
    if (e.bench) { await addTx(s, { at, ord: o + 1, person, delta: P.start + P.end, kind: 'bench', night: night.id, char: e.char, note: 'Benched', by }); continue; }
    if (e.start) await addTx(s, { at, ord: o + 1, person, delta: P.start, kind: 'attend-start', night: night.id, char: e.char, by });
    if (e.end) await addTx(s, { at, ord: o + 2, person, delta: P.end, kind: 'attend-end', night: night.id, char: e.char, by });
  }
  return { night, people: people.size };
}

const ATT = ['attend-start', 'attend-end', 'bench'];
const ATT_LABEL = { 'attend-start': 'raid start', 'attend-end': 'raid end', bench: 'bench' };
// Change who was at a night after the fact. Draft lines for the night are rewritten;
// approved lines stay (they're on a signed sheet) and get a draft correction instead.
// keepBench: leave whoever is already benched on the night benched (the addon can't see the bench).
export async function editNight(s, nightId, { start = [], end = [], bench = [], by, keepBench = false }, charsByKey) {
  const night = await s.get(`dkp/nights/${nightId}`, { type: 'json' });
  if (!night) return { error: 'That raid night isn’t there anymore.' };
  const cfg = await settings(s), st = await state(s);
  const all = await allTx(s);
  const mine = all.filter(t => t.night === nightId);
  if (keepBench) {
    const b = {};
    for (const t of mine) { if (t.kind === 'bench') b[t.char || t.person] = (b[t.char || t.person] || 0) + 1; if (t.kind === 'attend-fix' && t.undo === 'bench') b[t.char || t.person] = (b[t.char || t.person] || 0) + (t.delta < 0 ? -1 : 1); }
    bench = [...new Set([...bench, ...Object.keys(b).filter(k => b[k] > 0 && charsByKey[k])])];
  }
  const want = new Map();
  const mark = (keys, field) => keys.forEach(k => { const c = charsByKey[k]; if (!c) return; const p = personOf(c); const e = want.get(p) || { char: c.key }; e[field] = true; want.set(p, e); });
  mark(start, 'start'); mark(end, 'end'); mark(bench, 'bench');
  const people = new Set([...want.keys(), ...mine.filter(t => ATT.includes(t.kind) || t.kind === 'attend-fix' || t.kind === 'start').map(t => t.person)]);
  const P = nightPts(night, cfg);
  const amount = { 'attend-start': P.start, 'attend-end': P.end, bench: P.start + P.end };
  const at = night.at; let ord = 1000 + mine.reduce((m, t) => Math.max(m, t.ord || 0), 0);
  const changes = [];
  for (const person of people) {
    const w = want.get(person);
    const desired = !w ? [] : w.bench ? ['bench'] : [w.start && 'attend-start', w.end && 'attend-end'].filter(Boolean);
    const lines = mine.filter(t => t.person === person);
    // Throw out this night's draft attendance lines; they get rebuilt below.
    for (const t of lines.filter(t => t.status === 'draft' && (ATT.includes(t.kind) || t.kind === 'attend-fix'))) await s.delete(`dkp/tx/${t.id}`);
    // What the approved sheet already gave this person for this night.
    const have = {};
    for (const t of lines.filter(t => t.status === 'approved')) {
      if (ATT.includes(t.kind)) have[t.kind] = (have[t.kind] || 0) + 1;
      if (t.kind === 'attend-fix') have[t.undo] = (have[t.undo] || 0) + (t.delta < 0 ? -1 : 1);
    }
    const char = w?.char || lines[0]?.char;
    for (const k of ATT) {
      const need = desired.includes(k) ? 1 : 0, got = have[k] || 0;
      for (let i = got; i < need; i++) await addTx(s, { at, ord: ord++, person, delta: amount[k], kind: k, night: nightId, char, by, note: 'Attendance fix', source: 'edit' });
      for (let i = need; i < got; i++) {
        const orig = lines.find(t => t.status === 'approved' && t.kind === k);
        await addTx(s, { at, ord: ord++, person, delta: -(orig?.delta || amount[k]), kind: 'attend-fix', undo: k, night: nightId, char, by, note: `Took back ${ATT_LABEL[k]}`, source: 'edit' });
      }
    }
    // Starting DKP follows whether they were there at all.
    const draftStart = lines.find(t => t.kind === 'start' && t.status === 'draft');
    const startedElsewhere = st.started[person] || all.some(t => t.kind === 'start' && t.person === person && t.night !== nightId);
    if (night.kind !== 'other' && desired.length && !draftStart && !startedElsewhere && !lines.some(t => t.kind === 'start')) await addTx(s, { at, ord: ord++, person, delta: cfg.start, kind: 'start', night: nightId, char, note: 'Starting DKP', by, source: 'edit' });
    if (!desired.length && draftStart) await s.delete(`dkp/tx/${draftStart.id}`);
    const eff = {};
    for (const t of lines) { if (ATT.includes(t.kind)) eff[t.kind] = (eff[t.kind] || 0) + 1; if (t.kind === 'attend-fix') eff[t.undo] = (eff[t.undo] || 0) + (t.delta < 0 ? -1 : 1); }
    const before = ATT.filter(k => (eff[k] || 0) > 0);
    if (before.join() !== desired.join()) changes.push({ person, before, after: desired });
  }
  return { night, changes };
}

// The draft sheet: last approved balances plus every draft change.
export async function draftSheet(s) {
  const cfg = await settings(s), st = await state(s), drafts = await allTx(s, 'draft');
  return { cfg, st, drafts, balances: apply(st.approved, drafts, cfg.cap) };
}

// Approve all drafts, or only some: pick(t) says which (one raid night's changes, or the ones not tied to a night).
// Two raids the same night can then be approved separately, by each loot master.
export async function approve(s, by, when, pick = null) {
  const { cfg, st, drafts: all } = await draftSheet(s);
  const drafts = pick ? all.filter(pick) : all;
  if (!drafts.length) return { at: null, changes: 0, people: 0, balances: st.approved };
  const balances = apply(st.approved, drafts, cfg.cap);
  const at = when || stamp();
  for (const t of drafts) if (t.kind === 'start') st.started[t.person] = true;
  // Approved changes go into the ledger (one file), then their single files are removed.
  // The ledger is written first, so a cut-off request never loses anything.
  const ledger = (await s.get('dkp/ledger', { type: 'json' })) || [];
  const inLedger = new Set(ledger.map(t => t.id));
  const { blobs } = await s.list({ prefix: 'dkp/tx/' });
  const singles = (await Promise.all(blobs.map(b => s.get(b.key, { type: 'json' })))).filter(Boolean);
  const oldApproved = singles.filter(t => t.status === 'approved' && !inLedger.has(t.id));
  const nowApproved = drafts.map(t => ({ ...t, status: 'approved', approvedAt: at }));
  await s.setJSON('dkp/ledger', [...ledger, ...oldApproved, ...nowApproved]);
  const gone = [...oldApproved, ...drafts].map(t => `dkp/tx/${t.id}`);
  for (let i = 0; i < gone.length; i += 25) await Promise.all(gone.slice(i, i + 25).map(k => s.delete(k)));
  const next = { ...st, approved: balances, approvedAt: at, approvedBy: by };
  await s.setJSON('dkp/state', next);
  await s.setJSON(`dkp/sheets/${at}`, { at, by, balances, changes: drafts.length, cap: cfg.cap, left: all.length - drafts.length });
  return { at, changes: drafts.length, left: all.length - drafts.length, people: Object.keys(balances).length, balances };
}

// Weekly decay as draft lines, for everyone holding DKP. Runs early Tuesday.
export async function addDecay(s, by = 'Weekly decay', force = false, when) {
  const { cfg, balances } = await draftSheet(s);
  const week = (when || stamp()).slice(0, 10);
  const st = await state(s);
  if (st.lastDecay === week && !force) return 0;
  let n = 0;
  for (const [person, bal] of Object.entries(balances)) if (bal > 0) { await addTx(s, { at: when, person, delta: -cfg.decay, kind: 'decay', note: 'Weekly decay', by, source: 'auto' }); n++; }
  await s.setJSON('dkp/state', { ...st, lastDecay: week });
  if (n && !when) await audit(s, 'decay', by, `Weekly decay: -${cfg.decay} for ${n} ${n === 1 ? 'person' : 'people'}`, { people: n, amount: cfg.decay });
  return n;
}

// Missed weeks. Weeks run Tuesday to Monday (reset to reset). Only weeks that had a regular raid night
// count, so holiday weeks and weeks with only optional nights are skipped: they neither add to nor break
// a streak. Being at any night that week (optional ones and bench included) counts as showing up.
// After missFree missed weeks in a row, each further missed week drafts -missDecay for an officer to approve.
// Each one is drafted once; if an officer deletes the draft it stays deleted.
const dayNum = d => Math.floor(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000);
const isoOf = n => new Date(n * 86400000).toISOString().slice(0, 10);
const weekOf = d => { const n = dayNum(d); return n - ((new Date(n * 86400000).getUTCDay() - 2 + 7) % 7); }; // that week's Tuesday
export const weekStart = d => isoOf(weekOf(d));     // the Tuesday that starts the week of date d
export const weekAfter = d => isoOf(weekOf(d) + 7); // the Tuesday after it
export const spendFrom = (firstNight, weeks) => weeks > 0 ? isoOf(weekOf(firstNight) + 7 * weeks) : ''; // when a new raider can start spending
export const todayET = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
export async function missedWeeks(s, by = 'Site', today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })) {
  const cfg = await settings(s);
  if (!(cfg.missDecay > 0)) return [];
  const { blobs: nb } = await s.list({ prefix: 'dkp/nights/' });
  const nights = (await Promise.all(nb.map(b => s.get(b.key, { type: 'json' })))).filter(Boolean);
  const done = weekOf(today); // only weeks that have fully ended
  const nightWeek = {};
  for (const n of nights) if (n.kind !== 'other') nightWeek[n.id] = weekOf(n.date); // non-raid events don't count as showing up
  const weeks = [...new Set(nights.filter(n => (n.kind || 'raid') === 'raid').map(n => nightWeek[n.id]))].filter(w => w < done).sort((a, b) => a - b);
  if (!weeks.length) return [];
  // Who was there, by week: count each night's attendance lines, minus any taken back.
  const all = await allTx(s);
  const there = {}; // person -> Set(week)
  const per = {};
  for (const t of all) {
    if (!t.night || !(t.night in nightWeek)) continue;
    const k = t.kind === 'attend-fix' ? t.undo : t.kind;
    if (!['attend-start', 'attend-end', 'bench'].includes(k)) continue;
    const key = `${t.person}|${t.night}`;
    per[key] = (per[key] || 0) + (t.kind === 'attend-fix' ? (t.delta < 0 ? -1 : 1) : 1);
  }
  for (const [key, c] of Object.entries(per)) if (c > 0) { const [p, n] = key.split('|'); (there[p] = there[p] || new Set()).add(nightWeek[n]); }
  const made = [];
  const { balances } = await draftSheet(s);
  for (const [person, seen] of Object.entries(there)) {
    const first = Math.min(...seen);
    let streak = 0;
    for (const w of weeks) {
      if (w < first) continue;
      if (seen.has(w)) { streak = 0; continue; }
      streak++;
      if (streak <= cfg.missFree) continue;
      const mark = `dkp/missed/${person}/${isoOf(w)}`;
      if (await s.get(mark)) continue;
      if (!((balances[person] || 0) > 0)) continue; // nothing left to take
      balances[person] = Math.max(0, balances[person] - cfg.missDecay);
      const end = isoOf(w + 6);
      const t = await addTx(s, { at: `${end}T23:59:00.000Z`, person, delta: -cfg.missDecay, kind: 'decay', week: isoOf(w),
        note: `Missed ${streak} weeks of raids in a row (week of ${isoOf(w)})`, by, source: 'auto' });
      await s.set(mark, t.id);
      made.push(t);
    }
  }
  return made;
}

// Wipes all DKP history and balances (settings and alt links stay). For clearing test data.
export async function resetAll(s, by = '', why = 'Start over') {
  const snap = await snapshot(s), at = stamp();
  if (snap.tx.length || snap.nights.length || snap.sheets.length) {
    await s.setJSON(`dkparchive/${at}`, { at, by, why, ...snap });
    await audit(s, 'backup', by, `Backed up ${snap.tx.length} lines and ${snap.nights.length} raid nights before: ${why}`, { archive: at });
  }
  let n = 0;
  for (const prefix of ['dkp/tx/', 'dkp/nights/', 'dkp/sheets/', 'dkp/missed/']) {
    const { blobs } = await s.list({ prefix });
    for (const b of blobs) { await s.delete(b.key); n++; }
  }
  // Remember when: the next sheet is dated from the reset, so addons replace any sheet they had from before it.
  await s.delete('dkp/ledger');
  await s.setJSON('dkp/state', { approved: {}, started: {}, resetAt: at });
  return n;
}

// Example data for trying the officer tools: six November raid nights (Mon/Wed),
// the last one left as drafts to review. Uses the given characters as raiders.
// Built a few nights per call (part 0, 1, 2...), because one request can't do all of it before Netlify cuts it off.
// Part 0 clears everything first. Returns done: true after the last night.
export const DEMO_PER_PART = 1;
export async function seedDemo(s, raiders, charsByKey, by, part = 0) {
  if (part === 0) await resetAll(s, by, 'Fill with example data');
  SRC = 'example';
  try { return await seedDemoInner(s, raiders, charsByKey, by, part); } finally { SRC = 'manual'; }
}
async function seedDemoInner(s, raiders, charsByKey, by, part) {
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const pickN = (arr, n) => arr.slice().sort(() => rnd() - 0.5).slice(0, n);
  const ITEMS = ['Band of Accuria', 'Onyxia Tooth Pendant', 'Cenarion Boots', 'Felheart Gloves', 'Giantstalker’s Belt', 'Lawbringer Bracers',
    'Nightslayer Shoulder Pads', 'Earthshaker', 'Choker of Enlightenment', 'Helm of Wrath', 'Robe of Volatile Power', 'Ring of Spell Power',
    'Medallion of Steadfast Might', 'Sorcerous Dagger', 'Fireproof Cloak', 'Gutgore Ripper', 'Arcanist Crown', 'Vis’kag the Bloodletter',
    'Head of Onyxia', 'Eskhandar’s Right Claw', 'Mana Igniting Cord', 'Aged Core Leather Gloves', 'Wristguards of Stability', 'Heavy Dark Iron Ring'];
  // Five weeks of raids (Wed + Fri, weeks run Tue to Mon), plus one optional night and one non-raid event.
  // Built to show every rule: two people with set stories, everyone else random.
  //   "Vanished": at week 1, then gone for 4 weeks -> -10 for week 4 and week 5 (first 2 missed weeks are free).
  //   "Vacation": misses weeks 2-4, back in week 5 -> -10 for week 4 only.
  const nights = [
    ['2026-10-21', 'raid', 1], ['2026-10-23', 'raid', 1],
    ['2026-10-28', 'raid', 2], ['2026-10-30', 'raid', 2],
    ['2026-11-04', 'raid', 3], ['2026-11-06', 'raid', 3], ['2026-11-07', 'optional', 3],
    ['2026-11-11', 'raid', 4], ['2026-11-13', 'raid', 4], ['2026-11-15', 'other', 4],
    ['2026-11-18', 'raid', 5], ['2026-11-20', 'raid', 5],
  ];
  const vanished = raiders[0]?.key, vacation = raiders[1]?.key;
  const profile = new Map(raiders.map(c => { const r = rnd(); return [c.key, r < 0.55 ? 'regular' : 'some']; }));
  const cfg = await settings(s);
  const spend = {};
  const first = part * DEMO_PER_PART, last = Math.min(nights.length, first + DEMO_PER_PART);
  for (let n = first; n < last; n++) {
    seed = 1000 + n * 7919; // each night has its own dice, so it comes out the same whichever call builds it
    const [date, kind, week] = nights[n], at = `${date}T23:30:00.000Z`;
    const shows = c => c.key === vanished ? week === 1 : c.key === vacation ? (week === 1 || week === 5) && kind === 'raid'
      : kind === 'optional' ? rnd() < 0.4 : kind === 'other' ? rnd() < 0.5 : profile.get(c.key) === 'regular' ? rnd() > 0.05 : rnd() < 0.65;
    const here = raiders.filter(shows);
    const missing = raiders.filter(c => !here.includes(c) && profile.get(c.key) === 'regular' && c.key !== vanished && c.key !== vacation);
    const bench = kind === 'raid' && missing.length && rnd() < 0.4 ? [missing[0].key] : [];
    const start = here.map(c => c.key), end = here.filter(() => rnd() > 0.15).map(c => c.key);
    const group = kind === 'optional' ? 'Bonus night' : kind === 'other' ? 'Guild meeting' : '';
    const rec = await recordNight(s, { date, group, kind, pts: kind === 'optional' ? { start: 3, end: 0 } : null, start, end, bench, by, at }, charsByKey);
    if (rec.duplicate) continue; // this night was already built (a retried request)
    // Loot on raid nights: 2–4 items to people who were there at the start, within what they can spend.
    if (kind === 'raid') {
      const { st } = await draftSheet(s);
      const drafts = await allTx(s, 'draft');
      const avail = apply(st.approved, drafts.filter(t => t.delta < 0 || t.kind === 'start'), cfg.cap);
      const nItems = 2 + Math.floor(rnd() * 3);
      for (const item of pickN(ITEMS, nItems)) {
        const who = pickN(here, here.length).find(c => c.key !== vanished && (avail[personOf(c)] || 0) >= 5 && n > 0); // Vanished keeps their DKP, so both decays show
        if (!who) continue;
        const p = personOf(who), max = Math.min(avail[p], 45);
        const bid = 5 + Math.floor(rnd() * (max - 4));
        avail[p] -= bid; spend[p] = (spend[p] || 0) + bid;
        // A few made-up losing bids and passes, so the bid record shows up in the example.
        const others = pickN(here.filter(c => c !== who), Math.min(3, here.length - 1));
        const bids = [{ name: who.name, amount: bid }, ...others.map(c => rnd() < 0.3 ? { name: c.name, amount: 'pass' } : { name: c.name, amount: Math.max(1, bid - 1 - Math.floor(rnd() * 8)) })];
        await addTx(s, { at: `${date}T23:45:00.000Z`, ord: Math.floor(rnd() * 100), person: p, char: who.key, delta: -bid, kind: 'award', item, bids, by });
      }
    }
    if (n === 4) { const c = here[here.length - 1]; if (c) await addTx(s, { at: `${date}T23:50:00.000Z`, person: personOf(c), char: c.key, delta: 3, kind: 'adjust', note: 'Bonus: brought feasts for the raid', by }); }
    if (n === 8) { const c = here.find(x => x.key !== vacation); if (c) await addTx(s, { at: `${date}T23:50:00.000Z`, person: personOf(c), char: c.key, delta: -5, kind: 'fine', note: 'Fine: example', by }); }
    if (n === nights.length - 1) break; // the last night stays as drafts to review
    await approve(s, by, new Date(new Date(date + 'T12:00:00Z').getTime() + 29 * 3600e3).toISOString());
  }
  return { done: last >= nights.length, built: last, nights: nights.length, raiders: raiders.length, vanished: charsByKey[vanished]?.name || '', vacation: charsByKey[vacation]?.name || '' };
}
