'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateOccurrences, projectDaily } = require('../src/engine');

const bill = (over) => ({
  name: 'Test',
  amount: 100,
  kind: 'bill',
  frequency: 'monthly',
  anchor_date: '2026-01-15',
  end_date: null,
  active: true,
  ...over,
});

test('forward from anchor: no occurrences before the anchor', () => {
  const occ = generateOccurrences(bill({ frequency: 'weekly' }), '2025-01-01', '2026-03-01');
  assert.equal(occ[0], '2026-01-15');
  assert.ok(occ.every((d) => d >= '2026-01-15'));
});

test('window starting before anchor still starts at anchor', () => {
  const occ = generateOccurrences(
    bill({ frequency: 'biweekly', anchor_date: '2026-02-10' }),
    '2026-01-01',
    '2026-03-31'
  );
  assert.deepEqual(occ, ['2026-02-10', '2026-02-24', '2026-03-10', '2026-03-24']);
});

test('biweekly spacing is exactly 14 days', () => {
  const occ = generateOccurrences(
    bill({ frequency: 'biweekly', anchor_date: '2026-01-02' }),
    '2026-01-01',
    '2026-02-28'
  );
  assert.deepEqual(occ, ['2026-01-02', '2026-01-16', '2026-01-30', '2026-02-13', '2026-02-27']);
});

test('monthly clamp: Jan 31 -> Feb 28 -> Mar 31 (no drift)', () => {
  const occ = generateOccurrences(
    bill({ frequency: 'monthly', anchor_date: '2026-01-31' }),
    '2026-01-01',
    '2026-05-31'
  );
  assert.deepEqual(occ, ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31']);
});

test('monthly clamp in a leap year: Jan 31 -> Feb 29', () => {
  const occ = generateOccurrences(
    bill({ frequency: 'monthly', anchor_date: '2028-01-31' }),
    '2028-01-01',
    '2028-03-31'
  );
  assert.deepEqual(occ, ['2028-01-31', '2028-02-29', '2028-03-31']);
});

test('quarterly and annual step from the anchor', () => {
  assert.deepEqual(
    generateOccurrences(bill({ frequency: 'quarterly', anchor_date: '2026-01-15' }), '2026-01-01', '2026-12-31'),
    ['2026-01-15', '2026-04-15', '2026-07-15', '2026-10-15']
  );
  assert.deepEqual(
    generateOccurrences(bill({ frequency: 'annual', anchor_date: '2026-06-01' }), '2026-01-01', '2028-12-31'),
    ['2026-06-01', '2027-06-01', '2028-06-01']
  );
});

test('once fires only on the anchor', () => {
  assert.deepEqual(
    generateOccurrences(bill({ frequency: 'once', anchor_date: '2026-03-03' }), '2026-01-01', '2026-12-31'),
    ['2026-03-03']
  );
});

test('end_date is respected', () => {
  assert.deepEqual(
    generateOccurrences(
      bill({ frequency: 'weekly', anchor_date: '2026-01-01', end_date: '2026-01-20' }),
      '2026-01-01',
      '2026-12-31'
    ),
    ['2026-01-01', '2026-01-08', '2026-01-15']
  );
});

test('a bill that exists counts — there is no off state (round 34)', () => {
  // The on/off flag was removed: the engine ignores any stale
  // `active` value a caller still carries, so a formerly-off bill
  // generates its full series.
  const expected = generateOccurrences(bill({}), '2026-01-01', '2026-12-31');
  assert.equal(expected.length, 12);
  assert.deepEqual(generateOccurrences(bill({ active: false }), '2026-01-01', '2026-12-31'), expected);
  assert.deepEqual(generateOccurrences(bill({ active: 0 }), '2026-01-01', '2026-12-31'), expected);
});

test('projection: balances, signs, and ad-hoc application', () => {
  const bills = [
    bill({ name: 'Paycheck', amount: 1000, kind: 'income', frequency: 'biweekly', anchor_date: '2026-01-02' }),
    bill({ name: 'Rent', amount: 400, kind: 'bill', frequency: 'monthly', anchor_date: '2026-01-05' }),
  ];
  const adhoc = [
    { date: '2026-01-03', description: 'Groceries run', amount: -50 }, // money out
    { date: '2026-01-04', description: 'Refund', amount: 25 }, // money in
  ];
  const { rows, summary } = projectDaily({
    startingBalance: 500,
    startDate: '2026-01-01',
    days: 10,
    bills,
    adhoc,
  });
  // Jan 1: nothing -> 500. Jan 2: +1000 -> 1500. Jan 3: -50 -> 1450.
  // Jan 4: +25 -> 1475. Jan 5: -400 -> 1075.
  assert.equal(summary.balanceOn('2026-01-01'), 500);
  assert.equal(summary.balanceOn('2026-01-02'), 1500);
  assert.equal(summary.balanceOn('2026-01-03'), 1450);
  assert.equal(summary.balanceOn('2026-01-04'), 1475);
  assert.equal(summary.balanceOn('2026-01-05'), 1075);
  assert.equal(summary.balanceOn('2026-01-10'), 1075);
  const jan3 = rows.find((r) => r.date === '2026-01-03');
  assert.equal(jan3.adhocNet, -50);
  assert.equal(jan3.billsOut, 0);
  const jan2 = rows.find((r) => r.date === '2026-01-02');
  assert.equal(jan2.incomeIn, 1000);
});

test('low point is the minimum before the next payday', () => {
  const bills = [
    bill({ name: 'Paycheck', amount: 1000, kind: 'income', frequency: 'biweekly', anchor_date: '2026-01-09' }),
    bill({ name: 'Big bill', amount: 700, kind: 'bill', frequency: 'once', anchor_date: '2026-01-06' }),
    bill({ name: 'Bigger bill', amount: 900, kind: 'bill', frequency: 'once', anchor_date: '2026-01-12' }),
  ];
  const { summary } = projectDaily({
    startingBalance: 800,
    startDate: '2026-01-01',
    days: 14,
    bills,
    adhoc: [],
  });
  // Before payday (Jan 9): Jan 6 dips to 100. After payday the Jan 12 bill
  // takes it to 200 — lower than 100? No: 100 + 1000 - 900 = 200 > 100.
  // Low point before next payday must be Jan 6 at 100.
  assert.deepEqual(summary.lowPoint, { date: '2026-01-06', amount: 100 });
});

test('dueNext7Days lists bills and income in the first week only', () => {
  const bills = [
    bill({ name: 'Soon', amount: 10, kind: 'bill', frequency: 'once', anchor_date: '2026-01-07' }),
    bill({ name: 'Later', amount: 20, kind: 'bill', frequency: 'once', anchor_date: '2026-01-08' }),
    bill({ name: 'Pay', amount: 30, kind: 'income', frequency: 'once', anchor_date: '2026-01-03' }),
  ];
  const { summary } = projectDaily({
    startingBalance: 0,
    startDate: '2026-01-01',
    days: 30,
    bills,
    adhoc: [],
  });
  const names = summary.dueNext7Days.map((d) => d.name).sort();
  assert.deepEqual(names, ['Pay', 'Soon']);
});
