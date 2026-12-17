'use strict';

/* One-time occurrence changes ("just this once") + the low-cash
   threshold setting. Engine semantics are tested purely; the API is
   tested against the real server on a throwaway database. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-ovr-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['ovr', 'test', 'secret'].join('-');
delete process.env.MOCK_MODE;

const engine = require('../src/engine');
const { app } = require('../src/server');
const mailer = require('../src/mailer');

/* ------------------------------ engine ------------------------------ */

const BILLS = [
  { id: 7, name: 'Electric', amount: 100, kind: 'bill', frequency: 'monthly', anchor_date: '2027-01-10', end_date: null, active: 1 },
];

test('engine: a one-time amount change moves only that day', () => {
  const overrides = new Map([['7|2027-02-10', { amount: 160 }]]);
  const { rows } = engine.projectDaily({
    startingBalance: 1000, startDate: '2027-01-01', days: 60, bills: BILLS, overrides,
  });
  const jan = rows.find((r) => r.date === '2027-01-10');
  const feb = rows.find((r) => r.date === '2027-02-10');
  assert.equal(jan.due[0].amount, 100);
  assert.equal(jan.due[0].overridden, undefined);
  assert.equal(feb.due[0].amount, 160);
  assert.equal(feb.due[0].overridden, true);
  assert.equal(feb.due[0].seriesAmount, 100);
  assert.equal(feb.due[0].billId, 7);
  assert.equal(rows.find((r) => r.date === '2027-02-09').balance, 900);
  assert.equal(feb.balance, 740);
});

test('engine: one-time entries carry their id so the UI can edit them', () => {
  const { rows } = engine.projectDaily({
    startingBalance: 500, startDate: '2027-01-01', days: 10, bills: [],
    adhoc: [{ id: 42, date: '2027-01-03', description: 'Gift', amount: -25 }],
  });
  const day = rows.find((r) => r.date === '2027-01-03');
  assert.equal(day.due[0].kind, 'adhoc');
  assert.equal(day.due[0].adhocId, 42);
  assert.equal(day.balance, 475);
});

test('engine: a skipped once is listed but counts for nothing', () => {
  const overrides = new Map([['7|2027-01-10', { skipped: true }]]);
  const { rows } = engine.projectDaily({
    startingBalance: 1000, startDate: '2027-01-01', days: 40, bills: BILLS, overrides,
  });
  const jan = rows.find((r) => r.date === '2027-01-10');
  assert.equal(jan.due.length, 1);
  assert.equal(jan.due[0].skipped, true);
  assert.equal(jan.billsOut, 0);
  assert.equal(jan.balance, 1000);
});

/* ------------------------------- API -------------------------------- */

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
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, headers: res.headers };
}

async function signIn(email) {
  let captured = null;
  mailer.setTransport(async (message) => { captured = message; return { delivered: true }; });
  try {
    await req('POST', '/api/auth/request-code', { body: { email } });
    const r = await req('POST', '/api/auth/verify-code', { body: { email, code: captured.code } });
    const cookie = r.headers.getSetCookie().find((c) => c.startsWith('mc_session=')).split(';')[0];
    return { cookie, csrf: r.json.csrfToken };
  } finally {
    mailer.setTransport(null);
  }
}

const iso = (d) => d.toISOString().slice(0, 10);
const plusDays = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return iso(d); };

