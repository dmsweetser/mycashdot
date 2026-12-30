'use strict';

/* Round 65 — Match the bank: the engine's checkpoint semantics.
 *
 * A balance checkpoint re-bases its day (the day's own flows are
 * absorbed, not added), earlier days are untouched, later days
 * count forward from it, and several checkpoints each re-base
 * in turn. No checkpoints = the walk is exactly what it always
 * was.
 *
 * Round 65's other two layers — the deterministic explanation
 * search and the check-off preview/apply API — were replaced in
 * round 66 by the user-driven interview Daniel asked for ("the
 * current match the bank is gross... walk me through it"), so
 * their tests were retired with them; the interview's API tests
 * live in test/round66-match.test.js. The checkpoint engine
 * below is unchanged and still pinned here.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const engine = require('../src/engine');

/* ---------------- engine: checkpoint semantics ---------------- */

const JAN = (d) => `2026-01-${String(d).padStart(2, '0')}`;
function janWalk(checkpoints) {
  return engine.projectDaily({
    startingBalance: 1000,
    startDate: JAN(1),
    days: 7,
    bills: [
      { id: 1, name: 'Early bill', amount: 100, kind: 'bill', frequency: 'once', anchor_date: JAN(3) },
      { id: 2, name: 'Match-day bill', amount: 200, kind: 'bill', frequency: 'once', anchor_date: JAN(5) },
      { id: 3, name: 'Later income', amount: 50, kind: 'income', frequency: 'once', anchor_date: JAN(6) },
    ],
    checkpoints,
  });
}

test('engine: a checkpoint sets its day, absorbs its flows, and re-bases what follows', () => {
  const { rows } = janWalk([{ date: JAN(5), balance: 5000, residue: 12 }]);
  const byDate = new Map(rows.map((r) => [r.date, r]));
  assert.equal(byDate.get(JAN(3)).balance, 900); // before: counted as always
  assert.equal(byDate.get(JAN(5)).balance, 5000); // the day's own $200 bill is inside it, not added
  assert.equal(byDate.get(JAN(6)).balance, 5050); // after: counts forward from the checkpoint
  assert.deepEqual(byDate.get(JAN(5)).checkpoint, { balance: 5000, residue: 12 });
  assert.equal(byDate.get(JAN(3)).checkpoint, undefined);
});

test('engine: days before a checkpoint are identical to the no-checkpoint walk', () => {
  const plain = janWalk(null).rows;
  const matched = janWalk([{ date: JAN(5), balance: 5000, residue: 0 }]).rows;
  for (let i = 0; i < 4; i++) assert.deepEqual(matched[i], plain[i]);
  // And without the param at all, no row grows a checkpoint field.
  for (const r of plain) assert.equal('checkpoint' in r, false);
});

test('engine: multiple checkpoints each re-base in turn', () => {
  const { rows } = janWalk([
    { date: JAN(5), balance: 5000, residue: 0 },
    { date: JAN(7), balance: 42, residue: -3 },
  ]);
  const byDate = new Map(rows.map((r) => [r.date, r]));
  assert.equal(byDate.get(JAN(6)).balance, 5050);
  assert.equal(byDate.get(JAN(7)).balance, 42);
  assert.deepEqual(byDate.get(JAN(7)).checkpoint, { balance: 42, residue: -3 });
});
