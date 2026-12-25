
class DurableObject { constructor(ctx) { this.ctx = ctx; } }

// The few storage calls the app uses, kept in one D1 table.
function d1Storage(db) {
  const read = v => JSON.parse(v);
  return {
    async get(k) { const row = await db.prepare('SELECT v FROM kv WHERE k = ?').bind(k).first(); return row ? read(row.v) : undefined; },
    async put(k, v) { await db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').bind(k, JSON.stringify(v)).run(); },
    async delete(k) { await db.prepare('DELETE FROM kv WHERE k = ?').bind(k).run(); },
    async list({ prefix }) {
      const { results } = await db.prepare('SELECT k, v FROM kv WHERE k >= ? AND k < ? ORDER BY k').bind(prefix, prefix + '\uffff').all();
      return new Map(results.map(r => [r.k, read(r.v)]));
    },
  };
}

// Pure rota logic (no Cloudflare APIs) so it can be tested with plain Node.

// The library's opening times, loaded at setup (day 0 = Sunday). The coordinator can change them.
const OPENING_TIMES = [
  [1, '10:00', '13:00'], [3, '10:00', '13:00'], [3, '13:00', '17:00'], [4, '10:00', '13:00'], [4, '13:00', '17:00'],
  [6, '10:00', '13:00'], [0, '10:00', '13:00'],
].map(([day, start, end]) => ({ id: `day${day}-${start.slice(0, 2)}`, day, start, end, need: 2 }));

// Every session in a month, built from the weekly pattern, skipping closed dates.
function sessionsFor(month, pattern, closed = []) {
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
function fillRota(sessions, volunteers, avail, existing = {}, apart = []) {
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
class Library extends DurableObject {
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



const PAGE = "<!doctype html>\n<html lang=\"en-GB\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<meta name=\"robots\" content=\"noindex\">\n<title>Library rota</title>\n<style>\n  :root { --bg:#f7f5f0; --card:#fff; --ink:#1f2a2e; --soft:#5d6b70; --line:#ddd8cd; --accent:#14665a; --on:#dcefe9; --warn:#a34a12; }\n  * { box-sizing:border-box; }\n  body { margin:0; background:var(--bg); color:var(--ink); font:17px/1.45 system-ui,sans-serif; }\n  main { max-width:720px; margin:0 auto; padding:16px 16px 96px; }\n  h1 { font-size:1.45rem; margin:8px 0 4px; } h2 { font-size:1.05rem; margin:22px 0 8px; }\n  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px; margin:10px 0; }\n  input, select, button { font:inherit; color:inherit; border:1px solid var(--line); border-radius:8px; padding:9px 12px; background:var(--card); }\n  label { display:block; margin:10px 0; } label input { display:block; width:100%; margin-top:4px; }\n  button { cursor:pointer; } button.main { background:var(--accent); border-color:var(--accent); color:#fff; font-weight:600; }\n  button.on { background:var(--on); border-color:var(--accent); font-weight:600; }\n  button.link { border:0; background:none; color:var(--accent); text-decoration:underline; padding:4px; }\n  .row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; } .spread { justify-content:space-between; }\n  .soft { color:var(--soft); font-size:.92rem; } .warn { color:var(--warn); }\n  .chip { display:inline-flex; align-items:center; gap:4px; background:var(--on); border-radius:20px; padding:3px 6px 3px 12px; }\n  .chip.bad { background:#fbe6d8; } .chip button { border:0; background:none; padding:0 6px; }\n  .bar { position:fixed; left:0; right:0; bottom:0; background:var(--card); border-top:1px solid var(--line); padding:12px; display:flex; justify-content:center; gap:12px; align-items:center; }\n  #msg { position:fixed; top:10px; left:50%; transform:translateX(-50%); background:var(--ink); color:#fff; padding:10px 16px; border-radius:8px; display:none; z-index:2; max-width:92vw; }\n  @media print { .noprint, .bar, #msg { display:none !important; } body { background:#fff; font-size:12px; } .card { break-inside:avoid; margin:4px 0; padding:8px; } }\n</style>\n</head>\n<body>\n<div id=\"msg\" role=\"status\"></div>\n<main id=\"app\">Loading…</main>\n<script>\nconst $ = s => document.querySelector(s);\nconst esc = s => String(s).replace(/[&<>\"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '\"':'&quot;', \"'\":'&#39;' }[c]));\nconst DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];\nconst fmt = (date, o) => new Date(date + 'T12:00:00Z').toLocaleDateString('en-GB', { timeZone:'UTC', ...o });\nconst dayName = d => fmt(d, { weekday:'long', day:'numeric', month:'long' });\nconst weekday = d => new Date(d + 'T12:00:00Z').getUTCDay();\nconst store = { get: k => localStorage.getItem('rota-' + k), set: (k, v) => v == null ? localStorage.removeItem('rota-' + k) : localStorage.setItem('rota-' + k, v) };\n\nconst next = new Date(); next.setDate(1); next.setMonth(next.getMonth() + 1);\nlet month = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}`;\nlet data, mine = new Set(), max = 4, tab = 'offer', adminTab = 'rota', dirty = false;\n\nfunction say(t) { const m = $('#msg'); m.textContent = t; m.style.display = 'block'; clearTimeout(say.t); say.t = setTimeout(() => m.style.display = 'none', 3500); }\n\nasync function api(path, body) {\n  const headers = {};\n  if (store.get('code')) headers['X-Code'] = encodeURIComponent(store.get('code'));\n  if (store.get('admin')) headers['X-Admin'] = encodeURIComponent(store.get('admin'));\n  const r = await fetch('/api/' + path, body ? { method:'POST', headers, body: JSON.stringify(body) } : { headers });\n  const j = await r.json().catch(() => ({ error:'No connection. Please try again.' }));\n  if (!r.ok || j.error) throw Object.assign(new Error(j.error), { status: r.status });\n  return j;\n}\nwindow.addEventListener('unhandledrejection', e => say(e.reason.message));\nwindow.addEventListener('beforeunload', e => { if (dirty) e.preventDefault(); });\n\nasync function start() {\n  const s = await api('status');\n  if (!s.setUp) return setupScreen();\n  document.title = s.name + ' rota';\n  if (!store.get('code') && !store.get('admin')) return loginScreen(s.name);\n  if (!store.get('admin') && !store.get('me')) return nameScreen();\n  await load();\n}\n\nasync function load() {\n  try { data = await api(`month?month=${month}&me=${store.get('me') || ''}`); }\n  catch (e) { if (e.status === 401) { signOut(); } throw e; }\n  const me = data.volunteers.find(v => v.id === store.get('me'));\n  if (!store.get('admin') && !me) { store.set('me', null); return nameScreen(); }\n  mine = new Set(me ? data.avail[me.id] : []); max = me?.max ?? 4; dirty = false;\n  render();\n}\n\nfunction signOut() { ['code','admin','me'].forEach(k => store.set(k, null)); dirty = false; start(); }\n\nfunction form(html, submit) {\n  $('#app').innerHTML = `<form class=\"card\">${html}</form>`;\n  $('form').onsubmit = async e => { e.preventDefault(); await submit(Object.fromEntries(new FormData(e.target))); };\n}\n\nfunction setupScreen() {\n  form(`<h1>Set up your rota</h1><p class=\"soft\">You only do this once.</p>\n    <label>Library name<input name=\"name\" required maxlength=\"60\"></label>\n    <label>Volunteer code (share this with volunteers)<input name=\"code\" required minlength=\"4\"></label>\n    <label>Coordinator password (keep this private)<input name=\"admin\" type=\"password\" required minlength=\"8\"></label>\n    <button class=\"main\">Create rota</button>`, async f => {\n    await api('setup', f); store.set('admin', f.admin.trim()); adminTab = 'times'; await start();\n  });\n}\n\nfunction loginScreen(name) {\n  form(`<h1>${esc(name)} rota</h1>\n    <label>Volunteer code<input name=\"code\" required autocapitalize=\"off\"></label>\n    <button class=\"main\">Continue</button>\n    <p><button type=\"button\" class=\"link\" id=\"coord\">I'm the coordinator</button></p>`, async f => {\n    store.set('code', f.code.trim());\n    try { await api('volunteers'); } catch (e) { store.set('code', null); throw e; }\n    await start();\n  });\n  $('#coord').onclick = () => form(`<h1>Coordinator</h1>\n    <label>Password<input name=\"admin\" type=\"password\" required></label><button class=\"main\">Sign in</button>`, async f => {\n    store.set('admin', f.admin.trim());\n    const r = await api('volunteers').catch(e => { store.set('admin', null); throw e; });\n    if (!r.isAdmin) { store.set('admin', null); return say('Wrong password.'); }\n    await start();\n  });\n}\n\nasync function nameScreen() {\n  const { volunteers } = await api('volunteers');\n  form(`<h1>Who are you?</h1>\n    <label>Your name<input name=\"name\" list=\"names\" required maxlength=\"40\" autocomplete=\"name\"></label>\n    <datalist id=\"names\">${volunteers.map(v => `<option value=\"${esc(v.name)}\">`).join('')}</datalist>\n    <p class=\"soft\">Been here before? Type your name the same way.</p>\n    <button class=\"main\">Continue</button>`, async f => {\n    store.set('me', (await api('join', f)).id); await load();\n  });\n}\n\nfunction header() {\n  const title = fmt(month + '-01', { month:'long', year:'numeric' });\n  return `<h1>${esc(data.name)} rota</h1>\n    <div class=\"row spread noprint\"><div class=\"row\">\n      <button data-move=\"-1\" aria-label=\"Previous month\">‹</button><strong>${title}</strong>\n      <button data-move=\"1\" aria-label=\"Next month\">›</button></div>\n      <button class=\"link\" data-out>Sign out</button></div>`;\n}\n\nfunction tabs(list, current) {\n  return `<div class=\"row noprint\" style=\"margin-top:12px\">${list.map(([id, label]) => `<button data-tab=\"${id}\" class=\"${id === current ? 'on' : ''}\">${label}</button>`).join('')}</div>`;\n}\n\nconst byDate = () => Object.entries(Object.groupBy ? Object.groupBy(data.sessions, s => s.date) : data.sessions.reduce((a, s) => ((a[s.date] ||= []).push(s), a), {}));\nconst nameOf = id => data.volunteers.find(v => v.id === id)?.name;\nconst none = '<div class=\"card\">No sessions yet. The coordinator needs to add opening times.</div>';\n\nfunction render() { store.get('admin') ? renderAdmin() : renderVolunteer(); wire(); }\n\nfunction renderVolunteer() {\n  const me = store.get('me');\n  let body;\n  if (tab === 'offer') {\n    const patterns = [...new Map(data.sessions.map(s => [`${weekday(s.date)}|${s.start}|${s.end}`, s])).keys()]\n      .sort((a, b) => ((a[0] + 6) % 7) - ((b[0] + 6) % 7) || a.localeCompare(b));\n    const matching = p => data.sessions.filter(s => `${weekday(s.date)}|${s.start}|${s.end}` === p);\n    body = !data.sessions.length ? none : `\n      <p>Hello <strong>${esc(nameOf(me))}</strong>. Tap every time you <em>could</em> help. You won't be given all of them.</p>\n      <div class=\"card\"><strong>Quick pick: every week</strong><div class=\"row\" style=\"margin-top:8px\">${patterns.map(p => {\n        const [d, a, b] = p.split('|');\n        return `<button data-every=\"${p}\" class=\"${matching(p).every(s => mine.has(s.key)) ? 'on' : ''}\">${DAYS[d].slice(0, 3)} ${a}–${b}</button>`;\n      }).join('')}</div></div>\n      ${byDate().map(([date, list]) => `<div class=\"card\"><strong>${dayName(date)}</strong><div class=\"row\" style=\"margin-top:8px\">${list.map(s =>\n        `<button data-pick=\"${s.key}\" aria-pressed=\"${mine.has(s.key)}\" class=\"${mine.has(s.key) ? 'on' : ''}\">${mine.has(s.key) ? '✓ ' : ''}${s.start}–${s.end}</button>`).join('')}</div></div>`).join('')}\n      <div class=\"bar\"><label style=\"margin:0\">Most I want: <select id=\"max\">${[1,2,3,4,5,6,8,10,12,15,20,31].map(n => `<option ${n === max ? 'selected' : ''}>${n}</option>`).join('')}</select></label>\n        <button class=\"main\" id=\"save\">Save${dirty ? ' •' : ''}</button></div>`;\n  } else {\n    const list = data.sessions.filter(s => (data.rota[s.key] || []).includes(me));\n    body = !data.published ? `<div class=\"card\">The rota for this month isn't out yet.</div>` :\n      `<h2>Your shifts</h2>${list.length ? list.map(s => `<div class=\"card\"><strong>${dayName(s.date)}</strong><br>${s.start}–${s.end}\n        <div class=\"soft\">With: ${esc(data.rota[s.key].filter(i => i !== me).map(nameOf).filter(Boolean).join(', ') || 'just you')}</div></div>`).join('') +\n        `<button id=\"ics\">Add to my calendar</button>` : '<p>No shifts for you this month.</p>'}\n      <h2>Everyone</h2>${fullRota()}`;\n  }\n  $('#app').innerHTML = header() + tabs([['offer','When I can help'], ['mine','The rota']], tab) + body +\n    `<p class=\"noprint\"><button class=\"link\" id=\"notme\">Not ${esc(nameOf(me))}?</button></p>`;\n}\n\nfunction fullRota() {\n  return byDate().map(([date, list]) => `<div class=\"card\"><strong>${dayName(date)}</strong>${list.map(s => {\n    const names = (data.rota[s.key] || []).map(nameOf).filter(Boolean);\n    return `<div>${s.start}–${s.end}: ${esc(names.join(', ') || '—')}${names.length < s.need ? ` <span class=\"warn\">(${s.need - names.length} needed)</span>` : ''}</div>`;\n  }).join('')}</div>`).join('') || none;\n}\n\nfunction renderAdmin() {\n  let body;\n  const count = {};\n  for (const s of data.sessions) for (const id of data.rota[s.key] || []) count[id] = (count[id] || 0) + 1;\n\n  // Who this person shouldn't share a day with, among those already on that date.\n  const clash = (id, date) => data.apart.filter(p => p.includes(id)).map(p => p[0] === id ? p[1] : p[0])\n    .filter(other => data.sessions.some(s => s.date === date && (data.rota[s.key] || []).includes(other))).map(nameOf).join(', ');\n\n  if (adminTab === 'rota') {\n    const gaps = data.sessions.reduce((n, s) => n + Math.max(0, s.need - (data.rota[s.key] || []).length), 0);\n    const waiting = data.volunteers.filter(v => !data.avail[v.id]);\n    body = !data.sessions.length ? none : `\n      <div class=\"card noprint\"><div>${data.volunteers.length - waiting.length} of ${data.volunteers.length} volunteers have replied.\n        <strong class=\"${gaps ? 'warn' : ''}\">${gaps ? gaps + ' places empty' : 'All places filled'}</strong>.\n        ${data.published ? 'Volunteers can see this rota.' : 'Draft: volunteers can’t see it yet.'}</div>\n        ${waiting.length ? `<details><summary>Still to reply (${waiting.length})</summary>${esc(waiting.map(v => v.name).join(', '))}</details>` : ''}\n        <div class=\"row\" style=\"margin-top:10px\"><button class=\"main\" id=\"fill\">Fill the rota</button><button id=\"redo\">Start again</button>\n        <button id=\"publish\">${data.published ? 'Hide from volunteers' : 'Publish'}</button><button id=\"copy\">Copy as text</button><button id=\"print\">Print</button></div></div>\n      ${byDate().map(([date, list]) => `<div class=\"card\"><strong>${dayName(date)}</strong>${list.map(s => {\n        const on = data.rota[s.key] || [];\n        const offered = id => (data.avail[id] || []).includes(s.key);\n        const others = data.volunteers.filter(v => !on.includes(v.id));\n        const option = v => `<option value=\"${v.id}\">${esc(v.name)} (${count[v.id] || 0}/${v.max})${clash(v.id, date) ? ' ⚠ keep apart' : ''}</option>`;\n        return `<div style=\"margin-top:10px\">${s.start}–${s.end} <span class=\"soft ${on.length < s.need ? 'warn' : ''}\">${on.length} of ${s.need}</span>\n          <div class=\"row\">${on.map(id => `<span class=\"chip ${offered(id) && !clash(id, date) ? '' : 'bad'}\">${esc(nameOf(id) || '?')}${offered(id) ? '' : ' (didn’t offer)'}${clash(id, date) ? `<span class=\"noprint\"> ⚠ same day as ${esc(clash(id, date))}</span>` : ''}<button class=\"noprint\" data-drop=\"${s.key}\" data-id=\"${id}\" aria-label=\"Remove\">✕</button></span>`).join('')}\n          <select class=\"noprint\" data-add=\"${s.key}\" aria-label=\"Add someone\"><option value=\"\">+ Add</option>\n            <optgroup label=\"Offered\">${others.filter(v => offered(v.id)).map(option).join('')}</optgroup>\n            <optgroup label=\"Didn’t offer\">${others.filter(v => !offered(v.id)).map(option).join('')}</optgroup></select></div></div>`;\n      }).join('')}</div>`).join('')}`;\n  } else if (adminTab === 'people') {\n    body = `<div class=\"card\"><form id=\"addperson\" class=\"row\"><input name=\"name\" placeholder=\"Name\" required maxlength=\"40\"><button>Add volunteer</button></form>\n      <p class=\"soft\">Volunteers can also add themselves with the volunteer code.</p></div>\n      <div class=\"card\"><strong>Keep apart</strong><p class=\"soft\">These pairs won’t be put on the same day. Only you can see this list.</p>\n        <div class=\"row\">${data.apart.map(([a, b]) => `<span class=\"chip\">${esc(nameOf(a))} &amp; ${esc(nameOf(b))}<button data-unpair=\"${a},${b}\" aria-label=\"Remove pair\">✕</button></span>`).join('')}</div>\n        <form id=\"pair\" class=\"row\" style=\"margin-top:10px\">${['a','b'].map(n => `<select name=\"${n}\" required aria-label=\"Person\"><option value=\"\">Choose…</option>${data.volunteers.map(v => `<option value=\"${v.id}\">${esc(v.name)}</option>`).join('')}</select>`).join(' and ')}<button>Keep apart</button></form></div>\n      ${data.volunteers.map(v => `<div class=\"card row spread\"><span><strong>${esc(v.name)}</strong> <span class=\"soft\">offered ${(data.avail[v.id] || []).length} · on rota ${count[v.id] || 0} · max ${v.max}</span></span>\n        <span><button class=\"link\" data-enter=\"${v.id}\">Enter their times</button><button class=\"link\" data-remove=\"${v.id}\">Remove</button></span></div>`).join('')}`;\n  } else {\n    body = `<h2>Weekly opening times</h2><form id=\"times\">${data.pattern.map(timeRow).join('')}\n      <div class=\"row\"><button type=\"button\" id=\"addtime\">+ Add session</button><button class=\"main\">Save times</button></div></form>\n      <h2>Closed days this month</h2><div class=\"card\"><div class=\"row\">${data.closed.sort().map(d => `<span class=\"chip\">${dayName(d)}<button data-open=\"${d}\" aria-label=\"Reopen\">✕</button></span>`).join('')}\n      <input type=\"date\" id=\"closed\" min=\"${month}-01\" max=\"${month}-31\"><button id=\"close\">Mark closed</button></div></div>`;\n  }\n  $('#app').innerHTML = header() + tabs([['rota','Rota'], ['people','Volunteers'], ['times','Opening times']], adminTab) + body;\n}\n\nfunction timeRow(s = { id:'', day:1, start:'10:00', end:'13:00', need:2 }) {\n  return `<div class=\"card row time\" data-id=\"${s.id}\">\n    <select name=\"day\" aria-label=\"Day\">${[1,2,3,4,5,6,0].map(d => `<option value=\"${d}\" ${d === s.day ? 'selected' : ''}>${DAYS[d]}</option>`).join('')}</select>\n    <input type=\"time\" name=\"start\" value=\"${s.start}\" required aria-label=\"Starts\"> to <input type=\"time\" name=\"end\" value=\"${s.end}\" required aria-label=\"Ends\">\n    <span>People needed <input type=\"number\" name=\"need\" value=\"${s.need}\" min=\"1\" max=\"20\" style=\"width:5em\" aria-label=\"People needed\"></span>\n    <button type=\"button\" class=\"link\" data-del>Delete</button></div>`;\n}\n\nfunction download(name, content) {\n  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([content], { type:'text/calendar' })), download: name });\n  a.click(); URL.revokeObjectURL(a.href);\n}\n\nfunction calendar() {\n  const me = store.get('me');\n  const at = (d, t) => d.replace(/-/g, '') + 'T' + t.replace(':', '') + '00';\n  const events = data.sessions.filter(s => (data.rota[s.key] || []).includes(me)).map(s =>\n    ['BEGIN:VEVENT', `UID:${s.key}-${me}@rota`, `DTSTAMP:${at(s.date, s.start)}Z`, `DTSTART:${at(s.date, s.start)}`, `DTEND:${at(s.date, s.end)}`,\n     `SUMMARY:${data.name.replace(/[\\\\;,]/g, '\\\\$&')} volunteering`, 'END:VEVENT'].join('\\r\\n'));\n  download(`rota-${month}.ics`, ['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//library-rota//EN', ...events, 'END:VCALENDAR'].join('\\r\\n'));\n}\n\nfunction wire() {\n  const all = (sel, fn) => document.querySelectorAll(sel).forEach(el => fn(el));\n  const on = (sel, fn) => all(sel, el => el.onclick = () => fn(el));\n  const act = async (path, body) => { await api(path, { month, ...body }); await load(); };\n  const redraw = () => { const y = scrollY; render(); scrollTo(0, y); };\n  const leave = () => !dirty || confirm('Leave without saving your times?');\n\n  on('[data-move]', async el => { if (!leave()) return; const d = new Date(month + '-15T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() + +el.dataset.move); month = d.toISOString().slice(0, 7); await load(); });\n  on('[data-out]', () => leave() && signOut());\n  on('[data-tab]', el => { store.get('admin') ? adminTab = el.dataset.tab : tab = el.dataset.tab; redraw(); });\n  on('#notme', () => { if (!leave()) return; store.set('me', null); dirty = false; nameScreen(); });\n\n  on('[data-pick]', el => { const k = el.dataset.pick; mine.has(k) ? mine.delete(k) : mine.add(k); dirty = true; redraw(); });\n  on('[data-every]', el => {\n    const keys = data.sessions.filter(s => `${weekday(s.date)}|${s.start}|${s.end}` === el.dataset.every).map(s => s.key);\n    const off = keys.every(k => mine.has(k)); keys.forEach(k => off ? mine.delete(k) : mine.add(k)); dirty = true; redraw();\n  });\n  all('#max', el => el.onchange = () => { max = +el.value; dirty = true; redraw(); });\n  on('#save', async () => { await act('availability', { id: store.get('me'), keys: [...mine], max }); say('Saved. Thank you!'); });\n  on('#ics', calendar);\n\n  on('#fill', () => act('fill', {}));\n  on('#redo', () => confirm('Clear this month’s rota, including your changes, and fill it again?') && act('fill', { fresh: true }));\n  on('#publish', () => act('publish', { published: !data.published }));\n  on('#print', () => print());\n  on('#copy', async () => {\n    await navigator.clipboard.writeText(`${data.name} rota\\n` + byDate().map(([d, list]) => `\\n${dayName(d)}\\n` +\n      list.map(s => `${s.start}–${s.end}: ${(data.rota[s.key] || []).map(nameOf).filter(Boolean).join(', ') || 'NEEDED'}`).join('\\n')).join('\\n'));\n    say('Copied. Paste it into an email or WhatsApp.');\n  });\n  on('[data-drop]', el => act('assign', { key: el.dataset.drop, id: el.dataset.id, on: false }));\n  all('[data-add]', el => el.onchange = () => el.value && act('assign', { key: el.dataset.add, id: el.value, on: true }));\n\n  all('#addperson', f => f.onsubmit = async e => { e.preventDefault(); await api('join', Object.fromEntries(new FormData(f))); await load(); });\n  all('#pair', f => f.onsubmit = async e => { e.preventDefault(); await act('apart', { ...Object.fromEntries(new FormData(f)), on: true }); say('Saved. Press “Start again” if a rota is already filled.'); });\n  on('[data-unpair]', el => { const [a, b] = el.dataset.unpair.split(','); act('apart', { a, b, on: false }); });\n  on('[data-remove]', el => confirm(`Remove ${nameOf(el.dataset.remove)} from all months?`) && act('remove', { id: el.dataset.remove }));\n  on('[data-enter]', el => enterFor(el.dataset.enter));\n\n  on('#addtime', el => { el.closest('.row').insertAdjacentHTML('beforebegin', timeRow()); wireDelete(); });\n  const wireDelete = () => on('[data-del]', el => el.closest('.time').remove());\n  wireDelete();\n  all('#times', f => f.onsubmit = async e => {\n    e.preventDefault();\n    const pattern = [...f.querySelectorAll('.time')].map(row => ({ id: row.dataset.id, ...Object.fromEntries([...row.querySelectorAll('[name]')].map(i => [i.name, i.value])) }));\n    await act('pattern', { pattern }); say('Opening times saved.');\n  });\n  on('#close', () => { const d = $('#closed').value; if (d.startsWith(month)) act('closed', { date: d, on: true }); else say('Pick a date in this month.'); });\n  on('[data-open]', el => act('closed', { date: el.dataset.open, on: false }));\n}\n\n// Coordinator fills in times for someone who phoned or told them in person.\nfunction enterFor(id) {\n  const v = data.volunteers.find(v => v.id === id);\n  const picked = new Set(data.avail[id] || []);\n  $('#app').innerHTML = `<h1>Times for ${esc(v.name)}</h1>${byDate().map(([date, list]) => `<div class=\"card\"><strong>${dayName(date)}</strong><div class=\"row\">${list.map(s =>\n    `<label style=\"margin:0\"><input type=\"checkbox\" style=\"display:inline;width:auto\" value=\"${s.key}\" ${picked.has(s.key) ? 'checked' : ''}> ${s.start}–${s.end}</label>`).join('')}</div></div>`).join('') || none}\n    <div class=\"bar\"><label style=\"margin:0\">Most <input id=\"m\" type=\"number\" min=\"1\" max=\"31\" value=\"${v.max}\" style=\"display:inline;width:5em\"></label><button id=\"back\">Cancel</button><button class=\"main\" id=\"ok\">Save</button></div>`;\n  $('#back').onclick = () => load();\n  $('#ok').onclick = async () => { await api('availability', { month, id, max: $('#m').value, keys: [...document.querySelectorAll('input:checked')].map(i => i.value) }); await load(); };\n}\n\nstart().catch(e => { $('#app').textContent = e.message; });\n</script>\n</body>\n</html>\n";
let library;

export default {
  async fetch(request, env) {
    if (!new URL(request.url).pathname.startsWith('/api/')) {
      return new Response(PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    if (!env.DB) return Response.json({ error: 'The database is not connected yet. Add a D1 binding named DB.' }, { status: 500 });
    if (!library) {
      await env.DB.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)').run();
      library = new Library({ storage: d1Storage(env.DB) });
    }
    return library.fetch(request);
  },
};
