// Scheduled: posts the signup summary to Discord for each upcoming event,
// every 4 days counting down to it (starting 4 weeks out, last one on the day), around 10am ET.
import { getStore } from '@netlify/blobs';
import { postSummary, todayET } from '../lib/summary.mjs';
import { upcoming } from '../lib/events.mjs';

export default async () => {
  const s = getStore({ name: 'guild', consistency: 'strong' });
  const [y, m, d] = todayET();
  const today = Date.UTC(y, m, d);
  const stamp = `${y}-${m + 1}-${d}`;
  const out = [];
  for (const ev of await upcoming(s)) {
    const [ey, em, ed] = ev.date.split('-').map(Number);
    const days = Math.round((Date.UTC(ey, em - 1, ed) - today) / 86400000);
    if (days < 0 || days > 28 || days % 4 !== 0) continue;
    const key = `meta/last-summary/${ev.id}`;
    if ((await s.get(key)) === stamp) { out.push(`${ev.id}: already posted`); continue; }
    const r = await postSummary(s, { ev });
    if (r.ok) await s.set(key, stamp);
    out.push(`${ev.id}: ${r.ok ? 'posted' : r.error}`);
  }
  return new Response(out.join('\n') || 'nothing today');
};

export const config = { schedule: '0 15 * * *' }; // 15:00 UTC = 10am ET
