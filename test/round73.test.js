'use strict';

/* Round 73 — the one-time adjustments, cleaned up (Daniel,
   Jan 2, 2027: "the one time adjustments are confusing. For
   example the punt button is above the date you choose. I
   think the idea is that I want to be able to adjust the
   amount or the date, and do it once — or adjust going
   forward. Can you take a look and see if you can clean
   that up?").
   The change-one-day card is now the way he thinks: TWO
   fields first — the Amount and the day it "Lands on" — and
   the TWO scopes below them, "Just this once" and "Every
   time", each carrying both fields. The separate "Punt this
   once" button (round 45) is retired: a punt IS the date
   change under "Just this once" (round 72's combined save),
   and its button no longer sits above the date it belonged
   to. The new half is the date under "Every time": it goes
   to POST /bills/:id/reschedule, which moves the schedule
   from the named occurrence on WITHOUT rewriting the past —
   the engine generates forward from the anchor, so an anchor
   moved in place would silently drop every earlier
   occurrence. The endpoint splits the schedule instead: the
   old bill keeps every day before the named one, a new bill
   starts on the picked day, all in one transaction. Where
   the move cannot be honored — a day already lived, a day on
   top of a neighbor, a one-time change or a paid mark filed
   for the old schedule's later days — it refuses in plain
   words and writes nothing. */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round73-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round73', 'test', 'hash'].join('-');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '1000';

const { app } = require('../src/server');

const plusDays = (n, from) => {
  const d = from ? new Date(`${from}T00:00:00Z`) : new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const plusMonths = (iso, n) => {
  const [y, m, d] = iso.split('-').map(Number);
  const total = (m - 1) + n;
  const ny = y + Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12 + 1;
  const dim = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  const p = (x) => String(x).padStart(2, '0');
  return `${ny}-${p(nm)}-${p(Math.min(d, dim))}`;
};

let server;
let base;
before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function req(method, p, { cookie, csrf, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, headers: res.headers };
}

async function signIn(email) {
  const login = await req('POST', '/api/auth/mock-login', { body: { email } });
  assert.ok(login.status === 200 || login.status === 201, `mock-login: ${login.status}`);
  const cookie = login.headers.getSetCookie().find((c) => c.startsWith('mc_session=')).split(';')[0];
  const sess = { cookie, csrf: login.json.csrfToken };
  await req('PUT', '/api/settings', { cookie, csrf: sess.csrf, body: { manualStartBalance: 5000, manualStartDate: plusDays(-120) } });
  return sess;
}

async function addBill(sess, body) {
  const res = await req('POST', '/api/bills', { cookie: sess.cookie, csrf: sess.csrf, body });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.bill;
}

async function getBills(sess) {
  const res = await req('GET', '/api/bills', { cookie: sess.cookie });
  assert.equal(res.status, 200);
  return res.json.bills;
}

async function projItem(sess, billId, date) {
  const res = await req('GET', '/api/projection', { cookie: sess.cookie });
  assert.equal(res.status, 200);
  const row = res.json.rows.find((r) => r.date === date);
  if (!row) return null;
  return (row.due || []).find((d) => d.billId === billId) || null;
}

const reschedule = (sess, id, body) => req('POST', `/api/bills/${id}/reschedule`, { cookie: sess.cookie, csrf: sess.csrf, body });

/* ------------------------- the split ------------------------- */

test('round73: a date moved for good splits the schedule — the past stands, the future lands on the new day', async () => {
  const sess = await signIn('r73-split@example.com');
  const today = plusDays(0);
  const anchor = plusMonths(today, -3); // occurrences: -3mo, -2mo, -1mo, today, +1mo…
  const bill = await addBill(sess, { name: 'Monthly Bill', amount: 100, kind: 'bill', frequency: 'monthly', anchor_date: anchor });
  const target = plusDays(5);
  const res = await reschedule(sess, bill.id, { date: today, newDate: target, amount: 100 });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.split, true, 'a mid-series move is a split');
  const newId = res.json.bill.id;
  assert.notEqual(newId, bill.id, 'the future lives on a new bill');
  assert.equal(res.json.bill.anchor_date, target, 'starting on the picked day');

  const bills = await getBills(sess);
  const old = bills.find((b) => b.id === bill.id);
  assert.equal(old.end_date, plusDays(-1, today), 'the old schedule ends the day before the moved occurrence');
  assert.equal(old.amount, 100, 'and keeps its amount');

  // The past is the past: last month's occurrence stands on
  // its old day, under the old bill, at the old amount.
  const past = await projItem(sess, bill.id, plusMonths(today, -1));
  assert.ok(past && past.amount === 100, 'last month still stands where it stood');
  // The named occurrence left the old day and the old schedule…
  assert.equal(await projItem(sess, bill.id, today), null, 'nothing of the old bill stands on the moved day');
  assert.equal(await projItem(sess, bill.id, plusMonths(today, 1)), null, 'nor on the old next day');
  // …and lands on the picked day under the new bill, with the
  // series following the new phase from there.
  const landed = await projItem(sess, newId, target);
  assert.ok(landed && landed.amount === 100, 'the occurrence lands on the picked day');
  const next = await projItem(sess, newId, plusMonths(target, 1));
  assert.ok(next, 'the next one follows the new day, a month on');
});

