// The Mystic Dragons Discord bot: raid signups from Discord, saved to the same list as the website.
// Discord sends every button click, dropdown pick and command here (Interactions Endpoint URL
// https://mysticdragons.org/api/discord). Nothing runs in between; all state is in Netlify Blobs.
//   dlink/<discord user id>   which character a Discord user signs up as
//   ddraft/<discord user id>  answers not finished yet (saved as a signup once complete)
//   dev/<discord user id>     which event that user is signing up for right now
//   meta/discord-guild        the server's id (looked up from a signup message's channel)
// Each event's signup message and Discord event live on the event itself (see events.mjs).
import crypto from 'node:crypto';
import { buildSummary, buildPost, emojiCodes, specIcon } from './summary.mjs';
import * as DKP from './dkp.mjs';
import { checkLock, tooMany, failed } from './lock.mjs';
import * as EV from './events.mjs';

const API = 'https://discord.com/api/v10';
const EPHEMERAL = 64;
// view, send, embed links, read history, external emojis, connect (needed to put an event in a voice channel),
// manage events + create events (raid nights as Discord events)
export const INVITE_PERMISSIONS = 1024 + 2048 + 16384 + 65536 + 131072 + 262144 + 1048576 + 8589934592 + 17592186044416 + 34359738368 + 274877906944; // + mention roles (and thread rights, harmless if unused)

const COMMANDS = [
  { name: 'signup', description: 'Sign up or change your answer for a guild event', type: 1, dm_permission: false },
  { name: 'event', description: 'Make a guild event: a raid night or anything else (officers)', type: 1, dm_permission: false, default_member_permissions: String(8589934592) },
  { name: 'crafter', description: 'Who in Mystic Dragons (Forever) can make an item', type: 1, dm_permission: false,
    options: [{ type: 3, name: 'item', description: 'Item or recipe name', required: true, autocomplete: true }] },
  { name: 'who', description: 'Look up a guild member', type: 1, dm_permission: false,
    options: [{ type: 3, name: 'character', description: 'Character name', required: true, autocomplete: true }] },
  { name: 'dkp', description: 'Your DKP balance (only you see it)', type: 1, dm_permission: false },
  { name: 'signup-post', description: 'Post an event’s signup message in this channel (officers)', type: 1, dm_permission: false, default_member_permissions: String(32) }
];

export function verifyDiscord(publicKey, signature, timestamp, body) {
  try {
    const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKey, 'hex')]), format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(timestamp + body), key, Buffer.from(signature, 'hex'));
  } catch (_) { return false; }
}

const dapi = (path, method = 'GET', body) => fetch(API + path, {
  method, headers: { Authorization: 'Bot ' + process.env.DISCORD_BOT_TOKEN, 'Content-Type': 'application/json' },
  body: body ? JSON.stringify(body) : undefined
});

export async function registerCommands() {
  const app = process.env.DISCORD_APP_ID;
  if (!app || !process.env.DISCORD_BOT_TOKEN) return { ok: false, error: 'Add DISCORD_APP_ID and DISCORD_BOT_TOKEN in Netlify first.' };
  const r = await dapi(`/applications/${app}/commands`, 'PUT', COMMANDS);
  if (r.status === 429) {
    const wait = Math.ceil(Number((await r.json().catch(() => ({}))).retry_after) || 60);
    return { ok: false, error: `Discord is limiting how often the commands can be updated. Try again in ${wait > 90 ? Math.ceil(wait / 60) + ' minutes' : wait + ' seconds'}.` };
  }
  if (!r.ok) return { ok: false, error: `Discord said ${r.status} when adding the commands. Check DISCORD_APP_ID and DISCORD_BOT_TOKEN.` };
  return { ok: true, invite: `https://discord.com/oauth2/authorize?client_id=${app}&scope=bot%20applications.commands&permissions=${INVITE_PERMISSIONS}` };
}

const boardButtons = ev => ev.archived ? [{ type: 1, components: [{ type: 2, style: 2, custom_id: 'su:closed', label: 'Signups closed', disabled: true }] }] : [{ type: 1, components: [
  { type: 2, style: 3, custom_id: 'su:start:' + ev.id, label: 'Sign up / change my answer' },
  { type: 2, style: 5, url: 'https://mysticdragons.org/events?event=' + encodeURIComponent(ev.id), label: 'Sign up on the website' },
  ...(ev.discord?.id ? [{ type: 2, style: 5, url: `https://discord.com/events/${ev.discord.guild}/${ev.discord.id}`, label: 'Discord event' }] : [])
] }];

// One post per event: a fresh signup post or reminder removes the bot's earlier copies of it (and their pings).
const dropMsg = m => m?.channel && m?.message ? dapi(`/channels/${m.channel}/messages/${m.message}`, 'DELETE').catch(() => {}) : null;
async function dropOldPosts(ev) {
  await Promise.all([dropMsg(ev.board), dropMsg(ev.reminder)]);
  ev.reminder = null;
}

// Post an event's signup message in a channel; it keeps itself up to date from then on.
// The signup message. Optionally pings a role and carries a message of its own above it.
export async function postBoard(s, ev, channel, opts = {}) {
  const role = opts.role && /^\d+$/.test(opts.role) ? opts.role : '';
  const text = String(opts.text || '').trim().slice(0, 1800);
  const body = { embeds: await buildPost(s, ev), components: boardButtons(ev), allowed_mentions: { parse: [], roles: role ? [role] : [] } };
  // A message above the post (only on this post: updates change the signup list, not this).
  if (role || text) body.content = [role ? `<@&${role}>` : '', text || (role ? `${ev.title} · ${EV.whenLabel(ev)}` : '')].filter(Boolean).join(' ');
  const r = await dapi(`/channels/${channel}/messages`, 'POST', body);
  if (!r.ok) return { error: `I couldn’t post there (Discord said ${r.status}). Make sure I can view and send messages in that channel.` };
  const m = await r.json();
  await dropOldPosts(ev);
  ev.board = { channel, message: m.id, at: new Date().toISOString(), ...(text ? { text } : {}) };
  await EV.saveEvent(s, ev);
  if (!(await s.get('meta/discord-guild', { type: 'json' }))) await guildId(s, channel);
  let note = '';
  if (role && r.ok && !m.mention_roles?.includes(role)) note += ' (The role ping didn’t go through: let the bot mention all roles, or make that role mentionable.)';
  return { ok: true, note };
}

// A reminder: a fresh copy of the signup message, with the same signup buttons, that keeps itself up to date.
// It goes where the event's signup message lives; for an event without one, where the most recent signup message went.
export async function postReminder(s, ev) {
  if (!process.env.DISCORD_BOT_TOKEN) return { ok: false, error: 'The Discord bot isn’t set up.' };
  if (!ev || ev.archived) return { ok: false, error: 'That event is archived, so no reminder.' };
  const latest = (await EV.allEvents(s)).filter(e => e.board).sort((a, b) => (b.board.at || '').localeCompare(a.board.at || ''))[0];
  const targets = [ev.board?.channel || latest?.board.channel || (await s.get('meta/discord-board', { type: 'json' }))?.channel].filter(Boolean);
  if (!targets.length) return { ok: false, error: 'Post a signup message in Discord first (from an event’s Edit window), so the bot knows which channel to use.' };
  let r, channel;
  // The reminder takes over as the event's signup post; the officer's message above the post comes along (without re-pinging).
  const content = ev.board?.text ? { content: ev.board.text, allowed_mentions: { parse: [] } } : {};
  for (channel of targets) {
    r = await dapi(`/channels/${channel}/messages`, 'POST', { ...content, embeds: await buildPost(s, ev), components: boardButtons(ev) });
    if (r.ok) break;
  }
  if (!r.ok) return { ok: false, error: `I couldn’t post (Discord said ${r.status}). Make sure the bot can view and send messages in that channel.` };
  const id = (await r.json()).id;
  const text = ev.board?.text;
  if (ev.board) { await dropOldPosts(ev); ev.board = { channel, message: id, at: new Date().toISOString(), ...(text ? { text } : {}) }; }
  else { await dropMsg(ev.reminder); ev.reminder = { channel, message: id, at: new Date().toISOString() }; }
  await EV.saveEvent(s, ev);
  return { ok: true };
}

