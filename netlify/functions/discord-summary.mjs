// Scheduled, around 10am ET: signup reminders in Discord.
// Each upcoming event gets one reminder the day before. The Dec 9 launch raid gets a real countdown
// instead: every 4 days, starting 4 weeks out, last one on the day.
// The reminder is a fresh copy of the event's signup message (with the signup buttons) posted by the bot.
// If the event has no signup message in Discord yet, it falls back to the plain summary via the webhook.
import { getStore } from '@netlify/blobs';
import { postSummary, todayET } from '../lib/summary.mjs';
import { upcoming } from '../lib/events.mjs';
import { postReminder } from '../lib/discordbot.mjs';

const due = (ev, days) => ev.id === 'dec9' ? days <= 28 && days % 4 === 0 : days === 1;

export default async () => {
  const s = getStore({ name: 'guild', consistency: 'strong' });
  const [y, m, d] = todayET();
  const today = Date.UTC(y, m, d);
  const stamp = `${y}-${m + 1}-${d}`;
  const out = [];
  for (const ev of await upcoming(s)) {
    const [ey, em, ed] = ev.date.split('-').map(Number);
    const days = Math.round((Date.UTC(ey, em - 1, ed) - today) / 86400000);
    if (days < 0 || !due(ev, days)) continue;
    const key = `meta/last-summary/${ev.id}`;
    if ((await s.get(key)) === stamp) { out.push(`${ev.id}: already posted`); continue; }
    let r = ev.board ? await postReminder(s, ev) : { ok: false };
    if (!r.ok) r = await postSummary(s, { ev });
    if (r.ok) await s.set(key, stamp);
    out.push(`${ev.id}: ${r.ok ? 'posted' : r.error}`);
  }
  return new Response(out.join('\n') || 'nothing today');
};

export const config = { schedule: '0 15 * * *' }; // 15:00 UTC = 10am ET
