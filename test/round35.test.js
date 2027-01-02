'use strict';

/* Round 35: the third payday-timing choice — "On the payday before
   it's due" (payday_timing = 2, the floor rule) — added so Daniel's
   app can place Flexible bills exactly the way the Our Budget
   spreadsheet does: on the payday that OPENS the pay period (the
   latest payday on or before the due date). Mode 1 (closest payday)
   is unchanged and stays available to everyone. Pins:
     - floor placement (RG&E shape: due Dec 27 -> Dec 18, where
       closest gives Jan 1);
     - a due date that IS a payday stays put;
     - a due date before the first known payday falls back to its
       own date (the flagged fallback choice);
     - paydayOnOrBefore unit edges (exact / between / before-all /
       empty list);
     - a one-time change still wins over the floor shift;
     - the API round-trips 2 (and a legacy boolean true still means
       1, a plain 0 still means 0);
     - the export's "Lands on" column names the floor rule;
     - the shell carries the third choice (its v30 pin moved
       forward with round 36's bump to v31). */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round35-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round35', 'test', 'hash', 'secret'].join('-');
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

async function req(method, p, { body, cookie, csrf } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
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

/* ------------------------- engine: the floor ------------------------- */

const paycheck = (over = {}) => ({
  id: 1, name: 'Paycheck', amount: 4268.60, kind: 'income', frequency: 'biweekly',
  anchor_date: '2026-12-18', end_date: null, ...over,
});
const dueOn = (rows, date, billId) => {
  const row = rows.find((r) => r.date === date);
  return row ? row.due.find((d) => d.billId === billId) : undefined;
};

test('engine: paydayOnOrBefore picks the payday that opens the pay period', () => {
  const paydays = ['2026-12-18', '2027-01-01', '2027-01-15', '2027-01-29'];
  assert.equal(engine.paydayOnOrBefore('2026-12-27', paydays), '2026-12-18', 'between paydays -> the earlier one');
  assert.equal(engine.paydayOnOrBefore('2027-01-01', paydays), '2027-01-01', 'a payday returns itself');
  assert.equal(engine.paydayOnOrBefore('2026-12-17', paydays), null, 'before the first payday -> null');
  assert.equal(engine.paydayOnOrBefore('2027-03-01', paydays), '2027-01-29', 'after the last -> the last');
  assert.equal(engine.paydayOnOrBefore('2026-12-27', []), null, 'no paydays -> null');
  assert.equal(engine.paydayOnOrBefore('2026-12-27', null), null, 'null list -> null');
});

test('engine: floor rule lands RG&E on Dec 18 — closest still lands it on Jan 1', () => {
  const rge = (mode) => ({
    id: 2, name: 'RG&E Budget Billing', amount: 395, kind: 'bill', frequency: 'monthly',
    anchor_date: '2026-12-27', end_date: null, payday_timing: mode,
  });
  const floor = engine.projectDaily({
    startingBalance: 0, startDate: '2026-12-17', days: 70, bills: [paycheck(), rge(2)],
  }).rows;
  const first = dueOn(floor, '2026-12-18', 2);
  assert.ok(first, 'floor: lands on the Dec 18 payday (the workbook placement)');
  assert.equal(first.paydayShifted, true);
  assert.equal(first.seriesDate, '2026-12-27');
  assert.equal(dueOn(floor, '2026-12-27', 2), undefined, 'floor: not on its own date');
  assert.equal(dueOn(floor, '2027-01-01', 2), undefined, 'floor: not on the next payday');
  // Next raw date Jan 27: its pay period opened Jan 15.
  assert.ok(dueOn(floor, '2027-01-15', 2), 'floor: second occurrence lands Jan 15');

  const closest = engine.projectDaily({
    startingBalance: 0, startDate: '2026-12-17', days: 70, bills: [paycheck(), rge(1)],
  }).rows;
  assert.ok(dueOn(closest, '2027-01-01', 2), 'closest (unchanged): lands on Jan 1');
  assert.equal(dueOn(closest, '2026-12-18', 2), undefined, 'closest: not on Dec 18');
});

test('engine: floor rule — a due date that IS a payday stays put', () => {
  const onPayday = {
    id: 3, name: 'On payday', amount: 50, kind: 'bill', frequency: 'once',
    anchor_date: '2026-12-18', end_date: null, payday_timing: 2,
  };
  const { rows } = engine.projectDaily({
    startingBalance: 0, startDate: '2026-12-17', days: 31, bills: [paycheck(), onPayday],
  });
  const due = dueOn(rows, '2026-12-18', 3);
  assert.ok(due, 'stays on Dec 18');
  assert.equal(due.paydayShifted, undefined, 'no shift was needed');
});

test('engine: floor rule — due before the first known payday stays on its own date', () => {
  // The paycheck series starts Dec 18 (occurrences generate forward
  // from the anchor), so a bill due Dec 10 has no payday on or
  // before it: the flagged fallback is its own date.
  const early = {
    id: 4, name: 'Early bill', amount: 75, kind: 'bill', frequency: 'once',
    anchor_date: '2026-12-10', end_date: null, payday_timing: 2,
  };
  const { rows } = engine.projectDaily({
    startingBalance: 0, startDate: '2026-12-01', days: 31, bills: [paycheck(), early],
  });
  const due = dueOn(rows, '2026-12-10', 4);
  assert.ok(due, 'falls back to its own date');
  assert.equal(due.paydayShifted, undefined, 'no shift happened');
});

test('engine: floor rule — a one-time change still wins over the shift', () => {
  const rge = {
    id: 2, name: 'RG&E Budget Billing', amount: 395, kind: 'bill', frequency: 'monthly',
    anchor_date: '2026-12-27', end_date: null, payday_timing: 2,
  };
  const overrides = new Map([['2|2026-12-27', { amount: 300, skipped: false }]]);
  const { rows } = engine.projectDaily({
    startingBalance: 0, startDate: '2026-12-17', days: 31, bills: [paycheck(), rge], overrides,
  });
  const due = dueOn(rows, '2026-12-27', 2);
  assert.ok(due, 'the overridden occurrence stays on its own date');
  assert.equal(due.amount, 300);
  assert.equal(dueOn(rows, '2026-12-18', 2), undefined, 'and does not also land on the payday');
});

/* ------------------------------ API ------------------------------ */

test('api: payday_timing round-trips 2; legacy true still means 1', async () => {
  const who = await signIn('r35-timing@example.com');
  const base1 = {
    name: 'Floor bill', amount: 100, kind: 'bill', frequency: 'monthly',
    anchor_date: '2026-12-27', end_date: null, category: null, pay_self: 1,
  };
  const created = await req('POST', '/api/bills', {
    cookie: who.cookie, csrf: who.csrf, body: { ...base1, payday_timing: 2 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.bill.payday_timing, 2, 'mode 2 is stored as 2');
  assert.equal(created.json.bill.pay_self, 1, 'pay_self preserved');

  const id = created.json.bill.id;
  const legacy = await req('PUT', `/api/bills/${id}`, {
    cookie: who.cookie, csrf: who.csrf, body: { ...base1, payday_timing: true },
  });
  assert.equal(legacy.json.bill.payday_timing, 1, 'a legacy boolean true still means closest');

  const back = await req('PUT', `/api/bills/${id}`, {
    cookie: who.cookie, csrf: who.csrf, body: { ...base1, payday_timing: 2 },
  });
  assert.equal(back.json.bill.payday_timing, 2, 'PUT back to floor mode');

  const list = await req('GET', '/api/bills', { cookie: who.cookie });
  const found = list.json.bills.find((b) => b.id === id);
  assert.equal(found.payday_timing, 2, 'GET /api/bills shows mode 2');
});

/* ----------------------------- export ----------------------------- */

test('export: the "Lands on" column names all three timing choices', async () => {
  const today = engine.todayISO();
  const buffer = await buildExportWorkbook({
    bills: [
      { id: 1, name: 'Own date bill', amount: 10, kind: 'bill', frequency: 'monthly', anchor_date: today, end_date: null, category: null, payday_timing: 0, pay_self: 0 },
      { id: 2, name: 'Closest bill', amount: 20, kind: 'bill', frequency: 'monthly', anchor_date: today, end_date: null, category: null, payday_timing: 1, pay_self: 0 },
      { id: 3, name: 'Floor bill', amount: 30, kind: 'bill', frequency: 'monthly', anchor_date: today, end_date: null, category: null, payday_timing: 2, pay_self: 1 },
    ],
    adhoc: [],
    overrides: [],
    start: { source: 'manual', startingBalance: 1000, startDate: today },
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const bills = wb.getWorksheet('Bills');
  assert.equal(bills.getCell('J1').value, 'Lands on');
  const landsOn = {};
  bills.eachRow((row, n) => { if (n > 1) landsOn[row.getCell(2).value] = row.getCell(10).value; });
  assert.equal(landsOn['Own date bill'], 'Its own date');
  assert.equal(landsOn['Closest bill'], 'Payday');
  assert.equal(landsOn['Floor bill'], 'Payday before');
});

/* ------------------------------ shell ------------------------------ */

test('round35: the shell carries the third choice (version pin moved to round36)', async () => {
  const js = await (await fetch(`${base}/js/app.js`)).text();
  assert.ok(js.includes("On the payday before it's due"), 'bill card offers the floor rule');
  const html = await (await fetch(`${base}/app`)).text();
  assert.ok(html.includes('value="before"'), 'add form offers the floor rule');
  assert.ok(html.includes("On the payday before it's due"), 'add form words match the card');
  const sw = await (await fetch(`${base}/sw.js`)).text();
  assert.ok(sw.includes("SHELL_VERSION = 'v67'"), 'shell bumped v29 -> v30 (round 35) -> v31 (round 36) -> v32 (round 37) -> v33 (round 38) -> v34 (round 39) -> v35 (round 40) -> v36 (round 41) -> v37 (round 42) -> v38 (round 43) -> v39 (round 44) -> v40 (round 45) -> v41 (round 46) -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
