// Pure rota logic (no Cloudflare APIs) so it can be tested with plain Node.

// The library's opening times, loaded at setup (day 0 = Sunday). The coordinator can change them.
export const OPENING_TIMES = [
  [1, '10:00', '13:00'], [3, '10:00', '13:00'], [3, '13:00', '17:00'], [4, '10:00', '13:00'], [4, '13:00', '17:00'],
  [6, '10:00', '13:00'], [0, '10:00', '13:00'],
].map(([day, start, end]) => ({ id: `day${day}-${start.slice(0, 2)}`, day, start, end, need: 2 }));

// Every session in a month, built from the weekly pattern, skipping closed dates.
export function sessionsFor(month, pattern, closed = []) {
  const [y, m] = month.split('-').map(Number);
  const out = [];
  for (let d = 1; d <= new Date(Date.UTC(y, m, 0)).getUTCDate(); d++) {
    const date = `${month}-${String(d).padStart(2, '0')}`;
    if (closed.includes(date)) continue;
    const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    for (const s of pattern.filter(p => p.day === day).sort((a, b) => a.start.localeCompare(b.start))) {
      out.push({ key: `${date}|${s.id}`, date, start: s.start, end: s.end, need: s.need });
    }
  }
  return out;
}

// Fills gaps without touching names already there. Rules: only offered sessions,
// at most one session a day, never over a person's monthly maximum, and never
// two people from a "keep apart" pair on the same day.
// The hardest-to-fill session goes first, and it goes to whoever has used the
// smallest share of their maximum (ties: whoever offered the fewest sessions).
export function fillRota(sessions, volunteers, avail, existing = {}, apart = []) {
  const rota = {};
  const load = {};
  const busy = {};
  for (const v of volunteers) { load[v.id] = 0; busy[v.id] = new Set(); }
  for (const s of sessions) {
    rota[s.key] = (existing[s.key] || []).filter(id => id in load);
    for (const id of rota[s.key]) { load[id]++; busy[id].add(s.date); }
  }
  const offered = Object.fromEntries(volunteers.map(v => [v.id, new Set(avail[v.id] || [])]));
  const clashes = (id, date) => apart.some(([a, b]) =>
    (a === id && busy[b]?.has(date)) || (b === id && busy[a]?.has(date)));
  const candidates = s => volunteers.filter(v =>
    offered[v.id].has(s.key) && !busy[v.id].has(s.date) && load[v.id] < v.max && !clashes(v.id, s.date));

  for (;;) {
    let best = null;
    for (const s of sessions) {
      const gap = s.need - rota[s.key].length;
      if (gap <= 0) continue;
      const c = candidates(s);
      if (c.length && (!best || c.length - gap < best.slack)) best = { s, c, slack: c.length - gap };
    }
    if (!best) return rota;
    best.c.sort((a, b) =>
      load[a.id] / a.max - load[b.id] / b.max ||
      offered[a.id].size - offered[b.id].size ||
      a.name.localeCompare(b.name));
    const v = best.c[0];
    rota[best.s.key].push(v.id);
    load[v.id]++;
    busy[v.id].add(best.s.date);
  }
}
