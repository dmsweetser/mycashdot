'use strict';

/* Round 65 — Match the bank.
 *
 * Three layers, like the feature itself:
 *   1. Engine: a balance checkpoint re-bases its day (the day's
 *      own flows are absorbed, not added), earlier days are
 *      untouched, later days count forward from it, and several
 *      checkpoints each re-base in turn. No checkpoints = the
 *      walk is exactly what it always was.
 *   2. The explanation search (src/match.js): exact subsets win,
 *      fewest items first; with no exact subset the smallest
 *      leftover wins. Pure arithmetic, deterministic.
 *   3. The API against the real server in mock mode: preview is
 *      read-only and explains a planted gap; apply files the
 *      one-time changes and plants the checkpoint in one
 *      transaction (a bad bill id refuses the whole thing);
 *      matching again the same day replaces the checkpoint;
 *      a look-only buddy is refused, a change-it buddy may
 *      match; the checkpoint can be taken off its day again.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const engine = require('../src/engine');
const match = require('../src/match');

/* ---------------- engine: checkpoint semantics ---------------- */

const JAN = (d) => `2026-01-${String(d).padStart(2, '0')}`;
function janWalk(checkpoints) {
  return engine.projectDaily({
    startingBalance: 1000,
    startDate: JAN(1),
    days: 7,
    bills: [
      { id: 1, name: 'Early bill', amount: 100, kind: 'bill', frequency: 'once', anchor_date: JAN(3) },
      { id: 2, name: 'Match-day bill', amount: 200, kind: 'bill', frequency: 'once', anchor_date: JAN(5) },
      { id: 3, name: 'Later income', amount: 50, kind: 'income', frequency: 'once', anchor_date: JAN(6) },
    ],
    checkpoints,
  });
}

test('engine: a checkpoint sets its day, absorbs its flows, and re-bases what follows', () => {
  const { rows } = janWalk([{ date: JAN(5), balance: 5000, residue: 12 }]);
  const byDate = new Map(rows.map((r) => [r.date, r]));
  assert.equal(byDate.get(JAN(3)).balance, 900); // before: counted as always
  assert.equal(byDate.get(JAN(5)).balance, 5000); // the day's own $200 bill is inside it, not added
  assert.equal(byDate.get(JAN(6)).balance, 5050); // after: counts forward from the checkpoint
  assert.deepEqual(byDate.get(JAN(5)).checkpoint, { balance: 5000, residue: 12 });
  assert.equal(byDate.get(JAN(3)).checkpoint, undefined);
});

test('engine: days before a checkpoint are identical to the no-checkpoint walk', () => {
  const plain = janWalk(null).rows;
  const matched = janWalk([{ date: JAN(5), balance: 5000, residue: 0 }]).rows;
  for (let i = 0; i < 4; i++) assert.deepEqual(matched[i], plain[i]);
  // And without the param at all, no row grows a checkpoint field.
  for (const r of plain) assert.equal('checkpoint' in r, false);
});

test('engine: multiple checkpoints each re-base in turn', () => {
  const { rows } = janWalk([
    { date: JAN(5), balance: 5000, residue: 0 },
    { date: JAN(7), balance: 42, residue: -3 },
  ]);
  const byDate = new Map(rows.map((r) => [r.date, r]));
  assert.equal(byDate.get(JAN(6)).balance, 5050);
  assert.equal(byDate.get(JAN(7)).balance, 42);
  assert.deepEqual(byDate.get(JAN(7)).checkpoint, { balance: 42, residue: -3 });
});

/* ---------------- the explanation search ---------------- */

const past = (flow) => ({ direction: 'past', flow });
const future = (flow) => ({ direction: 'future', flow });

test('search: an exact past explanation — a bill that has not come out yet', () => {
  // Bank holds $100 more than the model: the $100 bill is still in there.
  const { chosen, residueCents } = match.findExplanation([past(-100), past(300), future(-40)], 10000);
  assert.deepEqual(chosen, [0]);
  assert.equal(residueCents, 0);
});

