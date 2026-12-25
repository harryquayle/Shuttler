// Library rota: Cloudflare Pages worker + D1 database (bound as DB).
// There are deliberately no passwords: anyone who has the web address can use it.

// Day 0 = Sunday. Loaded the first time; change them in the app afterwards.
const OPENING_TIMES = [
  [1, '10:00', '13:00'], [3, '10:00', '13:00'], [3, '13:00', '17:00'], [4, '10:00', '13:00'], [4, '13:00', '17:00'],
  [6, '10:00', '13:00'], [0, '10:00', '13:00'],
].map(([day, start, end]) => ({ id: `day${day}-${start.slice(0, 2)}`, day, start, end, need: 2 }));

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE)',
  'CREATE TABLE IF NOT EXISTS apart (a TEXT NOT NULL, b TEXT NOT NULL, PRIMARY KEY (a, b))',
  'CREATE TABLE IF NOT EXISTS bookings (date TEXT NOT NULL, slot TEXT NOT NULL, person TEXT NOT NULL, PRIMARY KEY (date, slot, person))',
];

class Fail extends Error { constructor(status, message) { super(message); this.status = status; } }
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const text = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export const todayUK = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(now);

// The same date three months on (30 Nov + 3 months is the end of February).
export function lastBookable(today) {
  const [y, m, d] = today.split('-').map(Number);
  const end = new Date(Date.UTC(y, m + 3, 0)).getUTCDate();
  return new Date(Date.UTC(y, m + 2, Math.min(d, end))).toISOString().slice(0, 10);
}

export function sessionsFor(month, times, closed = []) {
  const [y, m] = month.split('-').map(Number);
  const out = [];
  for (let d = 1; d <= new Date(Date.UTC(y, m, 0)).getUTCDate(); d++) {
    const date = `${month}-${String(d).padStart(2, '0')}`;
    if (closed.includes(date)) continue;
    const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    for (const t of times.filter(t => t.day === day).sort((a, b) => a.start.localeCompare(b.start))) {
      out.push({ date, slot: t.id, start: t.start, end: t.end, need: t.need });
    }
  }
  return out;
}

const all = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
const run = (db, sql, ...args) => db.prepare(sql).bind(...args).run();

async function setting(db, k, fallback) {
  const row = await db.prepare('SELECT v FROM settings WHERE k = ?').bind(k).first();
  return row ? JSON.parse(row.v) : fallback;
}
const save = (db, k, v) => run(db, 'INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)', k, JSON.stringify(v));

// Is this person kept apart from anyone already booked that day?
const CLASH = `EXISTS (SELECT 1 FROM bookings b JOIN apart p
  ON (p.a = ?3 AND p.b = b.person) OR (p.b = ?3 AND p.a = b.person) WHERE b.date = ?1)`;

async function view(db, url, today) {
  const month = url.searchParams.get('month') || today.slice(0, 7);
  if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(month)) throw new Fail(400, 'Bad month.');
  const admin = url.searchParams.has('admin');
  const me = url.searchParams.get('me') || '';
  const times = await setting(db, 'times', OPENING_TIMES);
  const closed = await setting(db, 'closed', []);
  const people = await all(db, 'SELECT id, name FROM people ORDER BY name');
  const booked = await all(db, 'SELECT date, slot, person FROM bookings WHERE date LIKE ?', `${month}-%`);
  const pairs = await all(db, 'SELECT a, b FROM apart');
  const avoid = new Set(pairs.filter(p => p.a === me || p.b === me).map(p => (p.a === me ? p.b : p.a)));
  const blockedDates = new Set(booked.filter(b => avoid.has(b.person)).map(b => b.date));
  const sessions = sessionsFor(month, times, closed).map(s => ({
    ...s,
    people: booked.filter(b => b.date === s.date && b.slot === s.slot).map(b => b.person),
    blocked: blockedDates.has(s.date),
  }));
  return {
    name: await setting(db, 'name', 'Library'), month, today, last: lastBookable(today), people, sessions,
    ...(admin && { apart: pairs.map(p => [p.a, p.b]), times, closed }),
  };
}

