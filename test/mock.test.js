'use strict';

/* Mock mode (MOCK_MODE=1): simulated email / Plaid / Stripe.
   Boots the real server on an ephemeral port against a throwaway DB.
   Env must be set before requiring the server (db is a lazy singleton
   keyed off DATA_DIR; mockMode() itself is read per-request, which is
   what lets this file toggle the flag inside one process). */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.EDITION = 'full'; // this suite exercises the full side (Plaid/Stripe simulation)
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-mock-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = 'mock-test-code-secret';
delete process.env.MOCK_MODE;
delete process.env.PLAID_CLIENT_ID;
delete process.env.PLAID_SECRET;
delete process.env.STRIPE_SECRET_KEY;
delete process.env.STRIPE_PRICE_ID;

const { app } = require('../src/server');
const { getDb } = require('../src/db');
const mailer = require('../src/mailer');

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
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  const res = await fetch(base + p, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTML pages */ }
  return { status: res.status, json, text, headers: res.headers };
}

function sessionCookie(res) {
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const found = cookies.find((c) => c.startsWith('mc_session='));
  assert.ok(found, 'expected an mc_session cookie');
  return found.split(';')[0];
}

/** Full code sign-in for `email`, capturing the code via the injected
    mail transport (mock-off path). Returns { cookie, csrf }. */
async function signIn(email) {
  let captured = null;
  mailer.setTransport(async (message) => {
    captured = message;
    return { delivered: true };
  });
  try {
    const r1 = await req('POST', '/api/auth/request-code', { body: { email } });
    assert.equal(r1.status, 200);
    assert.ok(captured && captured.code, 'transport should have captured a code');
    const r2 = await req('POST', '/api/auth/verify-code', { body: { email, code: captured.code } });
    assert.ok(r2.status === 200 || r2.status === 201, `verify-code -> ${r2.status}`);
    return { cookie: sessionCookie(r2), csrf: r2.json.csrfToken };
  } finally {
    mailer.setTransport(null);
  }
}

test('mock-login: 404 with mock OFF, email-only sign-in with mock ON', async () => {
  delete process.env.MOCK_MODE;
  const off = await req('POST', '/api/auth/mock-login', { body: { email: 'skipcode@example.com' } });
  assert.equal(off.status, 404, 'mock-login must not exist with mock mode off');

  process.env.MOCK_MODE = '1';
  try {
    const r = await req('POST', '/api/auth/mock-login', { body: { email: 'skipcode@example.com' } });
    assert.equal(r.status, 201, 'first mock-login creates the account');
    assert.equal(r.json.user.email, 'skipcode@example.com');
    const cookie = sessionCookie(r);
    const meRes = await req('GET', '/api/me', { cookie });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.json.user.email, 'skipcode@example.com');

    const again = await req('POST', '/api/auth/mock-login', { body: { email: 'skipcode@example.com' } });
    assert.equal(again.status, 200, 'second mock-login is a plain sign-in');

    const bad = await req('POST', '/api/auth/mock-login', { body: { email: 'not-an-email' } });
    assert.equal(bad.status, 400);
  } finally {
    delete process.env.MOCK_MODE;
  }
});

test('mock OFF: config says so, mock routes 404, billing still 503', async () => {
  delete process.env.MOCK_MODE;

  const cfg = await req('GET', '/api/config');
  assert.equal(cfg.status, 200);
  assert.deepEqual(cfg.json, { mockMode: false, goatcounterCode: null, edition: 'full', vapidPublicKey: null });

  const outbox = await req('GET', '/mock-outbox');
  assert.equal(outbox.status, 404);

  const a = await signIn('mockoff@example.com');
  const connect = await req('POST', '/api/plaid/mock-connect', { cookie: a.cookie, csrf: a.csrf, body: {} });
  assert.equal(connect.status, 404, 'mock-connect must not exist with mock mode off');

  const checkout = await req('POST', '/api/billing/checkout', { cookie: a.cookie, csrf: a.csrf, body: {} });
  assert.equal(checkout.status, 503);
  assert.equal(checkout.json.error, 'billing_not_configured');
});

