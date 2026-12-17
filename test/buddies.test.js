'use strict';

/* Buddy list: an owner shares their household by email with a
   'read' buddy (can look) or an 'edit' buddy (can change things).
   This suite walks the whole authorization matrix against the real
   server in mock mode: what each role may see and do, what stays
   owner-only, and what a stranger (or an ex-buddy) gets — 404. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.EDITION = 'full'; // buddy refusals on the billing/plaid routes are full-side behavior
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-buddies-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['buddies', 'test', 'secret'].join('-');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '100';

const { app } = require('../src/server');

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
  const json = await res.json().catch(() => null);
  return { status: res.status, json, headers: res.headers };
}

async function signIn(email) {
  const r = await req('POST', '/api/auth/mock-login', { body: { email } });
  assert.ok(r.status === 200 || r.status === 201, `mock-login ${email}: ${r.status}`);
  const cookie = r.headers.getSetCookie().find((c) => c.startsWith('mc_session=')).split(';')[0];
  return { cookie, csrf: r.json.csrfToken, id: r.json.user.id, email };
}

const iso = (d) => d.toISOString().slice(0, 10);
const plusDays = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return iso(d); };

/* Shared cast, set up once: an owner with one bill, a read buddy,
   an edit buddy, and a stranger with no share at all. */
let owner; let reader; let editor; let stranger;
let rentId;

test('setup: owner adds a read buddy and an edit buddy', async () => {
  owner = await signIn('owner@example.com');
  reader = await signIn('reader@example.com');
  editor = await signIn('editor@example.com');
  stranger = await signIn('stranger@example.com');

  await req('PUT', '/api/settings', {
    cookie: owner.cookie, csrf: owner.csrf,
    body: { manualStartBalance: 2000, manualStartDate: plusDays(0) },
  });
  const created = await req('POST', '/api/bills', {
    cookie: owner.cookie, csrf: owner.csrf,
    body: { name: 'Rent', amount: 1200, kind: 'bill', frequency: 'monthly', anchor_date: plusDays(3) },
  });
  assert.equal(created.status, 201);
  rentId = created.json.bill.id;

  const addReader = await req('POST', '/api/buddies', {
    cookie: owner.cookie, csrf: owner.csrf, body: { email: 'reader@example.com', role: 'read' },
  });
  assert.equal(addReader.status, 201);
  assert.equal(addReader.json.buddy.role, 'read');
  const addEditor = await req('POST', '/api/buddies', {
    cookie: owner.cookie, csrf: owner.csrf, body: { email: 'editor@example.com', role: 'edit' },
  });
  assert.equal(addEditor.status, 201);
  assert.equal(addEditor.json.buddy.role, 'edit');

  const list = await req('GET', '/api/buddies', { cookie: owner.cookie });
  assert.equal(list.json.buddies.length, 2);

  // The buddy list is the owner's alone to manage.
  const self = await req('POST', '/api/buddies', {
    cookie: owner.cookie, csrf: owner.csrf, body: { email: 'owner@example.com', role: 'read' },
  });
  assert.equal(self.status, 400);
});

test('read buddy: sees the household, changes nothing', async () => {
  const me = await req('GET', '/api/me', { cookie: reader.cookie });
  const shared = me.json.households.find((h) => h.ownerId === owner.id);
  assert.ok(shared, 'the shared household is offered to the read buddy');
  assert.equal(shared.role, 'read');
  assert.equal(shared.ownerEmail, 'owner@example.com');

  const bills = await req('GET', '/api/bills', { cookie: reader.cookie, household: owner.id });
  assert.equal(bills.status, 200);
  assert.ok(bills.json.bills.some((b) => b.id === rentId), 'read buddy sees the owner\'s rent');

  const proj = await req('GET', '/api/projection?days=30', { cookie: reader.cookie, household: owner.id });
  assert.equal(proj.status, 200);
  assert.equal(proj.json.household.role, 'read');

  const write = await req('POST', '/api/bills', {
    cookie: reader.cookie, csrf: reader.csrf, household: owner.id,
    body: { name: 'Nope', amount: 1, kind: 'bill', frequency: 'once', anchor_date: plusDays(1) },
  });
  assert.equal(write.status, 403, 'read buddy write is refused');
  assert.equal(write.json.error, 'read_only');

  const del = await req('DELETE', `/api/bills/${rentId}`, {
    cookie: reader.cookie, csrf: reader.csrf, household: owner.id,
  });
  assert.equal(del.status, 403);

  const thresh = await req('PUT', '/api/settings', {
    cookie: reader.cookie, csrf: reader.csrf, household: owner.id, body: { cashThreshold: 1 },
  });
  assert.equal(thresh.status, 403);
});

