'use strict';

/* Round 66 — Match the bank, the interview.
 *
 * Round 65's flow guessed an explanation and asked Daniel to
 * check it off; he called it gross and redesigned it as an
 * interview: type the bank balance, walk the bills that should
 * have already come out (fix an amount just this once or from
 * now on, or say it hasn't come out yet and pick its new day),
 * then the bills that shouldn't have come out yet (say one
 * already did), then face the leftover out loud — name it as a
 * one-off or match anyway. These tests pin that flow against
 * the real server in mock mode:
 *
 *   - lists serves the two windows (14 days back INCLUDING the
 *     boundary day, 7 days ahead including its boundary) with
 *     the pay-it-myself flag riding along;
 *   - preview runs the collected ops and reports the expected
 *     balance and leftover WITHOUT writing anything;
 *   - apply files each op type faithfully, recomputes the
 *     residue itself, and plants the checkpoint at the entered
 *     balance with the ops journal on it;
 *   - taking the match off (DELETE the checkpoint) plays the
 *     journal backwards — moves restored, one-time amounts
 *     restored, one-offs deleted, "from now on" amounts given
 *     back ONLY when the bill still wears the match's amount;
 *   - a look-only buddy is refused everywhere; a change-it
 *     buddy may match.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round66-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round66', 'test', 'secret'].join('-');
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

/* The standard household, same as round 65's: the model says
   $1,200 today — $1,000 start, a $300 paycheck five days ago,
   a $100 bill three days ago, a $40 bill due in two days. */
async function seedStandard(who) {
  await startHousehold(who);
  const electric = await mkBill(who, { name: 'Electric', amount: 100, kind: 'bill', frequency: 'monthly', anchor_date: plusDays(-3) });
  await mkBill(who, { name: 'Paycheck', amount: 300, kind: 'income', frequency: 'monthly', anchor_date: plusDays(-5) });
  const internet = await mkBill(who, { name: 'Internet', amount: 40, kind: 'bill', frequency: 'monthly', anchor_date: plusDays(2) });
  return { electric: electric.id, internet: internet.id };
}

async function projection(who) {
  const r = await req('GET', '/api/projection', authOf(who));
  assert.equal(r.status, 200);
  return r.json;
}
const rowOn = (proj, date) => proj.rows.find((row) => row.date === date);
const dueOn = (proj, date, billId) => (rowOn(proj, date).due || []).find((d) => d.billId === billId);

/* ---------------- the lists ---------------- */

test('lists: the windows are 14 days back and 7 ahead, boundary days included', async () => {
  const who = await signIn('match66-windows@example.com');
  await startHousehold(who, 1000, 40);
  const once = (name, amount, n, extra = {}) =>
    mkBill(who, { name, amount, kind: 'bill', frequency: 'once', anchor_date: plusDays(n), ...extra });
  await once('Edge Past', 10, -14);
  await once('Too Old', 20, -15);
  await once('Due Today', 30, 0);
  await once('Edge Future', 40, 7);
  await once('Too Far', 50, 8);
  await once('Self Paid', 60, -2, { pay_self: 1 });

  const r = await req('POST', '/api/match/lists', { ...authOf(who), body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.today, TODAY);
  // Only what already landed counts toward today: 1000 − 10 − 20 − 30 − 60.
  assert.equal(r.json.model_today, 880);
  const pastNames = r.json.past.map((c) => c.name);
  const futureNames = r.json.future.map((c) => c.name);
  assert.deepEqual(pastNames.sort(), ['Due Today', 'Edge Past', 'Self Paid']);
  assert.deepEqual(futureNames, ['Edge Future']);
  const selfPaid = r.json.past.find((c) => c.name === 'Self Paid');
  assert.equal(selfPaid.pay_it_myself, true);
  assert.equal(selfPaid.key_date, plusDays(-2));
  assert.equal(selfPaid.date, plusDays(-2));
  const edge = r.json.past.find((c) => c.name === 'Edge Past');
  assert.equal(edge.pay_it_myself, false);
  assert.equal(edge.amount, 10);
  assert.equal(edge.flow, -10);
});

test('lists: logged out is refused before it starts', async () => {
  const r = await req('POST', '/api/match/lists', { body: {} });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'csrf_failed');
});

/* ---------------- preview ---------------- */