async function change(db, path, body, today) {
  const person = async id => {
    if (!(await db.prepare('SELECT 1 FROM people WHERE id = ?').bind(String(id)).first())) throw new Fail(404, 'That name isn’t on the list any more.');
    return String(id);
  };

  if (path === 'book' || path === 'cancel') {
    const id = await person(body.id);
    const date = String(body.date), slot = String(body.slot);
    const admin = body.admin === true;
    if (!admin && (date < today || date > lastBookable(today))) throw new Fail(400, 'You can only change dates from today to 3 months ahead.');
    if (path === 'cancel') return run(db, 'DELETE FROM bookings WHERE date = ? AND slot = ? AND person = ?', date, slot, id);
    if (!/^\d{4}-\d\d-\d\d$/.test(date)) throw new Fail(400, 'Bad date.');
    const times = await setting(db, 'times', OPENING_TIMES);
    const session = sessionsFor(date.slice(0, 7), times, await setting(db, 'closed', [])).find(s => s.date === date && s.slot === slot);
    if (!session) throw new Fail(404, 'That session isn’t running.');
    if (admin) return run(db, 'INSERT OR IGNORE INTO bookings (date, slot, person) VALUES (?, ?, ?)', date, slot, id);
    // One statement, so two people can't both take the last place.
    const result = await run(db, `INSERT OR IGNORE INTO bookings (date, slot, person) SELECT ?1, ?2, ?3
      WHERE (SELECT COUNT(*) FROM bookings WHERE date = ?1 AND slot = ?2) < ?4 AND NOT ${CLASH}`, date, slot, id, session.need);
    if (result.meta.changes) return;
    if (await db.prepare('SELECT 1 FROM bookings WHERE date = ? AND slot = ? AND person = ?').bind(date, slot, id).first()) return;
    throw new Fail(409, 'Sorry, that one isn’t available. Please pick another.');
  }

  if (path === 'names') {
    const names = String(body.names ?? '').split(/[\n,]/).map(n => text(n, 40)).filter(Boolean).slice(0, 300);
    for (const n of names) await run(db, 'INSERT OR IGNORE INTO people (id, name) VALUES (?, ?)', crypto.randomUUID(), n);
    return;
  }

  if (path === 'remove') {
    const id = String(body.id);
    await run(db, 'DELETE FROM bookings WHERE person = ?', id);
    await run(db, 'DELETE FROM apart WHERE a = ? OR b = ?', id, id);
    return run(db, 'DELETE FROM people WHERE id = ?', id);
  }

  if (path === 'apart') {
    const [a, b] = [await person(body.a), await person(body.b)].sort();
    if (a === b) throw new Fail(400, 'Pick two different people.');
    return run(db, body.on ? 'INSERT OR IGNORE INTO apart (a, b) VALUES (?, ?)' : 'DELETE FROM apart WHERE a = ? AND b = ?', a, b);
  }

  if (path === 'times') {
    if (!Array.isArray(body.times) || body.times.length > 40) throw new Fail(400, 'Too many sessions.');
    return save(db, 'times', body.times.map(t => {
      if (!TIME.test(t.start) || !TIME.test(t.end) || t.end <= t.start) throw new Fail(400, 'Each session needs a start time before its end time.');
      const whole = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v)) || lo));
      return { id: /^[\w-]{1,40}$/.test(t.id) ? t.id : crypto.randomUUID(), day: whole(t.day, 0, 6), start: t.start, end: t.end, need: whole(t.need, 1, 20) };
    }));
  }

  if (path === 'closed') {
    const date = String(body.date);
    if (!/^\d{4}-\d\d-\d\d$/.test(date)) throw new Fail(400, 'Pick a date.');
    const closed = (await setting(db, 'closed', [])).filter(d => d !== date && d >= today);
    return save(db, 'closed', body.on ? [...closed, date] : closed);
  }

  if (path === 'name') return save(db, 'name', text(body.name, 60) || 'Library');

  throw new Fail(404, 'Not found.');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      if (!env.DB) throw new Fail(500, 'The database is not connected yet. Add a D1 binding named DB, then upload the zip again.');
      await env.DB.batch(SCHEMA.map(sql => env.DB.prepare(sql)));
      const path = url.pathname.slice(5);
      const today = todayUK();
      if (request.method === 'GET' && path === 'view') return json(await view(env.DB, url, today));
      if (request.method !== 'POST') throw new Fail(404, 'Not found.');
      const body = await request.json().catch(() => { throw new Fail(400, 'Bad request.'); });
      await change(env.DB, path, body || {}, today);
      return json({ ok: true });
    } catch (e) {
      if (e instanceof Fail) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: 'Something went wrong. Please try again.' }, 500);
    }
  },
};
