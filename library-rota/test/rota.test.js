import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker, { lastBookable, todayUK } from '../site/_worker.js';

// Just enough of D1, on top of Node's own SQLite.
function d1() {
  const db = new DatabaseSync(':memory:');
  const prepare = (sql, args = []) => ({
    bind: (...a) => prepare(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  return { prepare, batch: list => Promise.all(list.map(s => s.run())) };
}

const env = { DB: d1() };
const call = async (path, body) => {
  const r = await worker.fetch(new Request('https://x/api/' + path, body && { method: 'POST', body: JSON.stringify(body) }), env);
  return { status: r.status, ...(await r.json()) };
};

test('three months ahead, including short months', () => {
  assert.equal(lastBookable('2026-12-25'), '2027-03-25');
  assert.equal(lastBookable('2026-11-30'), '2027-02-28');
});

test('booking: shows at once, fills up, keeps pairs apart, can cancel', async () => {
  await call('names', { names: 'Sandra\nShirley\nAl\nBo' });
  const month = lastBookable(todayUK()).slice(0, 7);
  let v = await call(`view?month=${month}`);
  const id = Object.fromEntries(v.people.map(p => [p.name, p.id]));
  await call('apart', { a: id.Sandra, b: id.Shirley, on: true });

  // A day far enough ahead to be bookable, with a morning and an afternoon.
  const today = todayUK();
  const list = [];
  for (const m of new Set([today.slice(0, 7), month])) list.push(...(await call(`view?month=${m}`)).sessions);
  const am = list.find(s => s.date > today && s.date <= lastBookable(today) && list.some(t => t.date === s.date && t.slot !== s.slot));
  const pm = list.find(s => s.date === am.date && s.slot !== am.slot);
  const book = (who, s) => call('book', { id: id[who], date: s.date, slot: s.slot });

  assert.equal((await book('Sandra', am)).status, 200);
  assert.equal((await book('Shirley', pm)).status, 409);
  v = await call(`view?month=${am.date.slice(0, 7)}&me=${id.Shirley}`);
  assert.equal(v.sessions.find(s => s.date === pm.date && s.slot === pm.slot).blocked, true);
  assert.equal(v.apart, undefined);

  assert.equal((await book('Al', am)).status, 200);
  assert.equal((await book('Bo', am)).status, 409);
  await call('cancel', { id: id.Sandra, date: am.date, slot: am.slot });
  assert.equal((await book('Shirley', pm)).status, 200);
  assert.equal((await book('Bo', am)).status, 200);
});

test('no booking in the past or beyond three months', async () => {
  const { people } = await call('view');
  for (const date of ['2020-01-06', '2099-01-05']) {
    assert.equal((await call('book', { id: people[0].id, date, slot: 'day1-10' })).status, 400);
  }
});
