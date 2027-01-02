'use strict';

/* Round 45, part 2 — PUNT (Daniel approved the design Dec 18,
   2026). The occurrence editor gains a fourth choice, "Punt this
   once": that ONE occurrence moves to a later date on the existing
   bill_overrides machinery (a new moved_to column); the series
   and its next occurrence do not move.
   Rules pinned here:
     - engine: the occurrence lands on the new date, flagged
       punted/puntedFrom/seriesDate; the original date is empty;
       the next occurrence stays on its series day; a paid mark
       keyed by the NEW landing date applies, one keyed by the old
       date does not; a punt beats the payday shift; an amount
       change rides along with a punt;
     - server: the target must be after the original date and no
       later than the day before the next occurrence; a punt
       may not land on a day already gone by (round 71: a past
       occurrence may be rescued forward); skip+punt in one request is
       refused — all with plain-words messages; amount and punt
       merge on the one override row; DELETE (move it back)
       restores the original day;
     - push: the due-day alert follows the punt — quiet on the old
       day, fires on the new day, and a paid mark on the new day
       quiets it;
     - editor UI: the fourth choice, the payday-prefilled date
       field, the "punted from" row marker, "Move it back";
     - export: the One-time changes tab carries the new date in
       its own column and the Daily Flow adjustment has the
       punt's target-day term (the LibreOffice recalc against
       the engine runs in round45-punt-e2e.js). */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round45punt-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round45', 'punt', 'test', 'secret'].join('-') + '-0123456789';
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '1000';

const engine = require('../src/engine');
const { app } = require('../src/server');
const push = require('../src/push');

const plusDays = (n, from) => {
  const d = from ? new Date(`${from}T00:00:00Z`) : new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const today = engine.todayISO();

/* ------------------------------ engine ------------------------------ */

const monthly = {
  id: 7, name: 'Test bill', amount: 100, kind: 'bill', frequency: 'monthly',
  anchor_date: '2026-01-15', end_date: null, pay_self: 1, payday_timing: 0,
};
function walk(overrides, paidMarks, bills = [monthly]) {
  return engine.projectDaily({
    startingBalance: 1000, startDate: '2026-01-01', days: 100, bills, overrides, paidMarks,
  });
}
const itemOn = (rows, date, billId = 7) => {
  const row = rows.find((r) => r.date === date);
  return row ? row.due.find((d) => d.billId === billId) : undefined;
};

test('round45 punt: the occurrence moves; the series does not', () => {
  const { rows, summary } = walk(new Map([['7|2026-02-15', { movedTo: '2026-02-20' }]]));
  assert.equal(itemOn(rows, '2026-02-15'), undefined, 'nothing lands on the original day');
  const moved = itemOn(rows, '2026-02-20');
  assert.ok(moved, 'the occurrence lands on the new day');
  assert.equal(moved.punted, true);
  assert.equal(moved.puntedFrom, '2026-02-15');
  assert.equal(moved.seriesDate, '2026-02-15', 'its own day is still named, so the editor can act on it');
  assert.equal(moved.amount, 100);
  const next = itemOn(rows, '2026-03-15');
  assert.ok(next && !next.punted, 'the next occurrence stays on its series day, unmoved');
  assert.equal(summary.balanceOn('2026-02-15'), 900, 'the original day keeps its money');
  assert.equal(summary.balanceOn('2026-02-20'), 800, 'the new day pays');
});

test('round45 punt: paid marks key by the NEW landing date', () => {
  const ov = new Map([['7|2026-02-15', { movedTo: '2026-02-20' }]]);
  const byNew = walk(ov, new Set(['7|2026-02-20']));
  assert.equal(itemOn(byNew.rows, '2026-02-20').paid, true, 'a mark on the new day applies');
  const byOld = walk(ov, new Set(['7|2026-02-15']));
  assert.equal(itemOn(byOld.rows, '2026-02-20').paid, undefined, 'a mark on the old day does not');
});

test('round45 punt: an amount change rides along with the move', () => {
  const { rows } = walk(new Map([['7|2026-02-15', { movedTo: '2026-02-20', amount: 80 }]]));
  const moved = itemOn(rows, '2026-02-20');
  assert.equal(moved.amount, 80);
  assert.equal(moved.overridden, true);
  assert.equal(moved.punted, true);
});

test('round45 punt: the punt beats the payday shift', () => {
  const paycheck = {
    id: 9, name: 'Paycheck', amount: 2000, kind: 'income', frequency: 'biweekly',
    anchor_date: '2026-01-02', end_date: null, pay_self: 0, payday_timing: 0,
  };
  const timed = { ...monthly, id: 8, payday_timing: 1 };
  const { rows } = walk(
    new Map([['8|2026-02-15', { movedTo: '2026-02-20' }]]),
    null,
    [paycheck, timed],
  );
  const moved = itemOn(rows, '2026-02-20', 8);
  assert.ok(moved && moved.punted, 'lands on the punted day');
  assert.ok(!moved.paydayShifted, 'not payday-shifted — the override wins, like every override');
  assert.equal(itemOn(rows, '2026-02-13', 8), undefined, 'and not on the payday it would have shifted to');
});

/* ------------------------------ server ------------------------------ */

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
  return { cookie, csrf: login.json.csrfToken };
}

