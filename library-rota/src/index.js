import { DurableObject } from 'cloudflare:workers';
import { sessionsFor, fillRota, OPENING_TIMES } from './rota.js';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
class Fail extends Error { constructor(status, message) { super(message); this.status = status; } }

async function hash(text, salt) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const text = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const int = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v)) || lo));
const isMonth = m => /^20\d\d-(0[1-9]|1[0-2])$/.test(m);
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function cleanPattern(list) {
  if (!Array.isArray(list) || list.length > 40) throw new Fail(400, 'Too many sessions.');
  return list.map(s => {
    if (!TIME.test(s.start) || !TIME.test(s.end) || s.end <= s.start) throw new Fail(400, 'Each session needs a start time before its end time.');
    return { id: /^[\w-]{1,40}$/.test(s.id) ? s.id : crypto.randomUUID(), day: int(s.day, 0, 6), start: s.start, end: s.end, need: int(s.need, 1, 20) };
  });
}

// One object holds the whole library, so two people saving at once can't clash.
export class Library extends DurableObject {
  failures = new Map();

  async fetch(request) {
    try {
      return json(await this.route(request));
    } catch (e) {
      if (e instanceof Fail) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: 'Something went wrong. Please try again.' }, 500);
    }
  }

  // Slows down password guessing: 20 wrong tries per address per 10 minutes.
  async check(request, config, header, field) {
    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    const now = Date.now();
    let f = this.failures.get(ip);
    if (!f || now > f.until) f = { n: 0, until: now + 600000 };
    if (f.n >= 20) throw new Fail(429, 'Too many wrong tries. Wait 10 minutes.');
    const given = decodeURIComponent(request.headers.get(header) || '');
    if (given && (await hash(given, config.salt)) === config[field]) return true;
    if (given) { f.n++; this.failures.set(ip, f); }
    return false;
  }

  async volunteers() {
    const map = await this.ctx.storage.list({ prefix: 'vol:' });
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async month(month, config) {
    const meta = (await this.ctx.storage.get(`month:${month}`)) || { rota: {}, closed: [], published: false };
    const map = await this.ctx.storage.list({ prefix: `av:${month}:` });
    const avail = Object.fromEntries([...map].map(([k, v]) => [k.split(':')[2], v]));
    return { meta, avail, sessions: sessionsFor(month, config.pattern, meta.closed) };
  }

  async route(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace('/api/', '');
    const body = request.method === 'POST' ? await request.json().catch(() => { throw new Fail(400, 'Bad request.'); }) : {};
    const db = this.ctx.storage;
    let config = await db.get('config');

    if (path === 'status') return { setUp: !!config, name: config?.name };

    if (path === 'setup') {
      const name = text(body.name, 60), code = text(body.code, 60), admin = text(body.admin, 100);
      if (!name || code.length < 4 || admin.length < 8) throw new Fail(400, 'Add a name, a volunteer code (4+ characters) and a coordinator password (8+).');
      const salt = crypto.randomUUID();
      const fresh = { name, salt, code: await hash(code, salt), admin: await hash(admin, salt), pattern: OPENING_TIMES };
      if (await db.get('config')) throw new Fail(409, 'Already set up.');
      await db.put('config', fresh);
      return { ok: true };
    }

    if (!config) throw new Fail(409, 'Not set up yet.');
    const isAdmin = await this.check(request, config, 'X-Admin', 'admin');
    if (!isAdmin && !(await this.check(request, config, 'X-Code', 'code'))) throw new Fail(401, 'Wrong code or password.');
    const needAdmin = () => { if (!isAdmin) throw new Fail(403, 'Coordinator only.'); };

    if (path === 'volunteers') return { volunteers: await this.volunteers(), isAdmin };

    if (path === 'join') {
      const name = text(body.name, 40);
      if (!name) throw new Fail(400, 'Please type your name.');
      const all = await this.volunteers();
      const found = all.find(v => v.name.toLowerCase() === name.toLowerCase());
      if (found) return found;
      if (all.length >= 300) throw new Fail(400, 'Volunteer list is full.');
      const v = { id: crypto.randomUUID(), name, max: 4 };
      await db.put(`vol:${v.id}`, v);
      return v;
    }

    const month = String(body.month || url.searchParams.get('month') || '');
    if (path === 'month') {
      if (!isMonth(month)) throw new Fail(400, 'Bad month.');
      const { meta, avail, sessions } = await this.month(month, config);
      const volunteers = await this.volunteers();
      const me = url.searchParams.get('me');
      return {
        name: config.name,
        sessions,
        volunteers: volunteers.map(v => ({ id: v.id, name: v.name, max: v.max })),
        published: meta.published,
        rota: isAdmin || meta.published ? meta.rota : {},
        avail: isAdmin ? avail : { [me]: avail[me] || [] },
        ...(isAdmin && { closed: meta.closed, pattern: config.pattern, apart: config.apart || [] }),
      };
    }

    if (path === 'availability') {
      if (!isMonth(month)) throw new Fail(400, 'Bad month.');
      const v = await db.get(`vol:${body.id}`);
      if (!v) throw new Fail(404, 'Name not found.');
      const valid = new Set((await this.month(month, config)).sessions.map(s => s.key));
      const keys = [...new Set(Array.isArray(body.keys) ? body.keys : [])].filter(k => valid.has(k));
      await db.put(`av:${month}:${v.id}`, keys);
      await db.put(`vol:${v.id}`, { ...v, max: int(body.max, 1, 31) });
      return { ok: true };
    }

    needAdmin();

    if (path === 'pattern') {
      config = await db.get('config');
      await db.put('config', { ...config, pattern: cleanPattern(body.pattern) });
      return { ok: true };
    }

    if (path === 'apart') {
      const { a, b } = body;
      if (a === b || !(await db.get(`vol:${a}`)) || !(await db.get(`vol:${b}`))) throw new Fail(400, 'Pick two different people.');
      config = await db.get('config');
      const apart = (config.apart || []).filter(p => !(p.includes(a) && p.includes(b)));
      if (body.on) apart.push([a, b]);
      await db.put('config', { ...config, apart });
      return { ok: true };
    }

    if (path === 'remove') {
      config = await db.get('config');
      await db.put('config', { ...config, apart: (config.apart || []).filter(p => !p.includes(body.id)) });
      await db.delete(`vol:${body.id}`);
      const mine = [...(await db.list({ prefix: 'av:' })).keys()].filter(k => k.endsWith(`:${body.id}`));
      for (const k of mine) await db.delete(k);
      for (const [k, m] of await db.list({ prefix: 'month:' })) {
        for (const s in m.rota) m.rota[s] = m.rota[s].filter(id => id !== body.id);
        await db.put(k, m);
      }
      return { ok: true };
    }

    if (!isMonth(month)) throw new Fail(400, 'Bad month.');
    const { meta, avail, sessions } = await this.month(month, config);

    if (path === 'fill') {
      meta.rota = fillRota(sessions, await this.volunteers(), avail, body.fresh ? {} : meta.rota, config.apart);
    } else if (path === 'assign') {
      if (!sessions.some(s => s.key === body.key)) throw new Fail(404, 'Session not found.');
      if (!(await db.get(`vol:${body.id}`))) throw new Fail(404, 'Name not found.');
      const others = (meta.rota[body.key] || []).filter(id => id !== body.id);
      meta.rota[body.key] = body.on ? [...others, body.id] : others;
    } else if (path === 'publish') {
      meta.published = !!body.published;
    } else if (path === 'closed') {
      if (!String(body.date).startsWith(month + '-')) throw new Fail(400, 'Pick a date in this month.');
      meta.closed = meta.closed.filter(d => d !== body.date);
      if (body.on) meta.closed.push(String(body.date).slice(0, 10));
    } else {
      throw new Fail(404, 'Not found.');
    }
    await db.put(`month:${month}`, meta);
    return { ok: true };
  }
}

export default {
  fetch(request, env) {
    if (!new URL(request.url).pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
    return env.LIBRARY.get(env.LIBRARY.idFromName('main')).fetch(request);
  },
};
