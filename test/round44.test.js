'use strict';

/* Round 44: custom repeat — "Every N days/weeks/months/years" —
   plus the conversion of Daniel's Seresto (every 8 months) and
   CC (Wesley) (every 6 months) from spelled-out one-offs into
   single recurring bills. Design: ONE generalized interval rule
   under the presets (weekly = every 1 week, quarterly = every
   3 months); presets keep their stored value and meaning, custom
   bills store interval_count / interval_unit. Pins:
     - every-N-months clamping at N=6 and N=8 (from the anchor, no
       drift — the Seresto and Wesley occurrence lists verbatim);
     - every-N-weeks / N-days / N-years stepping (incl. a Feb 29
       anchor at N=2 years);
     - preset equivalence: custom 3 months == quarterly, custom
       2 weeks == biweekly, custom 1 year == annual;
     - invalid custom intervals generate nothing;
     - end dates respected; payday timing + one-time overrides
       still apply on top of a custom series;
     - the API stores/validates custom bills in plain words and
       round-trips preset <-> custom;
     - the export labels a custom bill truthfully and its Daily
       Flow formulas carry the custom tests;
     - the shell carries the Custom… choice (form + cards) and
       bumped to v39. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round44-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round44', 'test', 'hash', 'secret'].join('-');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '100';

const engine = require('../src/engine');
const { buildExportWorkbook } = require('../src/export');
const { app } = require('../src/server');
const ExcelJS = require('exceljs');

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function req(method, p, { body, cookie, csrf, household } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (household) headers['X-Household'] = String(household);
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, headers: res.headers };
}

async function signIn(email) {
  const r = await req('POST', '/api/auth/mock-login', { body: { email } });
  assert.ok(r.status === 200 || r.status === 201, `mock-login ${email}: ${r.status}`);
  const cookie = r.headers.getSetCookie().find((c) => c.startsWith('mc_session=')).split(';')[0];
  return { cookie, csrf: r.json.csrfToken, id: r.json.user.id, email };
}

const bill = (over = {}) => ({
  name: 'Test', amount: 10, kind: 'bill', frequency: 'monthly',
  anchor_date: '2026-01-15', end_date: null, ...over,
});
const custom = (count, unit, over = {}) =>
  bill({ frequency: 'custom', interval_count: count, interval_unit: unit, ...over });

/* ------------------------------ engine ------------------------------ */

test('engine: every 8 months — the Seresto series, verbatim', () => {
  const occ = engine.generateOccurrences(
    custom(8, 'months', { anchor_date: '2026-12-18' }), '2026-01-01', '2029-06-30');
  assert.deepEqual(occ, ['2026-12-18', '2027-08-18', '2028-04-18', '2028-12-18']);
});

test('engine: every 6 months steps from the anchor (the Wesley shape)', () => {
  // Anchored on the annual bill's first date (Jan 10), the series
  // steps Jan 10 -> Jul 10 -> Jan 10. (The once-bill it replaces
  // sat on Jul 1; a true every-6-months series from Jan 10 lands
  // on Jul 10 — see the round-44 report.)
  const occ = engine.generateOccurrences(
    custom(6, 'months', { anchor_date: '2027-01-10' }), '2026-01-01', '2028-12-31');
  assert.deepEqual(occ, ['2027-01-10', '2027-07-10', '2028-01-10', '2028-07-10']);
});

test('engine: N-month clamping never drifts (N=6 from Aug 31)', () => {
  const occ = engine.generateOccurrences(
    custom(6, 'months', { anchor_date: '2026-08-31' }), '2026-01-01', '2028-12-31');
  assert.deepEqual(occ, ['2026-08-31', '2027-02-28', '2027-08-31', '2028-02-29', '2028-08-31']);
});

