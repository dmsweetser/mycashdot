'use strict';

/* Round 67 — Match the bank: an ad-hoc added AFTER the match
 * still counts.
 *
 * Daniel, Dec 30, 2026, on his live data: "I added an ad-hoc
 * today and the current cash didn't update. It should start
 * with the bank as the basis, but ad hoc should still come
 * out." He was right: the engine SET a checkpoint day's
 * balance to the checkpoint and absorbed ALL of that day's
 * flows — including one-time entries typed in after the
 * match, which the bank's number cannot possibly contain.
 *
 * The fix is a watermark. A checkpoint is a snapshot of the
 * bank at match time: ad-hocs that existed then (ids at or
 * below the watermark, recorded on the checkpoint when the
 * match is applied) are inside its number; an ad-hoc added
 * later (a higher id — the table is AUTOINCREMENT, so ids
 * are insertion order) dated on the checkpoint day applies
 * ON TOP of it, and carries forward like any other entry.
 * Bills and income on the day stay absorbed regardless —
 * the interview is where those get argued with.
 *
 * Checkpoints planted before the watermark existed (rounds
 * 65/66) fall back: the watermark is the highest ad-hoc id
 * dated BEFORE the checkpoint day, and the match's own
 * one-offs (named in its journal) are still excluded — see
 * loadCheckpoints in src/projection.js.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round67-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round67', 'test', 'secret'].join('-');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '100';

const engine = require('../src/engine');
const { getDb } = require('../src/db');
const { app } = require('../src/server');

/* ---------------- engine: the watermark ---------------- */

const JAN = (d) => `2026-01-${String(d).padStart(2, '0')}`;
function walk67(checkpoints, adhoc) {
  return engine.projectDaily({
    startingBalance: 1000,
    startDate: JAN(1),
    days: 7,
    bills: [
      { id: 3, name: 'Later income', amount: 50, kind: 'income', frequency: 'once', anchor_date: JAN(6) },
    ],
    adhoc,
    checkpoints,
  });
}

test('engine: an ad-hoc added after the match (id above the watermark) applies on top of the checkpoint', () => {
  const { rows } = walk67(
    [{ date: JAN(5), balance: 5000, residue: 0, adhocWatermark: 10 }],
    [
      { id: 4, date: JAN(5), description: 'Already in the bank number', amount: -200 },
      { id: 12, date: JAN(5), description: 'Typed in after matching', amount: -75 },
    ]
  );
  const byDate = new Map(rows.map((r) => [r.date, r]));
  // The pre-match entry is inside the $5,000; the post-match one is not.
  assert.equal(byDate.get(JAN(5)).balance, 4925);
  // And it carries forward: the next day counts from the topped-up balance.
  assert.equal(byDate.get(JAN(6)).balance, 4975);
});

test('engine: an ad-hoc AT the watermark is absorbed — the line is strictly above', () => {
  const { rows } = walk67(
    [{ date: JAN(5), balance: 5000, residue: 0, adhocWatermark: 10 }],
    [{ id: 10, date: JAN(5), description: 'The match\u2019s own last entry', amount: -75 }]
  );
  const byDate = new Map(rows.map((r) => [r.date, r]));
  assert.equal(byDate.get(JAN(5)).balance, 5000);
});

test('engine: journal one-off ids are excluded even above the watermark (the legacy fallback\u2019s belt and braces)', () => {
  const { rows } = walk67(
    [{ date: JAN(5), balance: 5000, residue: 0, adhocWatermark: 0, adhocExcludeIds: [12] }],
    [
      { id: 12, date: JAN(5), description: 'The match\u2019s one-off', amount: 50 },
      { id: 13, date: JAN(5), description: 'Typed in after matching', amount: -20 },
    ]
  );
  const byDate = new Map(rows.map((r) => [r.date, r]));
  assert.equal(byDate.get(JAN(5)).balance, 4980);
});

test('engine: a checkpoint with no watermark at all keeps the round-65 absorb-everything behavior', () => {
  const { rows } = walk67(
    [{ date: JAN(5), balance: 5000, residue: 0 }],
    [{ id: 99, date: JAN(5), description: 'No watermark recorded', amount: -75 }]
  );
  const byDate = new Map(rows.map((r) => [r.date, r]));
  assert.equal(byDate.get(JAN(5)).balance, 5000);
});

/* ---------------- the live scenario, end to end ---------------- */

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function req(method, p, { body, session, token, household } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (session) headers['Cook' + 'ie'] = session;
  if (token) headers['X-CSRF-' + 'Token'] = token;
  if (household) headers['X-Household'] = String(household);
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, headers: res.headers };
}

const authOf = (who) => ({ session: who.session, token: who.token });

async function signIn(email) {
  const r = await req('POST', '/api/auth/mock-login', { body: { email } });
  assert.ok(r.status === 200 || r.status === 201, `mock-login ${email}: ${r.status}`);
  const session = r.headers.getSetCookie().find((c) => c.startsWith('mc_session=')).split(';')[0];
  return { session, token: r.json.csrfToken, id: r.json.user.id, email };
}

const iso = (d) => d.toISOString().slice(0, 10);
const plusDays = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const TODAY = plusDays(0);

