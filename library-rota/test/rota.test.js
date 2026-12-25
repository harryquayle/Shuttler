import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionsFor, fillRota, OPENING_TIMES } from '../src/rota.js';

const pattern = [{ id: 'am', day: 1, start: '10:00', end: '13:00', need: 2 }, { id: 'pm', day: 1, start: '14:00', end: '17:00', need: 2 }];

test('builds sessions for each matching weekday, skipping closed dates', () => {
  const s = sessionsFor('2027-02', pattern, ['2027-02-08']);
  assert.equal(s.length, 6);
  assert.equal(s[0].key, '2027-02-01|am');
});

test('50 volunteers: respects offers, maximums, one a day, and keeps manual picks', () => {
  const week = [1, 2, 3, 4, 5, 6].flatMap(day => [{ id: `a${day}`, day, start: '10:00', end: '13:00', need: 2 }, { id: `p${day}`, day, start: '14:00', end: '17:00', need: 2 }]);
  const sessions = sessionsFor('2027-01', week);
  const vols = Array.from({ length: 50 }, (_, i) => ({ id: `v${i}`, name: `V${i}`, max: 2 + (i % 4) }));
  const avail = Object.fromEntries(vols.map((v, i) => [v.id, sessions.filter((_, j) => (i * 7 + j) % 3 === 0).map(s => s.key)]));
  const manual = { [sessions[0].key]: ['v1'] };
  const rota = fillRota(sessions, vols, avail, manual);
  assert.ok(rota[sessions[0].key].includes('v1'));
  const days = {};
  for (const s of sessions) {
    assert.ok(rota[s.key].length <= s.need);
    for (const id of rota[s.key]) {
      if (!(s === sessions[0] && id === 'v1')) assert.ok(avail[id].includes(s.key));
      assert.ok(!(days[id] ||= new Set()).has(s.date));
      days[id].add(s.date);
    }
  }
  for (const v of vols) assert.ok((days[v.id]?.size || 0) <= v.max);
});

test('a keep-apart pair never shares a day, even across different sessions', () => {
  const sessions = sessionsFor('2027-02', pattern.map(p => ({ ...p, need: 1 })));
  const vols = [{ id: 's', name: 'Sandra', max: 20 }, { id: 't', name: 'Shirley', max: 20 }];
  const all = sessions.map(s => s.key);
  const rota = fillRota(sessions, vols, { s: all, t: all }, {}, [['s', 't']]);
  for (const date of new Set(sessions.map(s => s.date)))
    assert.equal(new Set(sessions.filter(s => s.date === date).flatMap(s => rota[s.key])).size, 1);
});

test('the opening times give the right days and hours', () => {
  const week = sessionsFor('2027-02', OPENING_TIMES).slice(0, 7).map(s => `${s.date.slice(8)} ${s.start}-${s.end}`);
  assert.deepEqual(week, ['01 10:00-13:00', '03 10:00-13:00', '03 13:00-17:00', '04 10:00-13:00', '04 13:00-17:00', '06 10:00-13:00', '07 10:00-13:00']);
});
