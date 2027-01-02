'use strict';

/* Round 50 — the Dec 18, 2026 audit fixes. Daniel: "make all the
   necessary fixes." Pinned here, finding by finding:

   B-H1  the projection route's windowed `to` is clamped to the
         road's ±730-day cap BEFORE it sizes the walk (the audit's
         year-9999 probe froze the server);
   B-H2  push alerts derive landing day and amount from the same
         override rules as the engine — any override beats the
         payday shift, and the alert quotes the override amount
         (the audit's probe alerted on the payday, at the series
         amount, for a bill the road showed on its own day at the
         override amount);
   B-H3  the server's "today" is the account owner's local day:
         a per-user timezone reported by the client drives push
         due days, archive/restore dating, and balanceToday, with
         the 7 PM EST boundary pinned;
   B-M1  day/week series no longer die 5,000 intervals after
         their anchor; long-lived monthly series resolve too;
   B-M2  a punt may not stretch a bill past its last day when
         there is no next occurrence to bound it;
   B-M3  the low-cash push keeps a negative balance's minus sign;
   B-L1  the payday shift reads the income series itself (nearest
         occurrence outside the walk too), not a ±800-day window;
   B-L2  summary.dueNext7Days is anchored to today, not to the
         walk's first week;
   B-L3  an expired guest with a live session is not swept;
   B-L4  expired sessions and old send records are pruned, and a
         user keeps at most their newest 10 sessions;
   B-L5  a bill whose last date precedes its first is refused in
         plain words (server, with the client mirroring the rule);
   B-L8  bill saves carry an optimistic version; a stale save is
         refused 409 instead of silently overwriting a co-editor;
   S-M1  production refuses to boot without a code-hash secret;
   S-L1  logout with a live session requires the CSRF token;
   S-L5  push endpoints must belong to a known push service, and
         re-submitting someone else's endpoint cannot steal it;
   S-L7  text fields have plain length caps;
   B-N1  dead code stays dead (projLow, push shortDate, the
         export's duplicate frequency table);
   plus the standing shell-bump pin (v47) and the repo compose
   posture pin (no published app port, audit S-M2). */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const webpush = require('web-push');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mycashdot-r50-'));
process.env.DATA_DIR = tmp;
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '1000';
const KEYS = webpush.generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = KEYS.publicKey;
process.env.VAPID_PRIVATE_KEY = KEYS.privateKey;
delete process.env.EDITION;

const { app } = require('../src/server');
const { getDb } = require('../src/db');
const auth = require('../src/auth');
const push = require('../src/push');
const engine = require('../src/engine');

let base;
let server;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { if (server) server.close(); });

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
  return { cookie, csrf: login.json.csrfToken, email, id: login.json.user.id };
}