test('api: threshold defaults to 500, saves on its own, never wipes other settings', async () => {
  const a = await signIn('thresh@example.com');
  let me = await req('GET', '/api/me', { cookie: a.cookie });
  assert.equal(me.json.user.cashThreshold, 500);

  await req('PUT', '/api/settings', { cookie: a.cookie, csrf: a.csrf, body: { manualStartBalance: 1234, manualStartDate: plusDays(0) } });
  const saved = await req('PUT', '/api/settings', { cookie: a.cookie, csrf: a.csrf, body: { cashThreshold: 250 } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.user.cashThreshold, 250);
  assert.equal(saved.json.user.manualStartBalance, 1234, 'partial save must not wipe the starting balance');

  const bad = await req('PUT', '/api/settings', { cookie: a.cookie, csrf: a.csrf, body: { cashThreshold: -5 } });
  assert.equal(bad.status, 400);
});

test('api: glasses default to none, save on their own, and survive alongside other settings', async () => {
  const a = await signIn('glasses@example.com');
  let me = await req('GET', '/api/me', { cookie: a.cookie });
  assert.equal(me.json.user.glassesStyle, 'none');

  const saved = await req('PUT', '/api/settings', { cookie: a.cookie, csrf: a.csrf, body: { glassesStyle: 'round' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.user.glassesStyle, 'round');

  // A later partial save of something else must not wipe the glasses.
  await req('PUT', '/api/settings', { cookie: a.cookie, csrf: a.csrf, body: { cashThreshold: 250 } });
  me = await req('GET', '/api/me', { cookie: a.cookie });
  assert.equal(me.json.user.glassesStyle, 'round');
  assert.equal(me.json.user.cashThreshold, 250);

  const bad = await req('PUT', '/api/settings', { cookie: a.cookie, csrf: a.csrf, body: { glassesStyle: 'monocle' } });
  assert.equal(bad.status, 400);
  me = await req('GET', '/api/me', { cookie: a.cookie });
  assert.equal(me.json.user.glassesStyle, 'round', 'a refused save changes nothing');
});

test('api: every glasses style saves — the original four and the new four', async () => {
  const a = await signIn('glasses2@example.com');
  for (const style of ['none', 'round', 'square', 'sun', 'star', 'heart', 'aviator', 'readers']) {
    const saved = await req('PUT', '/api/settings', { cookie: a.cookie, csrf: a.csrf, body: { glassesStyle: style } });
    assert.equal(saved.status, 200, `${style} should save`);
    assert.equal(saved.json.user.glassesStyle, style);
  }
  const me = await req('GET', '/api/me', { cookie: a.cookie });
  assert.equal(me.json.user.glassesStyle, 'readers', 'the last style picked is the one that sticks');
});

test('api: just-this-once change, skip, and undo all reach the projection', async () => {
  const a = await signIn('ovr@example.com');
  await req('PUT', '/api/settings', { cookie: a.cookie, csrf: a.csrf, body: { manualStartBalance: 1000, manualStartDate: plusDays(0) } });
  const anchor = plusDays(2);
  const created = await req('POST', '/api/bills', {
    cookie: a.cookie, csrf: a.csrf,
    body: { name: 'Electric', amount: 100, kind: 'bill', frequency: 'monthly', anchor_date: anchor },
  });
  assert.equal(created.status, 201);
  const billId = created.json.bill.id;

  const dueOn = async (date) => {
    const p = await req('GET', '/api/projection?days=40', { cookie: a.cookie });
    const row = p.json.rows.find((r) => r.date === date);
    return row ? row.due.find((d) => d.billId === billId) : undefined;
  };

  // Not a day of the series -> 400.
  const badDate = await req('PUT', `/api/bills/${billId}/override`, { cookie: a.cookie, csrf: a.csrf, body: { date: plusDays(3), amount: 55 } });
  assert.equal(badDate.status, 400);

  // Just this once: $100 -> $55 on the first occurrence.
  const put = await req('PUT', `/api/bills/${billId}/override`, { cookie: a.cookie, csrf: a.csrf, body: { date: anchor, amount: 55 } });
  assert.equal(put.status, 200);
  let item = await dueOn(anchor);
  assert.equal(item.amount, 55);
  assert.equal(item.overridden, true);
  assert.equal(item.seriesAmount, 100);

  // Skip the next occurrence.
  const next = (() => { const d = new Date(anchor); d.setUTCMonth(d.getUTCMonth() + 1); return iso(d); })();
  const skip = await req('PUT', `/api/bills/${billId}/override`, { cookie: a.cookie, csrf: a.csrf, body: { date: next, skipped: true } });
  assert.equal(skip.status, 200);
  item = await dueOn(next);
  assert.equal(item.skipped, true);

  // Undo both.
  await req('DELETE', `/api/bills/${billId}/override/${anchor}`, { cookie: a.cookie, csrf: a.csrf });
  await req('DELETE', `/api/bills/${billId}/override/${next}`, { cookie: a.cookie, csrf: a.csrf });
  item = await dueOn(anchor);
  assert.equal(item.amount, 100);
  assert.equal(item.overridden, undefined);

  // Another user's bill is a 404, not a leak.
  const b = await signIn('other@example.com');
  const alien = await req('PUT', `/api/bills/${billId}/override`, { cookie: b.cookie, csrf: b.csrf, body: { date: anchor, amount: 1 } });
  assert.equal(alien.status, 404);
});
