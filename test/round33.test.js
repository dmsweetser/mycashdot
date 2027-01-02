'use strict';

/* Round 33 — the daily low-cash reminder (Daniel, Dec 17, 2026:
   "a daily reminder by default when you are under your warning
   number"). On the round-23 push rails: once a day, if today's
   balance (the home screen's own number, via src/projection.js) is
   under the owner's warning amount, one push goes to the owner's
   devices. Default ON (low_alert_daily), a plain Settings toggle,
   deduped per owner per day in low_alert_sends. In mock mode the
   reminder lands in the mock outbox, which is what these tests
   read — the same pipeline proof round 23 used. */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const webpush = require('web-push');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mycashdot-r33-'));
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

function userRow(email) {
  return getDb().prepare('SELECT * FROM users WHERE email = ?').get(email);
}
function lowCashFor(email) {
  return getDb().prepare('SELECT * FROM mock_outbox WHERE email = ? ORDER BY id').all(email)
    .filter((r) => r.code.includes('Low cash:'));
}
function sendsFor(userId) {
  return getDb().prepare('SELECT * FROM low_alert_sends WHERE user_id = ?').all(userId);
}

test('under the warning amount: one reminder, plain words, never twice in a day', async () => {
  const today = engine.todayISO();
  const a = await signIn('round33-low@example.com');
  await req('PUT', '/api/settings', { cookie: a.cookie, csrf: a.csrf, body: { manualStartBalance: 53.18, manualStartDate: today } });
  assert.equal(userRow(a.email).low_alert_daily, 1, 'the reminder is on by default');

  const first = await push.runLowCashCheck({ today });
  assert.equal(first.sent, 1, 'exactly one owner qualifies so far');
  const box = lowCashFor(a.email);
  assert.equal(box.length, 1);
  assert.ok(
    box[0].code.includes("Low cash: you're at $53.18 today — under your $500 warning amount."),
    box[0].code
  );
  assert.equal(sendsFor(userRow(a.email).id).length, 1, 'the send is recorded');

  const second = await push.runLowCashCheck({ today });
  assert.equal(second.sent, 0, 'a second pass the same day sends nothing');
  assert.equal(lowCashFor(a.email).length, 1);
});

test('exactly at the warning amount is NOT under it; a cent below is', async () => {
  const today = engine.todayISO();
  const b = await signIn('round33-edge@example.com');
  await req('PUT', '/api/settings', { cookie: b.cookie, csrf: b.csrf, body: { manualStartBalance: 500, manualStartDate: today } });
  await push.runLowCashCheck({ today });
  assert.equal(lowCashFor(b.email).length, 0, 'at $500 against a $500 line: no reminder');
  assert.equal(sendsFor(userRow(b.email).id).length, 0);

  await req('PUT', '/api/settings', { cookie: b.cookie, csrf: b.csrf, body: { manualStartBalance: 499.99 } });
  await push.runLowCashCheck({ today });
  assert.equal(lowCashFor(b.email).length, 1, 'at $499.99 the reminder goes out');
  assert.ok(lowCashFor(b.email)[0].code.includes("$499.99"), lowCashFor(b.email)[0].code);
});

test('the Settings toggle turns it off — and the state reads back', async () => {
  const today = engine.todayISO();
  const c = await signIn('round33-off@example.com');
  await req('PUT', '/api/settings', { cookie: c.cookie, csrf: c.csrf, body: { manualStartBalance: 10, manualStartDate: today } });

  const proj = await req('GET', '/api/projection', { cookie: c.cookie });
  assert.equal(proj.json.lowAlertDaily, true, 'projection reports the default: on');

  const off = await req('PUT', '/api/settings', { cookie: c.cookie, csrf: c.csrf, body: { lowAlertDaily: false } });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  assert.equal(off.json.owner.lowAlertDaily, false, 'the save reads back off');
  const proj2 = await req('GET', '/api/projection', { cookie: c.cookie });
  assert.equal(proj2.json.lowAlertDaily, false);

  await push.runLowCashCheck({ today });
  assert.equal(lowCashFor(c.email).length, 0, 'off means no reminder, even at $10');
  assert.equal(sendsFor(userRow(c.email).id).length, 0);
});

test('no device, no reminder — and the day is not burned', async () => {
  const today = engine.todayISO();
  const d = await signIn('round33-nodevice@example.com');
  await req('PUT', '/api/settings', { cookie: d.cookie, csrf: d.csrf, body: { manualStartBalance: 25, manualStartDate: today } });
  const dId = userRow(d.email).id;

  process.env.MOCK_MODE = '0';
  try {
    const calls = [];
    const spy = async (userId, msg) => { calls.push({ userId, msg }); return { sent: 1 }; };
    const res = await push.runLowCashCheck({ today, sendPush: spy });
    assert.equal(calls.filter((c) => c.userId === dId).length, 0, 'no subscribed device: nothing is sent');
    assert.equal(sendsFor(dId).length, 0, 'and nothing is recorded — the day stays open');
    assert.ok(res && typeof res.sent === 'number', 'the pass itself does not crash');

    push.saveSubscription(dId, { endpoint: 'https://push.example.com/device-d', keys: { p256dh: 'pk-d', auth: 'au-d' } });
    await push.runLowCashCheck({ today, sendPush: spy });
    assert.equal(calls.filter((c) => c.userId === dId).length, 1, 'once a device exists, the same day still gets its reminder');
    assert.equal(sendsFor(dId).length, 1);
  } finally {
    process.env.MOCK_MODE = '1';
  }
});

test('nothing entered yet: no reminder; guests: no reminder', async () => {
  const today = engine.todayISO();
  const e = await signIn('round33-fresh@example.com');
  await push.runLowCashCheck({ today });
  assert.equal(lowCashFor(e.email).length, 0, 'a brand-new account has no road to be low on');
  assert.equal(sendsFor(userRow(e.email).id).length, 0);

  const g = await req('POST', '/api/auth/guest', { body: {} });
  assert.ok(g.status === 200 || g.status === 201, `guest: ${g.status}`);
  const gRow = getDb().prepare('SELECT * FROM users WHERE is_guest = 1 ORDER BY id DESC').get();
  getDb().prepare('UPDATE users SET manual_start_balance = 5, manual_start_date = ? WHERE id = ?').run(today, gRow.id);
  await push.runLowCashCheck({ today });
  assert.equal(sendsFor(gRow.id).length, 0, 'guests never get the reminder');
});

test('the toggle is in the Settings phone-alerts section, honestly worded', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
  assert.ok(html.includes('id="lowAlertDaily"'), 'the switch exists');
  assert.ok(html.includes("Daily reminder when I'm under my warning amount"), 'plain-words label');
  assert.ok(html.includes('if no phone is switched on, no reminder is sent'), 'the copy admits a device is required');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.ok(js.includes("body: { lowAlertDaily: box.checked }"), 'flipping the switch saves it right away');
  const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  assert.ok(sw.includes("SHELL_VERSION = 'v67'"), 'shell bumped v27 -> v28 (round 33) -> v29 (round 34) -> v30 (round 35) -> v31 (round 36) -> v32 (round 37) -> v33 (round 38) -> v34 (round 39) -> v35 (round 40) -> v36 (round 41) -> v37 (round 42) -> v38 (round 43) -> v39 (round 44) -> v40 (round 45) -> v41 (round 46) -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