test('search: an exact future explanation — a bill that already came out', () => {
  // Bank holds $40 less: the bill due in two days already left.
  const { chosen, residueCents } = match.findExplanation([past(-100), future(-40)], -4000);
  assert.deepEqual(chosen, [1]);
  assert.equal(residueCents, 0);
});

test('search: a mixed explanation — one still in, one already out', () => {
  // +$50 gap = an $80 bill still in the bank (+80) and a $30 bill already out (−30).
  const { chosen, residueCents } = match.findExplanation([past(-80), future(-30)], 5000);
  assert.deepEqual([...chosen].sort(), [0, 1]);
  assert.equal(residueCents, 0);
});

test('search: no exact subset leaves the smallest residue', () => {
  // Gap +60; effects on offer: +100 and +45. Checking the $45 bill leaves 15.
  const { chosen, residueCents } = match.findExplanation([past(-100), past(-45)], 6000);
  assert.deepEqual(chosen, [1]);
  assert.equal(residueCents, 1500);
});

test('search: among exact subsets the fewest items wins', () => {
  // Gap +100: one $100 bill explains it alone; $60 + $40 also would.
  const { chosen, residueCents } = match.findExplanation([past(-100), past(-60), past(-40)], 10000);
  assert.deepEqual(chosen, [0]);
  assert.equal(residueCents, 0);
});

test('search: a zero gap suggests nothing', () => {
  const { chosen, residueCents } = match.findExplanation([past(-100)], 0);
  assert.deepEqual(chosen, []);
  assert.equal(residueCents, 0);
});

/* ---------------- the API ---------------- */

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round65-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round65', 'test', 'secret'].join('-');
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

/* `session` carries the sign-in header value, `token` the CSRF
   token — the pair every signed-in write needs. */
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

/* A household whose model says $1,200 today: $1,000 start, a
   $300 paycheck five days ago, a $100 bill three days ago, and
   a $40 bill due in two days. */
let owner;
let pastBillId;

async function seedHousehold(who) {
  await req('PUT', '/api/settings', {
    ...authOf(who),
    body: { manualStartBalance: 1000, manualStartDate: plusDays(-20) },
  });
  const mk = async (body) => {
    const r = await req('POST', '/api/bills', { ...authOf(who), body });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.bill.id;
  };
  const pastBill = await mk({ name: 'Electric', amount: 100, kind: 'bill', frequency: 'monthly', anchor_date: plusDays(-3) });
  await mk({ name: 'Paycheck', amount: 300, kind: 'income', frequency: 'monthly', anchor_date: plusDays(-5) });
  const futureBill = await mk({ name: 'Internet', amount: 40, kind: 'bill', frequency: 'monthly', anchor_date: plusDays(2) });
  return { pastBill, futureBill };
}

test('setup: the model says $1,200 today', async () => {
  owner = await signIn('match-owner@example.com');
  const ids = await seedHousehold(owner);
  pastBillId = ids.pastBill;
  const proj = await req('GET', '/api/projection', authOf(owner));
  assert.equal(proj.json.summary.balanceToday, 1200);
});

test('preview: logged out is refused before it starts', async () => {
  // Every write in this API passes the CSRF gate before route
  // auth (see auth.requireCsrf on the /api mount), so a
  // session-less POST is stopped there with a 403 — the same
  // answer POST /api/bills gives. The route's own 401 stands
  // behind it for any caller that somehow arrives sessionless.
  const r = await req('POST', '/api/match/preview', { body: { bank_balance: 1300 } });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'csrf_failed');
});

test('preview: a missing bank balance is a plain 400', async () => {
  const r = await req('POST', '/api/match/preview', { ...authOf(owner), body: {} });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'validation');
});

