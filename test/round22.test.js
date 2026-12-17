'use strict';

/* Round 22: payday timing ("land on the closest payday") and
   pay-it-myself reminders. Engine shift rules first (closest, ties
   to the earlier payday, no income = no shift, a one-time change
   wins over the shift), then the API round-trip of the three new
   bill fields, then the reminder job: once per occurrence, the
   day-before choice, payday-shifted due dates, guests skipped,
   and the mock outbox receiving mail in mock mode. */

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
const { runReminderCheck } = require('../src/reminders');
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

test('engine: pay-it-myself rides along on the due item', () => {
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

test('api: the three new bill fields round-trip and default to off', async () => {
  const owner = await signIn('round22-api@example.com');
  const bill = await addBill(owner, {
    name: 'Rent', amount: 1450, kind: 'bill', frequency: 'monthly', anchor_date: '2027-01-01',
    payday_timing: true, pay_self: true, reminder_days_before: 1,
  });
  assert.equal(bill.payday_timing, 1);
  assert.equal(bill.pay_self, 1);
  assert.equal(bill.reminder_days_before, 1);

  const plain = await addBill(owner, {
    name: 'Plain', amount: 10, kind: 'bill', frequency: 'monthly', anchor_date: '2027-01-01',
  });
  assert.equal(plain.payday_timing, 0);
  assert.equal(plain.pay_self, 0);
  assert.equal(plain.reminder_days_before, 0);

  const put = await req('PUT', `/api/bills/${bill.id}`, {
    cookie: owner.cookie, csrf: owner.csrf,
    body: {
      name: 'Rent', amount: 1450, kind: 'bill', frequency: 'monthly', anchor_date: '2027-01-01',
      end_date: null, category: null, active: true,
      payday_timing: false, pay_self: false, reminder_days_before: 0,
    },
  });
  assert.equal(put.status, 200);
  assert.equal(put.json.bill.payday_timing, 0);
  assert.equal(put.json.bill.pay_self, 0);

  const list = await req('GET', '/api/bills', { cookie: owner.cookie });
  const found = list.json.bills.find((b) => b.id === bill.id);
  assert.equal(found.payday_timing, 0);
  assert.equal(found.reminder_days_before, 0);
});

/* --------------------------- reminders --------------------------- */

function capture() {
  const mails = [];
  return { mails, sendMail: async (to, msg) => { mails.push({ to, ...msg }); return { delivered: true }; } };
}

test('reminders: fires once per occurrence, on the day', async () => {
  const owner = await signIn('round22-remind-a@example.com');
  await addBill(owner, {
    name: 'Rent', amount: 1450, kind: 'bill', frequency: 'once', anchor_date: '2027-03-10',
    pay_self: true, reminder_days_before: 0,
  });
  const cap = capture();
  const n1 = await runReminderCheck({ today: '2027-03-10', sendMail: cap.sendMail });
  assert.equal(n1, 1);
  assert.equal(cap.mails.length, 1);
  assert.equal(cap.mails[0].to, 'round22-remind-a@example.com');
  assert.equal(cap.mails[0].name, 'Rent');
  assert.equal(cap.mails[0].dueDate, '2027-03-10');
  assert.equal(cap.mails[0].daysBefore, 0);
  const n2 = await runReminderCheck({ today: '2027-03-10', sendMail: cap.sendMail });
  assert.equal(n2, 0, 'the same occurrence never reminds twice');
  assert.equal(cap.mails.length, 1);
});

test('reminders: the day-before choice fires a day early', async () => {
  const owner = await signIn('round22-remind-b@example.com');
  await addBill(owner, {
    name: 'Water', amount: 80, kind: 'bill', frequency: 'once', anchor_date: '2027-04-15',
    pay_self: true, reminder_days_before: 1,
  });
  const cap = capture();
  assert.equal(await runReminderCheck({ today: '2027-04-13', sendMail: cap.sendMail }), 0);
  assert.equal(await runReminderCheck({ today: '2027-04-14', sendMail: cap.sendMail }), 1);
  assert.equal(cap.mails[0].dueDate, '2027-04-15');
  assert.equal(cap.mails[0].daysBefore, 1);
  assert.equal(await runReminderCheck({ today: '2027-04-15', sendMail: cap.sendMail }), 0, 'and not again on the day');
});

test('reminders: a payday-timed self-paid bill is reminded on the payday', async () => {
  const owner = await signIn('round22-remind-e@example.com');
  await addBill(owner, {
    name: 'Paycheck', amount: 2000, kind: 'income', frequency: 'biweekly', anchor_date: '2027-08-06',
  });
  await addBill(owner, {
    name: 'Council tax', amount: 120, kind: 'bill', frequency: 'once', anchor_date: '2027-08-09',
    pay_self: true, payday_timing: true, reminder_days_before: 0,
  });
  const cap = capture();
  // Closest payday to Aug 9 is Aug 6 (3 days) over Aug 20 (11).
  assert.equal(await runReminderCheck({ today: '2027-08-09', sendMail: cap.sendMail }), 0);
  assert.equal(await runReminderCheck({ today: '2027-08-06', sendMail: cap.sendMail }), 1);
  assert.equal(cap.mails[0].dueDate, '2027-08-06');
});

test('reminders: guests get no reminder mail', async () => {
  const g = await req('POST', '/api/auth/guest', { body: {} });
  assert.equal(g.status, 201);
  const cookie = g.headers.getSetCookie().find((c) => c.startsWith('mc_session=')).split(';')[0];
  const csrf = g.json.csrfToken;
  const guestEmail = g.json.user.email;
  await addBill({ cookie, csrf }, {
    name: 'Guest bill', amount: 10, kind: 'bill', frequency: 'once', anchor_date: '2027-06-25',
    pay_self: true, reminder_days_before: 0,
  });
  const cap = capture();
  await runReminderCheck({ today: '2027-06-25', sendMail: cap.sendMail });
  assert.equal(cap.mails.filter((m) => m.to === guestEmail).length, 0);
});

test('reminders: in mock mode the mail lands in the mock outbox', async () => {
  const owner = await signIn('round22-remind-d@example.com');
  await addBill(owner, {
    name: 'Insurance', amount: 200, kind: 'bill', frequency: 'once', anchor_date: '2027-07-30',
    pay_self: true, reminder_days_before: 0,
  });
  // No sendMail injection: the real mailer runs, and mock mode
  // routes it to the mock outbox table.
  const n = await runReminderCheck({ today: '2027-07-30' });
  assert.equal(n, 1);
  const rows = getDb()
    .prepare('SELECT * FROM mock_outbox WHERE email = ?')
    .all('round22-remind-d@example.com');
  assert.equal(rows.length, 1);
  assert.match(rows[0].code, /Today: pay Insurance/);
});