test('engine: N-week and N-day stepping from the anchor', () => {
  assert.deepEqual(
    engine.generateOccurrences(custom(3, 'weeks', { anchor_date: '2026-01-02' }), '2026-01-01', '2026-03-31'),
    ['2026-01-02', '2026-01-23', '2026-02-13', '2026-03-06', '2026-03-27']);
  assert.deepEqual(
    engine.generateOccurrences(custom(10, 'days', { anchor_date: '2026-01-01' }), '2026-01-01', '2026-02-15'),
    ['2026-01-01', '2026-01-11', '2026-01-21', '2026-01-31', '2026-02-10']);
  // A window opening mid-series still steps from the anchor.
  assert.deepEqual(
    engine.generateOccurrences(custom(10, 'days', { anchor_date: '2026-01-01' }), '2026-01-15', '2026-02-15'),
    ['2026-01-21', '2026-01-31', '2026-02-10']);
});

test('engine: N-year stepping clamps Feb 29 from the anchor (N=2)', () => {
  const occ = engine.generateOccurrences(
    custom(2, 'years', { anchor_date: '2028-02-29' }), '2028-01-01', '2033-12-31');
  assert.deepEqual(occ, ['2028-02-29', '2030-02-28', '2032-02-29']);
});

test('engine: preset equivalence — custom shortcuts match the presets', () => {
  const from = '2026-01-01';
  const to = '2028-12-31';
  const pairs = [
    [custom(3, 'months', { anchor_date: '2026-01-31' }), bill({ frequency: 'quarterly', anchor_date: '2026-01-31' })],
    [custom(2, 'weeks', { anchor_date: '2026-01-02' }), bill({ frequency: 'biweekly', anchor_date: '2026-01-02' })],
    [custom(1, 'weeks', { anchor_date: '2026-01-02' }), bill({ frequency: 'weekly', anchor_date: '2026-01-02' })],
    [custom(1, 'months', { anchor_date: '2026-01-31' }), bill({ frequency: 'monthly', anchor_date: '2026-01-31' })],
    [custom(1, 'years', { anchor_date: '2028-02-29' }), bill({ frequency: 'annual', anchor_date: '2028-02-29' })],
  ];
  for (const [c, p] of pairs) {
    assert.deepEqual(engine.generateOccurrences(c, from, to), engine.generateOccurrences(p, from, to),
      `${c.interval_count} ${c.interval_unit} == ${p.frequency}`);
  }
});

test('engine: an unusable custom interval generates nothing', () => {
  const bad = [
    custom(0, 'months'), custom(-1, 'months'), custom(2.5, 'months'),
    custom(8, 'fortnights'), custom(null, 'months'), custom(8, null),
    custom(367, 'days'), custom(261, 'weeks'), custom(241, 'months'), custom(101, 'years'),
  ];
  for (const b of bad) {
    assert.deepEqual(engine.generateOccurrences(b, '2026-01-01', '2028-12-31'), [],
      `${b.interval_count} ${b.interval_unit}`);
    assert.equal(engine.validInterval(Number(b.interval_count), b.interval_unit), false);
  }
  assert.equal(engine.validInterval(366, 'days'), true);
  assert.equal(engine.validInterval(240, 'months'), true);
});

test('engine: end date still caps a custom series', () => {
  const occ = engine.generateOccurrences(
    custom(8, 'months', { anchor_date: '2026-12-18', end_date: '2027-12-31' }), '2026-01-01', '2029-12-31');
  assert.deepEqual(occ, ['2026-12-18', '2027-08-18']);
});

test('engine: intervalSpec and frequencyLabel speak plainly', () => {
  assert.deepEqual(engine.intervalSpec(bill({ frequency: 'quarterly' })), { count: 3, unit: 'months' });
  assert.deepEqual(engine.intervalSpec(bill({ frequency: 'annual' })), { count: 1, unit: 'years' });
  assert.equal(engine.intervalSpec(bill({ frequency: 'once' })), null);
  assert.deepEqual(engine.intervalSpec(custom(8, 'months')), { count: 8, unit: 'months' });
  assert.equal(engine.frequencyLabel(custom(8, 'months')), 'Every 8 months');
  assert.equal(engine.frequencyLabel(custom(1, 'months')), 'Every month');
  assert.equal(engine.frequencyLabel(custom(1, 'days')), 'Every day');
  assert.equal(engine.frequencyLabel(custom(2, 'years')), 'Every 2 years');
  assert.equal(engine.frequencyLabel(bill({ frequency: 'quarterly' })), 'Every 3 months');
  assert.equal(engine.frequencyLabel(bill({ frequency: 'annual' })), 'Yearly');
});

