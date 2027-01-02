'use strict';

/* Round 70 — "the same feature, for existing entries"
 * (Daniel, Dec 31, 2026): "I want the same feature in my
 * cash. For existing ad hoc entries not just new ones."
 *
 * Round 69 put a Repeats control on the ADD form; this round
 * puts the same control on the EDIT form (the "Change this
 * one-time entry" modal). "Just this once" is the standing
 * state and means no change — the ordinary edit, untouched.
 * Picking a repeat and saving CONVERTS the entry: the server
 * (POST /api/adhoc/:id/convert) builds the bill through the
 * one validator and the ordinary insert, anchored on the
 * entry's date, and deletes the entry row in the SAME
 * transaction — the entry becomes the series' first
 * occurrence, counted exactly once, with no state where both
 * exist or neither does. The save lands on the Bills list,
 * round 69's landing.
 *
 * Two kinds of entry may NOT convert, both read off the
 * engine's own laws (nothing about checkpoints changed):
 *
 *  - A match's own one-offs. A Match-the-bank one-off is
 *    named by id in its checkpoint's journal, and taking the
 *    match off its day plays the journal backwards — deleting
 *    the entry by id. Converting it would leave a bill
 *    standing after the undo: a corrupted reversal record.
 *    These entries are marked `from_match` in GET /api/adhoc,
 *    their edit form never offers the control (one quiet line
 *    stands in its place), and the endpoint refuses them too.
 *
 *  - Entries riding on top of a matched day. On a checkpoint
 *    day the engine SETS the balance to the bank's number;
 *    the day's flows are absorbed — except one-time entries
 *    typed in after the match (id above the checkpoint's
 *    watermark, and not the match's own), which ride on top
 *    (round 67: "ad hoc should still come out"). A bill
 *    occurrence on that day is absorbed like every bill, so
 *    converting such an entry would silently stop its money
 *    moving on the matched day. Refused, with one plain
 *    sentence. Entries at or below the watermark are absorbed
 *    either way — converting one is balance-identical on the
 *    matched day, and the tests below prove exactly that.
 *
 * The browser journey is proven in
 * ~/workspace/mycash-e2e/round70-e2e.js; here: the shipped
 * files' pins and the endpoint itself, driven the way the
 * form drives it.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round70-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round70', 'hash', 'secret'].join('-');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '100';

const engine = require('../src/engine');
const { getDb } = require('../src/db');
const { app } = require('../src/server');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');

/* ---------------- the shipped form ---------------- */

test('round70: the edit form carries the same Repeats control, in the same words', () => {
  const modal = html.slice(html.indexOf('id="adhocModal"'), html.indexOf('<!-- Change one single day'));
  assert.ok(modal.includes('for="adhocEditFreq">Repeats'), 'the control is labeled Repeats');
  for (const [value, label] of [
    ['once', 'Just this once'],
    ['weekly', 'Every week'],
    ['biweekly', 'Every 2 weeks'],
    ['monthly', 'Every month'],
    ['quarterly', 'Every 3 months'],
    ['annual', 'Yearly'],
    ['custom', 'Custom…'],
  ]) {
    assert.ok(modal.includes(`<option value="${value}"`), `Repeats offers ${value}`);
    assert.ok(modal.includes(`>${label}</option>`), `Repeats labels ${value} "${label}" — the add form's words`);
  }
  assert.ok(modal.includes('<option value="once" selected>Just this once</option>'),
    'Just this once is the standing state — it means no change');
  assert.ok(modal.includes('id="adhocEditCustom" class="hidden"'), 'the Every [N] [unit] row starts hidden');
  assert.ok(modal.includes('id="adhocEditEveryN"') && modal.includes('id="adhocEditEveryUnit"'),
    'the custom row carries its count and unit fields');
  assert.ok(modal.includes('id="adhocEditMatchNote"'),
    'a match-made entry gets one quiet line in place of the control');
  assert.ok(modal.includes('This entry came from Match the bank, so it has to stay a one-time entry.'),
    'the line says why, plainly');
});

test('round70: opening the editor resets Repeats and stands it aside for a match-made entry', () => {
  const open = js.slice(js.indexOf('function openAdhocEditor'), js.indexOf('function closeAdhocEditor'));
  assert.ok(open.includes("$('adhocEditFreq').value = 'once';"), 'Repeats starts on Just this once');
  assert.ok(open.includes("$('adhocEditRepeat').classList.toggle('hidden', Boolean(a.from_match))"),
    'a match-made entry never sees the control');
  assert.ok(open.includes("$('adhocEditMatchNote').classList.toggle('hidden', !a.from_match)"),
    '…and sees the quiet line instead');
  const sync = js.slice(js.indexOf('function syncAdhocEditCustom()'), js.indexOf('/** Open the editor'));
  assert.ok(sync.includes("$('adhocEditCustom').classList.toggle('hidden', $('adhocEditFreq').value !== 'custom')"),
    'the custom row shows exactly while Custom… is the picked repeat');
});