test('preview: expected and leftover follow the ops, and nothing is written', async () => {
  const who = await signIn('match66-preview@example.com');
  const ids = await seedStandard(who);

  const bare = await req('POST', '/api/match/preview', { ...authOf(who), body: { bank_balance: 1300, ops: [] } });
  assert.equal(bare.status, 200, JSON.stringify(bare.json));
  assert.equal(bare.json.expected_today, 1200);
  assert.equal(bare.json.leftover, 100);

  // "Electric hasn't come out yet" — the model's today gains the $100 back.
  const moved = await req('POST', '/api/match/preview', {
    ...authOf(who),
    body: { bank_balance: 1300, ops: [{ type: 'not_yet', bill_id: ids.electric, date: plusDays(-3), move_to: plusDays(5) }] },
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.json));
  assert.equal(moved.json.expected_today, 1300);
  assert.equal(moved.json.leftover, 0);

  // A named one-off closes a leftover in preview too.
  const named = await req('POST', '/api/match/preview', {
    ...authOf(who),
    body: { bank_balance: 1300, ops: [{ type: 'oneoff', name: 'Found cash', amount: 100, direction: 'in' }] },
  });
  assert.equal(named.json.expected_today, 1300);
  assert.equal(named.json.leftover, 0);

  // Read-only means read-only: no checkpoint, no one-off, the
  // bill still lands on its own day.
  const proj = await projection(who);
  assert.equal(proj.summary.balanceToday, 1200);
  assert.equal(rowOn(proj, TODAY).checkpoint, undefined);
  assert.ok(dueOn(proj, plusDays(-3), ids.electric));
  const adhoc = await req('GET', '/api/adhoc', authOf(who));
  assert.equal(adhoc.json.adhoc.length, 0);
});