test('engine: payday timing and overrides still apply on a custom series', () => {
  const paycheck = {
    id: 1, name: 'Paycheck', amount: 1000, kind: 'income', frequency: 'biweekly',
    anchor_date: '2026-12-18', end_date: null,
  };
  const seresto = {
    id: 2, name: 'Seresto', amount: 64.70, kind: 'bill', frequency: 'custom',
    interval_count: 8, interval_unit: 'months', anchor_date: '2026-12-27', end_date: null,
    payday_timing: 2,
  };
  // Floor rule: the Dec 27 occurrence lands on the Dec 18 payday.
  const { rows } = engine.projectDaily({
    startingBalance: 0, startDate: '2026-12-17', days: 40, bills: [paycheck, seresto],
  });
  const on18 = rows.find((r) => r.date === '2026-12-18');
  assert.ok(on18.due.some((d) => d.billId === 2 && d.paydayShifted), 'custom occurrence shifted to the payday');
  // A one-time change on its own date wins over the shift.
  const overrides = new Map([['2|2026-12-27', { amount: 50, skipped: false }]]);
  const again = engine.projectDaily({
    startingBalance: 0, startDate: '2026-12-17', days: 40, bills: [paycheck, seresto], overrides,
  }).rows;
  const on27 = again.find((r) => r.date === '2026-12-27');
  assert.ok(on27.due.some((d) => d.billId === 2 && d.amount === 50 && d.overridden), 'override stays on its own date');
});

/* -------------------------------- API -------------------------------- */

