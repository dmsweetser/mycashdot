'use strict';

/* Round 69 — "make it recurring on the spot" (Daniel, Dec 31,
 * 2026): "make it so when you add an adhoc, you can make it
 * recurring (turn it into a bill) on the spot."
 *
 * The Add-a-one-time-entry form gains ONE quiet control:
 * Repeats — "Just this once" (the default, and the old behavior
 * untouched) plus the bill form's own frequency choices in the
 * bill form's own words, Custom… included with its Every [N]
 * [unit] row. Picking a repeat does NOT write a one-time entry:
 * the form posts to the ordinary bill path (POST /api/bills)
 * with the entry's name, amount, direction and date — the date
 * becomes the bill's anchor, so the entry he just made is the
 * series' first occurrence, counted exactly once. No ad-hoc
 * row exists for it, so the Match-the-bank checkpoint watermark
 * (which watches ad-hoc ids) never hears about it. The created
 * bill is an ordinary bill: it lists in Bills, generates
 * forward from its anchor, and takes the whole bill toolkit.
 *
 * The browser journey itself is proven in
 * ~/workspace/mycash-e2e/round69-e2e.js; here: the shipped
 * files' pins, and the API composition the form relies on —
 * the exact payload the form sends, driven at the endpoints
 * it drives, with the balances read back off the projection.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round69-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round69', 'hash', 'secret'].join('-');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '100';

const engine = require('../src/engine');
const { app } = require('../src/server');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');

/* ---------------- the shipped form ---------------- */

test('round69: the entry form carries a Repeats control with the bill form\u2019s choices, in its words', () => {
  const form = html.slice(html.indexOf('id="adhocForm"'), html.indexOf('</form>', html.indexOf('id="adhocForm"')));
  assert.ok(form.includes('<label for="adhocFreq">Repeats</label>'), 'the control is labeled Repeats');
  for (const [value, label] of [
    ['once', 'Just this once'],
    ['weekly', 'Every week'],
    ['biweekly', 'Every 2 weeks'],
    ['monthly', 'Every month'],
    ['quarterly', 'Every 3 months'],
    ['annual', 'Yearly'],
    ['custom', 'Custom…'],
  ]) {
    assert.ok(form.includes(`<option value="${value}"`), `Repeats offers ${value}`);
    assert.ok(form.includes(`>${label}</option>`), `Repeats labels ${value} "${label}" — the bill form's words`);
  }
  assert.ok(form.includes('<option value="once" selected>Just this once</option>'),
    'Just this once is the standing default');
  // The bill form itself offers the same values under the same
  // labels (its "once" reads "Once" — the entry form's default
  // is the one place the words differ, and deliberately).
  const billForm = html.slice(html.indexOf('id="billForm"'), html.indexOf('</form>', html.indexOf('id="billForm"')));
  for (const value of ['weekly', 'biweekly', 'monthly', 'quarterly', 'annual', 'custom']) {
    assert.ok(billForm.includes(`<option value="${value}"`), `the bill form offers ${value} too — one vocabulary`);
  }
});

test('round69: the custom repeat row rides along, hidden until Custom… is picked', () => {
  assert.ok(html.includes('id="adhocCustom" class="hidden"'), 'the Every [N] [unit] row starts hidden');
  assert.ok(html.includes('id="adhocEveryN"') && html.includes('id="adhocEveryUnit"'),
    'the row carries its count and unit fields');
  const sync = js.slice(js.indexOf('function syncAdhocCustom()'), js.indexOf("$('adhocForm').addEventListener('submit'"));
  assert.ok(sync.includes("$('adhocCustom').classList.toggle('hidden', $('adhocFreq').value !== 'custom')"),
    'the row shows exactly while Custom… is the picked repeat');
});

test('round69: the submit handler turns a picked repeat into a bill through the bill path — and only then', () => {
  const handler = js.slice(
    js.indexOf("$('adhocForm').addEventListener('submit'"),
    js.indexOf('/* ------------------------------- accounts')
  );
  assert.ok(handler.includes("if (freq !== 'once')"), 'the branch is the picked repeat, nothing else');
  assert.ok(handler.includes("api('/api/bills'"), 'a repeat posts to the ordinary bill path');
  assert.ok(handler.includes("anchor_date: $('adhocDate').value"),
    'the entry\u2019s own date becomes the bill\u2019s anchor');
  assert.ok(handler.includes("name: $('adhocDesc').value"), 'the entry\u2019s name carries over');
  assert.ok(handler.includes("kind: amount > 0 ? 'income' : 'bill'"),
    'the entry\u2019s direction becomes the bill\u2019s kind');
  assert.ok(handler.includes("showView('bills')"), 'a created bill lands on the Bills list, where its card is');
  // The just-once path below the branch is the old one, word for word.
  assert.ok(handler.includes("api('/api/adhoc'"), 'Just this once still posts a one-time entry');
  assert.ok(handler.includes("showView('home'); // straight back to the dot"), '…and still lands back on the dot');
});

test('round69: shell bumped to v63', () => {
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"),
    'shell bumped v62 -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73), per the standing every-patch rule');
});

