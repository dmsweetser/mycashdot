'use strict';

/* Round 22: payday timing ("land on the closest payday") and
   pay-it-myself visual alerts. Engine shift rules first (closest,
   ties to the earlier payday, no income = no shift, a one-time
   change wins over the shift), then the API round-trip of the two
   bill fields, then the spec-change guarantees: the short-lived
   email-reminder design is GONE (no reminder column, no sends
   table — Daniel replaced it with the dot's wow face the same
   day, before any reminder was ever due). The wow face itself is
   face behavior, covered live by the round-22 E2E like round 21's
   glide faces; here we pin the data it reads (paySelf on due
   items) and the absence of the mail machinery. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round22-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round22', 'test', 'secret'].join('-');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '100';

const engine = require('../src/engine');
const { getDb } = require('../src/db');
const { app } = require('../src/server');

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

async function addBill(who, body) {
  const r = await req('POST', '/api/bills', { cookie: who.cookie, csrf: who.csrf, body });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.bill;
}

/* ------------------------- engine: the shift ------------------------- */

const paycheck = (over = {}) => ({
  id: 1, name: 'Paycheck', amount: 2000, kind: 'income', frequency: 'biweekly',
  anchor_date: '2026-12-18', end_date: null, active: 1, ...over,
});
const dueOn = (rows, date, billId) => {
  const row = rows.find((r) => r.date === date);
  return row ? row.due.find((d) => d.billId === billId) : undefined;
};

test('engine: a payday-timed bill lands on the closest payday', () => {
  const agape = {
    id: 2, name: 'Agape', amount: 90, kind: 'bill', frequency: 'monthly',
    anchor_date: '2026-12-21', end_date: null, active: 1, payday_timing: 1,
  };
  const { rows } = engine.projectDaily({
    startingBalance: 0, startDate: '2026-12-17', days: 70, bills: [paycheck(), agape],
  });
  const first = dueOn(rows, '2026-12-18', 2);
  assert.ok(first, 'lands on the Dec 18 payday');
  assert.equal(first.paydayShifted, true);
  assert.equal(first.seriesDate, '2026-12-21');
  assert.equal(dueOn(rows, '2026-12-21', 2), undefined, 'not on its own date');
  // Next raw date Jan 21: paydays Jan 15 (6 away) and Jan 29 (8) -> Jan 15.
  assert.ok(dueOn(rows, '2027-01-15', 2), 'second occurrence lands Jan 15');
  assert.equal(dueOn(rows, '2027-01-21', 2), undefined);
});

test('engine: a tie goes to the earlier payday', () => {
  const income = paycheck({ anchor_date: '2026-01-02' });
  const once = {
    id: 3, name: 'Once', amount: 50, kind: 'bill', frequency: 'once',
    anchor_date: '2026-01-09', end_date: null, active: 1, payday_timing: 1,
  };
  const { rows } = engine.projectDaily({
    startingBalance: 0, startDate: '2026-01-01', days: 31, bills: [income, once],
  });
  // Jan 9 sits exactly between the Jan 2 and Jan 16 paydays.
  assert.ok(dueOn(rows, '2026-01-02', 3), 'tie lands on the earlier payday');
  assert.equal(dueOn(rows, '2026-01-09', 3), undefined);
  assert.equal(dueOn(rows, '2026-01-16', 3), undefined);
});

test('engine: with no income entries the flag changes nothing', () => {
  const once = {
    id: 3, name: 'Once', amount: 50, kind: 'bill', frequency: 'once',
    anchor_date: '2026-01-09', end_date: null, active: 1, payday_timing: 1,
  };
  const { rows } = engine.projectDaily({
    startingBalance: 0, startDate: '2026-01-01', days: 31, bills: [once],
  });
  assert.ok(dueOn(rows, '2026-01-09', 3), 'stays on its own date');
});

test('engine: a one-time change wins over the shift', () => {
  const agape = {
    id: 2, name: 'Agape', amount: 90, kind: 'bill', frequency: 'monthly',
    anchor_date: '2026-12-21', end_date: null, active: 1, payday_timing: 1,
  };
  const changed = new Map([['2|2026-12-21', { amount: 999, skipped: false }]]);
  const { rows } = engine.projectDaily({
    startingBalance: 0, startDate: '2026-12-17', days: 40, bills: [paycheck(), agape], overrides: changed,
  });
  const item = dueOn(rows, '2026-12-21', 2);
  assert.ok(item, 'changed occurrence stays on its own date');
  assert.equal(item.amount, 999);
  assert.equal(item.overridden, true);
  assert.equal(dueOn(rows, '2026-12-18', 2), undefined, 'and does not also land on the payday');

  const skipped = new Map([['2|2026-12-21', { amount: null, skipped: true }]]);
  const out2 = engine.projectDaily({
    startingBalance: 0, startDate: '2026-12-17', days: 40, bills: [paycheck(), agape], overrides: skipped,
  });
  const skipItem = dueOn(out2.rows, '2026-12-21', 2);
  assert.ok(skipItem && skipItem.skipped, 'skipped occurrence shows on its own date, flagged');
  assert.equal(dueOn(out2.rows, '2026-12-18', 2), undefined);
});

test('engine: pay-it-myself rides along on the due item (the wow face reads it)', () => {
  const rent = {
    id: 4, name: 'Rent', amount: 1450, kind: 'bill', frequency: 'once',
    anchor_date: '2026-01-05', end_date: null, active: 1, pay_self: 1,
  };
  const auto = { ...rent, id: 5, name: 'Electric', pay_self: 0 };
  const { rows } = engine.projectDaily({
    startingBalance: 0, startDate: '2026-01-01', days: 10, bills: [rent, auto],
  });
  assert.equal(dueOn(rows, '2026-01-05', 4).paySelf, true);
  assert.equal(dueOn(rows, '2026-01-05', 5).paySelf, false);
});