test('preview: the $100 bill that has not come out explains a +$100 gap exactly', async () => {
  const r = await req('POST', '/api/match/preview', { ...authOf(owner), body: { bank_balance: 1300 } });
  assert.equal(r.status, 200);
  assert.equal(r.json.model_today, 1200);
  assert.equal(r.json.gap, 100);
  assert.equal(r.json.residue, 0);
  const byName = new Map(r.json.candidates.map((c) => [c.name, c]));
  assert.equal(byName.get('Electric').suggested, true);
  assert.equal(byName.get('Electric').direction, 'past');
  assert.equal(byName.get('Electric').key_date, plusDays(-3));
  assert.equal(byName.get('Paycheck').suggested, false);
  assert.equal(byName.get('Internet').suggested, false);
  assert.equal(byName.get('Internet').direction, 'future');
});

test('preview: the $40 bill already out explains a −$40 gap exactly', async () => {
  const r = await req('POST', '/api/match/preview', { ...authOf(owner), body: { bank_balance: 1160 } });
  assert.equal(r.json.gap, -40);
  assert.equal(r.json.residue, 0);
  const internet = r.json.candidates.find((c) => c.name === 'Internet');
  assert.equal(internet.suggested, true);
});

test('preview: a matching bank balance has a zero gap and suggests nothing', async () => {
  const r = await req('POST', '/api/match/preview', { ...authOf(owner), body: { bank_balance: 1200 } });
  assert.equal(r.json.gap, 0);
  assert.equal(r.json.residue, 0);
  assert.ok(r.json.candidates.every((c) => !c.suggested));
});

test('preview is read-only: the road is unchanged afterwards', async () => {
  const proj = await req('GET', '/api/projection', authOf(owner));
  assert.equal(proj.json.summary.balanceToday, 1200);
  const todayRow = proj.json.rows.find((row) => row.date === TODAY);
  assert.equal(todayRow.checkpoint, undefined);
});

