'use strict';

/* Round 20: the "I would pay for this" votes. Free edition only —
 * one tap toggles, the (user, feature) primary key makes a duplicate
 * vote impossible, guests are refused, and the only tally is the
 * admin's (ADMIN_EMAIL, read per request so tests can set it). In
 * the full edition the whole layer answers 404. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

delete process.env.EDITION; // free is the default — most cases live there
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-votes-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = crypto.randomBytes(32).toString('base64');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '100';
delete process.env.PLAID_CLIENT_ID;
delete process.env.PLAID_SECRET;
delete process.env.STRIPE_SECRET_KEY;
delete process.env.STRIPE_PRICE_ID;
delete process.env.ADMIN_EMAIL;

const { app } = require('../src/server');
const { getDb } = require('../src/db');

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

function sessionOf(r) {
  return r.headers.getSetCookie().find((c) => c.startsWith('mc_session=')).split(';')[0];
}

async function signIn(email) {
  const r = await req('POST', '/api/auth/mock-login', { body: { email } });
  assert.ok(r.status === 200 || r.status === 201, `mock-login ${email}: ${r.status}`);
  return { cookie: sessionOf(r), csrf: r.json.csrfToken, id: r.json.user.id, email };
}

async function guest() {
  const r = await req('POST', '/api/auth/guest', { body: {} });
  assert.equal(r.status, 201, `guest create: ${r.status}`);
  return { cookie: sessionOf(r), csrf: r.json.csrfToken, id: r.json.user.id };
}

const voteCount = (userId, feature) => getDb()
  .prepare('SELECT COUNT(*) AS n FROM votes WHERE user_id = ? AND feature_key = ?')
  .get(userId, feature).n;

test('free: a vote toggles on and off, and the list follows', async () => {
  delete process.env.EDITION;
  const u = await signIn('voter-a@example.com');
  const on = await req('POST', '/api/votes/bank-sync', { cookie: u.cookie, csrf: u.csrf, body: {} });
  assert.equal(on.status, 201);
  assert.deepEqual(on.json, { feature: 'bank-sync', voted: true });
  let list = await req('GET', '/api/votes', { cookie: u.cookie });
  assert.deepEqual(list.json, { votes: ['bank-sync'] });

  const off = await req('POST', '/api/votes/bank-sync', { cookie: u.cookie, csrf: u.csrf, body: {} });
  assert.equal(off.status, 200);
  assert.deepEqual(off.json, { feature: 'bank-sync', voted: false });
  list = await req('GET', '/api/votes', { cookie: u.cookie });
  assert.deepEqual(list.json, { votes: [] });
});

test('free: all seven features accept votes; an unknown one 404s', async () => {
  delete process.env.EDITION;
  const u = await signIn('voter-b@example.com');
  for (const f of ['bank-sync', 'auto-sort', 'low-alerts', 'morning-note', 'debt-planner', 'spending-buckets', 'more-roads']) {
    const r = await req('POST', `/api/votes/${f}`, { cookie: u.cookie, csrf: u.csrf, body: {} });
    assert.equal(r.status, 201, f);
  }
  const list = await req('GET', '/api/votes', { cookie: u.cookie });
  assert.equal(list.json.votes.length, 7);
  const bad = await req('POST', '/api/votes/teleport', { cookie: u.cookie, csrf: u.csrf, body: {} });
  assert.equal(bad.status, 404);
});

test('free: a duplicate vote cannot exist — on, off, on leaves one row', async () => {
  delete process.env.EDITION;
  const u = await signIn('voter-c@example.com');
  await req('POST', '/api/votes/low-alerts', { cookie: u.cookie, csrf: u.csrf, body: {} });
  assert.equal(voteCount(u.id, 'low-alerts'), 1);
  await req('POST', '/api/votes/low-alerts', { cookie: u.cookie, csrf: u.csrf, body: {} });
  assert.equal(voteCount(u.id, 'low-alerts'), 0);
  await req('POST', '/api/votes/low-alerts', { cookie: u.cookie, csrf: u.csrf, body: {} });
  assert.equal(voteCount(u.id, 'low-alerts'), 1, 'still exactly one row after re-voting');
});

test('free: guests are refused, plainly', async () => {
  delete process.env.EDITION;
  const g = await guest();
  const r = await req('POST', '/api/votes/bank-sync', { cookie: g.cookie, csrf: g.csrf, body: {} });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'sign_in_required');
  assert.equal(voteCount(g.id, 'bank-sync'), 0);
});

test('the tally counts votes and voters — and only the admin can read it', async () => {
  delete process.env.EDITION;
  const admin = await signIn('tally-admin@example.com');
  const other = await signIn('tally-other@example.com');

  process.env.ADMIN_EMAIL = 'tally-admin@example.com';
  try {
    // Baseline first: earlier tests in this file voted too, and the
    // tally is global — so this test asserts the DELTA its own
    // three votes make, not absolute numbers.
    const before = await req('GET', '/api/admin/vote-tally', { cookie: admin.cookie });
    assert.equal(before.status, 200);
    assert.equal(Object.keys(before.json.tally).length, 7, 'every feature reports, voted or not');
    for (const f of Object.keys(before.json.tally)) {
      assert.equal(typeof before.json.tally[f], 'number', `${f} reports a number`);
    }
    await req('POST', '/api/votes/debt-planner', { cookie: admin.cookie, csrf: admin.csrf, body: {} });
    await req('POST', '/api/votes/morning-note', { cookie: admin.cookie, csrf: admin.csrf, body: {} });
    await req('POST', '/api/votes/debt-planner', { cookie: other.cookie, csrf: other.csrf, body: {} });

    const t = await req('GET', '/api/admin/vote-tally', { cookie: admin.cookie });
    assert.equal(t.status, 200);
    assert.equal(t.json.tally['debt-planner'], before.json.tally['debt-planner'] + 2);
    assert.equal(t.json.tally['morning-note'], before.json.tally['morning-note'] + 1);
    assert.equal(t.json.voters, before.json.voters + 2, 'two new distinct voters');

    const notAdmin = await req('GET', '/api/admin/vote-tally', { cookie: other.cookie });
    assert.equal(notAdmin.status, 404, 'a signed-in non-admin gets the same 404 as a missing route');
    const anon = await req('GET', '/api/admin/vote-tally');
    assert.equal(anon.status, 401);
  } finally {
    delete process.env.ADMIN_EMAIL;
  }
  const unconfigured = await req('GET', '/api/admin/vote-tally', { cookie: admin.cookie });
  assert.equal(unconfigured.status, 404, 'no ADMIN_EMAIL configured — nobody is the admin');
});

test('full: the layer is absent — votes 404 both ways, the tally stays admin-only', async () => {
  process.env.EDITION = 'full';
  try {
    const u = await signIn('full-voter@example.com');
    const post = await req('POST', '/api/votes/bank-sync', { cookie: u.cookie, csrf: u.csrf, body: {} });
    assert.equal(post.status, 404);
    const get = await req('GET', '/api/votes', { cookie: u.cookie });
    assert.equal(get.status, 404);
    assert.equal(voteCount(u.id, 'bank-sync'), 0);
  } finally {
    delete process.env.EDITION;
  }
});