/* ------------------------- API round-trip ------------------------- */

test('api: the two new bill fields round-trip and default to off', async () => {
  const owner = await signIn('round22-api@example.com');
  const bill = await addBill(owner, {
    name: 'Rent', amount: 1450, kind: 'bill', frequency: 'monthly', anchor_date: '2027-01-01',
    payday_timing: true, pay_self: true,
  });
  assert.equal(bill.payday_timing, 1);
  assert.equal(bill.pay_self, 1);
  assert.ok(!('reminder_days_before' in bill), 'the dropped reminder field is not on the bill');

  const plain = await addBill(owner, {
    name: 'Plain', amount: 10, kind: 'bill', frequency: 'monthly', anchor_date: '2027-01-01',
  });
  assert.equal(plain.payday_timing, 0);
  assert.equal(plain.pay_self, 0);

  const put = await req('PUT', `/api/bills/${bill.id}`, {
    cookie: owner.cookie, csrf: owner.csrf,
    body: {
      name: 'Rent', amount: 1450, kind: 'bill', frequency: 'monthly', anchor_date: '2027-01-01',
      end_date: null, category: null, active: true,
      payday_timing: false, pay_self: false,
    },
  });
  assert.equal(put.status, 200);
  assert.equal(put.json.bill.payday_timing, 0);
  assert.equal(put.json.bill.pay_self, 0);

  const list = await req('GET', '/api/bills', { cookie: owner.cookie });
  const found = list.json.bills.find((b) => b.id === bill.id);
  assert.equal(found.payday_timing, 0);
  assert.equal(found.pay_self, 0);
});

/* ------------------------- mark as paid ------------------------- */

test('engine: a paid mark keys on the LANDING date and touches nothing else', () => {
  const agape = {
    id: 2, name: 'Agape', amount: 90, kind: 'bill', frequency: 'monthly',
    anchor_date: '2026-12-21', end_date: null, active: 1, payday_timing: 1, pay_self: 1,
  };
  // The Dec occurrence lands on the Dec 18 payday — the mark names Dec 18.
  const marks = new Set(['2|2026-12-18']);
  const { rows } = engine.projectDaily({
    startingBalance: 0, startDate: '2026-12-17', days: 70,
    bills: [paycheck(), agape], paidMarks: marks,
  });
  assert.equal(dueOn(rows, '2026-12-18', 2).paid, true);
  assert.ok(!dueOn(rows, '2027-01-15', 2).paid, 'the next occurrence is untouched');
  // And the money still counts — paid means paid, not skipped.
  const row = rows.find((r) => r.date === '2026-12-18');
  assert.equal(row.billsOut, 90);
});

test('api: mark as paid persists, unmark restores, other bills 404', async () => {
  const owner = await signIn('round22-paid@example.com');
  const today = new Date().toISOString().slice(0, 10);
  await req('PUT', '/api/settings', {
    cookie: owner.cookie, csrf: owner.csrf,
    body: { manualStartBalance: 5000, manualStartDate: today },
  });
  const bill = await addBill(owner, {
    name: 'Water', amount: 80, kind: 'bill', frequency: 'monthly', anchor_date: today, pay_self: true,
  });
  const findItem = async (date) => {
    const p = await req('GET', '/api/projection?days=70', { cookie: owner.cookie });
    const row = p.json.rows.find((r) => r.date === date);
    return row && row.due.find((d) => d.billId === bill.id);
  };
  assert.ok(!(await findItem(today)).paid, 'starts unpaid');

  const mark = await req('PUT', `/api/bills/${bill.id}/paid`, {
    cookie: owner.cookie, csrf: owner.csrf, body: { date: today },
  });
  assert.equal(mark.status, 200);
  assert.equal((await findItem(today)).paid, true, 'the mark persists across a fresh read');

  // The occurrence a month on is a different occurrence — unpaid.
  const next = new Date(Date.parse(today) + 32 * 24 * 3600 * 1000);
  const p2 = await req('GET', '/api/projection?days=70', { cookie: owner.cookie });
  const later = p2.json.rows
    .filter((r) => r.date > today)
    .flatMap((r) => r.due)
    .find((d) => d.billId === bill.id);
  assert.ok(later && !later.paid, 'other occurrences of the same bill are unaffected');
  assert.ok(next.getTime() > 0); // (date math sanity, no assertion on the exact day)

  const unmark = await req('DELETE', `/api/bills/${bill.id}/paid/${today}`, {
    cookie: owner.cookie, csrf: owner.csrf,
  });
  assert.equal(unmark.status, 200);
  assert.ok(!(await findItem(today)).paid, 'unmark restores the alert state');

  const stranger = await signIn('round22-paid-stranger@example.com');
  const foreign = await req('PUT', `/api/bills/${bill.id}/paid`, {
    cookie: stranger.cookie, csrf: stranger.csrf, body: { date: today },
  });
  assert.equal(foreign.status, 404, "another household's bill is a 404");
});

/* ----------------- the email-reminder design is gone ----------------- */

test('spec change: no reminder column, no sends table, no reminder mailer', () => {
  const db = getDb();
  const billCols = db.pragma('table_info(bills)').map((c) => c.name);
  assert.ok(billCols.includes('payday_timing') && billCols.includes('pay_self'));
  assert.ok(!billCols.includes('reminder_days_before'), 'reminder_days_before was dropped');
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  assert.ok(!tables.includes('reminder_sends'), 'reminder_sends was dropped');
  const mailer = require('../src/mailer');
  assert.equal(mailer.sendReminderEmail, undefined, 'no reminder email exists to send');
  assert.throws(() => require('../src/reminders'), /Cannot find module/, 'the reminder job module is gone');
});