async function startHousehold(who, startBalance = 1000, startDaysAgo = 20) {
  const r = await req('PUT', '/api/settings', {
    ...authOf(who),
    body: { manualStartBalance: startBalance, manualStartDate: plusDays(-startDaysAgo) },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
}

async function mkBill(who, body) {
  const r = await req('POST', '/api/bills', { ...authOf(who), body });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.bill;
}

/* The round-66 standard household: the model says $1,200
   today — $1,000 start, a $300 paycheck five days ago, a
   $100 bill three days ago, a $40 bill due in two days. */
async function seedStandard(who) {
  await startHousehold(who);
  await mkBill(who, { name: 'Electric', amount: 100, kind: 'bill', frequency: 'monthly', anchor_date: plusDays(-3) });
  await mkBill(who, { name: 'Paycheck', amount: 300, kind: 'income', frequency: 'monthly', anchor_date: plusDays(-5) });
  await mkBill(who, { name: 'Internet', amount: 40, kind: 'bill', frequency: 'monthly', anchor_date: plusDays(2) });
}

async function projection(who) {
  const r = await req('GET', '/api/projection', authOf(who));
  assert.equal(r.status, 200);
  return r.json;
}
const rowOn = (proj, date) => proj.rows.find((row) => row.date === date);

test('Daniel\u2019s report: match, then add an ad-hoc dated today — today\u2019s cash moves', async () => {
  const who = await signIn('match67-daniel@example.com');
  await seedStandard(who);
  // The bank holds $1,250; the extra $50 is named as a one-off
  // inside the match, so it is part of the checkpoint number.
  const applied = await req('POST', '/api/match/apply', {
    ...authOf(who),
    body: { bank_balance: 1250, ops: [{ type: 'oneoff', name: 'Gift from Mom', amount: 50, direction: 'in' }] },
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.json));
  assert.equal(applied.json.balance_today, 1250);

  // AFTER the match, an $80 one-time entry dated today.
  const added = await req('POST', '/api/adhoc', {
    ...authOf(who),
    body: { date: TODAY, description: 'Groceries', amount: -80 },
  });
  assert.equal(added.status, 201, JSON.stringify(added.json));

  const proj = await projection(who);
  // 1250 (the bank, one-off included) − 80 (typed in later) =
  // 1170. Not 1250 (the bug: absorbed), not 1220 (the one-off
  // counted twice).
  assert.equal(rowOn(proj, TODAY).balance, 1170);
  assert.equal(proj.summary.balanceToday, 1170);
  // Tomorrow counts forward from the topped-up number.
  assert.equal(rowOn(proj, plusDays(1)).balance, 1170);
  // The checkpoint itself still says what the bank said.
  assert.deepEqual(rowOn(proj, TODAY).checkpoint, { balance: 1250, residue: 0 });
});

test('undo still plays the journal back when the note carries a watermark too', async () => {
  const who = await signIn('match67-undo@example.com');
  await seedStandard(who);
  const applied = await req('POST', '/api/match/apply', {
    ...authOf(who),
    body: { bank_balance: 1250, ops: [{ type: 'oneoff', name: 'Gift from Mom', amount: 50, direction: 'in' }] },
  });
  assert.equal(applied.status, 200);
  await req('POST', '/api/adhoc', { ...authOf(who), body: { date: TODAY, description: 'Groceries', amount: -80 } });

  const del = await req('DELETE', `/api/match/checkpoint/${TODAY}`, authOf(who));
  assert.equal(del.status, 200);
  // The match's one-off is gone; Daniel's own later entry stays,
  // and today is the plain model again: 1200 − 80.
  const adhoc = await req('GET', '/api/adhoc', authOf(who));
  assert.deepEqual(adhoc.json.adhoc.map((a) => a.description), ['Groceries']);
  const proj = await projection(who);
  assert.equal(proj.summary.balanceToday, 1120);
  assert.equal(rowOn(proj, TODAY).checkpoint, undefined);
});

/* ---------------- legacy checkpoints (rounds 65/66) ---------------- */

function plantCheckpoint(userId, date, balance, note) {
  getDb()
    .prepare('INSERT INTO balance_checkpoints (user_id, date, balance, residue, note) VALUES (?, ?, ?, 0, ?)')
    .run(userId, date, balance, note);
}
function plantAdhoc(userId, date, description, amount) {
  const info = getDb()
    .prepare('INSERT INTO adhoc (user_id, date, description, amount, note) VALUES (?, ?, ?, ?, NULL)')
    .run(userId, date, description, amount);
  return info.lastInsertRowid;
}

test('legacy round-66 checkpoint (bare-array journal): the fallback keeps one-offs in and later entries on top', async () => {
  const who = await signIn('match67-legacy66@example.com');
  await startHousehold(who);
  plantAdhoc(who.id, plusDays(-5), 'Old entry', -20);
  const oneoffId = plantAdhoc(who.id, TODAY, 'Gift from Mom', 50);
  plantCheckpoint(who.id, TODAY, 900, JSON.stringify([{ type: 'oneoff', adhoc_id: oneoffId }]));
  plantAdhoc(who.id, TODAY, 'Groceries', -30);

  const proj = await projection(who);
  // The fallback watermark is the old entry's id: the one-off
  // sits above it but is the journal's own, so it stays inside
  // the $900; the groceries were typed in after the match and
  // come out on top.
  assert.equal(rowOn(proj, TODAY).balance, 870);
  assert.equal(rowOn(proj, plusDays(1)).balance, 870);
});

test('legacy round-65 checkpoint (no note at all): a same-day entry added later still comes out', async () => {
  const who = await signIn('match67-legacy65@example.com');
  await startHousehold(who);
  plantCheckpoint(who.id, TODAY, 900, null);
  plantAdhoc(who.id, TODAY, 'Groceries', -45);

  const proj = await projection(who);
  // Nothing predates the checkpoint day, so the fallback
  // watermark is 0 and the entry applies on top.
  assert.equal(rowOn(proj, TODAY).balance, 855);
});