test('round73: amount and date together for good — the new schedule carries the new amount, the past keeps the old', async () => {
  const sess = await signIn('r73-both@example.com');
  const today = plusDays(0);
  const bill = await addBill(sess, { name: 'Weekly Bill', amount: 50, kind: 'bill', frequency: 'weekly', anchor_date: plusDays(-14) });
  const res = await reschedule(sess, bill.id, { date: today, newDate: plusDays(3), amount: 65 });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const newId = res.json.bill.id;
  assert.equal(res.json.bill.amount, 65, 'the new bill carries the changed amount');
  const past = await projItem(sess, bill.id, plusDays(-7));
  assert.ok(past && past.amount === 50, 'last week still counts at the old amount');
  const landed = await projItem(sess, newId, plusDays(3));
  assert.ok(landed && landed.amount === 65, 'the moved occurrence carries the new amount');
});

test('round73: the FIRST occurrence moves in place — nothing stands before it to drop', async () => {
  const sess = await signIn('r73-first@example.com');
  const bill = await addBill(sess, { name: 'Future Weekly', amount: 40, kind: 'bill', frequency: 'weekly', anchor_date: plusDays(7) });
  const res = await reschedule(sess, bill.id, { date: plusDays(7), newDate: plusDays(9), amount: 40 });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.split, false);
  assert.equal(res.json.bill.id, bill.id, 'same bill — its anchor simply moves');
  assert.equal(res.json.bill.anchor_date, plusDays(9));
  const named = (await getBills(sess)).filter((b) => b.name === 'Future Weekly');
  assert.equal(named.length, 1, 'no second bill appears');
  assert.equal(await projItem(sess, bill.id, plusDays(7)), null, 'nothing stands on the old first day');
  assert.ok(await projItem(sess, bill.id, plusDays(9)), 'it stands on the new one');
});

test('round73: a "once" bill moves in place — its anchor is its only day', async () => {
  const sess = await signIn('r73-once@example.com');
  const bill = await addBill(sess, { name: 'One Off', amount: 75, kind: 'bill', frequency: 'once', anchor_date: plusDays(10) });
  const res = await reschedule(sess, bill.id, { date: plusDays(10), newDate: plusDays(12) });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.split, false);
  assert.equal(res.json.bill.id, bill.id);
  assert.equal(res.json.bill.anchor_date, plusDays(12));
  assert.equal(res.json.bill.amount, 75, 'an amount the card did not name stays the bill’s own');
});

test('round73: the named occurrence’s own one-time change is superseded by the move, not stranded', async () => {
  const sess = await signIn('r73-supersede@example.com');
  const today = plusDays(0);
  const bill = await addBill(sess, { name: 'Punted Weekly', amount: 50, kind: 'bill', frequency: 'weekly', anchor_date: plusDays(-7) });
  // Punt today's occurrence to +2 first…
  const punt = await req('PUT', `/api/bills/${bill.id}/override`, {
    cookie: sess.cookie, csrf: sess.csrf, body: { date: today, movedTo: plusDays(2) },
  });
  assert.equal(punt.status, 200, JSON.stringify(punt.json));
  // …then move the day for good, to +4. The punt described the
  // old schedule's day; the move replaces it outright.
  const res = await reschedule(sess, bill.id, { date: today, newDate: plusDays(4), landingDate: plusDays(2) });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const newId = res.json.bill.id;
  assert.equal(await projItem(sess, bill.id, plusDays(2)), null, 'the old punt no longer lands anything');
  assert.ok(await projItem(sess, newId, plusDays(4)), 'the occurrence stands on the for-good day');
});