const plusDays = (n, from) => {
  const d = from ? new Date(`${from}T00:00:00Z`) : new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/* ------------------------------ B-H1 ------------------------------ */

test('B-H1: a windowed projection asking for the year 9999 returns promptly, clamped to the road', async () => {
  const a = await signIn('r50-h1@example.com');
  const today = engine.todayISO();
  await req('PUT', '/api/settings', {
    cookie: a.cookie, csrf: a.csrf,
    body: { manualStartBalance: 1000, manualStartDate: today },
  });
  const started = Date.now();
  const r = await req('GET', '/api/projection?from=2027-01-01&to=9999-12-31', { cookie: a.cookie });
  const elapsed = Date.now() - started;
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(elapsed < 5000, `the request returns promptly (took ${elapsed}ms — the audit probe never returned)`);
  assert.ok(r.json.rows.length <= 1461, `rows are bounded by the road cap (got ${r.json.rows.length})`);
  assert.ok(r.json.window.to <= plusDays(730, today), `the shipped window ends at the cap, not 9999 (got ${r.json.window.to})`);
  // A window asked for entirely beyond the road behaves like an
  // ordinary request — bounded, no runaway walk.
  const far = await req('GET', '/api/projection?from=9990-01-01&to=9999-12-31', { cookie: a.cookie });
  assert.equal(far.status, 200);
  assert.ok(far.json.rows.length <= 1461, `still bounded (got ${far.json.rows.length})`);
});

/* ------------------------------ B-H2 ------------------------------ */

test('B-H2: an amount override beats the payday shift in push alerts, and the alert quotes it', async () => {
  const owner = await signIn('r50-h2@example.com');
  // Paydays: a biweekly paycheck anchored Friday Jan 2, 2026 —
  // Jan 2, Jan 16, Jan 30, …
  const pay = await req('POST', '/api/bills', {
    cookie: owner.cookie, csrf: owner.csrf,
    body: { name: 'Paycheck', amount: 2000, kind: 'income', frequency: 'biweekly', anchor_date: '2026-01-02' },
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json));
  // A pay-it-myself bill due Sat Jan 10, timed "on the closest
  // payday" — the shift alone would land it on Jan 16…
  const bill = await req('POST', '/api/bills', {
    cookie: owner.cookie, csrf: owner.csrf,
    body: {
      name: 'Override Probe', amount: 100, kind: 'bill', frequency: 'monthly',
      anchor_date: '2026-01-10', pay_self: true, payday_timing: 1,
    },
  });
  assert.equal(bill.status, 201, JSON.stringify(bill.json));
  const billId = bill.json.bill.id;
  // …but its Jan 10 occurrence carries an amount override ($150),
  // and ANY override wins over the shift in the engine.
  const ov = await req('PUT', `/api/bills/${billId}/override`, {
    cookie: owner.cookie, csrf: owner.csrf, body: { date: '2026-01-10', amount: 150 },
  });
  assert.equal(ov.status, 200, JSON.stringify(ov.json));

  push.saveSubscription(owner.id, { endpoint: 'https://fcm.googleapis.com/r50-h2', keys: { p256dh: 'pk', auth: 'au' } });
  const sent = [];
  const spy = async (userId, payload) => { sent.push({ userId, payload }); return true; };
  const mine = () => sent.filter((s) => s.userId === owner.id);

  await push.runPushAlertCheck({ today: '2026-01-10', sendPush: spy });
  assert.equal(mine().length, 1, 'the alert fires on the engine day (Jan 10), not the payday');
  assert.ok(mine()[0].payload.body.includes('$150'), `the alert quotes the override amount (got: ${mine()[0].payload.body})`);
  assert.ok(!mine()[0].payload.body.includes('$100'), 'not the series amount');

  sent.length = 0;
  await push.runPushAlertCheck({ today: '2026-01-16', sendPush: spy });
  assert.equal(mine().length, 0, 'nothing fires on the payday the shift would have picked');
});

test('B-H2: a punted + amount-changed occurrence alerts on the punt day at the new amount', async () => {
  const owner = await signIn('r50-h2b@example.com');
  const bill = await req('POST', '/api/bills', {
    cookie: owner.cookie, csrf: owner.csrf,
    body: {
      name: 'Punt Probe', amount: 100, kind: 'bill', frequency: 'monthly',
      anchor_date: '2027-02-10', pay_self: true, payday_timing: 0,
    },
  });
  const billId = bill.json.bill.id;
  const ov = await req('PUT', `/api/bills/${billId}/override`, {
    cookie: owner.cookie, csrf: owner.csrf,
    body: { date: '2027-02-10', amount: 150, movedTo: '2027-02-12' },
  });
  assert.equal(ov.status, 200, JSON.stringify(ov.json));
  push.saveSubscription(owner.id, { endpoint: 'https://fcm.googleapis.com/r50-h2b', keys: { p256dh: 'pk', auth: 'au' } });
  const sent = [];
  const spy = async (userId, payload) => { sent.push({ userId, payload }); return true; };
  const mine = () => sent.filter((s) => s.userId === owner.id);

  await push.runPushAlertCheck({ today: '2027-02-10', sendPush: spy });
  assert.equal(mine().length, 0, 'quiet on the original day');
  await push.runPushAlertCheck({ today: '2027-02-12', sendPush: spy });
  assert.equal(mine().length, 1, 'fires on the punt day');
  assert.ok(mine()[0].payload.body.includes('$150'), `quotes the changed amount (got: ${mine()[0].payload.body})`);
});

/* ------------------------------ B-H3 ------------------------------ */

test('B-H3: todayISOInZone pins the 7 PM EST boundary', () => {
  // Fri Dec 18, 2026, 00:30 UTC is Thu Dec 17, 19:30 in New York —
  // the server's UTC "today" used to run a day ahead all evening.
  const instant = new Date('2026-12-18T00:30:00Z');
  assert.equal(engine.todayISOInZone('America/New_York', instant), '2026-12-17');
  assert.equal(engine.todayISO(instant), '2026-12-18', 'the UTC day is the 18th — the two disagree, which is the bug');
  // Summer (EDT, UTC-4): Jul 1, 01:30 UTC is Jun 30, 21:30 in NY.
  assert.equal(engine.todayISOInZone('America/New_York', new Date('2026-07-01T01:30:00Z')), '2026-06-30');
  // Ahead of UTC: the same Dec 18 instant is already Dec 18 in Kiritimati (UTC+14).
  assert.equal(engine.todayISOInZone('Pacific/Kiritimati', instant), '2026-12-18');
  // Unset or unparseable zones fall back to the UTC day.
  assert.equal(engine.todayISOInZone(null, instant), '2026-12-18');
  assert.equal(engine.todayISOInZone('Not/AZone', instant), '2026-12-18');
  assert.equal(engine.isValidTimeZone('America/New_York'), true);
  assert.equal(engine.isValidTimeZone('Not/AZone'), false);
  assert.equal(engine.isValidTimeZone(null), false);
  assert.equal(engine.isValidTimeZone('x'.repeat(65)), false);
});

test('B-H3: the timezone is saved per user through Settings, validated, and clearable', async () => {
  const a = await signIn('r50-tz@example.com');
  const saved = await req('PUT', '/api/settings', { cookie: a.cookie, csrf: a.csrf, body: { timezone: 'America/New_York' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.user.timezone, 'America/New_York');
  const me = await req('GET', '/api/me', { cookie: a.cookie });
  assert.equal(me.json.user.timezone, 'America/New_York', '/api/me carries it back');
  const bogus = await req('PUT', '/api/settings', { cookie: a.cookie, csrf: a.csrf, body: { timezone: 'Mars/Olympus_Mons' } });
  assert.equal(bogus.status, 400, 'a zone the device invented is refused in plain words');
  const cleared = await req('PUT', '/api/settings', { cookie: a.cookie, csrf: a.csrf, body: { timezone: null } });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.user.timezone, null, 'null clears back to the fallback');
});

test('B-H3: due-day pushes and archive dating follow each owner\'s own zone', async () => {
  const utcToday = engine.todayISO();
  const kiriToday = engine.todayISOInZone('Pacific/Kiritimati');
  const nyToday = engine.todayISOInZone('America/New_York');
  // Kiritimati (UTC+14) is never behind UTC; whenever the two
  // disagree the boundary case is live. (When they agree — most
  // of the UTC day — the per-owner day is still exercised: the
  // Kiritimati owner's tomorrow is never the NY owner's today.)
  const ahead = await signIn('r50-kiri@example.com');
  await req('PUT', '/api/settings', { cookie: ahead.cookie, csrf: ahead.csrf, body: { timezone: 'Pacific/Kiritimati' } });
  const behind = await signIn('r50-ny@example.com');
  await req('PUT', '/api/settings', { cookie: behind.cookie, csrf: behind.csrf, body: { timezone: 'America/New_York' } });

  // A bill due on Kiritimati's tomorrow: for the Kiritimati owner
  // it is not due yet today; for nobody is it a NY due-today bill.
  // What we pin: a bill due on Kiritimati's TODAY alerts for the
  // Kiritimati owner even when that date is still tomorrow in UTC.
  const dueKiri = await req('POST', '/api/bills', {
    cookie: ahead.cookie, csrf: ahead.csrf,
    body: { name: 'Kiri Due', amount: 10, kind: 'bill', frequency: 'once', anchor_date: kiriToday, pay_self: true },
  });
  assert.equal(dueKiri.status, 201, JSON.stringify(dueKiri.json));
  const dueNy = await req('POST', '/api/bills', {
    cookie: behind.cookie, csrf: behind.csrf,
    body: { name: 'NY Due', amount: 10, kind: 'bill', frequency: 'once', anchor_date: kiriToday, pay_self: true },
  });
  assert.equal(dueNy.status, 201, JSON.stringify(dueNy.json));
  push.saveSubscription(ahead.id, { endpoint: 'https://fcm.googleapis.com/r50-kiri', keys: { p256dh: 'pk', auth: 'au' } });
  push.saveSubscription(behind.id, { endpoint: 'https://fcm.googleapis.com/r50-ny', keys: { p256dh: 'pk', auth: 'au' } });
  const sent = [];
  const spy = async (userId, payload) => { sent.push({ userId, payload }); return true; };
  await push.runPushAlertCheck({ sendPush: spy }); // no pinned day: each owner gets their own
  const kiriSends = sent.filter((s) => s.userId === ahead.id);
  const nySends = sent.filter((s) => s.userId === behind.id);
  if (kiriToday !== utcToday) {
    assert.equal(kiriSends.length, 1, 'the ahead-of-UTC owner is alerted on THEIR today');
    assert.equal(nySends.length, 0, 'the NY owner is not alerted for a bill due on Kiritimati\'s today');
  } else {
    assert.equal(kiriSends.length, 1, 'the Kiritimati owner is alerted on the shared today');
    assert.equal(nySends.length, nyToday === kiriToday ? 1 : 0, 'the NY owner follows NY\'s day');
  }

  // Archive dating: the filed-away day is the owner's local day.
  const arc = await req('POST', `/api/bills/${dueKiri.json.bill.id}/archive`, { cookie: ahead.cookie, csrf: ahead.csrf });
  assert.equal(arc.status, 200, JSON.stringify(arc.json));
  assert.equal(arc.json.bill.archived_at, kiriToday, 'archived_at is stamped in the owner\'s zone');
});

test('B-H3: a guest created with a timezone carries it from the start', async () => {
  const g = await req('POST', '/api/auth/guest', { body: { timezone: 'Pacific/Kiritimati' } });
  assert.ok(g.status === 200 || g.status === 201, `guest: ${g.status}`);
  assert.equal(g.json.user.timezone, 'Pacific/Kiritimati');
  const bad = await req('POST', '/api/auth/guest', { body: { timezone: 'Not/AZone' } });
  assert.ok(bad.status === 200 || bad.status === 201);
  assert.equal(bad.json.user.timezone, null, 'an unparseable zone is ignored, not stored');
});

/* ------------------------------ B-M1 ------------------------------ */

test('B-M1: day and week series anchored long ago still occur', () => {
  // (A "daily" bill is a custom every-1-day series — 'daily' is
  // not a stored frequency of its own.)
  const daily = engine.generateOccurrences(
    { frequency: 'custom', interval_count: 1, interval_unit: 'days', anchor_date: '2010-01-01' }, '2026-12-01', '2026-12-07');
  assert.equal(daily.length, 7, 'a daily series anchored in 2010 still lands every day of the window');
  const weekly = engine.generateOccurrences(
    { frequency: 'weekly', anchor_date: '2010-01-04' }, '2026-12-01', '2026-12-31');
  assert.ok(weekly.length >= 4 && weekly.every((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 1),
    'a weekly series anchored in 2010 still lands on its Mondays');
  const monthly = engine.generateOccurrences(
    { frequency: 'monthly', anchor_date: '2010-01-31' }, '2026-12-01', '2026-12-31');
  assert.deepEqual(monthly, ['2026-12-31'], 'a monthly series anchored in 2010 still clamps to its day');
  // And through the projection itself: a daily $1 bill from 2010
  // still moves the balance in 2026.
  const { rows } = engine.projectDaily({
    startingBalance: 100, startDate: '2026-12-01', days: 3,
    bills: [{ id: 1, name: 'Old daily', amount: 1, kind: 'bill', frequency: 'custom', interval_count: 1, interval_unit: 'days', anchor_date: '2010-01-01' }],
  });
  assert.equal(rows[2].balance, 97, 'three days, three dollars');
});

/* ------------------------------ B-M2 ------------------------------ */

test('B-M2: a punt may not stretch a bill past its last day', async () => {
  const a = await signIn('r50-m2@example.com');
  const series = await req('POST', '/api/bills', {
    cookie: a.cookie, csrf: a.csrf,
    body: {
      name: 'Short Series', amount: 40, kind: 'bill', frequency: 'monthly',
      anchor_date: '2027-01-15', end_date: '2027-03-15',
    },
  });
  const sid = series.json.bill.id;
  // The last occurrence (Mar 15) has no next occurrence — before
  // the fix it could be punted months past the bill's end.
  const pastEnd = await req('PUT', `/api/bills/${sid}/override`, {
    cookie: a.cookie, csrf: a.csrf, body: { date: '2027-03-15', movedTo: '2027-06-01' },
  });
  assert.equal(pastEnd.status, 400, JSON.stringify(pastEnd.json));
  assert.ok(pastEnd.json.message.includes('last day'), pastEnd.json.message);
  const onEnd = await req('PUT', `/api/bills/${sid}/override`, {
    cookie: a.cookie, csrf: a.csrf, body: { date: '2027-02-15', movedTo: '2027-03-14' },
  });
  assert.equal(onEnd.status, 200, 'landing before the next occurrence still works');
  const ontoNext = await req('PUT', `/api/bills/${sid}/override`, {
    cookie: a.cookie, csrf: a.csrf, body: { date: '2027-02-15', movedTo: '2027-03-15' },
  });
  assert.equal(ontoNext.status, 400, 'landing on the next occurrence is still refused');
  // A once bill with an end date gets the same bound.
  const once = await req('POST', '/api/bills', {
    cookie: a.cookie, csrf: a.csrf,
    body: {
      name: 'Once With End', amount: 40, kind: 'bill', frequency: 'once',
      anchor_date: '2027-05-10', end_date: '2027-05-20',
    },
  });
  const oid = once.json.bill.id;
  const tooFar = await req('PUT', `/api/bills/${oid}/override`, {
    cookie: a.cookie, csrf: a.csrf, body: { date: '2027-05-10', movedTo: '2027-05-25' },
  });
  assert.equal(tooFar.status, 400, 'a once bill cannot be punted past its last day either');
  const within = await req('PUT', `/api/bills/${oid}/override`, {
    cookie: a.cookie, csrf: a.csrf, body: { date: '2027-05-10', movedTo: '2027-05-18' },
  });
  assert.equal(within.status, 200, 'a punt inside the bill\'s own span still works');
});

/* ------------------------------ B-M3 ------------------------------ */

test('B-M3: the low-cash push keeps a negative balance\'s minus sign', async () => {
  const a = await signIn('r50-m3@example.com');
  const today = engine.todayISO();
  await req('PUT', '/api/settings', {
    cookie: a.cookie, csrf: a.csrf,
    body: { manualStartBalance: -200, manualStartDate: today },
  });
  push.saveSubscription(a.id, { endpoint: 'https://fcm.googleapis.com/r50-m3', keys: { p256dh: 'pk', auth: 'au' } });
  const sent = [];
  const spy = async (userId, payload) => { sent.push({ userId, payload }); return true; };
  await push.runLowCashCheck({ today, sendPush: spy });
  const mine = sent.filter((s) => s.userId === a.id);
  assert.equal(mine.length, 1, 'the reminder fires');
  assert.ok(mine[0].payload.body.includes('-$200'), `the balance reads -$200 (got: ${mine[0].payload.body})`);
});

/* ------------------------------ B-L1 ------------------------------ */

test('B-L1: the payday shift reads the income series, not an 800-day window', () => {
  const income5y = {
    id: 1, name: 'Land payment in', amount: 3000, kind: 'income',
    frequency: 'custom', interval_count: 5, interval_unit: 'years', anchor_date: '2021-01-10',
  };
  const win = engine.paydayWindow([income5y], '2028-06-01', '2028-06-15');
  assert.ok(win.includes('2026-01-10'), 'the nearest payday before the walk is found however far back it sits');
  assert.ok(win.includes('2031-01-10'), 'and the nearest one after it');
  // Through the projection: a bill due Jun 10, 2028, timed "on the
  // payday before", resolves against the 2026 payday — which
  // precedes the walk, so (like any pre-start landing) it does not
  // re-land on its own due date inside the books.
  const { rows } = engine.projectDaily({
    startingBalance: 0, startDate: '2028-06-01', days: 15,
    bills: [
      income5y,
      { id: 2, name: 'Timed bill', amount: 100, kind: 'bill', frequency: 'monthly', anchor_date: '2028-06-10', payday_timing: 2 },
    ],
  });
  const dueRow = rows.find((r) => r.date === '2028-06-10');
  assert.ok(!dueRow.due.some((d) => d.billId === 2),
    'the bill does not fall back to its own date when its payday sits outside the old window');
});

/* ------------------------------ B-L2 ------------------------------ */

test('B-L2: summary.dueNext7Days is anchored to today, not the walk\'s first week', async () => {
  const a = await signIn('r50-l2@example.com');
  const today = engine.todayISO();
  await req('PUT', '/api/settings', {
    cookie: a.cookie, csrf: a.csrf,
    body: { manualStartBalance: 1000, manualStartDate: plusDays(-30, today) },
  });
  await req('POST', '/api/bills', {
    cookie: a.cookie, csrf: a.csrf,
    body: { name: 'Due Soon', amount: 25, kind: 'bill', frequency: 'once', anchor_date: plusDays(3, today) },
  });
  await req('POST', '/api/bills', {
    cookie: a.cookie, csrf: a.csrf,
    body: { name: 'Long Past', amount: 25, kind: 'bill', frequency: 'once', anchor_date: plusDays(-20, today) },
  });
  const r = await req('GET', '/api/projection', { cookie: a.cookie });
  assert.equal(r.status, 200);
  const names = r.json.summary.dueNext7Days.map((d) => d.name);
  assert.ok(names.includes('Due Soon'), `the bill due in 3 days is listed (got ${JSON.stringify(names)})`);
  assert.ok(!names.includes('Long Past'), 'a bill from 20 days ago is not "next 7 days"');
});

/* --------------------------- B-L3 / B-L4 --------------------------- */

test('B-L3 + B-L4: the guest sweep spares live sessions; housekeeping prunes the dead', () => {
  const db = getDb();
  const guest = auth.createGuestUser();
  db.prepare("UPDATE users SET created_at = datetime('now', '-8 days') WHERE id = ?").run(guest.id);
  const session = auth.createSession(guest.id);
  auth.sweepExpiredGuests();
  assert.ok(auth.getUserById(guest.id), 'an old guest WITH a live session is kept');
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(guest.id);
  auth.sweepExpiredGuests();
  assert.ok(!auth.getUserById(guest.id), 'an old guest with no live session is swept');
  assert.ok(session.token, 'the session helper round-trips');

  const u = auth.createUser('r50-prune@example.com');
  db.prepare(
    "INSERT INTO sessions (id, user_id, csrf_token, created_at, expires_at) VALUES ('deadbeef', ?, 'x', datetime('now', '-2 days'), datetime('now', '-1 days'))"
  ).run(u.id);
  const oldBill = db.prepare(
    "INSERT INTO bills (user_id, name, amount, kind, frequency, anchor_date) VALUES (?, 'Old Bill', 1, 'bill', 'once', '2020-01-01')"
  ).run(u.id);
  db.prepare(
    "INSERT INTO push_sends (bill_id, user_id, occurrence_date, kind, sent_at) VALUES (?, ?, '2020-01-01', 'due', '2020-01-01 00:00:00')"
  ).run(oldBill.lastInsertRowid, u.id);
  db.prepare(
    "INSERT INTO low_alert_sends (user_id, date, sent_at) VALUES (?, '2020-01-01', '2020-01-01 00:00:00')"
  ).run(u.id);
  auth.pruneHousekeeping();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE id = 'deadbeef'").get().n, 0, 'expired sessions are pruned');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_sends WHERE user_id = ?').get(u.id).n, 0, 'ancient send records are pruned');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM low_alert_sends WHERE user_id = ?').get(u.id).n, 0, 'ancient low-cash records are pruned');
});

test('B-L4: a user keeps at most their newest 10 sessions', () => {
  const u = auth.createUser('r50-sessions@example.com');
  for (let i = 0; i < 12; i++) auth.createSession(u.id);
  const n = getDb().prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(u.id).n;
  assert.equal(n, 10, `12 sign-ins leave 10 live sessions (got ${n})`);
});

/* ------------------------------ B-L5 ------------------------------ */

test('B-L5: a last date before the first date is refused in plain words', async () => {
  const a = await signIn('r50-l5@example.com');
  const bad = await req('POST', '/api/bills', {
    cookie: a.cookie, csrf: a.csrf,
    body: {
      name: 'Backwards', amount: 10, kind: 'bill', frequency: 'monthly',
      anchor_date: '2027-05-10', end_date: '2027-05-01',
    },
  });
  assert.equal(bad.status, 400, JSON.stringify(bad.json));
  assert.ok(bad.json.message.includes('last date is before the first date'), bad.json.message);
  const same = await req('POST', '/api/bills', {
    cookie: a.cookie, csrf: a.csrf,
    body: {
      name: 'Same Day', amount: 10, kind: 'bill', frequency: 'monthly',
      anchor_date: '2027-05-10', end_date: '2027-05-10',
    },
  });
  assert.equal(same.status, 201, 'a last date equal to the first is fine');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.ok(js.includes('The last date is before the first date'), 'the client mirrors the rule with the same words');
});

/* ------------------------------ B-L8 ------------------------------ */

test('B-L8: a stale bill save is refused 409; a current one bumps the version', async () => {
  const a = await signIn('r50-l8@example.com');
  const made = await req('POST', '/api/bills', {
    cookie: a.cookie, csrf: a.csrf,
    body: { name: 'Shared Bill', amount: 50, kind: 'bill', frequency: 'monthly', anchor_date: '2027-01-05' },
  });
  const bill = made.json.bill;
  assert.equal(bill.version, 1, 'a new bill starts at version 1');
  const payload = {
    name: 'Shared Bill', amount: 55, kind: 'bill', frequency: 'monthly',
    anchor_date: '2027-01-05', end_date: null, category: null, payday_timing: 0, pay_self: false,
  };
  const first = await req('PUT', `/api/bills/${bill.id}`, {
    cookie: a.cookie, csrf: a.csrf, body: { ...payload, version: 1 },
  });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.bill.version, 2, 'the save bumps the version');
  const stale = await req('PUT', `/api/bills/${bill.id}`, {
    cookie: a.cookie, csrf: a.csrf, body: { ...payload, amount: 999, version: 1 },
  });
  assert.equal(stale.status, 409, 'a save naming the old version is refused, not applied');
  const after = await req('GET', '/api/bills', { cookie: a.cookie });
  const row = after.json.bills.find((b) => b.id === bill.id);
  assert.equal(row.amount, 55, 'the co-editor\'s newer amount survived');
  const noVersion = await req('PUT', `/api/bills/${bill.id}`, {
    cookie: a.cookie, csrf: a.csrf, body: payload,
  });
  assert.equal(noVersion.status, 200, 'a save naming no version keeps working (older clients)');
});

/* ------------------------------ S-M1 ------------------------------ */

test('S-M1: production refuses to run without a code-hash secret', () => {
  const savedEnv = process.env.NODE_ENV;
  const savedSecret = process.env.CODE_HASH_SECRET;
  const savedKey = process.env.TOKEN_ENCRYPTION_KEY;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.CODE_HASH_SECRET;
    delete process.env.TOKEN_ENCRYPTION_KEY;
    assert.throws(() => auth.assertCodeSecretConfigured(), /CODE_HASH_SECRET/);
    process.env.CODE_HASH_SECRET = 'a-real-secret-for-this-test';
    assert.doesNotThrow(() => auth.assertCodeSecretConfigured());
  } finally {
    if (savedEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedEnv;
    if (savedSecret === undefined) delete process.env.CODE_HASH_SECRET; else process.env.CODE_HASH_SECRET = savedSecret;
    if (savedKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY; else process.env.TOKEN_ENCRYPTION_KEY = savedKey;
  }
});

/* ------------------------------ S-L1 ------------------------------ */

test('S-L1: signing out with a live session requires the CSRF token', async () => {
  const a = await signIn('r50-l1@example.com');
  const noToken = await req('POST', '/api/auth/logout', { cookie: a.cookie });
  assert.equal(noToken.status, 403, 'a cross-site form post cannot sign the user out');
  const withToken = await req('POST', '/api/auth/logout', { cookie: a.cookie, csrf: a.csrf });
  assert.equal(withToken.status, 200);
  const anon = await req('POST', '/api/auth/logout', {});
  assert.equal(anon.status, 200, 'with no session at all, logout stays a harmless no-op');
});

/* ------------------------------ S-L5 ------------------------------ */

test('S-L5: push endpoints must be a real push service, and cannot be stolen', async () => {
  const a = await signIn('r50-s5a@example.com');
  const b = await signIn('r50-s5b@example.com');
  const evil = await req('POST', '/api/push/subscribe', {
    cookie: a.cookie, csrf: a.csrf,
    body: { endpoint: 'https://evil.example.com/hook', keys: { p256dh: 'pk', auth: 'au' } },
  });
  assert.equal(evil.status, 400, 'an arbitrary https endpoint is refused');
  const good = await req('POST', '/api/push/subscribe', {
    cookie: a.cookie, csrf: a.csrf,
    body: { endpoint: 'https://fcm.googleapis.com/device-a', keys: { p256dh: 'pk-a', auth: 'au-a' } },
  });
  assert.equal(good.status, 201, JSON.stringify(good.json));
  // Another signed-in user re-submits the same endpoint with
  // their own keys: the subscription must stay with its owner.
  const steal = await req('POST', '/api/push/subscribe', {
    cookie: b.cookie, csrf: b.csrf,
    body: { endpoint: 'https://fcm.googleapis.com/device-a', keys: { p256dh: 'pk-b', auth: 'au-b' } },
  });
  assert.equal(steal.status, 201, 'the request itself is well-formed…');
  const rows = getDb().prepare('SELECT user_id FROM push_subscriptions WHERE endpoint = ?').all('https://fcm.googleapis.com/device-a');
  assert.deepEqual(rows.map((r) => r.user_id), [a.id], '…but the endpoint still belongs to its first owner');
  assert.equal(push.subscriptionsFor(b.id).length, 0, 'the second user gained no subscription');
});

/* ------------------------------ S-L7 ------------------------------ */

test('S-L7: very long text fields are refused in plain words', async () => {
  const a = await signIn('r50-s7@example.com');
  const longName = await req('POST', '/api/bills', {
    cookie: a.cookie, csrf: a.csrf,
    body: { name: 'x'.repeat(121), amount: 10, kind: 'bill', frequency: 'once', anchor_date: '2027-01-01' },
  });
  assert.equal(longName.status, 400);
  assert.ok(longName.json.message.includes('very long'), longName.json.message);
  const longDesc = await req('POST', '/api/adhoc', {
    cookie: a.cookie, csrf: a.csrf,
    body: { date: '2027-01-01', description: 'y'.repeat(201), amount: -5 },
  });
  assert.equal(longDesc.status, 400);
  const okBill = await req('POST', '/api/bills', {
    cookie: a.cookie, csrf: a.csrf,
    body: { name: 'x'.repeat(120), amount: 10, kind: 'bill', frequency: 'once', anchor_date: '2027-01-01' },
  });
  assert.equal(okBill.status, 201, 'a name at the cap is fine');
});

/* --------------------- source pins: B-M4, B-N1, S-M2 --------------------- */

test('source pins: epoch guard, dead code gone, compose posture, shell v47', () => {
  const root = path.join(__dirname, '..');
  const js = fs.readFileSync(path.join(root, 'public', 'js', 'app.js'), 'utf8');
  assert.ok(js.includes('projEpoch'), 'B-M4: loadProjection carries the stale-response guard');
  assert.ok(!js.includes('projLow'), 'B-N1: the write-only projLow is gone');
  assert.ok(js.includes('reportTimezone'), 'B-H3: the client reports its timezone');
  const pushJs = fs.readFileSync(path.join(root, 'src', 'push.js'), 'utf8');
  assert.ok(!pushJs.includes('shortDate'), 'B-N1: the never-called shortDate is gone');
  const exportJs = fs.readFileSync(path.join(root, 'src', 'export.js'), 'utf8');
  assert.ok(!exportJs.includes('FREQ_LABEL'), 'B-N1: the duplicate frequency table is gone');
  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
  assert.ok(!compose.includes('8080:8080'), 'S-M2: the repo compose publishes no app port');
  const sw = fs.readFileSync(path.join(root, 'public', 'sw.js'), 'utf8');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'the shell bumped to v46 (round 51), and on to v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
