'use strict';

/* Round 59 (Daniel, Dec 21, 2026): "I don't want old things
   in the All Paid list either" — and, minutes later, "if
   there are no bills due, don't show the section please."
   His screenshot that morning showed the All paid list
   still carrying four bills dated Fri, Dec 18 on Mon,
   Dec 21: the expanded list mirrored the whole as-of-today
   set on the paid side, so a paid bill sat there forever.
   Now the All paid LIST speaks about today only:
     - a row stands when its bill was DUE today, or was
       MARKED PAID today (the server stamps each paid
       occurrence with `paidOn` — the account-local day the
       mark was placed, read from paid_marks.created_at —
       so a man who pays an overdue bill this morning sees
       it in today's All paid, and it is gone tomorrow);
     - the heading count counts exactly the rows standing;
     - and the section's VISIBILITY follows what it has to
       say: "Needs paying" when something is waiting, "All
       paid ✓ (N)" when today's paid list is non-empty —
       and when BOTH are empty (nothing waiting, nothing
       paid today) the section is not rendered at all. No
       "All paid ✓ (0)", no empty line.
   The Needs paying (unpaid) list is untouched — an overdue
   unpaid bill still stands there at any age (round 36/49).
   Marks themselves are data: nothing here deletes or
   alters one; this is presentation only. The undo for an
   older paid bill lives on its own day's row in On this
   day, as it always has.
   Pins:
     - engine.dateISOInZone names the local day of an
       instant (the round-50 boundary behaviour, for an
       arbitrary instant rather than "now");
     - projectDaily stamps paidOn from paidMarkDays, and
       only on paid occurrences the map knows;
     - the projection route reads created_at and builds
       the map in the owner's timezone;
     - end to end over the API: a due-today bill marked
       today carries paidOn = today; an overdue bill marked
       today carries paidOn = today; the same overdue bill
       with its stamp aged to yesterday carries paidOn =
       yesterday (so the client filter drops it);
     - buildNeedsPaying carries the today-only filter, the
       standing-row count in the heading, and the
       shown === 0 visibility rule;
     - the shell is at v53 (bumped per the standing rule).
   The panel behaviour itself (which rows stand, the
   section absent when both sets are empty, the Needs
   paying regression) is pinned in
   ~/workspace/mycash-e2e/round59-e2e.js. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round59-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round59', 'test', 'hash', 'secret'].join('-');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '100';

const engine = require('../src/engine');
const { getDb } = require('../src/db');
const { app } = require('../src/server');

let server;
let base;
before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function served(p) { return (await fetch(`${base}${p}`)).text(); }

async function req(method, p, { body, cookie, csrf } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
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

const utcToday = () => new Date().toISOString().slice(0, 10);
const utcPlus = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

function block(src, from, to) {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `${from} exists`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `${to} follows ${from}`);
  return src.slice(a, b);
}

/* ---------------- engine: the mark's local day ---------------- */

test('round59: dateISOInZone names the local day of an instant', () => {
  // 04:30 UTC is 11:30 PM the day before in New York (EST).
  const instant = new Date('2026-12-21T04:30:00Z');
  assert.equal(engine.dateISOInZone('America/New_York', instant), '2026-12-20',
    'a mark placed late in the New York evening belongs to that New York day');
  assert.equal(engine.dateISOInZone('UTC', instant), '2026-12-21');
  assert.equal(engine.dateISOInZone(null, instant), '2026-12-21',
    'an unusable zone falls back to the UTC date, as todayISOInZone always has');
  assert.equal(engine.todayISOInZone('America/New_York', instant), '2026-12-20',
    'todayISOInZone still answers as before, now by delegation');
});

test('round59: projectDaily stamps paidOn from paidMarkDays — on paid occurrences only', () => {
  const bill = {
    id: 7, name: 'Water', amount: 50, kind: 'bill', frequency: 'once',
    anchor_date: '2026-12-10', end_date: null, active: 1, pay_self: 1,
  };
  const key = '7|2026-12-10';
  const base = {
    startingBalance: 500, startDate: '2026-12-01', days: 20, bills: [bill],
    paidMarks: new Set([key]),
  };
  const withDays = engine.projectDaily({ ...base, paidMarkDays: new Map([[key, '2026-12-12']]) });
  const item = withDays.rows.find((r) => r.date === '2026-12-10').due.find((d) => d.billId === 7);
  assert.equal(item.paid, true);
  assert.equal(item.paidOn, '2026-12-12', 'the paid occurrence carries the day its mark was placed');
  const noDays = engine.projectDaily(base);
  const plain = noDays.rows.find((r) => r.date === '2026-12-10').due.find((d) => d.billId === 7);
  assert.equal(plain.paid, true);
  assert.equal(plain.paidOn, undefined, 'no map, no stamp — the occurrence follows the due-day rule alone');
  const unmarked = engine.projectDaily({ ...base, paidMarks: new Set(), paidMarkDays: new Map([[key, '2026-12-12']]) });
  const unpaid = unmarked.rows.find((r) => r.date === '2026-12-10').due.find((d) => d.billId === 7);
  assert.equal(unpaid.paid, undefined);
  assert.equal(unpaid.paidOn, undefined, 'a stamp never lands on an occurrence that is not paid');
});

