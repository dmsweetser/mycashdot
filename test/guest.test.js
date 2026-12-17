'use strict';

/* Guest demo accounts: the app lands signed-out visitors straight
   into a playable demo (data in the past AND the future), guests can
   edit but never check out, and signing in for real discards the
   guest. Boots the real server against a throwaway DB in mock mode
   (mock-login + mock billing are the conversion paths under test). */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.EDITION = 'full'; // the guest billing refusal tested here is full-side behavior
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-guest-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['guest', 'test', 'secret'].join('-');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '100'; // the suite creates a guest per test

const { app } = require('../src/server');
const { getDb } = require('../src/db');
const engine = require('../src/engine');

let server;
let base;

before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function req(method, p, { body, cookie, csrf } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  const res = await fetch(base + p, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, headers: res.headers };
}

function sessionCookie(res) {
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const found = cookies.find((c) => c.startsWith('mc_session='));
  assert.ok(found, 'expected an mc_session cookie');
  return found.split(';')[0];
}

async function makeGuest() {
  const r = await req('POST', '/api/auth/guest');
  assert.equal(r.status, 201);
  return { cookie: sessionCookie(r), csrf: r.json.csrfToken, user: r.json.user };
}

test('the root lands in the app', async () => {
  const res = await fetch(base + '/', { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/app');
});

test('a guest is created with demo data in the past and the future', async () => {
  const { cookie, user } = await makeGuest();
  assert.equal(user.isGuest, true);
  assert.match(user.email, /@demo\.mycashdot\.local$/);

  const proj = await req('GET', '/api/projection?days=370', { cookie });
  assert.equal(proj.status, 200);
  const today = engine.todayISO();
  const rows = proj.json.rows;
  assert.equal(rows[0].date, engine.addDays(today, -30), 'the walk starts 30 days back');
  const todayRow = rows.find((r) => r.date === today);
  assert.ok(todayRow, 'today is in the walk');
  assert.ok(rows[rows.length - 1].date > today, 'the walk runs into the future');

  // The past is lived, not empty: paychecks and bills landed in it.
  const past = rows.slice(0, 30);
  assert.ok(past.some((r) => r.incomeIn > 0), 'income happened in the past');
  assert.ok(past.some((r) => r.billsOut > 0), 'bills happened in the past');
  assert.ok(past.some((r) => r.due.length > 0), 'past days carry items');

  // Headline numbers describe the current cycle, not the past one.
  assert.equal(proj.json.summary.balanceToday, todayRow.balance);
  assert.ok(proj.json.summary.lowPoint.date >= today, 'the low point is ahead, not behind');
  assert.ok(proj.json.summary.lowPoint.amount < 500, 'the demo dips under the warning line');
});

test('hasData separates the demo from a brand-new account', async () => {
  const guest = await makeGuest();
  const gProj = await req('GET', '/api/projection', { cookie: guest.cookie });
  assert.equal(gProj.json.hasData, true);

  const login = await req('POST', '/api/auth/mock-login', { body: { email: 'brand-new@example.com' } });
  assert.equal(login.status, 201);
  const cookie = sessionCookie(login);
  const rProj = await req('GET', '/api/projection', { cookie });
  assert.equal(rProj.json.hasData, false, 'nothing entered yet');
});

test('guests can play — edits pass the write gate', async () => {
  const { cookie, csrf } = await makeGuest();
  const add = await req('POST', '/api/adhoc', {
    cookie, csrf,
    body: { date: engine.addDays(engine.todayISO(), 2), description: 'Guest test entry', amount: -12.5 },
  });
  assert.equal(add.status, 201);
});

test('guests cannot check out', async () => {
  const { cookie, csrf } = await makeGuest();
  const r = await req('POST', '/api/billing/checkout', { cookie, csrf, body: {} });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'guest_demo');
});

test('signing in for real discards the guest account', async () => {
  const { cookie, user } = await makeGuest();
  const guestId = user.id;
  const login = await req('POST', '/api/auth/mock-login', {
    cookie,
    body: { email: 'real-person@example.com' },
  });
  assert.equal(login.status, 201);
  assert.equal(login.json.user.isGuest, false);
  const row = getDb().prepare('SELECT id FROM users WHERE id = ?').get(guestId);
  assert.equal(row, undefined, 'the guest row is gone');
  const stale = await req('GET', '/api/me', { cookie });
  assert.equal(stale.status, 401, 'the guest session died with it');
});

test('old guests are swept when a new one is created', async () => {
  const db = getDb();
  const info = db
    .prepare("INSERT INTO users (email, subscription_status, is_guest, created_at) VALUES ('guest-old@demo.mycashdot.local', 'none', 1, datetime('now', '-8 days'))")
    .run();
  await makeGuest();
  const row = db.prepare('SELECT id FROM users WHERE id = ?').get(info.lastInsertRowid);
  assert.equal(row, undefined, 'the week-old guest was swept');
});