/* ------------------------- refusals ------------------------- */

test('round73: a day already lived is refused, and nothing is written', async () => {
  const sess = await signIn('r73-past@example.com');
  const today = plusDays(0);
  const bill = await addBill(sess, { name: 'Weekly Bill', amount: 50, kind: 'bill', frequency: 'weekly', anchor_date: plusDays(-7) });
  const res = await reschedule(sess, bill.id, { date: today, newDate: plusDays(-1) });
  assert.equal(res.status, 400, JSON.stringify(res.json));
  assert.match(res.json.message, /gone by/);
  const bills = await getBills(sess);
  assert.equal(bills.length, 1, 'no new bill was written');
  assert.equal(bills[0].end_date, null, 'the old schedule was not ended');
  assert.ok(await projItem(sess, bill.id, today), 'the occurrence still stands on its day');
});

test('round73: a day on top of a neighbor is refused — either side', async () => {
  const sess = await signIn('r73-neighbors@example.com');
  const today = plusDays(0);
  const bill = await addBill(sess, { name: 'Weekly Bill', amount: 50, kind: 'bill', frequency: 'weekly', anchor_date: plusDays(-14) });
  const ontoNext = await reschedule(sess, bill.id, { date: today, newDate: plusDays(7) });
  assert.equal(ontoNext.status, 400, JSON.stringify(ontoNext.json));
  assert.match(ontoNext.json.message, /on top of the next one/);
  // The one-before refusal needs a future occurrence to name:
  // for today's occurrence the previous day is already lived,
  // and the gone-by refusal (rightly) speaks first.
  const ontoPrev = await reschedule(sess, bill.id, { date: plusDays(7), newDate: today });
  assert.equal(ontoPrev.status, 400, JSON.stringify(ontoPrev.json));
  assert.match(ontoPrev.json.message, /on top of the one before/);
  assert.equal((await getBills(sess)).length, 1, 'both refusals wrote nothing');
});

test('round73: a one-time change filed for a later day of the old schedule blocks the move until it is undone', async () => {
  const sess = await signIn('r73-stranded@example.com');
  const today = plusDays(0);
  const bill = await addBill(sess, { name: 'Weekly Bill', amount: 50, kind: 'bill', frequency: 'weekly', anchor_date: plusDays(-7) });
  const change = await req('PUT', `/api/bills/${bill.id}/override`, {
    cookie: sess.cookie, csrf: sess.csrf, body: { date: plusDays(7), amount: 55 },
  });
  assert.equal(change.status, 200, JSON.stringify(change.json));
  const res = await reschedule(sess, bill.id, { date: today, newDate: plusDays(3) });
  assert.equal(res.status, 400, JSON.stringify(res.json));
  assert.match(res.json.message, /belongs to the old schedule/);
  assert.equal((await getBills(sess)).length, 1, 'the refusal wrote nothing');
  // Undo the stranded change and the same move goes through.
  const undo = await req('DELETE', `/api/bills/${bill.id}/override/${plusDays(7)}`, { cookie: sess.cookie, csrf: sess.csrf });
  assert.equal(undo.status, 200, JSON.stringify(undo.json));
  const retry = await reschedule(sess, bill.id, { date: today, newDate: plusDays(3) });
  assert.equal(retry.status, 200, JSON.stringify(retry.json));
});