/* ---------------- the route reads the mark's day ---------------- */

test('round59: the projection route builds paidMarkDays from created_at, in the owner zone', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'core.js'), 'utf8');
  assert.ok(src.includes("SELECT bill_id, occurrence_date, created_at FROM paid_marks WHERE user_id = ?"),
    'the route reads when each mark was made, not just that it exists');
  assert.ok(src.includes('engine.dateISOInZone(owner.timezone, when)'),
    'the stamp is converted on the owner\'s own clock');
  assert.ok(src.includes('paidMarkDays,'),
    'the map rides into the walk, so due items carry paidOn');
});

/* ---------------- end to end over the API ---------------- */

test('round59: paidOn over the API — due today, marked today, and aged marks', async () => {
  const who = await signIn('r59@example.com');
  const start = await req('PUT', '/api/settings', {
    cookie: who.cookie, csrf: who.csrf,
    body: { manualStartBalance: 2000, manualStartDate: utcPlus(-10) },
  });
  assert.equal(start.status, 200, JSON.stringify(start.json));
  const mk = async (name, anchor) => {
    const r = await req('POST', '/api/bills', {
      cookie: who.cookie, csrf: who.csrf,
      body: { name, amount: 40, kind: 'bill', frequency: 'once', anchor_date: anchor, pay_self: true, category: 'House' },
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.bill;
  };
  const dueToday = await mk('Due today bill', utcToday());
  const overdue = await mk('Overdue bill', utcPlus(-3));
  for (const [bill, date] of [[dueToday, utcToday()], [overdue, utcPlus(-3)]]) {
    const r = await req('PUT', `/api/bills/${bill.id}/paid`, { cookie: who.cookie, csrf: who.csrf, body: { date } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  }
  const proj = async () => {
    const r = await req('GET', '/api/projection', { cookie: who.cookie });
    assert.equal(r.status, 200);
    return r.json.rows;
  };
  const itemOn = (rows, date, billId) => {
    const row = rows.find((r) => r.date === date);
    return row && row.due.find((d) => d.billId === billId);
  };
  let rows = await proj();
  assert.equal(itemOn(rows, utcToday(), dueToday.id).paidOn, utcToday(),
    'a bill due today and marked today is stamped today');
  assert.equal(itemOn(rows, utcPlus(-3), overdue.id).paidOn, utcToday(),
    'an overdue bill marked paid TODAY is stamped today — it belongs in today\'s All paid');
  // Age the overdue bill's mark to yesterday: its stamp must follow.
  getDb().prepare('UPDATE paid_marks SET created_at = ? WHERE bill_id = ?')
    .run(`${utcPlus(-1)} 12:00:00`, overdue.id);
  rows = await proj();
  assert.equal(itemOn(rows, utcPlus(-3), overdue.id).paidOn, utcPlus(-1),
    'with the mark aged to yesterday, the stamp says yesterday — the client filter drops the row');
  assert.equal(itemOn(rows, utcToday(), dueToday.id).paidOn, utcToday(),
    'the due-today bill\'s stamp is untouched');
});

/* ---------------- the client: the today-only list ---------------- */

test('round59: buildNeedsPaying filters the All paid list to today and counts what stands', async () => {
  const js = await served('/js/app.js');
  const needs = block(js, 'function buildNeedsPaying(', '/* Round 49: the all-paid heading is the collapse toggle.');
  assert.ok(needs.includes('if (allPaid && row.date !== todayStr && item.paidOn !== todayStr) continue;'),
    'in the all-paid state a row stands only when it was due today or marked paid today');
  assert.ok(needs.includes("allPaid ? `All paid ✓ (${shown})` : 'Needs paying'"),
    'the heading count counts exactly the rows standing');
  assert.ok(needs.includes("block.classList.toggle('hidden', shown === 0);"),
    'the section renders only when it has something to say — nothing waiting and nothing paid today, no section at all');
  assert.ok(needs.includes('const allPaid = n > 0 && !anyUnpaid;'),
    'the heading state itself is unchanged: all-paid still means a non-empty set with nothing waiting');
  assert.ok(needs.includes('if (!item.paid) anyUnpaid = true;'),
    'the Needs paying (unpaid) side is untouched — an overdue unpaid bill still stands at any age');
});

test('round59: the shell bumped to v53', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v52 -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