test('mock ON: outbox delivers codes, mock bank connects, billing simulates', async () => {
  process.env.MOCK_MODE = '1';
  try {
    const cfg = await req('GET', '/api/config');
    assert.deepEqual(cfg.json, { mockMode: true, goatcounterCode: null, edition: 'full', vapidPublicKey: null });

    // Sign in a fresh user entirely through the mock outbox.
    const email = 'mockon@example.com';
    const r1 = await req('POST', '/api/auth/request-code', { body: { email } });
    assert.equal(r1.status, 200);

    const page = await req('GET', '/mock-outbox');
    assert.equal(page.status, 200);
    assert.match(page.text, /only in mock mode/i);
    assert.ok(page.text.includes(email), 'outbox page lists the recipient');

    const row = getDb()
      .prepare('SELECT code FROM mock_outbox WHERE email = ? ORDER BY id DESC LIMIT 1')
      .get(email);
    assert.ok(row && /^\d{6}$/.test(row.code), 'mock outbox stored the issued code');
    assert.ok(page.text.includes(row.code), 'outbox page shows the code');

    const r2 = await req('POST', '/api/auth/verify-code', { body: { email, code: row.code } });
    assert.equal(r2.status, 201);
    const session = { cookie: sessionCookie(r2), csrf: r2.json.csrfToken };

    // Mock Plaid connect.
    const connect = await req('POST', '/api/plaid/mock-connect', { ...session, body: {} });
    assert.equal(connect.status, 201);
    assert.equal(connect.json.mock, true);
    assert.equal(connect.json.institution, 'Mock Bank');

    const accounts = await req('GET', '/api/accounts', { cookie: session.cookie });
    assert.equal(accounts.json.accounts.length, 1);
    assert.equal(accounts.json.accounts[0].name, 'Mock Checking');
    assert.equal(accounts.json.accounts[0].mask, '1234');
    assert.equal(accounts.json.accounts[0].current_balance, 2847.16);

    const userId = r2.json.user.id;
    const { n } = getDb()
      .prepare('SELECT COUNT(*) AS n FROM plaid_transactions WHERE user_id = ?')
      .get(userId);
    assert.equal(n, 10, 'mock connect seeds ten transactions');

    const sync = await req('POST', '/api/plaid/sync', { ...session, body: {} });
    assert.equal(sync.status, 200);
    assert.equal(sync.json.mock, true);

    // Mock Stripe checkout flips the local status to active.
    const checkout = await req('POST', '/api/billing/checkout', { ...session, body: {} });
    assert.equal(checkout.status, 200);
    assert.deepEqual(checkout.json, { mock: true, url: '/app' });
    const me = await req('GET', '/api/me', { cookie: session.cookie });
    assert.equal(me.json.user.subscriptionStatus, 'active');

    const portal = await req('POST', '/api/billing/portal', { ...session, body: {} });
    assert.deepEqual(portal.json, { mock: true, url: '/app' });

    // Disconnect works in mock mode (no Plaid keys configured at all).
    const disconnect = await req('POST', '/api/plaid/disconnect', { ...session, body: {} });
    assert.equal(disconnect.status, 200);
    const after = await req('GET', '/api/accounts', { cookie: session.cookie });
    assert.equal(after.json.accounts.length, 0);
  } finally {
    delete process.env.MOCK_MODE;
  }
});

test('mock OFF again: the routes disappear', async () => {
  const outbox = await req('GET', '/mock-outbox');
  assert.equal(outbox.status, 404);
  const cfg = await req('GET', '/api/config');
  assert.deepEqual(cfg.json, { mockMode: false, goatcounterCode: null, edition: 'full', vapidPublicKey: null });
});
