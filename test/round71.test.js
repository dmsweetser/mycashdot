'use strict';

/* Round 71 — the overdue punt (Daniel, Jan 1, 2027: "I can't
   successfully move the date for a bill one time to be a few
   days later"). Round 45's punt refused any occurrence whose
   day had already gone by — and the editor didn't even offer
   the choice, or say why. But an overdue, still-unpaid bill is
   the very one a person wants to push a few days later: it was
   due Dec 31, it's Jan 1, and it still has to be paid. The ban
   made the one-time move impossible exactly where it is most
   wanted.
   The new rule keeps the honest half of the old one — you
   cannot move a bill INTO a day that has already gone by (that
   would rewrite a day already lived) — and drops the other
   half: a past occurrence may be rescued forward, to today or
   any later day, still before the series' next occurrence and
   still within the bill's last day. The editor offers the
   choice for a past day too, says the day has gone by, and
   anchors its date field at today instead of at a payday that
   is itself already gone. */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round71-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round71', 'test', 'secret'].join('-');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '1000';

const engine = require('../src/engine');
const { app } = require('../src/server');

const plusDays = (n, from) => {
  const d = from ? new Date(`${from}T00:00:00Z`) : new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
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
  return { cookie, csrf: login.json.csrfToken };
}

async function addBill(sess, body) {
  const res = await req('POST', '/api/bills', { cookie: sess.cookie, csrf: sess.csrf, body });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.bill;
}

async function projRow(sess, date) {
  const res = await req('GET', '/api/projection', { cookie: sess.cookie });
  assert.equal(res.status, 200);
  return res.json.rows.find((r) => r.date === date);
}
async function projItem(sess, billId, date) {
  const row = await projRow(sess, date);
  return row ? row.due.find((d) => d.billId === billId) : undefined;
}

test('round71: an overdue occurrence can be punted a few days later (Daniel’s case)', async () => {
  const sess = await signIn('r71-overdue@example.com');
  await req('PUT', '/api/settings', { cookie: sess.cookie, csrf: sess.csrf, body: { manualStartBalance: 5000, manualStartDate: plusDays(-30) } });
  // Due yesterday, still unpaid — the New Year's morning shape.
  const due = plusDays(-1);
  const bill = await addBill(sess, { name: 'Overdue monthly', amount: 55, kind: 'bill', frequency: 'monthly', anchor_date: due, pay_self: true });
  const target = plusDays(3);
  const r = await req('PUT', `/api/bills/${bill.id}/override`, { cookie: sess.cookie, csrf: sess.csrf, body: { date: due, movedTo: target } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(await projItem(sess, bill.id, due), undefined, 'the day it slipped off no longer carries it');
  const moved = await projItem(sess, bill.id, target);
  assert.ok(moved && moved.punted === true && moved.puntedFrom === due, 'it lands on the new day, wearing its punt');
  const next = engine.generateOccurrences(bill, plusDays(1), plusDays(80))[0];
  const seriesNext = await projItem(sess, bill.id, next);
  assert.ok(seriesNext && !seriesNext.punted, 'the next occurrence did not move');
});

test('round71: an overdue occurrence can be rescued to today itself', async () => {
  const sess = await signIn('r71-today@example.com');
  await req('PUT', '/api/settings', { cookie: sess.cookie, csrf: sess.csrf, body: { manualStartBalance: 5000, manualStartDate: plusDays(-30) } });
  const due = plusDays(-4);
  const bill = await addBill(sess, { name: 'Due last week', amount: 25, kind: 'bill', frequency: 'monthly', anchor_date: due, pay_self: true });
  const todayD = engine.todayISO();
  const r = await req('PUT', `/api/bills/${bill.id}/override`, { cookie: sess.cookie, csrf: sess.csrf, body: { date: due, movedTo: todayD } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const moved = await projItem(sess, bill.id, todayD);
  assert.ok(moved && moved.punted === true, 'it lands today instead');
});

test('round71: a past occurrence still cannot be moved into the past', async () => {
  const sess = await signIn('r71-stillpast@example.com');
  await req('PUT', '/api/settings', { cookie: sess.cookie, csrf: sess.csrf, body: { manualStartBalance: 5000, manualStartDate: plusDays(-30) } });
  const due = plusDays(-6);
  const bill = await addBill(sess, { name: 'Older still', amount: 25, kind: 'bill', frequency: 'monthly', anchor_date: due, pay_self: true });
  const r = await req('PUT', `/api/bills/${bill.id}/override`, { cookie: sess.cookie, csrf: sess.csrf, body: { date: due, movedTo: plusDays(-2) } });
  assert.equal(r.status, 400);
  assert.match(r.json.message, /gone by/, 'the refusal names the real rule: the NEW day cannot be a day already lived');
});

test('round71: the doubling-up guard still binds a rescued punt', async () => {
  const sess = await signIn('r71-doubling@example.com');
  await req('PUT', '/api/settings', { cookie: sess.cookie, csrf: sess.csrf, body: { manualStartBalance: 5000, manualStartDate: plusDays(-30) } });
  const due = plusDays(-1);
  const bill = await addBill(sess, { name: 'Weekly overdue', amount: 30, kind: 'bill', frequency: 'weekly', anchor_date: due, pay_self: true });
  const next = plusDays(6); // the weekly series' next occurrence
  let r = await req('PUT', `/api/bills/${bill.id}/override`, { cookie: sess.cookie, csrf: sess.csrf, body: { date: due, movedTo: next } });
  assert.equal(r.status, 400);
  assert.match(r.json.message, /on top of the next one/);
  r = await req('PUT', `/api/bills/${bill.id}/override`, { cookie: sess.cookie, csrf: sess.csrf, body: { date: due, movedTo: plusDays(5) } });
  assert.equal(r.status, 200, 'the day before the next one is still a legal rescue');
});

/* --------------------------- editor UI pins --------------------------- */

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
function fnBody(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  return src.slice(start, src.indexOf('\n}\n', start));
}

test('round71: the editor offers the punt for a day that has gone by, and says so', () => {
  const open = fnBody(js, 'openOccEditor');
  assert.ok(!open.includes('ownDate >= todayISO()'), 'the punt choice no longer steps aside for a past day');
  assert.ok(open.includes('has gone by'), 'the editor tells the person the day has gone by and the move is still theirs');
  assert.ok(open.includes('earliest'), 'the date field’s earliest day is named once and used for both the gate and the field');
});