/* ---------- raid nights as Discord events ---------- */
// Which server the bot is in: read from the channel the signup board lives in.
async function guildId(s, channel) {
  const g = await s.get('meta/discord-guild', { type: 'json' });
  if (g?.id) return g.id;
  const b = channel ? { channel } : ((await EV.allEvents(s)).find(e => e.board) || {}).board || await s.get('meta/discord-board', { type: 'json' });
  if (!b) return null;
  const r = await dapi(`/channels/${b.channel}`);
  if (!r.ok) return null;
  const id = (await r.json()).guild_id;
  if (id) await s.setJSON('meta/discord-guild', { id });
  return id;
}

// "2026-12-09" + "21:00" US Eastern → ISO time in UTC (handles daylight saving).
function easternIso(date, time) {
  for (const off of ['-05:00', '-04:00']) {
    const d = new Date(`${date}T${time}:00${off}`);
    const hh = d.toLocaleString('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false });
    if (hh.replace(/^24/, '00') === time) return d.toISOString();
  }
  return new Date(`${date}T${time}:00-05:00`).toISOString();
}

async function signupLine(s, ev) {
  const d = (await buildSummary(s, ev)).description || '';
  const m = d.match(/\*\*(\d+)\*\* [^·]+ · \*\*(\d+)\*\* /);
  return m ? `${m[1]} ${EV.label(ev, 'Yes').toLowerCase()}, ${m[2]} ${EV.label(ev, 'Not sure yet').toLowerCase()}.` : '';
}
const eventText = (ev, line) => [ev.note, ev.type !== 'raid' ? 'Not a raid night (no DKP).' : ev.optional ? 'Optional raid night: skipping it is fine.' : '',
  `Sign up or change your answer: https://mysticdragons.org/events?event=${encodeURIComponent(ev.id)} (or /signup here).`, line].filter(Boolean).join('\n\n').slice(0, 1000);

export async function voiceChannels(s) {
  const id = await guildId(s);
  if (!id) return { error: 'I don’t know your Discord server yet. Use any bot command there once (like /dkp), then try again.' };
  const r = await dapi(`/guilds/${id}/channels`);
  if (!r.ok) return { error: `Discord said ${r.status} when listing channels.` };
  return { channels: (await r.json()).filter(c => c.type === 2 || c.type === 13).sort((a, b) => a.position - b.position).map(c => ({ id: c.id, name: c.name })) };
}

export async function guildRoles(s) {
  const id = await guildId(s);
  if (!id) return { error: 'I don’t know your Discord server yet. Use any bot command there once (like /dkp), then try again.' };
  const r = await dapi(`/guilds/${id}/roles`);
  if (!r.ok) return { error: `Discord said ${r.status} when listing roles.` };
  return { roles: (await r.json()).filter(x => x.name !== '@everyone' && !x.managed).sort((a, b) => b.position - a.position).map(x => ({ id: x.id, name: x.name })) };
}

export async function textChannels(s) {
  const id = await guildId(s);
  if (!id) return { error: 'I don’t know your Discord server yet. Use any bot command there once (like /dkp), then try again.' };
  const r = await dapi(`/guilds/${id}/channels`);
  if (!r.ok) return { error: `Discord said ${r.status} when listing channels.` };
  return { channels: (await r.json()).filter(c => c.type === 0 || c.type === 5).sort((a, b) => a.position - b.position).map(c => ({ id: c.id, name: c.name })) };
}

// Make (or update) the Discord event for one of our events. channel: a voice channel id, or '' for the signup page.
export async function syncDiscordEvent(s, ev, channel) {
  const id = await guildId(s);
  if (!id) return { error: 'I don’t know your Discord server yet. Use any bot command there once (like /dkp), then try again.' };
  if (channel !== undefined) ev.channel = channel || '';
  const body = {
    name: ev.title.slice(0, 100), privacy_level: 2,
    scheduled_start_time: easternIso(ev.date, ev.start), scheduled_end_time: easternIso(ev.date, ev.end),
    description: eventText(ev, await signupLine(s, ev)),
    ...(ev.channel ? { entity_type: 2, channel_id: ev.channel, entity_metadata: null } : { entity_type: 3, channel_id: null, entity_metadata: { location: 'mysticdragons.org/events' } })
  };
  let r = ev.discord?.id ? await dapi(`/guilds/${ev.discord.guild}/scheduled-events/${ev.discord.id}`, 'PATCH', body) : null;
  if (!r || r.status === 404) r = await dapi(`/guilds/${id}/scheduled-events`, 'POST', body);
  if (r.status === 403) return { error: 'The bot isn’t allowed to make events. In Discord: Server Settings → Roles → the bot’s role → turn on Create Events and Manage Events (and Connect, for a voice channel).' };
  if (!r.ok) { const e = await r.json().catch(() => ({})); return { error: `Discord said ${r.status}${e.message ? ': ' + e.message : ''}.` }; }
  const de = await r.json();
  ev.discord = { guild: de.guild_id || id, id: de.id };
  await EV.saveEvent(s, ev);
  if (ev.board) await dapi(`/channels/${ev.board.channel}/messages/${ev.board.message}`, 'PATCH', { components: boardButtons(ev) }).catch(() => {});
  return { ok: true, url: `https://discord.com/events/${ev.discord.guild}/${ev.discord.id}` };
}
export async function deleteDiscordEvent(s, ev) {
  if (ev.discord?.id) await dapi(`/guilds/${ev.discord.guild}/scheduled-events/${ev.discord.id}`, 'DELETE').catch(() => {});
  if (ev.board) await dapi(`/channels/${ev.board.channel}/messages/${ev.board.message}`, 'DELETE').catch(() => {});
}

// The final roster for an event, posted (or updated) where its signup post lives.
// groups: [{ name, slots: [{ slot, people: [char] }] }] with the bench as a group with one slot.
export async function postRoster(s, ev, groups, channel, text, role) {
  // The officer's message (and a role ping, if picked) goes above the roster card.
  const msg = typeof text === 'string' ? text.trim().slice(0, 1800) : (ev.roster?.text || '');
  const pingRole = /^\d{5,25}$/.test(role || '') ? role : '';
  const content = [pingRole ? `<@&${pingRole}>` : '', msg].filter(Boolean).join(' ');
  const mentions = { parse: [], roles: pingRole ? [pingRole] : [] };
  if (!process.env.DISCORD_BOT_TOKEN) return { error: 'The Discord bot isn’t set up.' };
  const codes = await emojiCodes(s);
  const line = c => `${specIcon(codes, c) ? specIcon(codes, c) + ' ' : ''}${c.name}`;
  const fields = [];
  // One field per role (a Discord field holds 1024 characters, and the class icons are long), split further if needed.
  const add = (name, lines) => {
    let chunk = [], len = 0, first = true;
    const flush = () => { if (chunk.length) fields.push({ name: first ? name : '\u200b', value: chunk.join('\n'), inline: false }); first = false; chunk = []; len = 0; };
    for (const l of lines) { if (len + l.length + 1 > 1000) flush(); chunk.push(l); len += l.length + 1; }
    flush();
  };
  const many = groups.filter(g => g.name !== 'Bench' && g.slots.some(x => x.people.length)).length > 1;
  for (const g of groups) {
    const total = g.slots.reduce((n, x) => n + x.people.length, 0);
    if (!total) continue;
    if (g.name === 'Bench') { add(`Bench · ${total}`, g.slots.flatMap(x => x.people.map(line))); continue; }
    for (const x of g.slots.filter(x => x.people.length)) add(`${many || g.name !== 'Raid' ? g.name + ' · ' : ''}${x.slot} · ${x.people.length}`, x.people.map(line));
  }
  if (!fields.length) return { error: 'Nobody is placed in a group yet.' };
  const embed = { author: { name: '📋 FINAL ROSTER' }, title: `${EV.dayLabel(ev)} · ${ev.title}`.slice(0, 256), url: `https://mysticdragons.org/events?event=${encodeURIComponent(ev.id)}`,
    color: 0xCDB07C, description: 'Here’s who’s in. Can’t make it after all? Let an officer know as soon as you can.\n\n' + groups.map(g => [g.name, g.slots.reduce((n, x) => n + x.people.length, 0)]).filter(([, n]) => n).map(([nm, n]) => `**${nm} · ${n}**`).join('   '), fields, footer: { text: 'Groups can still shift a little on the night.' }, timestamp: new Date().toISOString() };
  // Update the roster already posted for this event if there is one; otherwise post a new one.
  if (ev.roster?.message && !channel) {
    const r = await dapi(`/channels/${ev.roster.channel}/messages/${ev.roster.message}`, 'PATCH', { content, embeds: [embed], allowed_mentions: mentions });
    if (r.ok) { ev.roster = { ...ev.roster, text: msg, role: pingRole }; await EV.saveEvent(s, ev); return { ok: true, updated: true }; }
  }
  const where = channel || ev.board?.channel || (await s.get('meta/discord-board', { type: 'json' }))?.channel;
  if (!where) return { error: 'Post the event’s signup message first, so I know which channel to use.' };
  const r = await dapi(`/channels/${where}/messages`, 'POST', { ...(content ? { content } : {}), embeds: [embed], allowed_mentions: mentions });
  if (!r.ok) return { error: `I couldn’t post (Discord said ${r.status}).` };
  await dropMsg(ev.roster); // a fresh roster post replaces the old one
  ev.roster = { channel: where, message: (await r.json()).id, at: new Date().toISOString(), ...(msg ? { text: msg } : {}), ...(pingRole ? { role: pingRole } : {}) };
  await EV.saveEvent(s, ev);
  return { ok: true };
}

// Messages from people who want to join, sent from the site's Join us page.
// The bot posts each one in the officers' recruit channel with a button so one of them can take it.
const RC_GAME = { forever: 'WoW Forever', retail: 'Retail' };
export const RC_RAID = { yes: 'Yes', no: 'No', maybe: 'Not sure yet' };
const rcEmbed = r => ({
  title: `${RC_GAME[r.game] || 'Joining'}: message from ${r.discord}`.slice(0, 256),
  description: String(r.message || '').slice(0, 3500),
  color: r.takenBy ? 0x5B524B : (r.game === 'retail' ? 0xD96A5F : 0xA3BC6E),
  fields: [
    { name: 'Discord', value: '`' + String(r.discord).replace(/`/g, '') + '`', inline: true },
    ...(r.character || r.cls ? [{ name: 'Character', value: [r.character, r.cls ? `(${r.cls})` : ''].filter(Boolean).join(' ').slice(0, 100), inline: true }] : []),
    ...(r.main ? [{ name: 'Main spec', value: `${r.main}${r.mainRole ? ` (${r.mainRole})` : ''}`.slice(0, 100), inline: true }] : []),
    ...((r.also || []).length ? [{ name: 'Willing to play', value: r.also.join(', ').slice(0, 200), inline: true }] : []),
    ...(r.raid ? [{ name: 'Looking to raid', value: RC_RAID[r.raid] || r.raid, inline: true }] : [])
  ],
  footer: { text: r.takenBy ? `Taken by ${r.takenBy}. Reach out to them on Discord.` : 'Nobody has this yet. Take it, then reach out to them on Discord.' },
  timestamp: r.takenAt || r.at
});
const rcButtons = r => [{ type: 1, components: r.takenBy
  ? [{ type: 2, style: 2, custom_id: 'rc:x:' + r.id, label: `Taken by ${r.takenBy}`.slice(0, 80), disabled: true }, { type: 2, style: 2, custom_id: 'rc:drop:' + r.id, label: 'Let it go' }]
  : [{ type: 2, style: 3, custom_id: 'rc:take:' + r.id, label: 'I’ll take this one' }] }];

// Keep the Discord post in step after someone takes or lets go of a message on the site.
export async function updateRecruitPost(r) {
  if (!process.env.DISCORD_BOT_TOKEN || !r.post) return;
  await dapi(`/channels/${r.post.channel}/messages/${r.post.message}`, 'PATCH', { embeds: [rcEmbed(r)], components: rcButtons(r), allowed_mentions: { parse: [] } }).catch(() => {});
}

export async function postRecruit(s, r) {
  const ch = await s.get('meta/recruit-channel', { type: 'json' });
  if (!process.env.DISCORD_BOT_TOKEN || !ch?.id) return { error: 'No recruit channel set' };
  const res = await dapi(`/channels/${ch.id}/messages`, 'POST', { embeds: [rcEmbed(r)], components: rcButtons(r), allowed_mentions: { parse: [] } });
  if (!res.ok) return { error: `Discord said ${res.status}` };
  r.post = { channel: ch.id, message: (await res.json()).id };
  return { ok: true };
}

// Keeps an event's signup message and Discord event current (or every upcoming event's, with no id).
// Safe to call after any signup change.
export async function refreshBoard(s, evId) {
  if (!process.env.DISCORD_BOT_TOKEN) return { error: 'The bot token isn’t set on this site.' };
  const list = evId ? [await EV.getEvent(s, evId)].filter(Boolean) : await EV.upcoming(s);
  let out = { ok: true, posts: 0 };
  for (const ev of list) {
    if (ev.discord?.id) await dapi(`/guilds/${ev.discord.guild}/scheduled-events/${ev.discord.id}`, 'PATCH', { description: eventText(ev, await signupLine(s, ev)) }).catch(() => {});
    if (!ev.board && !ev.reminder) continue;
    const msg = { embeds: await buildPost(s, ev), components: boardButtons(ev) }; // built once, used for both posts
    if (ev.reminder) await dapi(`/channels/${ev.reminder.channel}/messages/${ev.reminder.message}`, 'PATCH', msg).catch(() => {});
    if (!ev.board) continue;
    const r = await dapi(`/channels/${ev.board.channel}/messages/${ev.board.message}`, 'PATCH', msg);
    const res = { at: new Date().toISOString(), status: r.status, ok: r.ok, event: ev.id };
    if (!r.ok) { res.error = (await r.text().catch(() => '')).slice(0, 300); console.log('Signup post update failed', ev.id, r.status, res.error); }
    await s.setJSON(`meta/board-status/${ev.id}`, res).catch(() => {});
    if (r.status === 404) { ev.board = null; await EV.saveEvent(s, ev); if (ev.id === 'dec9') await s.delete('meta/discord-board'); }
    if (!r.ok) out = { error: r.status === 404 ? 'The signup post was deleted in Discord. Post a new one with /signup-post.' : `Discord said ${r.status}: ${res.error || 'no details'}` };
    else out.posts++;
  }
  return out;
}

/* ---------- responses ---------- */
const json = d => Response.json(d);
const reply = (content, components = [], flags = EPHEMERAL) => json({ type: 4, data: { content, components, flags, allowed_mentions: { parse: [] } } });
// Update the ephemeral panel in place when the click came from it; otherwise send a new private message.
const respond = (i, content, components = []) => (i.message && (i.message.flags & EPHEMERAL))
  ? json({ type: 7, data: { content, components, allowed_mentions: { parse: [] } } })
  : reply(content, components);
const nameModal = () => json({ type: 9, data: { custom_id: 'su:who', title: 'Which character are you?', components: [
  { type: 1, components: [{ type: 4, custom_id: 'name', label: 'Character name (first and last)', style: 1, min_length: 2, max_length: 40, required: true, placeholder: 'Drey Stormcall' }] },
  { type: 1, components: [{ type: 4, custom_id: 'pw', label: 'Character password (only if you set one)', style: 1, max_length: 100, required: false }] }
] } });
const pwModal = (key, name) => json({ type: 9, data: { custom_id: 'su:pw:' + key, title: `${name} is locked`.slice(0, 45), components: [
  { type: 1, components: [{ type: 4, custom_id: 'pw', label: 'Character password', style: 1, max_length: 100, required: true }] }
] } });
// /event: a short form. Times are US Eastern.
// Discord forms can hold a dropdown now (wrapped in a "label"), so the type is picked, not typed.
const L = (label, component, description) => ({ type: 18, label, ...(description ? { description } : {}), component });
const eventModal = () => json({ type: 9, data: { custom_id: 'ev:new', title: 'New guild event', components: [
  L('Title', { type: 4, custom_id: 'title', style: 1, max_length: 100, required: true, placeholder: 'MC raid night / Guild meeting / Awards night' }, 'Naming a dungeon or raid (MC, BRD, UBRS…) adds its art'),
  L('Date', { type: 4, custom_id: 'date', style: 1, max_length: 20, required: true, placeholder: '12/16' }),
  L('Start and end (Eastern)', { type: 4, custom_id: 'start', style: 1, max_length: 30, required: false, placeholder: '9pm-11pm' }),
  L('Type', { type: 3, custom_id: 'type', required: true, min_values: 1, max_values: 1, options: [
    { label: 'Raid night', value: 'raid', description: 'Counts for DKP', default: true },
    { label: 'Optional raid', value: 'optional', description: 'No DKP, skipping it is fine' },
    { label: 'Other event', value: 'other', description: 'No DKP; attendance is still noted' }] }),
  L('Note (optional)', { type: 4, custom_id: 'note', style: 2, max_length: 600, required: false }, 'Shows on the signup post and the Events page')
] } });
function parseDate(v) {
  v = String(v || '').trim();
  let m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = v.match(/^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?$/);
  if (!m) return '';
  const today = EV.todayISO(), y0 = Number(today.slice(0, 4));
  let y = m[3] ? Number(m[3].length === 2 ? '20' + m[3] : m[3]) : y0;
  let iso = `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  if (!m[3] && iso < today) iso = `${y + 1}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`; // "1/5" in December means next year
  return iso;
}
function parseTime(v) {
  const m = String(v || '').trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?/);
  if (!m) return '';
  let h = Number(m[1]); const min = m[2] || '00';
  if (m[3]?.startsWith('p') && h < 12) h += 12;
  if (m[3]?.startsWith('a') && h === 12) h = 0;
  if (!m[3] && h >= 1 && h <= 11) h += 12; // "9" means 9 PM for guild events
  return h > 23 ? '' : `${String(h).padStart(2, '0')}:${min}`;
}
const addHours = (t, n) => { const [h, m] = t.split(':').map(Number); return `${String(Math.min(23, h + n)).padStart(2, '0')}:${String(m).padStart(2, '0')}`; };

// Before posting a signup message: an optional role to ping and message to go with it, then the Post button.
const postPanel = (ev, pend = {}, intro) => [`${intro || `Posting the signup message for **${ev.title}** · ${EV.whenLabel(ev)} here.`}${ev.board && !intro ? ' (It already has one somewhere; the new post becomes the one that keeps updating.)' : ''}${pend.text ? `\n**Message with it:** ${pend.text}` : ''}`,
  [{ type: 1, components: [{ type: 6, custom_id: 'ping:' + ev.id, placeholder: 'Ping a role with it? (optional)', min_values: 0, max_values: 1 }] },
   { type: 1, components: [{ type: 2, style: 2, custom_id: 'msg:' + ev.id, label: pend.text ? 'Edit the message' : 'Add a message' }, { type: 2, style: 3, custom_id: 'post:' + ev.id, label: 'Post it here' }] }]];
const select = (id, placeholder, options) => ({ type: 1, components: [{ type: 3, custom_id: id, placeholder, min_values: 1, max_values: 1, options: options.slice(0, 25) }] });
const btn = (id, label, style = 2) => ({ type: 2, style, custom_id: id, label });

export async function handleDiscord(req, s, ctx, d) {
  const raw = await req.text();
  const ok = process.env.DISCORD_PUBLIC_KEY && verifyDiscord(process.env.DISCORD_PUBLIC_KEY, req.headers.get('x-signature-ed25519') || '', req.headers.get('x-signature-timestamp') || '', raw);
  if (!ok) return new Response('Bad signature', { status: 401 });
  const i = JSON.parse(raw);
  if (i.type === 1) return json({ type: 1 }); // Discord checking the endpoint

  // Remember which server we're in (needed to make Discord events from the site).
  if (i.guild_id && !(await s.get('meta/discord-guild', { type: 'json' }))) await s.setJSON('meta/discord-guild', { id: i.guild_id });
  const user = i.member?.user || i.user || {};
  const uid = String(user.id || '');
  const handle = d.clean(user.username || user.global_name || '', 40);
  const id = i.data?.custom_id || '';
  const later = job => { if (ctx?.waitUntil) ctx.waitUntil(job.catch(() => {})); };
  // For anything slower than Discord's 3-second limit: answer "working on it" right away (only the clicker sees it),
  // do the work, then replace that answer with the result.
  const slow = work => {
    later((async () => {
      let content;
      try { content = await work(); } catch (e) { content = 'Something went wrong: ' + (e.message || e); }
      await fetch(`${API}/webhooks/${i.application_id}/${i.token}/messages/@original`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, components: [], allowed_mentions: { parse: [] } }) });
    })());
    return json({ type: 5, data: { flags: EPHEMERAL } });
  };

  const linked = async () => {
    const l = await s.get(`dlink/${uid}`, { type: 'json' });
    const c = l && await s.get(`char/${l.key}`, { type: 'json' });
    return c && c.in_guild !== false ? c : null;
  };

  // Which event this person is signing up for (picked on a signup message, or from /signup).
  const curEv = async () => EV.pickEvent(s, (await s.get(`dev/${uid}`, { type: 'json' }))?.ev);
  const setEv = id => s.setJSON(`dev/${uid}`, { ev: id });
  const evPicker = (list, customId = 'su:ev', text = 'Which event?') => respond(i, text,
    [select(customId, 'Pick an event', list.slice(0, 25).map(e => ({ label: e.title.slice(0, 100), description: `${EV.whenLabel(e)}${e.type === 'raid' ? '' : ' · not a raid'}`.slice(0, 100), value: e.id })))]);
  const readA = (sign, draft, c, ev) => {
    const a = { ...(sign || {}), ...(draft && draft.key === c.key && draft.ev === ev.id ? draft : {}) };
    a.answer = a.answer || a.dec9 || '';
    return a;
  };

  // The private signup panel for one character.
  const panel = async (c, note = '') => {
    const ev = await curEv();
    const [sign, draft, up] = await Promise.all([s.get(`signup/${ev.id}/${c.key}`, { type: 'json' }), s.get(`ddraft/${uid}`, { type: 'json' }), EV.upcoming(s)]);
    const a = readA(sign, draft, c, ev);
    const specs = d.SPECS[c.cls] || [];
    const q = ev.type === 'raid' ? `Raiding ${EV.dayLabel(ev)}` : `${ev.title.slice(0, 40)}`;
    const rows = [
      select('su:spec', 'Your main spec', specs.map(([n, r]) => ({ label: `Main spec: ${n}`, description: r, value: n, default: c.main_spec === n }))),
      select('su:ans', `${q}?`, EV.ANSWERS.map(v => ({ label: `${q}: ${EV.label(ev, v)}`.slice(0, 100), value: v, default: a.answer === v })))
    ];
    if (ev.extras && a.answer === 'Yes') rows.push(select('su:attune', 'What about your attunement for the 40-man?', d.ATTUNE.map(v => ({ label: `40-man attunement: ${v}`, value: v, default: a.attune === v }))));
    if (ev.extras && a.answer === 'No') {
      rows.push(select('su:later', 'Raiding with us after that?', d.LATER.map(v => ({ label: `Raiding with us after that: ${v}`, value: v, default: a.later === v }))));
      if (a.later && a.later !== 'Not planning to raid' && c.level < 60) rows.push(select('su:eta', 'Roughly when do you expect to hit 60?', d.ETA.map(v => ({ label: `Hitting 60: ${v}`, value: v, default: a.eta === v }))));
    }
    rows.push({ type: 1, components: [btn('su:specs', 'Other specs I’ll play'), btn('su:notes', a.notes ? 'Edit notes' : 'Add notes'), btn('su:switch', 'Not this character?'),
      ...(up.length > 1 ? [btn('su:evs', 'Other events')] : []), ...(sign ? [btn('su:withdraw', 'Remove my signup', 4)] : [])].slice(0, 5) });
    const pending = draft && draft.key === c.key && draft.ev === ev.id;
    const status = !c.main_spec ? 'Pick your main spec and answer below. It saves as soon as everything’s answered.'
      : pending ? `Almost there: ${missing(c, a, ev)}.`
      : sign ? `You’re signed up: **${EV.label(ev, EV.answerOf(sign))}**. Change anything below and it saves right away.`
      : 'Answer below. It saves as soon as everything’s answered.';
    return [`**${ev.title}** · ${EV.whenLabel(ev)}${ev.type === 'raid' ? '' : ' · not a raid night'}\n**Signing up as ${c.name}** · Level ${c.level} ${c.cls}${c.main_spec ? ` · ${c.main_spec}` : ''}${(c.also_specs || []).length ? ` (also ${c.also_specs.join(', ')})` : ''}\n${note ? note + '\n' : ''}${status}`, rows];
  };
  const missing = (c, a, ev) => !a.answer ? 'answer whether you’re coming' : ev.extras && a.answer === 'Yes' && !a.attune ? 'answer the attunement question to save'
    : ev.extras && a.answer === 'No' && !a.later ? 'answer whether you’re raiding with us after that to save' : !c.main_spec ? 'pick your main spec to save' : 'nearly done';
  const complete = (c, a, ev) => !!c.main_spec && !!a.answer && (!ev.extras || (a.answer === 'Yes' ? !!a.attune : a.answer === 'No' ? !!a.later : true));

  // Merge a change into the answers; save the signup once everything needed is there.
  const change = async (c, patch) => {
    const ev = await curEv();
    const [sign, draft] = await Promise.all([s.get(`signup/${ev.id}/${c.key}`, { type: 'json' }), s.get(`ddraft/${uid}`, { type: 'json' })]);
    const a = { ...readA(sign, draft, c, ev), ...patch };
    if (!ev.extras) { a.attune = ''; a.later = ''; a.eta = ''; }
    else if (a.answer === 'Yes') { a.later = ''; a.eta = ''; } else if (a.answer === 'No') a.attune = ''; else { a.attune = ''; a.later = ''; a.eta = ''; }
    if (a.later === 'Not planning to raid' || c.level >= 60) a.eta = '';
    if (complete(c, a, ev)) {
      const doc = { answer: a.answer, attune: a.attune || '', later: a.later || '', eta: a.eta || '', discord: handle || sign?.discord || '', notes: d.clean(a.notes, 1000), at: new Date().toISOString(), via: 'discord' };
      if (ev.id === 'dec9') doc.dec9 = a.answer; // older code paths read this name
      Object.assign(doc, EV.firstStamp(sign, a.answer, doc.at));
      await s.setJSON(`signup/${ev.id}/${c.key}`, doc);
      if (draft) await s.delete(`ddraft/${uid}`);
      if (!sign || EV.answerOf(sign) !== doc.answer || patch.answer) await d.log(s, 'signup', c.name, 'discord:' + uid, { event: ev.id, answer: doc.answer, discord: handle, via: 'Discord' });
      later(refreshBoard(s, ev.id));
      return 'Saved.';
    }
    await s.setJSON(`ddraft/${uid}`, { key: c.key, ev: ev.id, answer: a.answer || '', attune: a.attune || '', later: a.later || '', eta: a.eta || '', notes: a.notes || '' });
    return '';
  };

  const showFor = async c => { const [content, rows] = await panel(c); return respond(i, content, rows); };

  /* ---------- autocomplete for /craft and /who ---------- */
  const opt = n => (i.data?.options || []).find(o => o.name === n);
  if (i.type === 4) {
    const o = (i.data?.options || []).find(x => x.focused) || {};
    const q = d.slug(o.value || '');
    let choices = [];
    if (i.data.name === 'crafter') {
      const [known, idx] = await Promise.all([s.get('meta/craft-known', { type: 'json' }), s.get('meta/recipe-index', { type: 'json' })]);
      const seen = new Set(), list = [];
      for (const r of Object.values(known?.r || {})) { seen.add(r.n); list.push({ n: r.n, v: r.id ? 'i:' + r.id : 'n:' + r.n, k: 1 }); }
      for (const [id, e] of Object.entries(idx?.e || {})) if (!seen.has(e.n) && !e.b) { seen.add(e.n); list.push({ n: e.n, v: 'i:' + id, k: 0 }); }
      choices = list.filter(x => !q || d.slug(x.n).includes(q))
        .sort((a, b) => (d.slug(b.n).startsWith(q) - d.slug(a.n).startsWith(q)) || (b.k - a.k) || a.n.localeCompare(b.n))
        .slice(0, 25).map(x => ({ name: (x.k ? x.n : `${x.n} (nobody yet)`).slice(0, 100), value: x.v.slice(0, 100) }));
    } else if (i.data.name === 'who') {
      const known = await s.get('meta/craft-known', { type: 'json' });
      const chars = Object.entries(known?.c || {}).map(([key, c]) => ({ key, ...c }));
      const list = chars.length ? chars : (await d.allChars(s)).filter(c => c.key && c.in_guild !== false);
      choices = list.filter(c => !q || d.slug(c.name).includes(q))
        .sort((a, b) => (d.slug(b.name).startsWith(q) - d.slug(a.name).startsWith(q)) || a.name.localeCompare(b.name))
        .slice(0, 25).map(c => ({ name: `${c.name} · ${c.level} ${c.cls}`.slice(0, 100), value: c.key }));
    }
    return json({ type: 8, data: { choices } });
  }

  /* ---------- commands ---------- */
  if (i.type === 2) {
    const name = i.data?.name;
    if (name === 'crafter') return craftReply(String(opt('item')?.value || ''));
    if (name === 'who') return whoReply(String(opt('character')?.value || ''));
    if (name === 'dkp') {
      const c = await linked();
      if (!c) return reply('I don’t know which character you are yet. Click Sign up on the signup message or use /signup once, then try again.');
      const person = DKP.personOf(c), st = await DKP.state(s);
      const main = person === c.key ? c : await s.get(`char/${person}`, { type: 'json' });
      const when = st.approvedAt ? new Date(st.approvedAt).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'America/New_York' }) : '';
      return reply(`**${main?.name || c.name}: ${st.approved[person] || 0} DKP**${when ? ` (as of the sheet approved ${when})` : ''}\nHistory: https://mysticdragons.org/dkp`);
    }
    if (name === 'signup-post') {
      const up = await EV.upcoming(s);
      if (!up.length) return reply('There are no upcoming events. Make one with /event or on the site’s officer page.');
      if (up.length > 1) return reply('Which event’s signup message should I post here?', [select('post:ev', 'Pick an event', up.slice(0, 25).map(e => ({ label: e.title.slice(0, 100), description: EV.whenLabel(e).slice(0, 100), value: e.id })))]);
      await s.delete(`meta/ping/${up[0].id}`);
      return reply(...postPanel(up[0]));
    }
    if (name === 'event') return eventModal();
    if (name === 'signup') {
      const up = await EV.upcoming(s);
      if (!up.length) return reply('There are no upcoming events to sign up for right now.');
      if (up.length > 1) return evPicker(up, 'su:ev', 'Which event are you signing up for?');
      await setEv(up[0].id);
      const c = await linked(); return c ? showFor(c) : nameModal();
    }
    return reply('I don’t know that command.');
  }

  /* ---------- /craft ---------- */
  async function craftReply(v) {
    const QCOL = { POOR: 0x9d9d9d, COMMON: 0xffffff, UNCOMMON: 0x1eff00, RARE: 0x0070dd, EPIC: 0xa335ee, LEGENDARY: 0xff8000 };
    const STAND = ['Hated', 'Hostile', 'Unfriendly', 'Neutral', 'Friendly', 'Honored', 'Revered', 'Exalted'];
    const [known, idx, codes] = await Promise.all([s.get('meta/craft-known', { type: 'json' }), s.get('meta/recipe-index', { type: 'json' }), emojiCodes(s)]);
    const K = known?.r || {}, E = idx?.e || {};
    // A picked suggestion carries an id; typed text is matched by name.
    let id = /^i:\d+$/.test(v) ? Number(v.slice(2)) : null, rname = v.startsWith('n:') ? v.slice(2) : v;
    if (!id) {
      const q = d.slug(rname);
      const names = [...Object.values(K).map(r => [r.n, r.id]), ...Object.entries(E).map(([k, e]) => [e.n, Number(k)])];
      const hit = names.find(([n]) => d.slug(n) === q) || names.find(([n]) => d.slug(n).startsWith(q)) || names.find(([n]) => d.slug(n).includes(q));
      if (!hit) return reply(`I couldn’t find a recipe called **${d.clean(rname, 60)}**. Try picking one from the suggestions as you type.`);
      [rname, id] = hit;
    }
    const e = id ? E[id] : null;
    const k = (id && K['i' + id]) || Object.values(K).find(r => r.n === (e?.n || rname));
    const title = e?.n || k?.n || rname;
    const who = (k?.k || []).map(([key, skill]) => ({ c: known.c[key], skill })).filter(x => x.c).sort((a, b) => (b.skill || 0) - (a.skill || 0));
    // The full in-game tooltip from the stored recipe details.
    const det = id ? await s.get(`recipe/${id}`, { type: 'json' }) : null;
    const it = det?.item;
    const wowhead = it?.id ? `https://www.wowhead.com/forever/item=${it.id}`
      : e?.src ? `https://www.wowhead.com/forever/item=${e.src.id}` : `https://www.wowhead.com/forever/search?q=${encodeURIComponent(title)}`;
    const site = `https://mysticdragons.org/crafters?q=${encodeURIComponent(title)}`;
    const tip = [];
    if (it) {
      tip.push(it.binding, [it.slot, it.type && it.type !== it.slot ? it.type : ''].filter(Boolean).join(' · '), it.armor,
        [it.damage, it.speed].filter(Boolean).join(' · '), it.dps, ...it.stats, ...it.spells, it.durability, it.level, it.skill,
        it.description ? `*“${it.description}”*` : '');
    } else if (det?.description) tip.push(det.description);
    tip.splice(0, tip.length, ...tip.filter(Boolean));
    if (det?.reagents?.length) tip.push('', `**Reagents:** ${det.reagents.map(r => r.name + (r.qty > 1 ? ` (${r.qty})` : '')).join(', ')}`);
    if (det?.quantity > 1) tip.push(`Makes ${det.quantity}`);
    const embed = { title, url: wowhead, color: QCOL[e?.q] ?? 0xA3BC6E, fields: [] };
    const desc = tip.filter(x => x != null && x !== false).join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (desc) embed.description = desc.slice(0, 1500);
    else if (e?.l) embed.description = e.l.slice(0, 400);
    if (e?.ic) embed.thumbnail = { url: e.ic };
    if (who.length) {
      const lines = who.map(x => `${specIcon(codes, x.c)} ${x.c.name}${x.skill ? ` · ${x.skill}` : ''}`.trim());
      let val = ''; for (const l of lines) { if ((val + l).length > 1000) { val += `\n…and ${lines.length - val.split('\n').length} more`; break; } val += (val ? '\n' : '') + l; }
      embed.fields.push({ name: `Can make it · ${who.length}`, value: val });
    } else {
      embed.fields.push({ name: 'Can make it', value: 'Nobody in the guild knows this one yet.' });
      if (e?.src) embed.fields.push({ name: 'How to get it', value: `Learned from [${e.src.name}](https://www.wowhead.com/forever/item=${e.src.id})${e.rep ? `, which needs **${e.rep.faction} – ${STAND[e.rep.level] || ''}**` : ''}.` });
      else if (e) embed.fields.push({ name: 'How to get it', value: 'Most likely taught by a trainer.' });
    }
    embed.fields.push({ name: 'Links', value: `[Wowhead](${wowhead}) · [Guild crafters page](${site})` });
    if (e?.p || k?.p) embed.footer = { text: e?.p || k?.p };
    return json({ type: 4, data: { embeds: [embed], allowed_mentions: { parse: [] } } });
  }

  /* ---------- /who ---------- */
  async function whoReply(v) {
    let c = await s.get(`char/${d.clean(v, 40)}`, { type: 'json' });
    if (!c) {
      const q = d.slug(v), all = (await d.allChars(s)).filter(x => x.key && x.in_guild !== false);
      c = all.find(x => d.slug(x.name) === q) || all.find(x => d.slug(x.name).startsWith(q)) || all.find(x => d.slug(x.name).includes(q));
    }
    if (!c) return reply(`I couldn’t find **${d.clean(v, 40)}** in the guild roster.`);
    const nextEv = await EV.defaultEvent(s);
    const [info, prof, sign, codes] = await Promise.all([s.get(`info/${c.key}`, { type: 'json' }), s.get(`prof/${c.key}`, { type: 'json' }), nextEv ? s.get(`signup/${nextEv.id}/${c.key}`, { type: 'json' }) : null, emojiCodes(s)]);
    const RANK = r => r === 0 ? 'Guild Master' : r === 1 ? 'Officer' : 'Member';
    const spec = c.main_spec ? `${specIcon(codes, c)} ${c.main_spec} (${c.main_role})${(c.also_specs || []).length ? `\nAlso plays ${c.also_specs.join(', ')}` : ''}` : (c.main_role || 'Not picked yet');
    const profs = (prof || []).filter(p => p.name).map(p => `${p.name}${p.skill ? ` ${p.skill}${p.max ? '/' + p.max : ''}` : ''}`).join('\n');
    const embed = {
      title: c.name, url: `https://mysticdragons.org/character?c=${encodeURIComponent(c.key)}`, color: 0xA3BC6E,
      description: `Level ${c.level}${c.race ? ' ' + c.race : ''} ${c.cls} · ${RANK(c.rank)}${info?.profile?.item_level ? ` · item level ${info.profile.item_level}` : ''}`,
      fields: [
        { name: 'Spec', value: spec.slice(0, 1000), inline: true },
        { name: 'Professions', value: profs || 'None found', inline: true },
        ...(nextEv ? [{ name: nextEv.title.slice(0, 256), value: sign ? `${EV.label(nextEv, EV.answerOf(sign))}${sign.attune ? `\nAttunement: ${sign.attune}` : ''}` : 'Not signed up', inline: true }] : [])
      ],
      footer: { text: 'More on their character page at mysticdragons.org' }
    };
    const avatar = (info?.media || []).find(m => m.key === 'avatar')?.url;
    if (avatar) embed.thumbnail = { url: avatar };
    return json({ type: 4, data: { embeds: [embed], allowed_mentions: { parse: [] } } });
  }

  /* ---------- buttons, dropdowns, forms ---------- */
  const canManage = () => { try { const p = BigInt(i.member?.permissions || '0'); return (p & 8n) || (p & 32n) || (p & 8589934592n); } catch (_) { return false; } };
  if (id.startsWith('rc:take:') || id.startsWith('rc:drop:')) {
    const rid = d.clean(id.split(':')[2], 40), r = await s.get(`recruit/${rid}`, { type: 'json' });
    if (!r) return reply('I can’t find that message anymore.');
    const who = d.clean(i.member?.nick || user.global_name || user.username || 'someone', 40);
    if (id.startsWith('rc:take:')) {
      if (r.takenBy) return reply(`${r.takenBy} already has this one.`);
      Object.assign(r, { takenBy: who, takenById: uid, takenAt: new Date().toISOString() });
    } else {
      if (r.takenById !== uid && !canManage()) return reply(`Only ${r.takenBy} can let this one go.`);
      Object.assign(r, { takenBy: '', takenById: '', takenAt: '' });
    }
    await s.setJSON(`recruit/${rid}`, r);
    return json({ type: 7, data: { embeds: [rcEmbed(r)], components: rcButtons(r), allowed_mentions: { parse: [] } } });
  }
  if (id === 'su:start' || id.startsWith('su:start:')) {
    const pickedEv = await EV.getEvent(s, id.slice(9) || 'dec9');
    if (pickedEv?.archived) return reply(`Signups for ${pickedEv.title} are closed.`);
    await setEv(id.slice(9) || 'dec9'); // older Dec 9 messages have the plain su:start button
    const c = await linked(); return c ? showFor(c) : nameModal();
  }
  if (id === 'su:ev') { await setEv(d.clean(i.data.values?.[0], 80)); const c = await linked(); return c ? showFor(c) : nameModal(); }
  if (id === 'su:evs') return evPicker(await EV.upcoming(s), 'su:ev', 'Which event?');
  // Picking a role to ping on the post (from the /event reply). Remembered until the post button is clicked.
  if (id.startsWith('ping:')) {
    if (!canManage()) return reply('Only officers can do that.');
    const role = d.clean(i.data.values?.[0] || '', 30), k = `meta/ping/${d.clean(id.slice(5), 80)}`;
    await s.setJSON(k, { ...((await s.get(k, { type: 'json' })) || {}), role, by: uid });
    return json({ type: 6 }); // just acknowledge; the reply stays as it is
  }
  // The message that goes with the post (above it, outside the signup list).
  if (id.startsWith('msg:')) {
    if (!canManage()) return reply('Only officers can do that.');
    const evId = d.clean(id.slice(4), 80), cur = (await s.get(`meta/ping/${evId}`, { type: 'json' })) || {};
    return json({ type: 9, data: { custom_id: 'msgm:' + evId, title: 'Message with the signup post', components: [
      { type: 18, label: 'Message', description: 'Shows above the signup post, next to the role ping if you picked one', component: { type: 4, custom_id: 'text', style: 2, max_length: 1500, required: false, value: cur.text || '' } }] } });
  }
  if (id.startsWith('msgm:')) {
    if (!canManage()) return reply('Only officers can do that.');
    const evId = d.clean(id.slice(5), 80), k = `meta/ping/${evId}`;
    const parts = (i.data.components || []).flatMap(r => r.components || (r.component ? [r.component] : []));
    const text = String(parts.find(p => p.custom_id === 'text')?.value || '').trim().slice(0, 1500);
    const cur = { ...((await s.get(k, { type: 'json' })) || {}), text, by: uid };
    await s.setJSON(k, cur);
    const ev = await EV.getEvent(s, evId);
    if (!ev) return reply('That event isn’t there anymore.');
    const [content, components] = postPanel(ev, cur);
    if (i.message?.components?.[1]?.components?.some(c => c.custom_id?.startsWith('dev:'))) components[1].components.push(btn('dev:' + ev.id, 'Also add to Discord Events'));
    return json({ type: 7, data: { content, components } });
  }
  if (id === 'post:ev' || id.startsWith('post:')) {
    if (!canManage()) return reply('Only officers can post signup messages.');
    const ev = await EV.getEvent(s, id === 'post:ev' ? d.clean(i.data.values?.[0], 80) : id.slice(5));
    if (!ev) return reply('That event isn’t there anymore.');
    if (id === 'post:ev') { // picked from /signup-post's list: offer the role ping before posting
      await s.delete(`meta/ping/${ev.id}`);
      const [content, components] = postPanel(ev);
      return json({ type: 7, data: { content, components } });
    }
    const ping = await s.get(`meta/ping/${ev.id}`, { type: 'json' });
    return slow(async () => {
      const r = await postBoard(s, ev, i.channel_id, { role: ping?.role, text: ping?.text });
      if (ping) await s.delete(`meta/ping/${ev.id}`);
      return r.error || `Posted the signup message for **${ev.title}** here${ping?.role ? ' and pinged the role' : ''}${ping?.text ? ' with your message' : ''}.${r.note || ''}`;
    });
  }
  // Optional: also put the event on Discord's own Events list (a calendar entry with an Interested button).
  // It links back to the signup message and the site; the class and role signups stay there.
  if (id.startsWith('dev:')) {
    if (!canManage()) return reply('Only officers can do that.');
    const ev = await EV.getEvent(s, id.slice(4));
    if (!ev) return reply('That event isn’t there anymore.');
    return slow(async () => { const r = await syncDiscordEvent(s, ev, ''); return r.error || `Added **${ev.title}** to Discord’s Events list: ${r.url}`; });
  }
  if (id === 'ev:new') {
    if (!canManage()) return reply('Only officers can make events.');
    // Form answers: text boxes give value, the dropdown gives values (and older-style rows still work).
    const parts = (i.data.components || []).flatMap(r => r.components || (r.component ? [r.component] : []));
    const val = k => { const x = parts.find(p => p.custom_id === k); return d.clean(x?.value ?? (x?.values || [])[0] ?? '', 200); };
    const [t1, t2] = val('start').split(/\s*(?:-|–|to)\s*/i);
    const date = parseDate(val('date')), start = parseTime(t1) || '21:00', end = parseTime(t2) || addHours(start, 2);
    const optional = /opt/i.test(val('type'));
    const type = optional || /raid/i.test(val('type')) ? 'raid' : 'other';
    if (!val('title')) return reply('Give it a title.');
    if (!date) return reply(`I couldn’t read the date “${val('date')}”. Try 12/16 or 2026-12-16.`);
    const ev = { id: EV.newId(val('title'), date), title: val('title').slice(0, 100), type, ...(optional ? { optional: true, pts: { start: 0, end: 0 } } : {}), date, start, end, note: val('note').slice(0, 600), created: new Date().toISOString(), by: handle + ' (Discord)' };
    await EV.saveEvent(s, ev);
    await d.log(s, 'event', ev.title, 'discord:' + uid, { date, type, via: 'Discord' });
    const [content, rows] = postPanel(ev, {}, `Made **${ev.title}** · ${EV.whenLabel(ev)}${type !== 'raid' ? ' · not a raid night (no DKP)' : optional ? ' · optional raid (no DKP, skipping is fine; officers can add points on the site)' : ' · raid night (counts for DKP)'}.\nPost its signup message here? Pick a role to ping and add a message first if you like.`);
    rows[1].components.push(btn('dev:' + ev.id, 'Also add to Discord Events'));
    return reply(content, rows);
  }
  if (id === 'su:switch') return nameModal();

  if (id === 'su:who') {
    const typed = d.clean(i.data.components?.[0]?.components?.[0]?.value, 40);
    const typedPw = String(i.data.components?.[1]?.components?.[0]?.value || '');
    const want = d.slug(typed);
    const chars = (await d.allChars(s)).filter(c => c.key && c.in_guild !== false);
    let hits = chars.filter(c => d.slug(c.name) === want);
    if (!hits.length) hits = chars.filter(c => d.slug(c.first || c.name.split(' ')[0]) === want.split(' ')[0]);
    if (!hits.length) hits = chars.filter(c => d.slug(c.name).startsWith(want) || d.slug(c.name).includes(want));
    if (!hits.length) return respond(i, `I couldn’t find **${typed}** in the guild roster. Check the spelling. New guild members show up within about 20 minutes.`, [{ type: 1, components: [btn('su:switch', 'Try again', 1)] }]);
    if (hits.length > 1) return respond(i, `More than one match for **${typed}**. Which one are you?`,
      [select('su:pick', 'Pick your character', hits.slice(0, 25).map(c => ({ label: c.name, description: `Level ${c.level} ${c.cls}`, value: c.key })))]);
    return pickChar(hits[0], typedPw);
  }
  // A locked character needs its password, unless this Discord user is already linked to it.
  async function pickChar(c, pw) {
    const cur = await s.get(`dlink/${uid}`, { type: 'json' });
    const owner = c.alt_of ? await s.get(`char/${c.alt_of}`, { type: 'json' }) : null;
    const lock = owner?.lock || c.lock;
    if (lock && cur?.key !== c.key) {
      if (!pw) return i.type === 3 ? pwModal(c.key, c.name) : respond(i, `**${c.name}** is locked. Use Try again and enter its password in the second box.`, [{ type: 1, components: [btn('su:switch', 'Try again', 1)] }]);
      if (await tooMany(s, 'discord:' + uid)) return respond(i, 'Too many wrong tries. Wait a few minutes.', []);
      if (!checkLock(lock, pw)) { await failed(s, 'discord:' + uid); return respond(i, `That’s not the password for **${c.name}**.`, [{ type: 1, components: [btn('su:switch', 'Try again', 1)] }]); }
    }
    await s.setJSON(`dlink/${uid}`, { key: c.key, at: new Date().toISOString(), discord: handle });
    await d.log(s, 'discord-link', c.name, 'discord:' + uid, { discord: handle });
    const [content, rows] = await panel(c, `Got it. Next time you click Sign up I’ll remember you’re ${c.first || c.name}.`);
    return respond(i, content, rows);
  }
  if (id.startsWith('su:pw:')) {
    const c = await s.get(`char/${d.clean(id.slice(6), 40)}`, { type: 'json' });
    return c ? pickChar(c, String(i.data.components?.[0]?.components?.[0]?.value || '')) : respond(i, 'That character isn’t on the roster anymore.', []);
  }
  if (id === 'su:pick') {
    const c = await s.get(`char/${d.clean(i.data.values?.[0], 40)}`, { type: 'json' });
    return c ? pickChar(c) : respond(i, 'That character isn’t on the roster anymore.', [{ type: 1, components: [btn('su:switch', 'Try again', 1)] }]);
  }

  const c = await linked();
  if (!c) return respond(i, 'Tell me which character you are first.', [{ type: 1, components: [btn('su:switch', 'Pick my character', 1)] }]);

  // Other specs someone is willing to play, on their own screen (Discord allows only five rows).
  const specsView = (note = '') => {
    const specs = (d.SPECS[c.cls] || []).filter(([n]) => n !== c.main_spec);
    const rows = [];
    if (specs.length) rows.push({ type: 1, components: [{ type: 3, custom_id: 'su:also', placeholder: 'Other specs you’re willing to play', min_values: 0, max_values: specs.length,
      options: specs.map(([n, r]) => ({ label: n, description: r, value: n, default: (c.also_specs || []).includes(n) })) }] });
    rows.push({ type: 1, components: [btn('su:back', 'Done', 1)] });
    return respond(i, `**Other specs for ${c.name}**${c.main_spec ? ` · main spec ${c.main_spec}` : ''}\n${note ? note + '\n' : ''}Pick every other spec you’d play if we need it, or none. It saves right away.`, rows);
  };
  if (id === 'su:specs') return specsView();
  if (id === 'su:back') return showFor(c);
  if (id === 'su:also') {
    const f = d.roleFields({ main_spec: c.main_spec || '', also_specs: (i.data.values || []).map(v => d.clean(v, 30)) }, c.cls, c);
    if (c.main_spec) {
      Object.assign(c, { also_specs: f.also_specs, also_play: f.also_play, updated_at: new Date().toISOString() });
      await s.setJSON(`char/${c.key}`, c);
      await d.log(s, 'update', c.name, 'discord:' + uid, { changed: ['also_specs'], via: 'Discord' });
      return specsView('Saved.');
    }
    return specsView('Pick your main spec first, then come back here.');
  }
  if (id === 'su:spec') {
    const spec = d.clean(i.data.values?.[0], 30);
    const f = d.roleFields({ main_spec: spec, also_specs: c.also_specs || [] }, c.cls, c);
    if (f.main_spec) {
      Object.assign(c, f, { updated_at: new Date().toISOString() });
      await s.setJSON(`char/${c.key}`, c);
      await d.log(s, 'update', c.name, 'discord:' + uid, { changed: ['main_spec'], via: 'Discord' });
    }
    const note = await change(c, {});
    const [content, rows] = await panel(c, note);
    return respond(i, content, rows);
  }
  const FIELD = { 'su:ans': ['answer', EV.ANSWERS], 'su:dec9': ['answer', EV.ANSWERS], 'su:attune': ['attune', d.ATTUNE], 'su:later': ['later', d.LATER], 'su:eta': ['eta', d.ETA] };
  if (FIELD[id]) {
    const [k, list] = FIELD[id], v = i.data.values?.[0];
    if (!list.includes(v)) return showFor(c);
    const note = await change(c, { [k]: v });
    const [content, rows] = await panel(c, note);
    return respond(i, content, rows);
  }
  if (id === 'su:notes') {
    const ev = await curEv();
    const [sign, draft] = await Promise.all([s.get(`signup/${ev.id}/${c.key}`, { type: 'json' }), s.get(`ddraft/${uid}`, { type: 'json' })]);
    const cur = (draft && draft.key === c.key && draft.ev === ev.id && draft.notes) || sign?.notes || '';
    return json({ type: 9, data: { custom_id: 'su:notesm', title: 'Anything else we should know?', components: [
      { type: 1, components: [{ type: 4, custom_id: 'notes', label: 'Notes for the officers (optional)', style: 2, max_length: 1000, required: false, value: cur || undefined }] }
    ] } });
  }
  if (id === 'su:notesm') {
    const notes = d.clean(i.data.components?.[0]?.components?.[0]?.value, 1000);
    const note = await change(c, { notes });
    const [content, rows] = await panel(c, note || 'Notes saved. They’re kept with your answers.');
    return respond(i, content, rows);
  }
  if (id === 'su:withdraw') {
    const ev = await curEv();
    await s.delete(`signup/${ev.id}/${c.key}`);
    await s.delete(`ddraft/${uid}`);
    await d.log(s, 'withdraw', c.name, 'discord:' + uid, { event: ev.id, via: 'Discord' });
    later(refreshBoard(s, ev.id));
    const [content, rows] = await panel(c, 'Removed your signup.');
    return respond(i, content, rows);
  }
  return showFor(c);
}