test('edit buddy: changes data, but owner-only doors stay shut', async () => {
  const add = await req('POST', '/api/bills', {
    cookie: editor.cookie, csrf: editor.csrf, household: owner.id,
    body: { name: 'Groceries', amount: 150, kind: 'bill', frequency: 'weekly', anchor_date: plusDays(1) },
  });
  assert.equal(add.status, 201, 'edit buddy can add a bill');
  const ownersView = await req('GET', '/api/bills', { cookie: owner.cookie });
  assert.ok(ownersView.json.bills.some((b) => b.name === 'Groceries'), 'the owner sees the buddy\'s bill');

  const adhoc = await req('POST', '/api/adhoc', {
    cookie: editor.cookie, csrf: editor.csrf, household: owner.id,
    body: { date: plusDays(2), description: 'Gas', amount: -40 },
  });
  assert.equal(adhoc.status, 201, 'edit buddy can add a one-time entry');

  // The low-cash warning is the owner's number, and an edit buddy
  // may move it.
  const thresh = await req('PUT', '/api/settings', {
    cookie: editor.cookie, csrf: editor.csrf, household: owner.id, body: { cashThreshold: 300 },
  });
  assert.equal(thresh.status, 200);
  assert.equal(thresh.json.owner.cashThreshold, 300);

  // …but the starting balance is the owner's own.
  const start = await req('PUT', '/api/settings', {
    cookie: editor.cookie, csrf: editor.csrf, household: owner.id, body: { manualStartBalance: 5 },
  });
  assert.equal(start.status, 403);

  // Billing, buddy management, bank connections, deletion: owner-only.
  const billing = await req('POST', '/api/billing/checkout', {
    cookie: editor.cookie, csrf: editor.csrf, household: owner.id,
  });
  assert.equal(billing.status, 403, 'edit buddy cannot check out for the owner');

  const buddies = await req('POST', '/api/buddies', {
    cookie: editor.cookie, csrf: editor.csrf, household: owner.id,
    body: { email: 'sneaky@example.com', role: 'edit' },
  });
  assert.equal(buddies.status, 403, 'edit buddy cannot manage buddies');

  const plaid = await req('POST', '/api/plaid/mock-connect', {
    cookie: editor.cookie, csrf: editor.csrf, household: owner.id,
  });
  assert.equal(plaid.status, 403, 'edit buddy cannot connect a bank');

  const del = await req('DELETE', '/api/account', {
    cookie: editor.cookie, csrf: editor.csrf, household: owner.id,
  });
  assert.equal(del.status, 403, 'edit buddy cannot delete the account');
  const stillThere = await req('GET', '/api/me', { cookie: owner.cookie });
  assert.equal(stillThere.status, 200, 'the owner account is untouched');
});

test('stranger: a household they were never given is a 404', async () => {
  const bills = await req('GET', '/api/bills', { cookie: stranger.cookie, household: owner.id });
  assert.equal(bills.status, 404);
  const proj = await req('GET', '/api/projection?days=30', { cookie: stranger.cookie, household: owner.id });
  assert.equal(proj.status, 404);
  const write = await req('POST', '/api/bills', {
    cookie: stranger.cookie, csrf: stranger.csrf, household: owner.id,
    body: { name: 'Nope', amount: 1, kind: 'bill', frequency: 'once', anchor_date: plusDays(1) },
  });
  assert.equal(write.status, 404);

  // Guessing a bill id from another household 404s the same way,
  // even riding on a household the editor legitimately shares.
  const mine = await req('POST', '/api/bills', {
    cookie: stranger.cookie, csrf: stranger.csrf,
    body: { name: 'Stranger bill', amount: 9, kind: 'bill', frequency: 'once', anchor_date: plusDays(1) },
  });
  const cross = await req('PUT', `/api/bills/${mine.json.bill.id}`, {
    cookie: editor.cookie, csrf: editor.csrf, household: owner.id,
    body: { name: 'Hijacked', amount: 1, kind: 'bill', frequency: 'once', anchor_date: plusDays(1) },
  });
  assert.equal(cross.status, 404);
});

test('role change and removal take effect right away', async () => {
  const list = await req('GET', '/api/buddies', { cookie: owner.cookie });
  const readerRow = list.json.buddies.find((b) => b.email === 'reader@example.com');
  const editorRow = list.json.buddies.find((b) => b.email === 'editor@example.com');

  // Promote the reader: now their writes land.
  const promote = await req('PUT', `/api/buddies/${readerRow.id}`, {
    cookie: owner.cookie, csrf: owner.csrf, body: { role: 'edit' },
  });
  assert.equal(promote.status, 200);
  assert.equal(promote.json.buddy.role, 'edit');
  const write = await req('POST', '/api/adhoc', {
    cookie: reader.cookie, csrf: reader.csrf, household: owner.id,
    body: { date: plusDays(1), description: 'Promoted', amount: -5 },
  });
  assert.equal(write.status, 201);

  // Remove the editor: their very next request is a stranger's 404.
  const remove = await req('DELETE', `/api/buddies/${editorRow.id}`, {
    cookie: owner.cookie, csrf: owner.csrf,
  });
  assert.equal(remove.status, 200);
  const gone = await req('GET', '/api/bills', { cookie: editor.cookie, household: owner.id });
  assert.equal(gone.status, 404, 'a removed buddy loses access immediately');
  const meAfter = await req('GET', '/api/me', { cookie: editor.cookie });
  assert.ok(!meAfter.json.households.some((h) => h.ownerId === owner.id), 'the household leaves their list too');
});

test('guests can neither have buddies nor be buddies', async () => {
  const g = await req('POST', '/api/auth/guest');
  assert.equal(g.status, 201);
  const cookie = g.headers.getSetCookie().find((c) => c.startsWith('mc_session=')).split(';')[0];
  const add = await req('POST', '/api/buddies', {
    cookie, csrf: g.json.csrfToken, body: { email: 'reader@example.com', role: 'read' },
  });
  assert.equal(add.status, 403);
  const asBuddy = await req('GET', '/api/bills', { cookie, household: owner.id });
  assert.equal(asBuddy.status, 404);
});
