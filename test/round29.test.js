'use strict';

/* Round 29: Daniel's live-use list (Dec 17, 2026).
   1. The pay prompt he couldn't see: the badge and wow face lit
      for a pay-it-myself bill 4 days out, but the only words lived
      inside the hover panel — "Needs paying" names only bills due
      today/overdue, and a crowded payday pushed the bill out of
      Coming up's 6 slots. The prompt now stands on the stage,
      visible with no tap, naming bill + amount + due day, with its
      Mark as paid button; the badge tap lands on it.
   2. The dot panel is wider (470px) so descriptions stop truncating.
   3. The panel's cash row follows the day you're standing on —
      "Available cash" after today — amount and label alike.
   4. (Data, done against production separately: every Flexible
      bill in Our Budget is pay-it-myself in Daniel's account.)
   5. The verse grows subtly with distance ahead: --verse-scale
      1 -> 1.11 and weight 600 -> 700 across 80 days, line-height
      locked in px so the bar's height never moves.
   6. "On or off" became "Counting this one" + a live On/Off word
      + the helper "Off means we leave it out of your road."
   7. The cash / next-low figures (stage and panel) are bolder. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-r29-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['r29', 'test', 'secret'].join('-');
process.env.MOCK_MODE = '1';

const { app } = require('../src/server');

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function served(p) { return (await fetch(`${base}${p}`)).text(); }

test('round29: the pay prompt stands on the stage, filled by syncPayPrompt', async () => {
  const html = await served('/app');
  assert.ok(html.includes('id="payPrompt"'), 'the prompt element is in the stage');
  assert.ok(html.includes('id="payPromptText"') && html.includes('id="payPromptBtn"'), 'text and button slots exist');
  const js = await served('/js/app.js');
  assert.ok(js.includes('function payCandidates()'), 'candidates are computed');
  assert.ok(js.includes('function syncPayPrompt()'), 'the prompt is synced');
  assert.ok(js.includes('You pay this one yourself: '), 'the plain words Daniel asked to see');
  assert.ok(js.includes('more to pay'), 'the rest are counted');
  // The prompt's window: round 29 gave it 3 days overdue through
  // 6 ahead; round 36 narrowed only the badge; round 40 aligned
  // the prompt to the badge's rule — due today or overdue only.
  // The detailed pins live in round40.test.js.
  assert.ok(!js.includes('Math.max(0, t - 3)'), 'the old prompt window is gone (round 40)');
  assert.ok(!js.includes('t + 6'), 'no forward reach remains in the prompt scan (round 40)');
  // And it is refreshed wherever the badge is.
  assert.ok((js.match(/syncPayPrompt\(\);/g) || []).length >= 2, 'synced on projection load and window merge');
});

test('round29: the badge tap lands on the prompt first', async () => {
  const js = await served('/js/app.js');
  const guide = js.slice(js.indexOf('function guideToNeedsPaying()'));
  assert.ok(guide.indexOf('payPrompt') < guide.indexOf('openDotPanel()'), 'the prompt is tried before the panel opens');
  assert.ok(guide.includes("btn.focus({ preventScroll: true })"), 'its button takes focus');
});

test('round29: the panel is wider', async () => {
  const css = await served('/css/style.css');
  assert.ok(css.includes('width: min(94vw, 470px)'), 'panel card widened to 470px');
  assert.ok(!css.includes('width: min(88vw, 330px)'), 'the old 330px is gone');
});

test('round29: the panel cash row follows the standing day', async () => {
  const html = await served('/app');
  assert.ok(html.includes('id="dpCurrentLabel"'), 'the panel label has an id to write to');
  const js = await served('/js/app.js');
  assert.ok(js.includes("$('dpCurrent').textContent = money(row.balance);"), 'the amount is the standing day\'s');
  assert.ok(js.includes("lbl.textContent = row.date > today ? 'Available cash'"), 'the label follows the round-27 rule');
  assert.ok(js.includes('nextFutureLow(dotIdx)'), 'the panel low is figured from the standing day');
});

test('round29: the verse grows with distance, bar grows with it (round 62)', async () => {
  const js = await served('/js/app.js');
  assert.ok(js.includes('function updateVerseGrowth()'), 'the growth is computed');
  // Round 60 (Daniel: the enlargement should be "a little bit
  // more aggressive"): round 29's +11% at 80 days became +22%
  // at 50 days. Round 61 (Daniel: "even more obvious"): +30%
  // at 40 days — that was the fit ceiling while the bar's
  // height could never move: the line-height was locked in px
  // and a wrapped sentence would have grown the bar.
  // Round 62 (Daniel: "even more obvious", a second time): he
  // took the trade round 61 named — the bar MAY grow taller —
  // so the line-height now scales WITH --verse-scale and the
  // pin moves to +55% at 35 days. Probe-chosen
  // (round62-probe.js): at full growth the bar goes 156 ->
  // 209px at 1280 wide (no wraps) and 156 -> 283px at 1024
  // (two sentences wrap near the top of the ramp — the
  // accepted trade), the phone bar 144 -> 253px, the stage
  // stays functional everywhere (420px at 1024x768, panel
  // opens and scrolls), and nothing clips or overflows
  // sideways at any scale. +60% also fit but left the 1024
  // panel's scroll window a ~44px sliver, so +55% it is.
  assert.ok(js.includes('Math.min(1, ahead / 35)'), 'full effect at 35 days out');
  assert.ok(js.includes('1 + 0.55 * t'), 'size grows +55% at most');
  assert.ok(js.includes("bar.style.setProperty('--verse-scale'"), 'the growth rides the CSS variable');
  const css = await served('/css/style.css');
  assert.ok(css.includes('max-width: calc(840px * var(--verse-scale, 1))'), 'the quote measure widens with the growth');
  assert.ok(css.includes('font-size: calc(14.5px * var(--verse-scale, 1))'), 'desktop size scales');
  assert.ok(css.includes('line-height: calc(23.9px * var(--verse-scale, 1))'), 'desktop line-height scales with the growth (round 62: bar grows)');
  assert.ok(css.includes('font-size: calc(13px * var(--verse-scale, 1))'), 'phone size scales off its own base');
  assert.ok(css.includes('line-height: calc(21.5px * var(--verse-scale, 1))'), 'phone line-height scales with the growth (round 62)');
});

test('round29->34: the "Counting this one" switch is gone entirely', async () => {
  // Round 29 renamed "On or off" to "Counting this one"; round 34
  // removed the on/off concept altogether (Daniel: "it's either
  // there or not"). The pins now guard the ABSENCE.
  const js = await served('/js/app.js');
  assert.ok(!js.includes('Counting this one'), 'the switch label is gone');
  assert.ok(!js.includes('Off means we leave it out of your road.'), 'the helper line is gone');
  assert.ok(!js.includes('ec-onoff'), 'the switch control is gone');
  assert.ok(!js.includes('active.checked'), 'no switch state is read or saved');
  const css = await served('/css/style.css');
  assert.ok(!css.includes('.edit-card.paused'), 'the paused-card look is gone');
  assert.ok(!css.includes('.ec-onoff'), 'the switch styles are gone');
});

test('round29: the figures are bolder', async () => {
  const css = await served('/css/style.css');
  assert.ok(/\.dot-fig-amount \{\s+font-size: 1\.8rem; font-weight: 800;/.test(css), 'stage amounts at 800');
  assert.ok(/\.dot-fig-label, \.dot-fig-sub \{\s+font-size: 0\.72rem; font-weight: 800;/.test(css), 'stage labels at 800');
  assert.ok(/\.dp-row strong \{[^}]*font-weight: 800;/.test(css), 'panel amounts at 800');
  assert.ok(/\.dp-row span \{[^}]*font-weight: 600;/.test(css), 'panel labels at 600');
});

test('round29: the shell cache moved to v24', async () => {
  // Round 30 bumped the shell again (v25) — this pin now just
  // guards that the version constant is present and moving.
  const sw = await served('/sw.js');
  assert.ok(/const SHELL_VERSION = 'v(2[4-9]|3[0-9]|4[0-9]|5[0-9]|6[0-9])';/.test(sw), 'service worker bumped'); // range extended each round (39: v34, 40: v35, 41: v36, 42: v37, 43: v38, 44: v39, 45: v40)
});

test('round29: pay_self round-trips through the bills API (the Item 4 mechanism)', async () => {
  const login = await fetch(`${base}/api/auth/mock-login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'r29-payself@example.com' }),
  });
  assert.equal(login.status, 201);
  const cookie = (login.headers.getSetCookie ? login.headers.getSetCookie() : []).find((c) => c.startsWith('mc_session=')).split(';')[0];
  const { csrfToken } = await login.json();
  const H = { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken };
  const created = await (await fetch(`${base}/api/bills`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ name: 'Sheet Flexible', amount: 42, kind: 'bill', frequency: 'monthly', anchor_date: '2027-01-05' }),
  })).json();
  assert.equal(created.bill.pay_self, 0, 'starts as it-comes-out-on-its-own');
  const b = created.bill;
  const updated = await (await fetch(`${base}/api/bills/${b.id}`, {
    method: 'PUT', headers: H,
    body: JSON.stringify({
      name: b.name, amount: b.amount, kind: b.kind, frequency: b.frequency,
      anchor_date: b.anchor_date, end_date: b.end_date, category: b.category,
      payday_timing: !!b.payday_timing, pay_self: true,
    }),
  })).json();
  assert.equal(updated.bill.pay_self, 1, 'the full-payload PUT flips pay_self and keeps the rest');
  assert.equal(updated.bill.name, 'Sheet Flexible');
  assert.equal(updated.bill.amount, 42);
});
