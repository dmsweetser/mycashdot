'use strict';

/* Round 72 — the date Daniel changed and the button that
   never read it (Daniel, Jan 1, 2027: "when I click on
   something due today, and change the move it to.... date,
   nothing happens. And if I then click 'Just this once',
   nothing changes").
   Reproduced through the real UI before this round: open a
   due-today bill, set "Move it to" three days later, tap
   "Just this once" — the request that leaves the phone is
   {amount} only. The date field belongs to "Punt this once"
   alone; "Just this once" files an amount change with the
   amount untouched, the toast says "Saved", and the bill
   stands exactly where it stood. The card invited the
   mistake: the primary button reads as "apply my change,
   just this once", and nothing anywhere said the date would
   be dropped.
   The fix is in the client (the server already honored a
   combined amount + movedTo save — the merge rule from
   round 45 — it was simply never sent one from this card):
   the editor remembers the day the Move-it-to field OPENED
   with, and a value different from that is a day the person
   picked — "Just this once" then carries it along, and the
   toast names the landing day. "Every time" refuses plainly
   when a one-day move is also picked, instead of dropping
   it in silence. And the modal card itself learns to
   scroll: at phone heights the card is taller than the
   screen, and its error line — the one place a refusal
   speaks — sat below the fold with no way to reach it. */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round72-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round72', 'test', 'hash'].join('-');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '1000';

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

async function projItem(sess, billId, date) {
  const res = await req('GET', '/api/projection', { cookie: sess.cookie });
  assert.equal(res.status, 200);
  const row = res.json.rows.find((r) => r.date === date);
  if (!row) return null;
  return (row.due || []).find((d) => d.billId === billId) || null;
}

test('round72: one combined save (amount + movedTo) moves a due-today bill and carries the amount', async () => {
  const sess = await signIn('r72-combined@example.com');
  const bill = await addBill(sess, {
    name: 'Weekly Bill', amount: 50, kind: 'bill', frequency: 'weekly', anchor_date: plusDays(0),
  });
  // The very request "Just this once" sends after round 72 when
  // the person also picked a Move-it-to day: both fields at once.
  const res = await req('PUT', `/api/bills/${bill.id}/override`, {
    cookie: sess.cookie, csrf: sess.csrf,
    body: { date: plusDays(0), amount: 55, movedTo: plusDays(3) },
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(await projItem(sess, bill.id, plusDays(0)), null, 'nothing left standing on today');
  const landed = await projItem(sess, bill.id, plusDays(3));
  assert.ok(landed, 'the occurrence stands on the picked day');
  assert.equal(landed.amount, 55, 'carrying the changed amount');
  assert.equal(landed.puntedFrom, plusDays(0), 'and saying where it was punted from');
});

test('round72: the combined save still refuses a landing on the next occurrence — out loud', async () => {
  const sess = await signIn('r72-refusal@example.com');
  const bill = await addBill(sess, {
    name: 'Weekly Bill', amount: 50, kind: 'bill', frequency: 'weekly', anchor_date: plusDays(0),
  });
  const res = await req('PUT', `/api/bills/${bill.id}/override`, {
    cookie: sess.cookie, csrf: sess.csrf,
    body: { date: plusDays(0), amount: 55, movedTo: plusDays(7) },
  });
  assert.equal(res.status, 400, JSON.stringify(res.json));
  assert.match(res.json.message, /on top of the next one/);
  const still = await projItem(sess, bill.id, plusDays(0));
  assert.ok(still && !still.punted, 'a refused move changes nothing');
});

test('round72: the served editor wires the picked Move-it-to day into "Just this once"', async () => {
  const js = await (await fetch(`${base}/js/app.js`)).text();
  /* Round 73 renames the field and the tracker — the "Move it
     to" field is the card's own "Lands on" field (occDate)
     now, and occPuntOpenedWith is occOpenedWith — and gives
     the picked day an "Every time" home (the reschedule
     endpoint) where round 72's card could only refuse it.
     The behavior this test exists to pin is unchanged and
     stronger: a picked day is never dropped in silence by
     either scope. The assertions below follow the new names. */
  // The editor remembers the day the field opened with...
  assert.ok(js.includes('occOpenedWith'), 'app.js tracks the day the Lands-on field opened with');
  // ...and the "Just this once" handler consults it and can
  // send a movedTo — before round 72 that handler's whole
  // world was the amount field, which is the bug Daniel hit.
  const onceAt = js.indexOf("$('occOnce').addEventListener");
  assert.ok(onceAt >= 0, 'the Just-this-once handler exists');
  const onceBlock = js.slice(onceAt, js.indexOf("$('occSkip')", onceAt));
  assert.ok(onceBlock.includes('movedTo'), '"Just this once" sends the picked day as movedTo');
  assert.ok(onceBlock.includes('occDatePicked'), '"Just this once" asks which day was picked');
  // "Every time" must not drop a picked day in silence either:
  // round 72 made it refuse in the open; round 73 sends the
  // pick to the reschedule endpoint instead.
  const seriesAt = js.indexOf("$('occSeries').addEventListener");
  assert.ok(seriesAt >= 0, 'the Every-time handler exists');
  const seriesBlock = js.slice(seriesAt, js.indexOf("$('occCancel')", seriesAt));
  assert.ok(seriesBlock.includes('occDatePicked'), '"Every time" checks for a picked day before saving');
  assert.ok(seriesBlock.includes('/reschedule'), '"Every time" sends a picked day to the reschedule endpoint');
});

test('round72: shell bumped to v66', async () => {
  const sw = await (await fetch(`${base}/sw.js`)).text();
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"),
    'shell bumped v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73), per the standing every-patch rule — and the older rounds\' pins, left at v64 by round 71, are moved forward again');
});

test('round72: the modal card can scroll — no control or error line lives off-screen', async () => {
  const css = await (await fetch(`${base}/css/style.css`)).text();
  const modalRule = css.match(/\.modal\s*\{[^}]*\}/);
  assert.ok(modalRule && /overflow-y:\s*auto/.test(modalRule[0]), '.modal scrolls vertically when a card is taller than the screen');
  const cardRule = css.match(/\.modal-card\s*\{[^}]*\}/);
  assert.ok(cardRule && /margin:\s*auto/.test(cardRule[0]), '.modal-card centers with auto margins, so scrolling reaches its top as well as its bottom');
});