test('apply: the checked bill moves, the checkpoint lands, today becomes the bank number', async () => {
  const r = await req('POST', '/api/match/apply', {
    ...authOf(owner),
    body: { bank_balance: 1300, moves: [{ bill_id: pastBillId, date: plusDays(-3) }], amount_fixes: [] },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.balance_today, 1300);
  assert.equal(r.json.residue, 0);

  const proj = await req('GET', '/api/projection', authOf(owner));
  assert.equal(proj.json.summary.balanceToday, 1300);
  const todayRow = proj.json.rows.find((row) => row.date === TODAY);
  assert.deepEqual(todayRow.checkpoint, { balance: 1300, residue: 0 });
  // The $100 bill no longer sits on its own day or today — it
  // lands two days out, wearing its punt marks.
  const inTwo = proj.json.rows.find((row) => row.date === plusDays(2));
  const moved = inTwo.due.find((d) => d.billId === pastBillId);
  assert.ok(moved, 'the moved bill lands on today + 2');
  assert.equal(moved.punted, true);
  assert.equal(moved.puntedFrom, plusDays(-3));
});

test('apply again the same day replaces the checkpoint — still one per day', async () => {
  const r = await req('POST', '/api/match/apply', {
    ...authOf(owner),
    body: { bank_balance: 1250, moves: [], amount_fixes: [] },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.balance_today, 1250);
  // Nothing was checked this time: against the world without
  // today's earlier checkpoint the model says $1,300 (the $100
  // bill now lands in two days), so $50 of this is unexplained.
  assert.equal(r.json.residue, -50);
  const proj = await req('GET', '/api/projection', authOf(owner));
  const todayRow = proj.json.rows.find((row) => row.date === TODAY);
  assert.deepEqual(todayRow.checkpoint, { balance: 1250, residue: -50 });
});

test('apply is atomic: a bogus bill refuses the whole match and writes nothing', async () => {
  const r = await req('POST', '/api/match/apply', {
    ...authOf(owner),
    body: { bank_balance: 999, moves: [{ bill_id: 999999, date: TODAY }], amount_fixes: [] },
  });
  assert.equal(r.status, 400);
  const proj = await req('GET', '/api/projection', authOf(owner));
  assert.equal(proj.json.summary.balanceToday, 1250); // the earlier checkpoint stands
  const todayRow = proj.json.rows.find((row) => row.date === TODAY);
  assert.deepEqual(todayRow.checkpoint, { balance: 1250, residue: -50 });
});

test('checkpoint delete: only the checkpoint goes; deleting twice is a 404', async () => {
  const del = await req('DELETE', `/api/match/checkpoint/${TODAY}`, authOf(owner));
  assert.equal(del.status, 200);
  const proj = await req('GET', '/api/projection', authOf(owner));
  const todayRow = proj.json.rows.find((row) => row.date === TODAY);
  assert.equal(todayRow.checkpoint, undefined);
  // The moved bill stays moved (an ordinary one-time change):
  // the model counts $1,000 + $300 and the $100 bill in two days.
  assert.equal(proj.json.summary.balanceToday, 1300);
  const again = await req('DELETE', `/api/match/checkpoint/${TODAY}`, authOf(owner));
  assert.equal(again.status, 404);
});

test('amount fix: a past bill that came through at $90 explains only its $10 difference', async () => {
  const owner2 = await signIn('match-fixer@example.com');
  const ids = await seedHousehold(owner2);
  // Bank $1,290 against a $1,200 model: the $90 story explains
  // $10 of it; $80 stays unexplained and the server says so.
  const r = await req('POST', '/api/match/apply', {
    ...authOf(owner2),
    body: { bank_balance: 1290, moves: [], amount_fixes: [{ bill_id: ids.pastBill, date: plusDays(-3), amount: 90 }] },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.balance_today, 1290);
  assert.equal(r.json.residue, 80);
  const proj = await req('GET', '/api/projection', authOf(owner2));
  const billDay = proj.json.rows.find((row) => row.date === plusDays(-3));
  const fixed = billDay.due.find((d) => d.billId === ids.pastBill);
  assert.equal(fixed.amount, 90);
  assert.equal(fixed.overridden, true);
  const todayRow = proj.json.rows.find((row) => row.date === TODAY);
  assert.deepEqual(todayRow.checkpoint, { balance: 1290, residue: 80 });
  // The series itself was NOT touched — the bill is still $100.
  const bills = await req('GET', '/api/bills', authOf(owner2));
  assert.equal(bills.json.bills.find((b) => b.id === ids.pastBill).amount, 100);
});

test('buddies: a look-only buddy is refused; a change-it buddy may match', async () => {
  const reader = await signIn('match-reader@example.com');
  const editor = await signIn('match-editor@example.com');
  const addR = await req('POST', '/api/buddies', { ...authOf(owner), body: { email: reader.email, role: 'read' } });
  assert.equal(addR.status, 201);
  const addE = await req('POST', '/api/buddies', { ...authOf(owner), body: { email: editor.email, role: 'edit' } });
  assert.equal(addE.status, 201);

  const readPreview = await req('POST', '/api/match/preview', {
    ...authOf(reader), household: owner.id, body: { bank_balance: 1300 },
  });
  assert.equal(readPreview.status, 403);
  const readApply = await req('POST', '/api/match/apply', {
    ...authOf(reader), household: owner.id,
    body: { bank_balance: 1300, moves: [], amount_fixes: [] },
  });
  assert.equal(readApply.status, 403);

  const editPreview = await req('POST', '/api/match/preview', {
    ...authOf(editor), household: owner.id, body: { bank_balance: 1300 },
  });
  assert.equal(editPreview.status, 200);
  const editApply = await req('POST', '/api/match/apply', {
    ...authOf(editor), household: owner.id,
    body: { bank_balance: editPreview.json.model_today, moves: [], amount_fixes: [] },
  });
  assert.equal(editApply.status, 200);
  assert.equal(editApply.json.balance_today, editPreview.json.model_today);
});