test('preview: an op pointed the wrong way is a plain refusal', async () => {
  const who = await signIn('match66-directions@example.com');
  const ids = await seedStandard(who);
  // "Hasn't come out yet" about a bill that is still ahead of us.
  const r = await req('POST', '/api/match/preview', {
    ...authOf(who),
    body: { bank_balance: 1200, ops: [{ type: 'not_yet', bill_id: ids.internet, date: plusDays(2), move_to: plusDays(5) }] },
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'validation');
  // "Already came out" about a bill already inside today's number.
  const r2 = await req('POST', '/api/match/preview', {
    ...authOf(who),
    body: { bank_balance: 1200, ops: [{ type: 'came_out', bill_id: ids.electric, date: plusDays(-3) }] },
  });
  assert.equal(r2.status, 400);
});

/* ---------------- apply: each op type ---------------- */

test('apply fix_once: this occurrence only — the bill itself is untouched', async () => {
  const who = await signIn('match66-fixonce@example.com');
  const ids = await seedStandard(who);
  const r = await req('POST', '/api/match/apply', {
    ...authOf(who),
    body: { bank_balance: 1210, ops: [{ type: 'fix_once', bill_id: ids.electric, date: plusDays(-3), amount: 90 }] },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.balance_today, 1210);
  assert.equal(r.json.residue, 0);
  const proj = await projection(who);
  const fixed = dueOn(proj, plusDays(-3), ids.electric);
  assert.equal(fixed.amount, 90);
  assert.equal(fixed.overridden, true);
  assert.deepEqual(rowOn(proj, TODAY).checkpoint, { balance: 1210, residue: 0 });
  const bills = await req('GET', '/api/bills', authOf(who));
  assert.equal(bills.json.bills.find((b) => b.id === ids.electric).amount, 100);
});

test('apply fix_forward: the bill changes too — and undo gives the old amount back', async () => {
  const who = await signIn('match66-fixforward@example.com');
  const ids = await seedStandard(who);
  const r = await req('POST', '/api/match/apply', {
    ...authOf(who),
    body: { bank_balance: 1210, ops: [{ type: 'fix_forward', bill_id: ids.electric, date: plusDays(-3), amount: 90 }] },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.residue, 0);
  let bills = await req('GET', '/api/bills', authOf(who));
  assert.equal(bills.json.bills.find((b) => b.id === ids.electric).amount, 90);
  let proj = await projection(who);
  assert.equal(dueOn(proj, plusDays(-3), ids.electric).amount, 90);

  const del = await req('DELETE', `/api/match/checkpoint/${TODAY}`, authOf(who));
  assert.equal(del.status, 200);
  bills = await req('GET', '/api/bills', authOf(who));
  assert.equal(bills.json.bills.find((b) => b.id === ids.electric).amount, 100);
  proj = await projection(who);
  assert.equal(proj.summary.balanceToday, 1200);
  assert.equal(rowOn(proj, TODAY).checkpoint, undefined);
});

test('undo guard: a later edit of Daniel\u2019s own survives the undo', async () => {
  const who = await signIn('match66-guard@example.com');
  const ids = await seedStandard(who);
  const r = await req('POST', '/api/match/apply', {
    ...authOf(who),
    body: { bank_balance: 1210, ops: [{ type: 'fix_forward', bill_id: ids.electric, date: plusDays(-3), amount: 90 }] },
  });
  assert.equal(r.status, 200);
  // Daniel edits the bill himself afterwards: $90 was the
  // match's number, $75 is his — the undo must not stomp it.
  const bills = await req('GET', '/api/bills', authOf(who));
  const bill = bills.json.bills.find((b) => b.id === ids.electric);
  const put = await req('PUT', `/api/bills/${ids.electric}`, { ...authOf(who), body: { ...bill, amount: 75 } });
  assert.equal(put.status, 200, JSON.stringify(put.json));

  const del = await req('DELETE', `/api/match/checkpoint/${TODAY}`, authOf(who));
  assert.equal(del.status, 200);
  const after = await req('GET', '/api/bills', authOf(who));
  assert.equal(after.json.bills.find((b) => b.id === ids.electric).amount, 75);
  const proj = await projection(who);
  assert.equal(rowOn(proj, TODAY).checkpoint, undefined);
});

test('apply not_yet: the bill lands on the day the person picked, and undo brings it home', async () => {
  const who = await signIn('match66-notyet@example.com');
  const ids = await seedStandard(who);
  const r = await req('POST', '/api/match/apply', {
    ...authOf(who),
    body: { bank_balance: 1300, ops: [{ type: 'not_yet', bill_id: ids.electric, date: plusDays(-3), move_to: plusDays(5) }] },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.residue, 0);
  let proj = await projection(who);
  const moved = dueOn(proj, plusDays(5), ids.electric);
  assert.ok(moved, 'the bill lands on the picked day, today + 5 — not a server-chosen one');
  assert.equal(moved.punted, true);
  assert.equal(dueOn(proj, plusDays(-3), ids.electric), undefined);

  const del = await req('DELETE', `/api/match/checkpoint/${TODAY}`, authOf(who));
  assert.equal(del.status, 200);
  proj = await projection(who);
  assert.ok(dueOn(proj, plusDays(-3), ids.electric), 'undo restores the bill to its own day');
  assert.equal(proj.summary.balanceToday, 1200);
});

test('apply came_out, with a step-3 amount fix riding along', async () => {
  const who = await signIn('match66-cameout@example.com');
  const ids = await seedStandard(who);
  // Internet came out early, at $35 instead of $40: the bank
  // holds 1200 − 35 = 1165.
  const r = await req('POST', '/api/match/apply', {
    ...authOf(who),
    body: {
      bank_balance: 1165,
      ops: [
        { type: 'came_out', bill_id: ids.internet, date: plusDays(2) },
        { type: 'fix_once', bill_id: ids.internet, date: plusDays(2), amount: 35 },
      ],
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.residue, 0);
  assert.equal(r.json.balance_today, 1165);
  const proj = await projection(who);
  const landed = dueOn(proj, TODAY, ids.internet);
  assert.ok(landed, 'the future bill now sits on today');
  assert.equal(landed.amount, 35);
  assert.equal(landed.puntedFrom, plusDays(2));
});

test('apply oneoff: the named extra lands today and shrinks the residue; undo removes it', async () => {
  const who = await signIn('match66-oneoff@example.com');
  await seedStandard(who);
  // The bank holds $50 the answers can't explain; naming it
  // leaves a residue of 0, and the checkpoint says so.
  const r = await req('POST', '/api/match/apply', {
    ...authOf(who),
    body: { bank_balance: 1250, ops: [{ type: 'oneoff', name: 'Gift from Mom', amount: 50, direction: 'in' }] },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.residue, 0);
  let adhoc = await req('GET', '/api/adhoc', authOf(who));
  assert.equal(adhoc.json.adhoc.length, 1);
  assert.equal(adhoc.json.adhoc[0].description, 'Gift from Mom');
  assert.equal(adhoc.json.adhoc[0].amount, 50);
  assert.equal(adhoc.json.adhoc[0].date, TODAY);

  const del = await req('DELETE', `/api/match/checkpoint/${TODAY}`, authOf(who));
  assert.equal(del.status, 200);
  adhoc = await req('GET', '/api/adhoc', authOf(who));
  assert.equal(adhoc.json.adhoc.length, 0);
  const proj = await projection(who);
  assert.equal(proj.summary.balanceToday, 1200);
});

test('apply with unexplained money left over: the residue is the server\u2019s own math', async () => {
  const who = await signIn('match66-residue@example.com');
  await seedStandard(who);
  const r = await req('POST', '/api/match/apply', {
    ...authOf(who),
    body: { bank_balance: 1290, ops: [] },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.balance_today, 1290);
  assert.equal(r.json.residue, 90);
  const proj = await projection(who);
  assert.deepEqual(rowOn(proj, TODAY).checkpoint, { balance: 1290, residue: 90 });
});

test('matching again the same day replaces the checkpoint — journal included', async () => {
  const who = await signIn('match66-rematch@example.com');
  const ids = await seedStandard(who);
  const first = await req('POST', '/api/match/apply', {
    ...authOf(who),
    body: { bank_balance: 1210, ops: [{ type: 'fix_once', bill_id: ids.electric, date: plusDays(-3), amount: 90 }] },
  });
  assert.equal(first.status, 200);
  // A second match the same day, no answers: against the world
  // the first match left (model $1,210), $1,200 leaves −$10.
  const second = await req('POST', '/api/match/apply', {
    ...authOf(who),
    body: { bank_balance: 1200, ops: [] },
  });
  assert.equal(second.status, 200);
  assert.equal(second.json.residue, -10);
  const proj = await projection(who);
  assert.deepEqual(rowOn(proj, TODAY).checkpoint, { balance: 1200, residue: -10 });
  // Undoing now undoes the SECOND match (which did nothing) —
  // the first match's fix is an ordinary one-time change again.
  const del = await req('DELETE', `/api/match/checkpoint/${TODAY}`, authOf(who));
  assert.equal(del.status, 200);
  const after = await projection(who);
  assert.equal(dueOn(after, plusDays(-3), ids.electric).amount, 90);
  const again = await req('DELETE', `/api/match/checkpoint/${TODAY}`, authOf(who));
  assert.equal(again.status, 404);
});

test('apply is atomic: a bogus bill refuses the whole match and writes nothing', async () => {
  const who = await signIn('match66-atomic@example.com');
  await seedStandard(who);
  const r = await req('POST', '/api/match/apply', {
    ...authOf(who),
    body: { bank_balance: 999, ops: [{ type: 'not_yet', bill_id: 999999, date: TODAY, move_to: plusDays(3) }] },
  });
  assert.equal(r.status, 400);
  const proj = await projection(who);
  assert.equal(proj.summary.balanceToday, 1200);
  assert.equal(rowOn(proj, TODAY).checkpoint, undefined);
});

/* ---------------- buddies ---------------- */

test('buddies: a look-only buddy is refused everywhere; a change-it buddy may match', async () => {
  const owner = await signIn('match66-owner@example.com');
  const ids = await seedStandard(owner);
  const reader = await signIn('match66-reader@example.com');
  const editor = await signIn('match66-editor@example.com');
  const addR = await req('POST', '/api/buddies', { ...authOf(owner), body: { email: reader.email, role: 'read' } });
  assert.equal(addR.status, 201);
  const addE = await req('POST', '/api/buddies', { ...authOf(owner), body: { email: editor.email, role: 'edit' } });
  assert.equal(addE.status, 201);

  for (const [method, p, body] of [
    ['POST', '/api/match/lists', {}],
    ['POST', '/api/match/preview', { bank_balance: 1200, ops: [] }],
    ['POST', '/api/match/apply', { bank_balance: 1200, ops: [] }],
    ['DELETE', `/api/match/checkpoint/${TODAY}`, undefined],
  ]) {
    const r = await req(method, p, { ...authOf(reader), household: owner.id, body });
    assert.equal(r.status, 403, `${method} ${p} for a look-only buddy`);
  }

  const lists = await req('POST', '/api/match/lists', { ...authOf(editor), household: owner.id, body: {} });
  assert.equal(lists.status, 200);
  const applied = await req('POST', '/api/match/apply', {
    ...authOf(editor), household: owner.id,
    body: { bank_balance: 1210, ops: [{ type: 'fix_once', bill_id: ids.electric, date: plusDays(-3), amount: 90 }] },
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.balance_today, 1210);
  const del = await req('DELETE', `/api/match/checkpoint/${TODAY}`, { ...authOf(editor), household: owner.id });
  assert.equal(del.status, 200);
});