async function addBill(sess, body) {
  const res = await req('POST', '/api/bills', { cookie: sess.cookie, csrf: sess.csrf, body });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.bill;
}

async function projItem(sess, billId, date) {
  const res = await req('GET', '/api/projection', { cookie: sess.cookie });
  assert.equal(res.status, 200);
  const row = res.json.rows.find((r) => r.date === date);
  return row ? row.due.find((d) => d.billId === billId) : undefined;
}

test('round45 punt: the route moves one occurrence and the guardrails hold', async () => {
  const sess = await signIn('r45-punt@example.com');
  await req('PUT', '/api/settings', { cookie: sess.cookie, csrf: sess.csrf, body: { manualStartBalance: 5000, manualStartDate: plusDays(-30) } });
  const occ1 = plusDays(2);
  const bill = await addBill(sess, { name: 'Punt test', amount: 50, kind: 'bill', frequency: 'monthly', anchor_date: occ1, pay_self: true });
  const occ2 = engine.generateOccurrences(bill, plusDays(3), plusDays(80))[0];
  assert.ok(occ2 && occ2 > occ1, 'the series has a next occurrence');

  // Target on/before the original day.
  let r = await req('PUT', `/api/bills/${bill.id}/override`, { cookie: sess.cookie, csrf: sess.csrf, body: { date: occ1, movedTo: occ1 } });
  assert.equal(r.status, 400);
  assert.match(r.json.message, /after the day it was due/);

  // Target on the next occurrence — doubling up is refused.
  r = await req('PUT', `/api/bills/${bill.id}/override`, { cookie: sess.cookie, csrf: sess.csrf, body: { date: occ1, movedTo: occ2 } });
  assert.equal(r.status, 400);
  assert.match(r.json.message, /on top of the next one/);

  // Skip and punt in one request — refused.
  r = await req('PUT', `/api/bills/${bill.id}/override`, { cookie: sess.cookie, csrf: sess.csrf, body: { date: occ1, skipped: true, movedTo: plusDays(5) } });
  assert.equal(r.status, 400);
  assert.match(r.json.message, /not both/);

  // A legal punt: five days later.
  const target = plusDays(5);
  r = await req('PUT', `/api/bills/${bill.id}/override`, { cookie: sess.cookie, csrf: sess.csrf, body: { date: occ1, movedTo: target } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(await projItem(sess, bill.id, occ1), undefined, 'the original day is empty');
  const moved = await projItem(sess, bill.id, target);
  assert.ok(moved && moved.punted === true && moved.puntedFrom === occ1, 'the occurrence wears its punt on the new day');
  const seriesNext = await projItem(sess, bill.id, occ2);
  assert.ok(seriesNext && !seriesNext.punted, 'the next occurrence did not move');

  // The day before the next occurrence is the last legal target.
  r = await req('PUT', `/api/bills/${bill.id}/override`, { cookie: sess.cookie, csrf: sess.csrf, body: { date: occ1, movedTo: plusDays(-1, occ2) } });
  assert.equal(r.status, 200, 'punting to the day before the next occurrence is allowed');

  // Move it back: DELETE clears the override, the day is restored.
  r = await req('DELETE', `/api/bills/${bill.id}/override/${occ1}`, { cookie: sess.cookie, csrf: sess.csrf });
  assert.equal(r.status, 200);
  const restored = await projItem(sess, bill.id, occ1);
  assert.ok(restored && !restored.punted, 'the occurrence is back on its own day');
});

test('round45 punt: a punt may not land on a day that has gone by', async () => {
  const sess = await signIn('r45-punt-past@example.com');
  await req('PUT', '/api/settings', { cookie: sess.cookie, csrf: sess.csrf, body: { manualStartBalance: 5000, manualStartDate: plusDays(-30) } });
  const past = plusDays(-6);
  const bill = await addBill(sess, { name: 'Old once', amount: 20, kind: 'bill', frequency: 'once', anchor_date: past, pay_self: true });
  const r = await req('PUT', `/api/bills/${bill.id}/override`, { cookie: sess.cookie, csrf: sess.csrf, body: { date: past, movedTo: plusDays(-2) } });
  assert.equal(r.status, 400);
  assert.match(r.json.message, /gone by/);
  /* Round 71 narrowed this rule: round 45 refused to punt a
     past occurrence at all; the refusal now guards only the
     TARGET. The same occurrence punted forward, to a day from
     today on, succeeds — that rescue is pinned in
     test/round71.test.js. */
});

test('round45 punt: an amount change and a punt merge on the one row', async () => {
  const sess = await signIn('r45-punt-merge@example.com');
  await req('PUT', '/api/settings', { cookie: sess.cookie, csrf: sess.csrf, body: { manualStartBalance: 5000, manualStartDate: plusDays(-30) } });
  const occ = plusDays(1);
  const bill = await addBill(sess, { name: 'Merge test', amount: 60, kind: 'bill', frequency: 'monthly', anchor_date: occ, pay_self: true });
  let r = await req('PUT', `/api/bills/${bill.id}/override`, { cookie: sess.cookie, csrf: sess.csrf, body: { date: occ, amount: 42 } });
  assert.equal(r.status, 200);
  r = await req('PUT', `/api/bills/${bill.id}/override`, { cookie: sess.cookie, csrf: sess.csrf, body: { date: occ, movedTo: plusDays(4) } });
  assert.equal(r.status, 200, 'punting after an amount change keeps both');
  const moved = await projItem(sess, bill.id, plusDays(4));
  assert.ok(moved && moved.punted && moved.amount === 42 && moved.overridden,
    'the punted occurrence carries the changed amount too');
});

/* ------------------------------- push ------------------------------- */

test('round45 punt: the due-day push follows the punt', async () => {
  const sess = await signIn('r45-punt-push@example.com');
  await req('PUT', '/api/settings', { cookie: sess.cookie, csrf: sess.csrf, body: { manualStartBalance: 5000, manualStartDate: plusDays(-30) } });
  // Due TOMORROW, punted to the day after.
  const bill = await addBill(sess, { name: 'Punt push', amount: 33, kind: 'bill', frequency: 'once', anchor_date: plusDays(1), pay_self: true });
  const r = await req('PUT', `/api/bills/${bill.id}/override`, { cookie: sess.cookie, csrf: sess.csrf, body: { date: plusDays(1), movedTo: plusDays(2) } });
  assert.equal(r.status, 200, JSON.stringify(r.json));

  // The pass walks every owner in this shared test database, so
  // count only this bill's own alerts.
  const bodies = [];
  const fakeSend = async (ownerId, payload) => { bodies.push(payload.body); };
  const mine = () => bodies.filter((b) => b.includes('Punt push')).length;
  await push.runPushAlertCheck({ today: plusDays(1), sendPush: fakeSend });
  assert.equal(mine(), 0, 'quiet on the day it was originally due');
  await push.runPushAlertCheck({ today: plusDays(2), sendPush: fakeSend });
  assert.equal(mine(), 1, 'the alert fires on the punted day');
});

/* --------------------------- editor UI pins --------------------------- */

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');

function fnBody(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  return src.slice(start, src.indexOf('\n}\n', start));
}

test('round45 punt: the editor gains the fourth choice and its date field', () => {
  /* Round 73 supersedes the UI half of this pin, at Daniel's
     direction: the separate "Punt this once" button is gone —
     a punt IS the date change under "Just this once" now, so
     the button no longer sits above the date it belonged to.
     What round 45 built survives as the card's own "Lands on"
     field (occDate), above the scope buttons, and the server
     behavior pinned below is untouched. */
  assert.ok(!html.includes('id="occPunt"'), 'round 73: the separate Punt button is retired');
  assert.ok(!html.includes('id="occPuntDate"'), 'round 73: and its tucked-away date field with it');
  assert.ok(html.includes('id="occDate"'), 'the day is the card’s own “Lands on” field now');
  assert.ok(html.indexOf('id="occDate"') < html.indexOf('id="occOnce"'),
    'the field stands above the scope buttons it feeds — nothing above its field');
  assert.ok(html.includes('id="occUndoHelp"'), 'the undo help line is swappable for the move-back words');
});

test('round45 punt: the editor prefills the next payday and sends movedTo', () => {
  const open = fnBody(js, 'openOccEditor');
  assert.ok(open.includes('You punted this one from'), 'a punted day says so in the editor');
  assert.ok(open.includes("'Move it back'"), 'a punted day offers Move it back');
  /* Round 73 supersedes the prefill half of this pin: the old
     punt field opened on the next payday as a SUGGESTION of
     where to move. The "Lands on" field means something
     plainer — the day this occurrence lands on — so it opens
     on the day it already lands, and a different value is the
     pick "Just this once" sends as movedTo. */
  assert.ok(open.includes("$('occDate').value = date"), 'the field opens on the day the occurrence lands');
  const once = js.slice(js.indexOf("$('occOnce').addEventListener"), js.indexOf("$('occSkip')"));
  assert.ok(once.includes('movedTo: picked'), '“Just this once” sends a picked day as movedTo');
});

test('round45 punt: listed occurrences wear the "punted from" marker', () => {
  const row = fnBody(js, 'buildN7Row');
  assert.ok(row.includes('punted from ${shortDay(item.puntedFrom)}'), 'the row names the day it was moved off of');
  assert.ok(row.includes("tag.className = 'n7-tag n7-punted';"), 'with its own tag style');
});

/* ----------------------------- export pins ----------------------------- */

test('round45 punt: the export carries the new date and the flow formula moves the money', async () => {
  const ExcelJS = require('exceljs');
  const { buildExportWorkbook } = require('../src/export');
  const bills = [{
    id: 7, name: 'Test bill', amount: 100, kind: 'bill', frequency: 'monthly',
    anchor_date: '2026-01-15', end_date: null, category: null, payday_timing: 0,
    pay_self: 1, interval_count: null, interval_unit: null, archived_at: null, archivedRanges: [],
  }];
  const overrides = [{
    bill_id: 7, date: '2026-02-15', amount: null, skipped: 0, moved_to: '2026-02-20',
    billName: 'Test bill', billKind: 'bill',
  }];
  const buf = await buildExportWorkbook({
    bills, adhoc: [], overrides,
    start: { source: 'manual', startingBalance: 1000, startDate: '2026-01-01' },
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const cs = wb.getWorksheet('One-time changes');
  assert.ok(cs, 'the changes tab exists');
  const headers = cs.getRow(1).values.slice(1);
  assert.ok(headers.includes('New date'), 'the tab has a New date column');
  const g = cs.getRow(2).getCell(7).value;
  assert.ok(g instanceof Date && g.toISOString().slice(0, 10) === '2026-02-20', 'the punt row carries its new date');
  const df = wb.getWorksheet('Daily Flow');
  const f = String(df.getRow(2).getCell(3).value.formula);
  assert.ok(f.includes("'One-time changes'!$G$"), 'the Daily Flow adjustment reads the New date column');
});