test('api: a custom bill is created with its count and unit', async () => {
  const who = await signIn('r44-create@example.com');
  const r = await req('POST', '/api/bills', {
    cookie: who.cookie, csrf: who.csrf,
    body: {
      name: 'Seresto', amount: 64.70, kind: 'bill', frequency: 'custom',
      interval_count: 8, interval_unit: 'months', anchor_date: '2026-12-18',
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.bill.frequency, 'custom');
  assert.equal(r.json.bill.interval_count, 8);
  assert.equal(r.json.bill.interval_unit, 'months');
});

test('api: a preset bill stores no interval (its meaning is untouched)', async () => {
  const who = await signIn('r44-preset@example.com');
  const r = await req('POST', '/api/bills', {
    cookie: who.cookie, csrf: who.csrf,
    body: {
      name: 'Rent', amount: 100, kind: 'bill', frequency: 'monthly',
      interval_count: 8, interval_unit: 'months', anchor_date: '2026-12-01',
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.bill.interval_count, null);
  assert.equal(r.json.bill.interval_unit, null);
});

test('api: unusable custom intervals are refused in plain words', async () => {
  const who = await signIn('r44-invalid@example.com');
  const base = { name: 'X', amount: 10, kind: 'bill', frequency: 'custom', anchor_date: '2026-12-01' };
  const cases = [
    [{ interval_count: 0, interval_unit: 'months' }, 'Type a whole number for how often — 1 or more, like 8.'],
    [{ interval_count: 2.5, interval_unit: 'months' }, 'Type a whole number for how often — 1 or more, like 8.'],
    [{ interval_count: 8, interval_unit: 'fortnights' }, 'Pick days, weeks, months or years.'],
    [{ interval_count: 241, interval_unit: 'months' }, "That's a very long time between repeats — the most is 240 months."],
    [{ interval_count: 367, interval_unit: 'days' }, "That's a very long time between repeats — the most is 366 days."],
  ];
  for (const [extra, message] of cases) {
    const r = await req('POST', '/api/bills', { cookie: who.cookie, csrf: who.csrf, body: { ...base, ...extra } });
    assert.equal(r.status, 400, JSON.stringify(extra));
    assert.equal(r.json.message, message);
  }
});

test('api: preset <-> custom round-trips through PUT', async () => {
  const who = await signIn('r44-roundtrip@example.com');
  const made = await req('POST', '/api/bills', {
    cookie: who.cookie, csrf: who.csrf,
    body: { name: 'Collar', amount: 64.70, kind: 'bill', frequency: 'once', anchor_date: '2026-12-18' },
  });
  const id = made.json.bill.id;
  const toCustom = await req('PUT', `/api/bills/${id}`, {
    cookie: who.cookie, csrf: who.csrf,
    body: {
      name: 'Collar', amount: 64.70, kind: 'bill', frequency: 'custom',
      interval_count: 8, interval_unit: 'months', anchor_date: '2026-12-18',
    },
  });
  assert.equal(toCustom.status, 200, JSON.stringify(toCustom.json));
  assert.equal(toCustom.json.bill.interval_count, 8);
  const back = await req('PUT', `/api/bills/${id}`, {
    cookie: who.cookie, csrf: who.csrf,
    body: {
      name: 'Collar', amount: 64.70, kind: 'bill', frequency: 'custom',
      interval_count: 8, interval_unit: 'months', anchor_date: '2026-12-18',
    },
  });
  assert.equal(back.json.bill.frequency, 'custom', 'a full-payload PUT keeps the custom interval');
  const toPreset = await req('PUT', `/api/bills/${id}`, {
    cookie: who.cookie, csrf: who.csrf,
    body: { name: 'Collar', amount: 64.70, kind: 'bill', frequency: 'monthly', anchor_date: '2026-12-18' },
  });
  assert.equal(toPreset.json.bill.frequency, 'monthly');
  assert.equal(toPreset.json.bill.interval_count, null, 'back to a preset clears the interval');
});

/* --------------------------- archive (part 4) --------------------------- */

test('engine: archiving keeps the past to the cent and stops the future', () => {
  const base = bill({ frequency: 'monthly', anchor_date: '2026-01-15', amount: 100 });
  const archived = { ...base, archivedRanges: [{ from: '2026-03-10', to: null }] };
  // Occurrences: Jan/Feb survive; the Mar 15 one is on/after the
  // archive day and never happens; the past is identical.
  assert.deepEqual(
    engine.generateOccurrences(archived, '2026-01-01', '2026-06-30'),
    ['2026-01-15', '2026-02-15']);
  assert.deepEqual(
    engine.generateOccurrences(archived, '2026-01-01', '2026-03-09'),
    engine.generateOccurrences(base, '2026-01-01', '2026-03-09'),
    'everything before the archive day is untouched');
  // Balances: identical before the archive day, frozen after it.
  const walk = (b) => engine.projectDaily({
    startingBalance: 1000, startDate: '2026-01-01', days: 181, bills: [{ id: 7, ...b }],
  }).rows;
  const a = walk(archived);
  const p = walk(base);
  for (const row of a) {
    if (row.date < '2026-03-10') {
      const twin = p.find((r) => r.date === row.date);
      assert.equal(row.balance, twin.balance, `past balance on ${row.date}`);
    }
  }
  assert.equal(a.find((r) => r.date === '2026-06-29').balance, 800, 'two $100 charges, then nothing');
  // An occurrence ON the archive day itself is already stopped.
  const onDay = { ...base, archivedRanges: [{ from: '2026-03-15', to: null }] };
  assert.deepEqual(
    engine.generateOccurrences(onDay, '2026-03-01', '2026-04-30'), []);
});

test('engine: restoring resumes from the restore day; the gap stays uncounted', () => {
  const restored = bill({
    frequency: 'monthly', anchor_date: '2026-01-15',
    archivedRanges: [{ from: '2026-03-10', to: '2026-05-01' }],
  });
  // Mar 15 and Apr 15 fall in the filed-away gap — gone for good.
  // May 15 is after the restore day and counts again.
  assert.deepEqual(
    engine.generateOccurrences(restored, '2026-01-01', '2026-07-31'),
    ['2026-01-15', '2026-02-15', '2026-05-15', '2026-06-15', '2026-07-15']);
  // An occurrence ON the restore day counts (resumes that day).
  const onDay = bill({
    frequency: 'monthly', anchor_date: '2026-01-15',
    archivedRanges: [{ from: '2026-03-10', to: '2026-05-15' }],
  });
  assert.ok(engine.generateOccurrences(onDay, '2026-05-01', '2026-05-31').includes('2026-05-15'));
  // Two spans (filed away twice) both hold.
  const twice = bill({
    frequency: 'monthly', anchor_date: '2026-01-15',
    archivedRanges: [{ from: '2026-02-01', to: '2026-03-01' }, { from: '2026-05-10', to: null }],
  });
  assert.deepEqual(
    engine.generateOccurrences(twice, '2026-01-01', '2026-08-31'),
    ['2026-01-15', '2026-03-15', '2026-04-15']);
});

test('api: archive stops the future in the projection; restore resumes it', async () => {
  const who = await signIn('r44-archive@example.com');
  const today = engine.todayISO();
  await req('PUT', '/api/settings', {
    cookie: who.cookie, csrf: who.csrf,
    body: { manualStartBalance: 10000, manualStartDate: '2026-10-01' },
  });
  const made = await req('POST', '/api/bills', {
    cookie: who.cookie, csrf: who.csrf,
    body: { name: 'Old sub', amount: 100, kind: 'bill', frequency: 'monthly', anchor_date: '2026-10-15' },
  });
  const id = made.json.bill.id;
  const dueDates = async () => {
    const r = await req('GET', '/api/projection?days=120', { cookie: who.cookie });
    return r.json.rows.flatMap((row) => row.due.filter((d) => d.billId === id).map(() => row.date));
  };
  const before = await dueDates();
  assert.ok(before.includes('2026-12-15'), 'past occurrence present before archiving');
  assert.ok(before.some((d) => d > today), 'future occurrences present before archiving');

  const arch = await req('POST', `/api/bills/${id}/archive`, { cookie: who.cookie, csrf: who.csrf });
  assert.equal(arch.status, 200, JSON.stringify(arch.json));
  assert.equal(arch.json.bill.archived_at, today, 'the archive day is today');
  assert.deepEqual(arch.json.bill.archivedRanges, [{ from: today, to: null }]);

  const after = await dueDates();
  assert.deepEqual(after, before.filter((d) => d < today), 'past identical, future gone');

  const again = await req('POST', `/api/bills/${id}/archive`, { cookie: who.cookie, csrf: who.csrf });
  assert.equal(again.status, 200, 'archiving twice is a no-op, not an error');
  assert.deepEqual(again.json.bill.archivedRanges, [{ from: today, to: null }], 'still one span');

  const back = await req('POST', `/api/bills/${id}/restore`, { cookie: who.cookie, csrf: who.csrf });
  assert.equal(back.status, 200);
  assert.equal(back.json.bill.archived_at, null);
  assert.deepEqual(back.json.bill.archivedRanges, [{ from: today, to: today }], 'the span closed today');
  const resumed = await dueDates();
  assert.deepEqual(resumed, before, 'a same-day restore resumes the whole schedule');

  const missing = await req('POST', '/api/bills/999999/archive', { cookie: who.cookie, csrf: who.csrf });
  assert.equal(missing.status, 404);
});

test('api: a read buddy can look at archived bills but cannot file or restore', async () => {
  const owner = await signIn('r44-arch-owner@example.com');
  const made = await req('POST', '/api/bills', {
    cookie: owner.cookie, csrf: owner.csrf,
    body: { name: 'Shared bill', amount: 10, kind: 'bill', frequency: 'monthly', anchor_date: '2026-12-01' },
  });
  const id = made.json.bill.id;
  await req('POST', '/api/buddies', {
    cookie: owner.cookie, csrf: owner.csrf, body: { email: 'r44-arch-reader@example.com', role: 'read' },
  });
  await req('POST', '/api/buddies', {
    cookie: owner.cookie, csrf: owner.csrf, body: { email: 'r44-arch-editor@example.com', role: 'edit' },
  });
  const reader = await signIn('r44-arch-reader@example.com');
  const look = await req('GET', '/api/bills', { cookie: reader.cookie, household: owner.id });
  assert.equal(look.status, 200, 'the read buddy can look');
  const noArchive = await req('POST', `/api/bills/${id}/archive`, {
    cookie: reader.cookie, csrf: reader.csrf, household: owner.id,
  });
  assert.equal(noArchive.status, 403, 'a read buddy cannot file a bill away');
  const editor = await signIn('r44-arch-editor@example.com');
  const yesArchive = await req('POST', `/api/bills/${id}/archive`, {
    cookie: editor.cookie, csrf: editor.csrf, household: owner.id,
  });
  assert.equal(yesArchive.status, 200, 'an edit buddy can');
  const noRestore = await req('POST', `/api/bills/${id}/restore`, {
    cookie: reader.cookie, csrf: reader.csrf, household: owner.id,
  });
  assert.equal(noRestore.status, 403, 'a read buddy cannot restore either');
});

test('push: a filed-away pay-it-myself bill never alerts', async () => {
  const who = await signIn('r44-push@example.com');
  const today = engine.todayISO();
  const made = await req('POST', '/api/bills', {
    cookie: who.cookie, csrf: who.csrf,
    body: {
      name: 'Due today', amount: 25, kind: 'bill', frequency: 'once',
      anchor_date: today, pay_self: true,
    },
  });
  const id = made.json.bill.id;
  const push = require('../src/push');
  const sent = [];
  const fakeSend = async (userId, payload) => { sent.push(payload); return true; };
  const first = await push.runPushAlertCheck({ today, sendPush: fakeSend });
  assert.ok(first.sent >= 1 && sent.some((p) => p.body.includes('Due today')), 'it alerts while active');
  await req('POST', `/api/bills/${id}/archive`, { cookie: who.cookie, csrf: who.csrf });
  // A fresh bill archived before its due day: no alert at all.
  const made2 = await req('POST', '/api/bills', {
    cookie: who.cookie, csrf: who.csrf,
    body: {
      name: 'Filed before due', amount: 25, kind: 'bill', frequency: 'once',
      anchor_date: today, pay_self: true,
    },
  });
  await req('POST', `/api/bills/${made2.json.bill.id}/archive`, { cookie: who.cookie, csrf: who.csrf });
  sent.length = 0;
  const second = await push.runPushAlertCheck({ today, sendPush: fakeSend });
  assert.equal(second.sent, 0, 'nothing sends after filing away');
  assert.equal(sent.length, 0);
});

test('export: an archived bill is marked, stops at its day, and the gap is disclosed', async () => {
  const today = engine.todayISO();
  const buffer = await buildExportWorkbook({
    bills: [
      {
        id: 1, name: 'Old sub', amount: 100, kind: 'bill', frequency: 'monthly',
        anchor_date: '2026-10-15', end_date: null, category: null, payday_timing: 0, pay_self: 0,
        archived_at: '2026-12-18', archivedRanges: [{ from: '2026-12-18', to: null }],
      },
      {
        id: 2, name: 'Boomerang', amount: 40, kind: 'bill', frequency: 'monthly',
        anchor_date: '2026-10-05', end_date: null, category: null, payday_timing: 0, pay_self: 0,
        archived_at: null, archivedRanges: [{ from: '2026-11-01', to: '2026-12-01' }],
      },
    ],
    adhoc: [],
    overrides: [],
    start: { source: 'manual', startingBalance: 1000, startDate: today },
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const billsSheet = wb.getWorksheet('Bills');
  assert.equal(billsSheet.getRow(2).getCell(14).value instanceof Date, true, 'the filed-away date is on the row');
  assert.equal(billsSheet.getRow(3).getCell(14).value, null, 'an active (restored) bill has no filed-away date');
  const flow = wb.getWorksheet('Daily Flow');
  const formula = String(flow.getRow(2).getCell(2).value && flow.getRow(2).getCell(2).value.formula || '');
  assert.ok(formula.includes('Bills!$N$'), 'Daily Flow stops a bill at its filed-away date');
  const summary = wb.getWorksheet('Summary');
  let noteFound = false;
  summary.eachRow((row) => {
    row.eachCell((c) => { if (String(c.value || '').includes('filed away and later brought back')) noteFound = true; });
  });
  assert.ok(noteFound, 'the restore gap is disclosed on the Summary');
});

/* ------------------------------- export ------------------------------- */

test('export: a custom bill is labelled truthfully and its formulas test for it', async () => {
  const today = engine.todayISO();
  const buffer = await buildExportWorkbook({
    bills: [
      { id: 1, name: 'Seresto', amount: 64.70, kind: 'bill', frequency: 'custom', interval_count: 8, interval_unit: 'months', anchor_date: '2026-12-18', end_date: null, category: 'Pets', payday_timing: 0, pay_self: 0 },
      { id: 2, name: 'Rent', amount: 100, kind: 'bill', frequency: 'monthly', anchor_date: today, end_date: null, category: null, payday_timing: 0, pay_self: 0 },
    ],
    adhoc: [],
    overrides: [],
    start: { source: 'manual', startingBalance: 1000, startDate: today },
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const bills = wb.getWorksheet('Bills');
  assert.equal(bills.getRow(2).getCell(5).value, 'Every 8 months', 'How often tells the truth');
  assert.equal(bills.getRow(2).getCell(9).value, 'custom', 'Key carries the custom frequency');
  assert.equal(bills.getRow(2).getCell(12).value, 8, 'repeat count column');
  assert.equal(bills.getRow(2).getCell(13).value, 'months', 'repeat unit column');
  assert.equal(bills.getRow(3).getCell(5).value, 'Every month');
  assert.equal(bills.getRow(3).getCell(12).value, 1, 'a preset carries its equivalent count');
  assert.equal(bills.getRow(3).getCell(13).value, 'months');
  const flow = wb.getWorksheet('Daily Flow');
  const formula = String(flow.getRow(2).getCell(2).value && flow.getRow(2).getCell(2).value.formula || '');
  assert.ok(formula.includes('"custom"'), 'Daily Flow tests for custom rows');
  assert.ok(formula.includes('"months"') && formula.includes('"years"'), 'and for the month/year units');
});

/* -------------------------------- shell -------------------------------- */

test('shell: the form and the cards carry the Custom… choice', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
  assert.ok(html.includes('<option value="custom">Custom…</option>'), 'form offers Custom…');
  assert.ok(html.includes('id="billCustom"'), 'form has the custom fields block');
  assert.ok(html.includes('id="billEveryN"') && html.includes('id="billEveryUnit"'), 'form has the Every N/unit fields');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.ok(js.includes("['custom', 'Custom…']"), 'cards offer Custom…');
  assert.ok(js.includes('freq, everyN, everyUnit'), 'read buddies get the custom fields disabled too');
  assert.ok(js.includes('interval_count: freq.value === \'custom\''), 'card saves the interval');
  assert.ok(js.includes('interval_count: b.interval_count ?? null'), 'occurrence editor PUT carries the interval through');
  assert.ok(js.includes('customFreqLabel'), 'cards compose the "Every 8 months" label');
  // Archive (part 4): the section, the confirm wording, both calls.
  assert.ok(html.includes('id="archivedWrap"') && html.includes('id="archivedToggle"'), 'the bills view carries the Archived section');
  assert.ok(js.includes('It stops counting from today, but everything it already did stays on your road.'), 'the Archive confirm uses the plain wording');
  assert.ok(js.includes('/archive`') || js.includes("/archive'") || js.includes('/archive",') || js.includes('${b.id}/archive'), 'cards call the archive endpoint');
  assert.ok(js.includes('${b.id}/restore'), 'archived cards call the restore endpoint');
  assert.ok(js.includes('Filed away on'), 'archived cards say when they were filed away');
  const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v38 -> v39 (round 44) -> v40 (round 45) -> v41 (round 46) -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