test('round70: the save converts through the convert endpoint only when a repeat is picked', () => {
  const handler = js.slice(
    js.indexOf("$('adhocEditSave').addEventListener('click'"),
    js.indexOf("$('adhocEditDelete').addEventListener('click'")
  );
  assert.ok(handler.includes("if (freq !== 'once')"), 'the branch is the picked repeat, nothing else');
  assert.ok(handler.includes('api(`/api/adhoc/${adhocEditId}/convert`'), 'a repeat posts to the convert endpoint');
  assert.ok(handler.includes("showView('bills')"), 'a conversion lands on the Bills list, where the new card is');
  assert.ok(handler.includes("method: 'PUT'"), 'Just this once still saves the ordinary edit');
});

test('round70: shell bumped to v64', () => {
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"),
    'shell bumped v63 -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73), per the standing every-patch rule');
});

/* ---------------- the endpoint ---------------- */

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
const TODAY = plusDays(0);

async function startHousehold(who, startBalance = 1000) {
  const r = await req('PUT', '/api/settings', {
    ...authOf(who),
    body: { manualStartBalance: startBalance, manualStartDate: plusDays(-20) },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
}

async function mkAdhoc(who, body) {
  const r = await req('POST', '/api/adhoc', { ...authOf(who), body });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.adhoc;
}

async function mkBill(who, body) {
  const r = await req('POST', '/api/bills', { ...authOf(who), body });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.bill;
}

/** The exact body the edit form's converting save sends: the
 *  entry as the form has it, plus the picked repeat. */
function convertBody(entry, freq, extra = {}) {
  return {
    date: entry.date,
    description: entry.description,
    amount: entry.amount,
    frequency: freq,
    interval_count: null,
    interval_unit: null,
    ...extra,
  };
}

const convert = (who, id, body) => req('POST', `/api/adhoc/${id}/convert`, { ...authOf(who), body });
const listAdhoc = async (who) => (await req('GET', '/api/adhoc', authOf(who))).json.adhoc;
const listBills = async (who) => (await req('GET', '/api/bills', authOf(who))).json.bills;
async function projection(who) {
  const r = await req('GET', '/api/projection', authOf(who));
  assert.equal(r.status, 200);
  return r.json;
}
const rowOn = (proj, date) => proj.rows.find((row) => row.date === date);

test('round70 (a): a plain entry converts — bill with the entry\u2019s fields and anchor, entry gone, counted once', async () => {
  const who = await signIn('round70-a@example.com');
  await startHousehold(who);
  const anchor = plusDays(2);
  const entry = await mkAdhoc(who, { date: anchor, description: 'Gym', amount: -40 });

  const r = await convert(who, entry.id, convertBody(entry, 'monthly'));
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const bill = r.json.bill;
  assert.equal(bill.name, 'Gym');
  assert.equal(bill.amount, 40);
  assert.equal(bill.kind, 'bill');
  assert.equal(bill.frequency, 'monthly');
  assert.equal(bill.anchor_date, anchor, 'the entry\u2019s date is the anchor');

  assert.deepEqual(await listAdhoc(who), [], 'the one-time entry is gone — it IS the bill now');
  assert.ok((await listBills(who)).some((b) => b.id === bill.id), 'the new bill is in the Bills list');

  const series = engine.generateOccurrences(bill, anchor, addMonths(anchor, 2));
  assert.deepEqual(series, [anchor, addMonths(anchor, 1), addMonths(anchor, 2)],
    'the series marches forward from the entry date');

  const proj = await projection(who);
  const row = rowOn(proj, anchor);
  assert.equal(row.balance, 960, 'the anchor day moved by the amount, exactly once (not 920, not 1000)');
  assert.equal((row.due || []).filter((d) => d.billId === bill.id).length, 1,
    'exactly one occurrence of the bill lands on the anchor day');
  assert.ok((rowOn(proj, addMonths(anchor, 1)).due || []).some((d) => d.billId === bill.id),
    'the second occurrence lands a month later');
});

test('round70 (a2): a money-in entry converts to an income bill; a custom repeat carries its interval', async () => {
  const who = await signIn('round70-a2@example.com');
  await startHousehold(who);
  const inEntry = await mkAdhoc(who, { date: plusDays(1), description: 'Side pay', amount: 200 });
  const r1 = await convert(who, inEntry.id, convertBody(inEntry, 'weekly'));
  assert.equal(r1.status, 201, JSON.stringify(r1.json));
  assert.equal(r1.json.bill.kind, 'income', 'money in becomes an income bill');
  assert.equal(r1.json.bill.frequency, 'weekly');

  const custom = await mkAdhoc(who, { date: plusDays(3), description: 'Oil change', amount: -90 });
  const r2 = await convert(who, custom.id, convertBody(custom, 'custom', { interval_count: 3, interval_unit: 'months' }));
  assert.equal(r2.status, 201, JSON.stringify(r2.json));
  assert.equal(r2.json.bill.frequency, 'custom');
  assert.equal(r2.json.bill.interval_count, 3);
  assert.equal(r2.json.bill.interval_unit, 'months');
  assert.equal(r2.json.bill.anchor_date, plusDays(3));
  assert.deepEqual(await listAdhoc(who), [], 'both entries converted away');
});

test('round70 (b): Just this once is the ordinary edit; a refused conversion changes nothing at all', async () => {
  const who = await signIn('round70-b@example.com');
  await startHousehold(who);
  const entry = await mkAdhoc(who, { date: plusDays(2), description: 'Gift', amount: -25 });

  // The standing state: the form's save is the plain PUT.
  const edited = await req('PUT', `/api/adhoc/${entry.id}`, {
    ...authOf(who),
    body: { date: plusDays(2), description: 'Gift', amount: -30 },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.adhoc.amount, -30, 'the ordinary edit still edits');
  assert.deepEqual(await listBills(who), [], '…and creates no bill');

  // A conversion the validator refuses (a frequency that is
  // not one of the choices) leaves BOTH stores untouched —
  // the conversion is one transaction, never half-done.
  const bad = await convert(who, entry.id, convertBody({ ...entry, amount: -30 }, 'fortnightly'));
  assert.equal(bad.status, 400, JSON.stringify(bad.json));
  const after = await listAdhoc(who);
  assert.equal(after.length, 1, 'the entry is still there');
  assert.equal(after[0].amount, -30);
  assert.deepEqual(await listBills(who), [], 'and still no bill');

  const missing = await convert(who, 999999, convertBody({ ...entry, amount: -30 }, 'monthly'));
  assert.equal(missing.status, 404, 'converting an entry that is not there is a 404');
});

/* The round-66/67 standard household: the model says $1,200
   today — $1,000 start, a $300 paycheck five days ago, a
   $100 bill three days ago, a $40 bill due in two days. */
async function seedStandard(who) {
  await startHousehold(who);
  await mkBill(who, { name: 'Electric', amount: 100, kind: 'bill', frequency: 'monthly', anchor_date: plusDays(-3) });
  await mkBill(who, { name: 'Paycheck', amount: 300, kind: 'income', frequency: 'monthly', anchor_date: plusDays(-5) });
  await mkBill(who, { name: 'Internet', amount: 40, kind: 'bill', frequency: 'monthly', anchor_date: plusDays(2) });
}

async function applyMatch(who, bank, ops) {
  const r = await req('POST', '/api/match/apply', { ...authOf(who), body: { bank_balance: bank, ops } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
}

test('round70 (c): a match\u2019s one-off is marked, refuses conversion, and its match still undoes cleanly', async () => {
  const who = await signIn('round70-c@example.com');
  await seedStandard(who);
  const plain = await mkAdhoc(who, { date: plusDays(1), description: 'My own entry', amount: -10 });
  await applyMatch(who, 1250, [{ type: 'oneoff', name: 'Gift from Mom', amount: 50, direction: 'in' }]);

  const entries = await listAdhoc(who);
  const oneoff = entries.find((a) => a.description === 'Gift from Mom');
  assert.ok(oneoff, 'the match\u2019s one-off is a one-time entry');
  assert.equal(oneoff.from_match, true, '…and it is marked as the match\u2019s own');
  assert.equal(entries.find((a) => a.id === plain.id).from_match, false, 'a person\u2019s own entry is not');

  const r = await convert(who, oneoff.id, convertBody(oneoff, 'monthly'));
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.message, 'This entry came from Match the bank, so it has to stay a one-time entry.');
  assert.ok((await listAdhoc(who)).some((a) => a.id === oneoff.id), 'the one-off is untouched');
  assert.deepEqual((await listBills(who)).map((b) => b.name).sort(), ['Electric', 'Internet', 'Paycheck'],
    'no bill was conjured from it — only the seeded three stand');

  // The reversal record is intact: taking the match off its
  // day still deletes the one-off and nothing else.
  const del = await req('DELETE', `/api/match/checkpoint/${TODAY}`, authOf(who));
  assert.equal(del.status, 200, JSON.stringify(del.json));
  const after = await listAdhoc(who);
  assert.deepEqual(after.map((a) => a.description), ['My own entry'],
    'the undo removed exactly the match\u2019s one-off');
  assert.equal((await listBills(who)).length, 3, 'and no bill ever appeared');
});

test('round70 (d1): an entry riding on top of a matched day refuses — its money keeps coming out', async () => {
  const who = await signIn('round70-d1@example.com');
  await seedStandard(who);
  await applyMatch(who, 1250, [{ type: 'oneoff', name: 'Gift from Mom', amount: 50, direction: 'in' }]);
  // Typed in AFTER the match, dated the matched day: round 67
  // says it rides on top of the checkpoint (1250 − 80 = 1170).
  const late = await mkAdhoc(who, { date: TODAY, description: 'Groceries', amount: -80 });
  assert.equal(rowOn(await projection(who), TODAY).balance, 1170, 'the entry rides on top, as round 67 settled');

  const r = await convert(who, late.id, convertBody(late, 'monthly'));
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.message,
    'This entry counts on top of a day that was matched to the bank, so it has to stay a one-time entry.');
  assert.ok((await listAdhoc(who)).some((a) => a.id === late.id), 'the entry is untouched');
  assert.equal((await listBills(who)).length, 3, 'no bill was created');
  assert.equal(rowOn(await projection(who), TODAY).balance, 1170,
    'the matched day\u2019s balance is exactly as it was — the money still comes out');
});

test('round70 (d2): an entry the match absorbed converts — the matched day\u2019s balance does not move', async () => {
  const who = await signIn('round70-d2@example.com');
  await seedStandard(who);
  // Typed in BEFORE the match, dated the matched day: the
  // bank's number already contains it (the model with it says
  // 1170, and the bank agrees), so the checkpoint absorbs it.
  const early = await mkAdhoc(who, { date: TODAY, description: 'Oil change', amount: -30 });
  const applied = await applyMatch(who, 1170, []);
  assert.equal(applied.balance_today, 1170);
  const before = await projection(who);
  assert.equal(rowOn(before, TODAY).balance, 1170);
  const nextBefore = rowOn(before, addMonths(TODAY, 1)).balance;

  const r = await convert(who, early.id, convertBody(early, 'monthly'));
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.bill.anchor_date, TODAY);
  assert.deepEqual(await listAdhoc(who), [], 'the entry became the bill');

  const after = await projection(who);
  // The checkpoint day is SET to the bank's number either way,
  // and a bill occurrence on it is absorbed just as the entry
  // was — the matched day does not move by a cent.
  assert.equal(rowOn(after, TODAY).balance, 1170, 'the matched day\u2019s balance is unchanged by the conversion');
  assert.deepEqual(rowOn(after, TODAY).checkpoint, { balance: 1170, residue: 0 }, 'the checkpoint itself stands');
  // And the series lives on past the match: its next
  // occurrence lands a month later and counts there, once.
  const nextRow = rowOn(after, addMonths(TODAY, 1));
  assert.ok((nextRow.due || []).some((d) => d.billId === r.json.bill.id), 'the series\u2019 next occurrence lands a month later');
  assert.equal(nextRow.balance, nextBefore - 30, '…and moves that day by the amount, exactly once');
});

test('round70 (d3): the legacy fallback guards too — a no-note checkpoint\u2019s later entry rides on top', async () => {
  const who = await signIn('round70-d3@example.com');
  await startHousehold(who);
  // A round-65 checkpoint: no journal, no watermark. The
  // fallback watermark is the highest entry id dated BEFORE
  // the day (none — 0), so a same-day entry planted after it
  // rides on top (900 − 45 = 855, as round 67 proved).
  getDb()
    .prepare('INSERT INTO balance_checkpoints (user_id, date, balance, residue, note) VALUES (?, ?, ?, 0, NULL)')
    .run(who.id, TODAY, 900);
  const planted = await mkAdhoc(who, { date: TODAY, description: 'Groceries', amount: -45 });
  assert.equal(rowOn(await projection(who), TODAY).balance, 855, 'the entry rides on top under the fallback');

  const r = await convert(who, planted.id, convertBody(planted, 'monthly'));
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.ok((await listAdhoc(who)).some((a) => a.id === planted.id), 'the entry is untouched');
  assert.equal(rowOn(await projection(who), TODAY).balance, 855, 'the matched day still reads the same');
});