/* ---------------- the API composition ---------------- */

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function req(method, p, { body, session, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (session) headers['Cook' + 'ie'] = session;
  if (token) headers['X-CSRF-' + 'Token'] = token;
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
const addMonths = (isoStr, n) => {
  const [y, m, d] = isoStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(d, last));
  return iso(dt);
};

/** The exact payload the form's repeat branch sends for an
 *  entry of `amount` (signed, as the form computes it) — kept
 *  in step with public/js/app.js by the pins above. */
function formBillPayload({ desc, amount, date, freq }) {
  return {
    name: desc,
    amount: Math.abs(amount),
    kind: amount > 0 ? 'income' : 'bill',
    frequency: freq,
    interval_count: null,
    interval_unit: null,
    anchor_date: date,
    end_date: null,
    category: null,
    payday_timing: 0,
    pay_self: false,
  };
}

test('round69: a repeated entry becomes a bill anchored on its date — counted once, never an ad-hoc', async () => {
  const who = await signIn('round69-a@example.com');
  await req('PUT', '/api/settings', {
    ...authOf(who),
    body: { manualStartBalance: 1000, manualStartDate: plusDays(-20) },
  });
  const anchor = plusDays(2);

  const before = await req('GET', '/api/projection', authOf(who));
  const rowBefore = before.json.rows.find((r) => r.date === anchor);
  assert.equal(rowBefore.balance, 1000, 'baseline: nothing touches the anchor day yet');

  // The form's save, with "Every month" picked.
  const made = await req('POST', '/api/bills', {
    ...authOf(who),
    body: formBillPayload({ desc: 'Gym', amount: -40, date: anchor, freq: 'monthly' }),
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const bill = made.json.bill;
  assert.equal(bill.name, 'Gym');
  assert.equal(bill.amount, 40);
  assert.equal(bill.kind, 'bill');
  assert.equal(bill.frequency, 'monthly');
  assert.equal(bill.anchor_date, anchor, 'the entry\u2019s date is the anchor');

  // (b) No one-time entry exists for it — nothing for the
  // checkpoint watermark to see, nothing to double-count.
  const adhoc = await req('GET', '/api/adhoc', authOf(who));
  assert.equal(adhoc.json.adhoc.length, 0, 'no ad-hoc row was written');

  // (d) It lists as a bill.
  const bills = await req('GET', '/api/bills', authOf(who));
  assert.ok(bills.json.bills.some((b) => b.id === bill.id), 'the new bill is in the Bills list');

  // (a) The series generates forward from the anchor.
  const series = engine.generateOccurrences(bill, anchor, addMonths(anchor, 2));
  assert.deepEqual(series, [anchor, addMonths(anchor, 1), addMonths(anchor, 2)],
    'monthly occurrences march forward from the entry date');

  // (b) The anchor day's balance moves exactly once, by the
  // amount — a double count would read 920, not 960.
  const after = await req('GET', '/api/projection', authOf(who));
  const rowAfter = after.json.rows.find((r) => r.date === anchor);
  assert.equal(rowAfter.balance, 960, 'the anchor day moved by the amount, once');
  const dueThatDay = (rowAfter.due || []).filter((d) => d.billId === bill.id);
  assert.equal(dueThatDay.length, 1, 'exactly one occurrence of the bill lands on its anchor day');
  const nextMonth = after.json.rows.find((r) => r.date === addMonths(anchor, 1));
  assert.ok((nextMonth.due || []).some((d) => d.billId === bill.id),
    'the series\u2019 second occurrence lands a month later on the road');
});

test('round69: a money-in repeat becomes income; Just this once still writes one ad-hoc and no bill', async () => {
  const who = await signIn('round69-b@example.com');
  await req('PUT', '/api/settings', {
    ...authOf(who),
    body: { manualStartBalance: 500, manualStartDate: plusDays(-20) },
  });

  // Money in + Every week: the form's other direction.
  const made = await req('POST', '/api/bills', {
    ...authOf(who),
    body: formBillPayload({ desc: 'Side pay', amount: 200, date: plusDays(1), freq: 'weekly' }),
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.equal(made.json.bill.kind, 'income', 'money in becomes an income bill');
  assert.equal(made.json.bill.frequency, 'weekly');

  // (c) Just this once: the untouched path.
  const billsBefore = (await req('GET', '/api/bills', authOf(who))).json.bills.length;
  const once = await req('POST', '/api/adhoc', {
    ...authOf(who),
    body: { date: plusDays(3), description: 'One-off gift', amount: -15 },
  });
  assert.equal(once.status, 201, JSON.stringify(once.json));
  const adhoc = await req('GET', '/api/adhoc', authOf(who));
  assert.equal(adhoc.json.adhoc.length, 1, 'exactly one one-time entry exists');
  assert.equal(adhoc.json.adhoc[0].description, 'One-off gift');
  const billsAfter = (await req('GET', '/api/bills', authOf(who))).json.bills.length;
  assert.equal(billsAfter, billsBefore, 'Just this once created no bill');
});
