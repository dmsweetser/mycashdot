'use strict';

/* Round 23 — phone alerts (Web Push).
   Subscriptions: guests refused, devices stored per user,
   unsubscribe removes. The alert check (as narrowed by round 39):
   a pay-it-myself bill gets ONE 'due' alert on its due day —
   nothing in advance (the round-23 'window' alert is gone),
   nothing when marked paid, nothing for guests — and in mock
   mode every alert lands in the mock outbox instead of a real
   push service, which is what these tests read. */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const webpush = require('web-push');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mycashdot-r23-'));
process.env.DATA_DIR = tmp;
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '1000';
const KEYS = webpush.generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = KEYS.publicKey;
process.env.VAPID_PRIVATE_KEY = KEYS.privateKey;
delete process.env.EDITION;

const { app } = require('../src/server');
const { getDb } = require('../src/db');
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
  return { cookie, csrf: login.json.csrfToken, email };
}

async function makeGuest() {
  const g = await req('POST', '/api/auth/guest', { body: {} });
  assert.ok(g.status === 200 || g.status === 201, `guest: ${g.status} ${JSON.stringify(g.json)}`);
  const cookie = g.headers.getSetCookie().find((c) => c.startsWith('mc_session=')).split(';')[0];
  return { cookie, csrf: g.json.csrfToken };
}

const plusDays = (n) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

async function addSelfPaid(sess, name, amount, anchor) {
  const res = await req('POST', '/api/bills', {
    cookie: sess.cookie, csrf: sess.csrf,
    body: { name, amount, kind: 'bill', frequency: 'once', anchor_date: anchor, pay_self: true },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.bill;
}

function outboxFor(email) {
  return getDb().prepare('SELECT * FROM mock_outbox WHERE email = ? ORDER BY id').all(email);
}

test('config carries the push public key', async () => {
  const res = await req('GET', '/api/config');
  assert.equal(res.json.vapidPublicKey, KEYS.publicKey);
});

test('subscriptions: guests refused; devices stack up; unsubscribe removes', async () => {
  const guest = await makeGuest();
  const sub = { endpoint: 'https://fcm.googleapis.com/device-g', keys: { p256dh: 'pk-g', auth: 'au-g' } };
  const refused = await req('POST', '/api/push/subscribe', { cookie: guest.cookie, csrf: guest.csrf, body: sub });
  assert.equal(refused.status, 403);
  assert.equal(refused.json.error, 'sign_in_required');

  const owner = await signIn('round23-subs@example.com');
  const one = await req('POST', '/api/push/subscribe', {
    cookie: owner.cookie, csrf: owner.csrf,
    body: { endpoint: 'https://fcm.googleapis.com/device-1', keys: { p256dh: 'pk-1', auth: 'au-1' } },
  });
  assert.equal(one.status, 201);
  const two = await req('POST', '/api/push/subscribe', {
    cookie: owner.cookie, csrf: owner.csrf,
    body: { endpoint: 'https://fcm.googleapis.com/device-2', keys: { p256dh: 'pk-2', auth: 'au-2' } },
  });
  assert.equal(two.status, 201);
  const me = getDb().prepare('SELECT id FROM users WHERE email = ?').get(owner.email);
  assert.equal(push.subscriptionsFor(me.id).length, 2, 'two devices for one person');

  const bad = await req('POST', '/api/push/subscribe', {
    cookie: owner.cookie, csrf: owner.csrf, body: { endpoint: 'http://insecure.example.com/x', keys: { p256dh: 'p', auth: 'a' } },
  });
  assert.equal(bad.status, 400, 'a non-https endpoint is refused');

  const off = await req('POST', '/api/push/unsubscribe', {
    cookie: owner.cookie, csrf: owner.csrf, body: { endpoint: 'https://fcm.googleapis.com/device-1' },
  });
  assert.equal(off.status, 200);
  assert.equal(push.subscriptionsFor(me.id).length, 1);
});

test('alert check: due day only (round 39), paid and guests skipped', async () => {
  const today = engine.todayISO();
  const owner = await signIn('round23-alerts@example.com');
  await addSelfPaid(owner, 'Future Five', 50, plusDays(5));
  await addSelfPaid(owner, 'Due Today', 75, today);
  await addSelfPaid(owner, 'Due In Three', 25, plusDays(3));

  const first = await push.runPushAlertCheck({ today });
  assert.equal(first.sent, 1, 'only the bill due today alerts — no advance sends');
  const box = outboxFor(owner.email).map((r) => r.code);
  assert.ok(box.some((c) => c.includes('Today: you pay Due Today — $75')), JSON.stringify(box));
  assert.ok(!box.some((c) => c.includes('Coming up')), 'the advance "Coming up" alert is gone');
  assert.ok(!box.some((c) => c.includes('Future Five')), 'a bill five days out stays quiet');
  assert.ok(!box.some((c) => c.includes('Due In Three')), 'a bill three days out stays quiet');

  const second = await push.runPushAlertCheck({ today });
  assert.equal(second.sent, 0, 'a second pass sends nothing twice');

  // When the future bill's day arrives, its due alert fires then.
  const onItsDay = await push.runPushAlertCheck({ today: plusDays(3) });
  assert.equal(onItsDay.sent, 1, 'the due-day alert fires when the day comes');
  assert.ok(outboxFor(owner.email).some((r) => r.code.includes('Today: you pay Due In Three — $25')));

  // Overdue gets no repeats: a pass a day later sends nothing more.
  const overdue = await push.runPushAlertCheck({ today: plusDays(4) });
  assert.equal(overdue.sent, 0, 'no daily repeats for overdue bills');

  // Marked paid before its day: nothing in advance, nothing on the day.
  const payer = await signIn('round23-paid@example.com');
  const bill = await addSelfPaid(payer, 'Paid In Time', 40, plusDays(2));
  const w = await push.runPushAlertCheck({ today });
  assert.equal(w.sent, 0, 'nothing is sent in advance while it is unpaid');
  await req('PUT', `/api/bills/${bill.id}/paid`, { cookie: payer.cookie, csrf: payer.csrf, body: { date: plusDays(2) } });
  const onTheDay = await push.runPushAlertCheck({ today: plusDays(2) });
  assert.equal(onTheDay.sent, 0, 'marked paid: the due-day alert is skipped');
  assert.ok(!outboxFor(payer.email).some((r) => r.code.includes('Today: you pay Paid In Time')));

  // Guests never get alerts, even with a pay-it-myself bill due soon.
  const guest = await makeGuest();
  await req('POST', '/api/bills', {
    cookie: guest.cookie, csrf: guest.csrf,
    body: { name: 'Guest Bill', amount: 10, kind: 'bill', frequency: 'once', anchor_date: plusDays(2), pay_self: true },
  });
  const guestSends = getDb().prepare('SELECT COUNT(*) AS n FROM push_sends WHERE user_id IN (SELECT id FROM users WHERE is_guest = 1)').get().n;
  assert.equal(guestSends, 0);
});
