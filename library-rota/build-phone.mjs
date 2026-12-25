// Builds phone/worker.js: the whole app in one file, for pasting into the Cloudflare
// dashboard. It uses a D1 database (bound as DB) instead of a Durable Object.
import { readFileSync, writeFileSync } from 'node:fs';
const read = f => readFileSync(new URL(f, import.meta.url), 'utf8');

const rota = read('src/rota.js').replace(/^export /gm, '');
const server = read('src/index.js');
const library = server.slice(0, server.indexOf('export default'))
  .replace(/^import .*\n/gm, '').replace('export class Library', 'class Library');

const adapter = `
class DurableObject { constructor(ctx) { this.ctx = ctx; } }

// The few storage calls the app uses, kept in one D1 table.
function d1Storage(db) {
  const read = v => JSON.parse(v);
  return {
    async get(k) { const row = await db.prepare('SELECT v FROM kv WHERE k = ?').bind(k).first(); return row ? read(row.v) : undefined; },
    async put(k, v) { await db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').bind(k, JSON.stringify(v)).run(); },
    async delete(k) { await db.prepare('DELETE FROM kv WHERE k = ?').bind(k).run(); },
    async list({ prefix }) {
      const { results } = await db.prepare('SELECT k, v FROM kv WHERE k >= ? AND k < ? ORDER BY k').bind(prefix, prefix + '\\uffff').all();
      return new Map(results.map(r => [r.k, read(r.v)]));
    },
  };
}
`;

const entry = `
const PAGE = ${JSON.stringify(read('public/index.html'))};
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
`;

writeFileSync(new URL('phone/worker.js', import.meta.url), [adapter, rota, library, entry].join('\n'));
