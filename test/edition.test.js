'use strict';

/* The EDITION flag (src/edition.js): EDITION=free is the manual-only
   product — no Plaid routes, no Stripe routes, no subscription gate —
   and it is the DEFAULT. EDITION=full is the app exactly as it was.
   The flag is read per request (like mockMode), so this file toggles
   process.env.EDITION between cases in one process. Mock mode is on
   so the full side's simulated bank/billing answers are reachable. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

delete process.env.EDITION; // the default must be the free side
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-edition-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = crypto.randomBytes(32).toString('base64');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '100';
delete process.env.PLAID_CLIENT_ID;
delete process.env.PLAID_SECRET;
delete process.env.STRIPE_SECRET_KEY;
delete process.env.STRIPE_PRICE_ID;

const { app } = require('../src/server');
const { getDb } = require('../src/db');
const { edition } = require('../src/edition');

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
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTML pages */ }
  return { status: res.status, json, text, headers: res.headers };
}

async function signIn(email) {
  const r = await req('POST', '/api/auth/mock-login', { body: { email } });
  assert.ok(r.status === 200 || r.status === 201, `mock-login ${email}: ${r.status}`);
  const cookie = r.headers.getSetCookie().find((c) => c.startsWith('mc_session=')).split(';')[0];
  return { cookie, csrf: r.json.csrfToken, id: r.json.user.id, email };
}

const plusDays = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const billBody = { name: 'Rent', amount: 1200, kind: 'bill', frequency: 'monthly', anchor_date: plusDays(3) };

function lapse(userId) {
  getDb().prepare("UPDATE users SET subscription_status = 'none', trial_ends_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 86400000).toISOString(), userId);
}

test('config: free is the default, full only when asked, junk means free', async () => {
  delete process.env.EDITION;
  assert.equal(edition(), 'free');
  let cfg = await req('GET', '/api/config');
  assert.equal(cfg.json.edition, 'free');

  process.env.EDITION = 'nonsense';
  assert.equal(edition(), 'free');
  cfg = await req('GET', '/api/config');
  assert.equal(cfg.json.edition, 'free');

  process.env.EDITION = 'full';
  assert.equal(edition(), 'full');
  cfg = await req('GET', '/api/config');
  assert.equal(cfg.json.edition, 'full');
  delete process.env.EDITION;
});

test('free: every Plaid route answers 404, mock connect included', async () => {
  delete process.env.EDITION;
  const u = await signIn('free-plaid@example.com');
  for (const [method, p] of [
    ['GET', '/api/plaid/status'],
    ['POST', '/api/plaid/mock-connect'],
    ['POST', '/api/plaid/link-token'],
    ['POST', '/api/plaid/exchange'],
    ['POST', '/api/plaid/sync'],
    ['POST', '/api/plaid/disconnect'],
  ]) {
    const r = await req(method, p, { cookie: u.cookie, csrf: u.csrf, body: method === 'POST' ? {} : undefined });
    assert.equal(r.status, 404, `${method} ${p} in free edition`);
    assert.equal(r.json.error, 'not_found');
  }
});

test('free: every billing route answers 404', async () => {
  delete process.env.EDITION;
  const u = await signIn('free-billing@example.com');
  for (const [method, p] of [
    ['GET', '/api/billing/status'],
    ['POST', '/api/billing/checkout'],
    ['POST', '/api/billing/portal'],
  ]) {
    const r = await req(method, p, { cookie: u.cookie, csrf: u.csrf, body: method === 'POST' ? {} : undefined });
    assert.equal(r.status, 404, `${method} ${p} in free edition`);
    assert.equal(r.json.error, 'not_found');
  }
});

test('free: the subscription gate never blocks a manual write', async () => {
  delete process.env.EDITION;
  const u = await signIn('free-lapsed@example.com');
  lapse(u.id); // trial over, no subscription — read-only in the full edition
  const created = await req('POST', '/api/bills', { cookie: u.cookie, csrf: u.csrf, body: billBody });
  assert.equal(created.status, 201, 'a lapsed user still edits in the free edition');
  const settings = await req('PUT', '/api/settings', {
    cookie: u.cookie, csrf: u.csrf,
    body: { manualStartBalance: 900, manualStartDate: plusDays(0) },
  });
  assert.equal(settings.status, 200);
});

test('free: a read buddy is still refused (the role gate is not the plan gate)', async () => {
  delete process.env.EDITION;
  const owner = await signIn('free-owner@example.com');
  const reader = await signIn('free-reader@example.com');
  const add = await req('POST', '/api/buddies', {
    cookie: owner.cookie, csrf: owner.csrf,
    body: { email: 'free-reader@example.com', role: 'read' },
  });
  assert.equal(add.status, 201);
  const write = await req('POST', '/api/bills', {
    cookie: reader.cookie, csrf: reader.csrf, household: owner.id, body: billBody,
  });
  assert.equal(write.status, 403);
  assert.equal(write.json.error, 'read_only');
});

test('free: the served app shell carries no Plaid library', async () => {
  delete process.env.EDITION;
  const res = await fetch(`${base}/app`);
  const html = await res.text();
  assert.ok(!html.includes('cdn.plaid.com'), 'no Plaid script tag on the free side');
});

test('full: the app as it was — mock bank, mock billing, and the gate', async () => {
  process.env.EDITION = 'full';
  try {
    const u = await signIn('full-user@example.com');
    const connect = await req('POST', '/api/plaid/mock-connect', { cookie: u.cookie, csrf: u.csrf, body: {} });
    assert.ok(connect.status === 200 || connect.status === 201, `mock connect works on the full side (${connect.status})`);
    const checkout = await req('POST', '/api/billing/checkout', { cookie: u.cookie, csrf: u.csrf, body: {} });
    assert.equal(checkout.status, 200);
    assert.deepEqual(checkout.json, { mock: true, url: '/app' });

    const lapsed = await signIn('full-lapsed@example.com');
    lapse(lapsed.id);
    const blocked = await req('POST', '/api/bills', { cookie: lapsed.cookie, csrf: lapsed.csrf, body: billBody });
    assert.equal(blocked.status, 402, 'the subscription gate still gates on the full side');
    assert.equal(blocked.json.error, 'subscription_required');

    const res = await fetch(`${base}/app`);
    const html = await res.text();
    assert.ok(html.includes('cdn.plaid.com'), 'the Plaid library ships on the full side');
  } finally {
    delete process.env.EDITION;
  }
});