test('round73: a paid mark on the old schedule blocks the move until it is unmarked', async () => {
  const sess = await signIn('r73-paidmark@example.com');
  const today = plusDays(0);
  const bill = await addBill(sess, { name: 'Self Pay Weekly', amount: 50, kind: 'bill', frequency: 'weekly', anchor_date: plusDays(-7), pay_self: true });
  const mark = await req('PUT', `/api/bills/${bill.id}/paid`, {
    cookie: sess.cookie, csrf: sess.csrf, body: { date: plusDays(7) },
  });
  assert.equal(mark.status, 200, JSON.stringify(mark.json));
  const res = await reschedule(sess, bill.id, { date: today, newDate: plusDays(3), landingDate: today });
  assert.equal(res.status, 400, JSON.stringify(res.json));
  assert.match(res.json.message, /as paid on the old schedule/);
  assert.equal((await getBills(sess)).length, 1, 'the refusal wrote nothing');
});

test('round73: a stale version is a conflict, not an overwrite', async () => {
  const sess = await signIn('r73-version@example.com');
  const today = plusDays(0);
  const bill = await addBill(sess, { name: 'Weekly Bill', amount: 50, kind: 'bill', frequency: 'weekly', anchor_date: plusDays(-7) });
  const res = await reschedule(sess, bill.id, { date: today, newDate: plusDays(3), version: bill.version + 5 });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.equal((await getBills(sess)).length, 1, 'the conflict wrote nothing');
});

test('round73: a filed-away bill’s days cannot be moved', async () => {
  const sess = await signIn('r73-archived@example.com');
  const today = plusDays(0);
  const bill = await addBill(sess, { name: 'Weekly Bill', amount: 50, kind: 'bill', frequency: 'weekly', anchor_date: plusDays(-7) });
  const arc = await req('POST', `/api/bills/${bill.id}/archive`, { cookie: sess.cookie, csrf: sess.csrf });
  assert.equal(arc.status, 200, JSON.stringify(arc.json));
  const res = await reschedule(sess, bill.id, { date: today, newDate: plusDays(3) });
  assert.equal(res.status, 400, JSON.stringify(res.json));
  assert.match(res.json.message, /filed away/);
});

/* ------------------------- the card itself ------------------------- */

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

test('round73: the card is two fields, then two scopes — nothing above its field', () => {
  // On the OLD card this fails three ways: there is no occDate,
  // the Punt button exists, and its date field sits inside its
  // choice block below "Just this once" and "Every time".
  assert.ok(html.includes('id="occDate"'), 'the card has its own “Lands on” field');
  assert.ok(!html.includes('id="occPunt"'), 'the separate Punt button is gone');
  assert.ok(!html.includes('id="occPuntDate"'), 'and its tucked-away date field with it');
  const at = (id) => html.indexOf(`id="${id}"`);
  assert.ok(at('occAmount') < at('occDate'), 'the amount field comes first');
  assert.ok(at('occDate') < at('occOnce'), 'both fields stand above the scope buttons');
  assert.ok(at('occOnce') < at('occSeries'), '“Just this once” before “Every time”');
  assert.ok(html.includes('id="occOnceHelp"') && html.includes('id="occSeriesHelp"'),
    'each scope carries its own consequence line');
});

test('round73: the consequence lines are live, and “Every time” sends a picked day to reschedule', () => {
  const sync = js.slice(js.indexOf('function occSyncHelp'), js.indexOf("$('occDate').addEventListener('input'"));
  assert.ok(sync.includes('occSeriesHelp'), 'the sync writes the Every-time line');
  assert.ok(sync.includes('from now on'), 'and the line names the from-now-on day before the tap');
  assert.ok(sync.includes('The days before stay as they were'), 'and says the past is untouched');
  const series = js.slice(js.indexOf("$('occSeries').addEventListener"), js.indexOf("$('occCancel')"));
  assert.ok(series.includes('/reschedule'), '“Every time” sends a picked day to the reschedule endpoint');
  assert.ok(series.includes('occDatePicked'), 'and asks which day was picked, like “Just this once” does');
  const open = js.slice(js.indexOf('function openOccEditor'), js.indexOf('function closeOccEditor'));
  assert.ok(open.includes("$('occDate').value = date"), 'the field opens on the day the occurrence lands');
  assert.ok(open.includes('dateField.min = earliest') && open.includes('dateField.max = lastTarget'),
    'the field’s bounds state the rules up front');
});

test('round73: shell bumped to v67', async () => {
  const sw = await (await fetch(`${base}/sw.js`)).text();
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"),
    'shell bumped v66 (round 72) -> v67 (round 73), per the standing every-patch rule — and every older pin moved with it');
});
